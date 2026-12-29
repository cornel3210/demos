import {accounts} from './accounts.js'
import {security,requireThat,token} from './security.js'
import {factors} from './mfa.js'
import {socialLogin} from './social.js'

export function createHub(path,settings,transport){
  const {origin,siteId,brand}=settings
  const url=new URL(origin)
  requireThat(url.origin===origin&&(url.protocol==='https:'||url.protocol==='http:'&&url.hostname==='localhost'),'HTTPS origin or localhost required.')
  requireThat(/^[a-z][a-z0-9-]{0,39}$/.test(siteId||'')&&brand&&brand.length<=80&&!/[\r\n]/.test(brand),'Invalid site configuration.')
  const config={...settings,demo:false}
  const store=accounts(path,config)
  const {db,run,get,all,user,admin,transaction,publish,crypt}=store
  db.exec('CREATE TABLE IF NOT EXISTS installation(id INTEGER PRIMARY KEY,site TEXT,origin TEXT,instance TEXT)')
  run('INSERT OR IGNORE INTO installation VALUES(1,?,?,?)',siteId,origin,token())
  const installation=get('SELECT * FROM installation WHERE id=1')
  if(installation.site!==siteId||installation.origin!==origin){
    db.close()
    throw Error('Identity volume belongs to a different site or origin.')
  }
  config.publish=publish
  const {context,local,site,ready,mailEnabled,provider,delivery,limit}=security(db,config,transport)
  config.factors=factors(store,config,local,delivery,limit)
  config.social=socialLogin(store,config,local,limit,config.socialProviders)
  if(!local.ready()&&settings.setupCode)config.bootstrap=settings.setupCode()
  const info=()=>({site,ready,setup:!local.ready(),mailEnabled,provider,mfaPolicy:config.factors.policy,socialProviders:config.social.available})
  db.exec('CREATE TABLE IF NOT EXISTS alert_receipts(ref TEXT PRIMARY KEY,at INTEGER)')
  function manage(actor,action,b){
    const self=action==='erase'
    requireThat(self?!admin(actor):admin(actor),'Not authorized.',403)
    const id=self?actor.id:b.uid
    const target=user(id)
    requireThat(target&&!admin(target),'Member required.',403)
    if(action==='block'||action==='release'){
      run('UPDATE users SET blocked=?,ban=0 WHERE id=?',Number(action==='block'),id)
      if(action==='block')config.factors.revoke(id)
    }else{
      requireThat(b.confirm===(self?'DELETE':'TERMINATE'),'Confirmation required.')
      if(!self)run('INSERT OR IGNORE INTO terminated VALUES(?)',store.fingerprint(target.email))
      config.factors.revoke(id)
      run('DELETE FROM factors WHERE uid=?',id)
      run('DELETE FROM backups WHERE uid=?',id)
      for(const table of ['sessions','devices','passkeys','alerts','activity','auth_links','fingerprints'])
        run(`DELETE FROM ${table} WHERE uid=?`,id)
      run('DELETE FROM users WHERE id=?',id)
    }
    run('INSERT INTO admin_log VALUES(?,?,?,?)',actor.id,action,id,Date.now())
    publish(action,id)
    return {}
  }
  async function dispatch(input){
    requireThat(input.siteId===siteId&&input.origin===origin,'Wrong site.',403)
    const {op,action,body:b={},cookie='',ip,agent=''}=input
    if(op==='info')return {...info(),instance:installation.instance}
    if(input.instance!==undefined)requireThat(input.instance===installation.instance,'Identity store mismatch.',409)
    if(op==='notify'){
      requireThat(input.instance===installation.instance&&/^[0-9a-f]{64}$/.test(b.ref)&&
        typeof b.kind==='string'&&/^[ a-zA-Z]{1,80}$/.test(b.kind)&&typeof b.uid==='string')
      return transaction(()=>{
        run('DELETE FROM alert_receipts WHERE at<?',Date.now()-30*86400000)
        if(run('INSERT OR IGNORE INTO alert_receipts VALUES(?,?)',b.ref,Date.now()).changes)
          local.alert(b.uid,b.kind)
        return {}
      })
    }
    if(op==='sync'){
      requireThat(input.instance===installation.instance&&Number.isSafeInteger(input.ack)&&input.ack>=0,'Identity store mismatch.',409)
      run('DELETE FROM changes WHERE seq<=?',input.ack)
      const event=get('SELECT * FROM changes ORDER BY seq LIMIT 1')
      if(event)event.payload=JSON.parse(crypt(event.payload,true))
      return {event}
    }
    let setCookie
    const ctx=context({headers:{cookie,'user-agent':agent},socket:{remoteAddress:ip}},{setHeader:(_,v)=>setCookie=v})
    const {s,guard,rotate}=ctx
    const actor=s?.uid&&user(s.uid)
    const operator=!!admin(actor)
    const session=actor?{uid:actor.id,id:s.id,expires:s.expires,operator}:null
    const result=data=>({data,setCookie,session,info:info(),changed:!!get('SELECT 1 FROM changes LIMIT 1')})
    try{
      if(op==='account'&&action==='social')
        return result(await config.social.handle(ctx,b,cookie,v=>{setCookie=v},ip))
      if(op==='account'&&['email','options','finish','logout','factor','recovery'].includes(action)){
        const data=await ctx.auth(action,b)
        if(local.ready()&&config.bootstrap){
          config.bootstrap=null
          settings.onSetup?.()
        }
        return result(data)
      }
      if(op==='account'&&action==='register'){
        requireThat(s?.identity&&s.email&&!s.uid&&!s.code,'Complete email and passkey verification first.',403)
        return result(await store.submit(s,b,rotate))
      }
      if(op==='check'&&action==='state'&&!s?.uid)return result({})
      requireThat(actor&&!actor.blocked&&actor.ban<=Date.now(),'Sign in to continue.',401)
      requireThat(typeof action==='string'&&/^[a-zA-Z]{1,64}$/.test(action))
      guard(action,b)
      if(op==='check')return result(action==='state'?{notifications:all('SELECT kind,at FROM alerts WHERE uid=? ORDER BY id DESC LIMIT 5',actor.id)}:{})
      requireThat(op==='account')
      if(action==='mfa')return result(await config.factors.manage(actor,s,b,cookie,v=>{setCookie=v}))
      if(action==='devices'||action==='revoke')return result(local.sessions(actor,s,action==='devices'?{}:b))
      if(action==='export')return result({activity:all('SELECT action,at FROM activity WHERE uid=?',actor.id)})
      if(action==='admin'){
        requireThat(operator,'Operator only.',403)
        return result({
          pending:all('SELECT uid,submitted FROM pending WHERE submitted>? ORDER BY submitted LIMIT 100',Date.now()-259200000),
          alerts:all('SELECT id,uid,kind,at FROM alerts ORDER BY id DESC LIMIT 100'),
          activity:all('SELECT uid,action,count(*) count,max(at) latest FROM activity WHERE uid IS NOT NULL GROUP BY uid,action ORDER BY latest DESC LIMIT 200'),
          log:all('SELECT * FROM admin_log ORDER BY at DESC LIMIT 100')
        })
      }
      if(action==='review'||action==='decision')return result(await store.processReview(actor,action,b,s))
      requireThat(['block','release','erase','terminate'].includes(action))
      const data=transaction(()=>manage(actor,action,b))
      if(action==='erase')rotate()
      return result(data)
    }catch(error){
      if(error.status===428)error.operator=operator
      throw error
    }
  }
  return {dispatch,store,local}
}
