import {createHmac} from 'node:crypto'
import {providers} from './providers.js'
import {requireThat as check,token} from './security.js'

const expired='Social sign-in expired. Please start again.'
const conflict='That social account is already linked or awaiting review.'
const ttl=10*60000

export function socialLogin(store,config,local,limit,adapters=providers(config)){
  const {db,run,get,all,user,admin,transaction}=store
  const secure=config.origin.startsWith('https:')
  const cookieName=(secure?'__Host-':'')+'social-'+config.siteId
  const digest=value=>createHmac('sha256',config.secret).update(JSON.stringify(['social',config.siteId,value])).digest('hex')
  db.exec(`
    CREATE TABLE IF NOT EXISTS social_links(uid TEXT,provider TEXT,subject TEXT,
      PRIMARY KEY(uid,provider),UNIQUE(provider,subject));
    CREATE TABLE IF NOT EXISTS social_flows(binding TEXT PRIMARY KEY,provider TEXT,state TEXT,
      nonce TEXT,verifier TEXT,sid TEXT,subject TEXT,expires INTEGER);
    CREATE TABLE IF NOT EXISTS social_signup(sid TEXT PRIMARY KEY,provider TEXT,subject TEXT);
    CREATE TRIGGER IF NOT EXISTS clear_social_session AFTER DELETE ON sessions BEGIN
      DELETE FROM social_signup WHERE sid=old.id;
      DELETE FROM social_flows WHERE sid=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS clear_social_user AFTER DELETE ON users BEGIN
      DELETE FROM social_links WHERE uid=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS clear_social_review AFTER DELETE ON pending
      WHEN NOT EXISTS(SELECT 1 FROM users WHERE id=old.uid) BEGIN
      DELETE FROM social_links WHERE uid=old.uid;
    END;
    CREATE TRIGGER IF NOT EXISTS expire_social_signup AFTER DELETE ON inactive
      WHEN old.expires<=CAST(unixepoch('subsec')*1000 AS INTEGER) BEGIN
      DELETE FROM social_links WHERE uid=old.uid;
    END;
  `)
  const available=[...adapters.keys()]
  const linked=uid=>all('SELECT provider FROM social_links WHERE uid=?',uid).map(r=>r.provider)
  const lookup=row=>get('SELECT uid FROM social_links WHERE provider=? AND subject=?',row.provider,row.subject)
  function attach(uid,row){
    check(run('INSERT OR IGNORE INTO social_links VALUES(?,?,?)',uid,row.provider,row.subject).changes,conflict,409)
  }
  function createInactive(sid,uid,create){
    transaction(()=>{
      const row=get('SELECT * FROM social_signup WHERE sid=?',sid)
      create()
      if(row)attach(uid,row)
    })
  }
  function member(ctx){
    const u=ctx.s?.uid&&user(ctx.s.uid)
    check(u&&!admin(u)&&!u.blocked&&u.ban<=Date.now(),'Active member required.',403)
    ctx.guard('social',{})
    config.factors.authorized(ctx.s)
    return u
  }
  async function handle(ctx,b,cookie,setCookie,ip){
    check(local.ready(),'Operator setup required.',403)
    const {action,provider}=b
    const adapter=adapters.get(provider)
    const raw=cookie.split(/;\s*/).find(v=>v.startsWith(cookieName+'='))?.slice(cookieName.length+1)
    const binding=raw&&digest(raw)
    run('DELETE FROM social_flows WHERE expires<=?',Date.now())
    if(action==='unlink'){
      const u=member(ctx)
      check(run('DELETE FROM social_links WHERE uid=? AND provider=?',u.id,String(provider)).changes,'Link not found.',404)
      run('DELETE FROM social_flows WHERE sid IN (SELECT id FROM sessions WHERE uid=?)',u.id)
      local.alert(u.id,`Security: ${provider} disconnected`)
      return {}
    }
    if(action==='start'){
      check(adapter,'Provider unavailable.',404)
      limit('social-start:'+ip,15,600000)
      if(b.link===true)member(ctx)
      else check(!ctx.s?.uid,'Sign out first.',403)
      const flow={state:token(),nonce:token(),verifier:token()}
      const browser=token()
      if(binding)run('DELETE FROM social_flows WHERE binding=?',binding)
      run('INSERT INTO social_flows VALUES(?,?,?,?,?,?,NULL,?)',digest(browser),provider,flow.state,
        flow.nonce,flow.verifier,b.link===true?ctx.s.id:null,Date.now()+ttl)
      setCookie(`${cookieName}=${browser}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600${secure?'; Secure':''}`)
      return {url:adapter.authorize(flow)}
    }
    check(binding,expired,403)
    if(action==='callback'){
      check(adapter&&typeof b.state==='string'&&typeof b.code==='string'&&b.code.length>0&&b.code.length<=8192,expired,403)
      const flow=get('DELETE FROM social_flows WHERE binding=? AND provider=? AND state=? RETURNING *',binding,provider,b.state)
      check(flow&&flow.sid===(ctx.s?.uid?ctx.s.id:null),expired,403)
      let subject
      try{subject=digest(await adapter.exchange(b.code,flow))}
      catch{check(false,'Could not verify the provider response.',403)}
      check(flow.expires>Date.now(),expired,403)
      if(flow.sid){
        const u=member(ctx)
        attach(u.id,{provider,subject})
        local.alert(u.id,`Security: ${provider} connected`)
        return {linked:true}
      }
      run('INSERT INTO social_flows(binding,provider,subject,expires) VALUES(?,?,?,?)',binding,provider,subject,flow.expires)
      return {}
    }
    check(!ctx.s?.uid,'Sign out first.',403)
    const row=get('SELECT * FROM social_flows WHERE binding=? AND subject IS NOT NULL',binding)
    check(row&&adapters.has(row.provider),expired,403)
    const match=lookup(row)
    const consume=()=>check(run('DELETE FROM social_flows WHERE binding=? AND expires>?',binding,Date.now()).changes,expired,403)
    if(action==='continue'){
      if(!match)return {signup:row.provider}
      const u=user(match.uid)
      check(u&&!admin(u)&&!u.blocked&&u.ban<=Date.now(),'Wait for approval or sign in with your email to resume activation.',403)
      consume()
      return ctx.auth('options',{mode:'login',handle:u.email})
    }
    check(action==='signup'&&provider===row.provider&&!match,conflict,409)
    consume()
    await ctx.auth('email',{email:b.email,response:b.response})
    run('INSERT INTO social_signup VALUES(?,?,?)',ctx.rotated(),row.provider,row.subject)
    return {}
  }
  return {available,linked,handle,createInactive}
}
