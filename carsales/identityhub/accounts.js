import { DatabaseSync } from 'node:sqlite'
import { randomBytes, createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto'
import { requireThat } from './security.js'

export function accounts(path,config){
  const db=new DatabaseSync(path)
  const key=createHash('sha256').update(config.secret+'-evidence').digest()
  const get=(sql,...args)=>db.prepare(sql).get(...args)
  const all=(sql,...args)=>db.prepare(sql).all(...args)
  const run=(sql,...args)=>db.prepare(sql).run(...args)
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT UNIQUE,verification TEXT UNIQUE,
      name TEXT,age INTEGER,blocked INTEGER DEFAULT 0,ban INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS admin_log(actor TEXT,action TEXT,target TEXT,at INTEGER);
    CREATE TABLE IF NOT EXISTS terminated(fingerprint TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS alerts(id INTEGER PRIMARY KEY,uid TEXT,kind TEXT,at INTEGER,sent INTEGER DEFAULT 0,retry INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS auth_links(uid TEXT PRIMARY KEY,issuer TEXT,subject TEXT,UNIQUE(issuer,subject));
    CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT,uid TEXT,payload TEXT);
  `)
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result=fn()
      db.exec('COMMIT')
      return result
    } catch(error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function crypt(value,read=false) {
    if(read) {
      const [iv,tag,body]=value.split('.').map(x=>Buffer.from(x,'base64'))
      const cipher=createDecipheriv('aes-256-gcm',key,iv)
      cipher.setAuthTag(tag)
      return Buffer.concat([cipher.update(body),cipher.final()]).toString()
    }
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv)
    const body=Buffer.concat([cipher.update(value),cipher.final()])
    return [iv,cipher.getAuthTag(),body].map(x=>x.toString('base64')).join('.')
  }
  const fingerprint=email=>createHmac('sha256',config.secret).update('terminated:'+email).digest('hex')
  const user=id=>get('SELECT * FROM users WHERE id=?',id)
  const admin=u=>u?.verification==='local-operator'&&!u.blocked
  const publish=(kind,uid,payload={})=>run('INSERT INTO changes(kind,uid,payload) VALUES(?,?,?)',kind,uid,crypt(JSON.stringify(payload)))

  // Only a verified activation session can consume an inactive passkey.
  function submit(s,b,rotate) {
    const {uid,handle,link,credential,key,counter}=JSON.parse(s.identity)
    requireThat(handle===s.email && typeof b.name==='string' && b.name.trim() && b.name.length<=60)
    return transaction(()=>{
      requireThat(run('DELETE FROM sessions WHERE id=? AND identity=? AND expires>?',s.id,s.identity,Date.now()).changes,'Signup expired.',403)
      requireThat(run('DELETE FROM inactive WHERE uid=? AND handle=? AND identity=? AND expires>?',uid,handle,s.identity,Date.now()).changes,'Activation expired.',403)
      requireThat(!get('SELECT 1 FROM terminated WHERE fingerprint=?',fingerprint(handle)) &&
        !get('SELECT 1 FROM users WHERE email=?',handle),'Registration unavailable.')
      if(link) run('INSERT INTO auth_links VALUES(?,?,?)',uid,link.issuer,link.subject)
      run('INSERT INTO users(id,email,verification,name) VALUES(?,?,?,?)',uid,handle,'email:'+uid,b.name)
      run('INSERT INTO passkeys VALUES(?,?,?,?)',uid,credential,Buffer.from(key,'base64'),counter)
      publish('approved',uid,{name:b.name,email:handle,profile:b.profile})
      rotate(uid)
      return {}
    })
  }
  return {db,get,run,all,user,admin,transaction,submit,crypt,publish,fingerprint}
}
