import { DatabaseSync } from 'node:sqlite'
import { randomBytes, createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto'
import sharp from 'sharp'
import { requireThat, token } from './security.js'
import { identityKeys } from './protection.js'
import {storage} from './storage.js'
const day=86400000
export function field(value, max = 80) {
  requireThat(
    typeof value === 'string' && value.trim() && value.length <= max,
    'Check the required fields and their lengths.',
  )
  return value.trim()
}
async function prepareImage(value,privatePhoto=false){
  requireThat(typeof value==='string'&&value.length>0,'Missing picture.')
  const image=sharp(Buffer.from(value,'base64'),{limitInputPixels:25000000,failOn:'error'})
  try{
    const meta=await image.metadata()
    requireThat(['jpeg','png','webp'].includes(meta.format)&&!meta.pages)
    const result=await image.rotate().resize(privatePhoto?{width:1600,height:1600,fit:'inside',withoutEnlargement:true}:{width:640,height:800,fit:'cover'}).webp().toBuffer()
    return result.toString('base64')
  }catch{requireThat(false,'Choose a valid JPG, PNG or WebP photo up to 25 megapixels.')}
}

export function accounts(path,config){
  const db=new DatabaseSync(path)
  const key = createHash('sha256')
    .update(config.secret + '-evidence')
    .digest()
  const get = (sql, ...args) => db.prepare(sql).get(...args)
  const all = (sql, ...args) => db.prepare(sql).all(...args)
  const run = (sql, ...args) => db.prepare(sql).run(...args)

  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT UNIQUE,verification TEXT UNIQUE,
      name TEXT,age INTEGER,blocked INTEGER DEFAULT 0,ban INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS admin_log(actor TEXT,action TEXT,target TEXT,at INTEGER);
    CREATE TABLE IF NOT EXISTS terminated(fingerprint TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS alerts(id INTEGER PRIMARY KEY,uid TEXT,kind TEXT,at INTEGER,sent INTEGER DEFAULT 0,retry INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS pending(uid TEXT PRIMARY KEY,handle TEXT UNIQUE,submitted INTEGER,identity TEXT,details TEXT);
    CREATE TABLE IF NOT EXISTS fingerprints(uid TEXT PRIMARY KEY,document TEXT UNIQUE,person TEXT);
    CREATE TABLE IF NOT EXISTS auth_links(uid TEXT PRIMARY KEY,issuer TEXT,subject TEXT,UNIQUE(issuer,subject));
    CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT,uid TEXT,payload TEXT);
  `)
  const reviews=storage(db,'reviews',config.env||process.env)
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function crypt(value, read = false) {
    if (read) {
      const [iv, tag, body] = value.split('.').map((x) => Buffer.from(x, 'base64'))
      const cipher = createDecipheriv('aes-256-gcm', key, iv)
      cipher.setAuthTag(tag)
      return Buffer.concat([cipher.update(body), cipher.final()]).toString()
    }
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([cipher.update(value), cipher.final()])
    return [iv, cipher.getAuthTag(), body].map((x) => x.toString('base64')).join('.')
  }
  const fingerprint = (email) =>
    createHmac('sha256', config.secret)
      .update('terminated:' + email)
      .digest('hex')
  const terminated = (email) => !!get('SELECT 1 FROM terminated WHERE fingerprint=?', fingerprint(email))

  const user=id=>get('SELECT * FROM users WHERE id=?',id)
  const admin=u=>u?.verification==='local-operator'&&!u.blocked
  const publish=(kind,uid,payload={})=>run('INSERT INTO changes(kind,uid,payload) VALUES(?,?,?)',kind,uid,crypt(JSON.stringify(payload)))
  async function processReview(u,a,b,session){
    requireThat(admin(u)&&!config.demo,'Operator only.',403)
    const id=field(b.uid)
    let evidence
    if(a==='review'||b.result==='approve'){
      const row=get('SELECT details IS NULL AS remote FROM pending WHERE uid=? AND submitted>?',id,Date.now()-3*day)
      requireThat(row,'Review expired or already processed.',404)
      if(row.remote)evidence=(await reviews.read(id)).toString()
    }
    return transaction(()=>{
      requireThat(get('SELECT 1 FROM sessions WHERE id=? AND uid=? AND expires>?',session.id,u.id,Date.now()),'Sign in again.',401)
      return review(user(u.id),a,b,evidence)
    })
  }
  function review(u,a,b,evidence) {
    requireThat(admin(u)&&!config.demo,'Operator only.',403)
    const id=field(b.uid)
    const r=get('SELECT * FROM pending WHERE uid=? AND submitted>?',id,Date.now()-3*day)
    requireThat(r,'Review expired or already processed.',404)
    const audit=action=>run('INSERT INTO admin_log VALUES(?,?,?,?)',u.id,action,id,Date.now())
    if(a==='review'){
      audit('review')
      const {document,selfie,code,photos,name}=JSON.parse(crypt(r.details??evidence,true))
      return {document,selfie,code,portrait:photos[0],name}
    }
    if(b.result==='reject'){
      audit('rejectIdentity')
      run('DELETE FROM pending WHERE uid=?',id)
      return {}
    }
    requireThat(b.result==='approve'&&b.confirm===true,'Confirm the ID, likeness and handwritten code.')
    const birth=field(b.dob,10)
    requireThat(/^\d{4}-\d\d-\d\d$/.test(birth)&&Number.isFinite(Date.parse(birth))&&new Date(birth).toISOString().startsWith(birth),'Invalid date of birth.')
    const [year,month,dayOfMonth]=birth.split('-').map(Number)
    const today=new Date().toISOString().slice(0,10)
    const age=Number(today.slice(0,4))-year-Number(today.slice(5)<birth.slice(5))
    requireThat(age>=18&&age<=120,'Adult ID required.')
    const keys=identityKeys(config.secret,{dob:{year,month,day:dayOfMonth},number:field(b.number),issuing_country:field(b.country),type:field(b.type),first_name:field(b.first),last_name:field(b.last)})
    const duplicate=get('SELECT 1 FROM fingerprints WHERE document=?',keys.document)
    const possible=get('SELECT 1 FROM fingerprints WHERE person=?',keys.person)
    if(duplicate||possible&&!b.distinct){
      const kind=duplicate?'Duplicate ID document':'Possible repeat identity'
      run('INSERT INTO alerts(uid,kind,at) VALUES(?,?,?)',id,kind,Date.now())
      audit(kind)
      return {warning:kind,duplicate:!!duplicate}
    }
    const {photos,name,profile}=JSON.parse(crypt(r.details??evidence,true))
    const {credential,key,counter,link}=JSON.parse(r.identity)
    if(link)run('INSERT INTO auth_links VALUES(?,?,?)',id,link.issuer,link.subject)
    requireThat(!terminated(r.handle),'Account unavailable.')
    run('INSERT INTO users(id,email,verification,name,age) VALUES(?,?,?,?,?)',id,r.handle,'manual:'+id,name,age)
    publish('approved',id,{name,email:r.handle,age,photos,profile})
    run('INSERT INTO passkeys VALUES(?,?,?,?)',id,credential,Buffer.from(key,'base64'),counter)
    run('INSERT INTO fingerprints VALUES(?,?,?)',id,keys.document,keys.person)
    run('DELETE FROM pending WHERE uid=?',id)
    audit('approveIdentity')
    return {}
  }

async function submit(s,b,rotate){
  requireThat(b.consent===true&&Array.isArray(b.photos)&&b.photos.length<=6)
  const identity=JSON.parse(s.identity)
  const details={name:field(b.name),profile:b.profile,photos:[],code:identity.code}
  const fingerprint=v=>createHmac('sha256',config.secret).update(v).digest('hex')
  const originals=[b.document,b.selfie,...b.photos].map(x=>fingerprint(field(x,16000000)))
  requireThat(new Set(originals).size===originals.length,'Use separate, distinct photos for your profile, ID and selfie.')
  details.document=await prepareImage(b.document,true)
  details.selfie=await prepareImage(b.selfie,true)
  for(const item of b.photos)details.photos.push(await prepareImage(item))
  await reviews.write([{id:identity.uid,data:crypt(JSON.stringify(details))}],transaction,([{data}])=>{
    requireThat(run('DELETE FROM sessions WHERE id=? AND identity=? AND expires>?',s.id,s.identity,Date.now()).changes,'Signup expired.',403)
    requireThat(run('DELETE FROM inactive WHERE uid=? AND handle=? AND expires>?',identity.uid,s.email,Date.now()).changes,'Activation expired.',403)
    requireThat(!terminated(identity.handle)&&!get('SELECT 1 FROM users WHERE email=?',identity.handle)&&!get('SELECT 1 FROM pending WHERE handle=?',identity.handle),'Registration unavailable.')
    run('INSERT INTO pending VALUES(?,?,?,?,?)',identity.uid,identity.handle,Date.now(),s.identity,data)
    run('INSERT INTO alerts(uid,kind,at) VALUES(?,?,?)',identity.uid,'Identity review requested',Date.now())
    rotate()
  })
  return {}
}

  return {db,get,run,all,user,admin,transaction,review,processReview,reviews,submit,crypt,publish,fingerprint}
}
