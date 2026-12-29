import {field} from './store.js'
import {token,requireThat} from './security.js'
import {hubClient} from './identityhub/client.js'
import {createHash} from 'node:crypto'

export async function connectIdentity(live,tests,origin,call=hubClient({
  socketPath:process.env.IDENTITY_SOCKET||'/run/identityhub/api.sock',
  origin,siteId:process.env.SITE_ID||'plusone'
})){
  const {run,get,transaction}=live
  const {site,instance}=await call({op:'info'})
  live.db.exec('CREATE TABLE IF NOT EXISTS identity_cursor(id INTEGER PRIMARY KEY,instance TEXT,seq INTEGER)')
  if(!get('SELECT 1 FROM identity_cursor')){
    const populated=['users','pending','inactive','terminated','operator','passkeys','auth_links','fingerprints'].some(table=>
      get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",table)&&get(`SELECT 1 FROM ${table} LIMIT 1`))
    if(populated)
      throw Error('Existing accounts detected. Migrate them before connecting IdentityHub.')
    run('INSERT INTO identity_cursor VALUES(1,?,0)',instance)
  }
  requireThat(get('SELECT instance FROM identity_cursor').instance===instance,'Restore the matching identity volume.')
  async function consume(){
    for(;;){
      const ack=get('SELECT seq FROM identity_cursor').seq
      const {event}=await call({op:'sync',instance,ack})
      if(!event)return
      const {kind,uid,payload,seq}=event
      const commit=entries=>{
        if(kind==='operator')
          run(`INSERT INTO users(id,email,verification,name,age,photos,prompts) VALUES(?,'operator','local-operator','Administrator',0,'["/images/42.webp"]','[]')`,uid)
        else if(kind==='approved')provision(live,uid,payload,entries)
        else if(kind==='block'||kind==='release')run('UPDATE users SET blocked=?,ban=0 WHERE id=?',Number(kind==='block'),uid)
        else if(kind==='terminate'||kind==='erase'){
          tests.remove(uid)
          live.erase(uid)
        }else throw Error('Unsupported account change')
        run('UPDATE identity_cursor SET seq=? WHERE id=1',seq)
      }
      if(kind==='approved'){
        await live.portraits.write(portraitEntries(payload),transaction,commit)
      }else transaction(commit)
    }
  }
  let syncing
  function sync(){
    const next=(syncing||Promise.resolve()).catch(()=>{}).then(consume)
    syncing=next
    return next
  }
  await sync()
  let forwarding=false
  async function forwardAlerts(){
    if(forwarding)return
    forwarding=true
    try{
      const now=Date.now()
      run('DELETE FROM alerts WHERE at<?',now-30*86400000)
      for(const {id,uid,kind,at} of live.all('SELECT * FROM alerts WHERE sent=0 AND at>? ORDER BY id LIMIT 20',now-86400000)){
        const ref=createHash('sha256').update(`${id}:${at}:${uid}`).digest('hex')
        await call({op:'notify',instance,body:{ref,uid,kind}})
        run('DELETE FROM alerts WHERE id=? AND at=?',id,at)
      }
    }finally{forwarding=false}
  }
  async function request(req,res,action,b,test){
    const remote=!test&&(['options','finish','email','register','logout','review','decision','devices','revoke','admin','export','erase','mfa','factor','recovery','social'].includes(action)||
      (['block','release','terminate'].includes(action)&&typeof b.uid==='string'&&!!live.user(b.uid)))
    const body=remote?(action==='register'?registration(live,b):b):{pitch:b.pitch,text:b.text}
    const result=await call({
      instance,op:remote?'account':'check',action:test&&action==='ui'?'state':action,body,
      cookie:req.headers.cookie,agent:req.headers['user-agent'],
      ip:process.env.TRUST_PROXY==='1'?req.headers['x-real-ip']:req.socket.remoteAddress
    })
    if(result.changed)await sync()
    if(result.setCookie)res.setHeader('Set-Cookie',result.setCookie)
    if(result.session&&action!=='erase'){
      const u=live.user(result.session.uid)
      requireThat(u&&result.session.operator===(u.verification==='local-operator'),'Unknown account.',403)
      requireThat(!u.blocked&&u.ban<=Date.now()||['erase','export','logout'].includes(action),'Account restricted.',403)
    }
    return {...result,handled:remote&&!['admin','export'].includes(action)}
  }
  return {site,request,forwardAlerts}
}
export function registration(live,b){
  requireThat(Array.isArray(b.photos)&&b.photos.length>=4&&b.photos.length<=6&&Array.isArray(b.prompts)&&b.prompts.length===3&&b.consent===true,'Confirm the review terms and provide 4–6 profile photos.')
  const details={name:field(b.name,30),sex:field(b.sex,32),preference:field(b.preference),prompts:b.prompts.map(x=>field(x,160)),fields:{}}
  for(const f of live.all('SELECT id FROM fields'))if(b.fields?.[f.id])details.fields[f.id]=field(b.fields[f.id],160)

  const {name,...profile}=details
  return {name,profile,photos:b.photos,document:b.document,selfie:b.selfie,consent:b.consent}
}
function portraitEntries({photos}){
  return photos.map(image=>({id:token(),data:Buffer.from(image,'base64')}))
}
export function provision(live,id,data,entries=portraitEntries(data)){
    const {run,saveFields}=live
    const {name,age,profile,email}=data
    const {sex,preference,prompts,fields}=profile
    const paths=entries.map(({id:photo,data})=>{
      run('INSERT INTO photos VALUES(?,?,?)',photo,id,data)
      return '/portrait/'+photo
    })
    run('INSERT INTO users(id,email,verification,name,age,sex,preference,prompts,photos) VALUES(?,?,?,?,?,?,?,?,?)',id,email,'manual:'+id,name,age,sex,preference,JSON.stringify(prompts),JSON.stringify(paths))
    saveFields(id,fields)
}
