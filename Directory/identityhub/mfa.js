import {createHmac,randomBytes,randomInt,timingSafeEqual} from 'node:crypto'
import {TOTP,Secret} from 'otpauth'
import QRCode from 'qrcode'
import {requireThat as check,token} from './security.js'

const minute=60000
const day=1440*minute
const invalid='Invalid or expired code. Try again or restart verification.'
const label=value=>{
  check(typeof value==='string'&&value.trim()&&value.length<=48,'Enter a name up to 48 characters.')
  return value.trim()
}

export function factors(store,config,local,delivery,limit){
  const {db,get,all,run,crypt,user,admin,transaction}=store
  const env=config.env||process.env
  const policy=env.MFA_POLICY||'optional'
  const days=Number(env.TRUSTED_DEVICE_DAYS??30)
  check(['optional','required','email'].includes(policy),'Invalid MFA_POLICY.')
  check(Number.isInteger(days)&&days>=0&&days<=90,'Invalid TRUSTED_DEVICE_DAYS.')
  const secure=config.origin.startsWith('https:')
  const cookieName=(secure?'__Host-':'')+'trusted-'+config.siteId
  const hash=(purpose,value)=>createHmac('sha256',config.secret).update(`${purpose}:${value}`).digest('hex')
  db.exec(`
    CREATE TABLE IF NOT EXISTS factors(uid TEXT PRIMARY KEY,secret TEXT,lastStep INTEGER DEFAULT -1,email INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS key_names(credential TEXT PRIMARY KEY,ref TEXT UNIQUE,label TEXT);
    CREATE TRIGGER IF NOT EXISTS assign_key AFTER INSERT ON passkeys BEGIN
      INSERT INTO key_names VALUES(new.credential,lower(hex(randomblob(16))),'Primary passkey');
    END;
    CREATE TRIGGER IF NOT EXISTS forget_key AFTER DELETE ON passkeys BEGIN
      DELETE FROM key_names WHERE credential=old.credential;
    END;
    INSERT OR IGNORE INTO key_names SELECT credential,lower(hex(randomblob(16))),'Primary passkey' FROM passkeys;
    CREATE TABLE IF NOT EXISTS backups(uid TEXT,digest TEXT,PRIMARY KEY(uid,digest));
    CREATE TABLE IF NOT EXISTS factor_steps(sid TEXT PRIMARY KEY,uid TEXT,kind TEXT,network TEXT,
      expires INTEGER,tries INTEGER DEFAULT 0,proof TEXT,extra TEXT);
    CREATE TABLE IF NOT EXISTS unlocked(sid TEXT PRIMARY KEY,uid TEXT,expires INTEGER);
    CREATE TABLE IF NOT EXISTS trusted(uid TEXT,ref TEXT PRIMARY KEY,digest TEXT UNIQUE,label TEXT,expires INTEGER);
    CREATE TABLE IF NOT EXISTS browser_sessions(sid TEXT PRIMARY KEY,ref TEXT);
    CREATE TABLE IF NOT EXISTS mfa_policy(id INTEGER PRIMARY KEY,policy TEXT);
    CREATE TRIGGER IF NOT EXISTS clear_steps AFTER DELETE ON sessions BEGIN
      DELETE FROM factor_steps WHERE sid=old.id;
      DELETE FROM unlocked WHERE sid=old.id;
      DELETE FROM browser_sessions WHERE sid=old.id;
    END;
  `)
  transaction(()=>{
    const previous=get('SELECT policy FROM mfa_policy WHERE id=1')?.policy
    if(previous!==policy){
      run('DELETE FROM sessions')
      run('INSERT OR REPLACE INTO mfa_policy VALUES(1,?)',policy)
    }
    run('DELETE FROM trusted WHERE expires>? OR expires<=?',Date.now()+days*day,Date.now())
  })
  const settings=uid=>get('SELECT * FROM factors WHERE uid=?',uid)||{}
  const keys=uid=>all('SELECT ref,label FROM passkeys JOIN key_names USING(credential) WHERE uid=? ORDER BY passkeys.rowid',uid)
  const linked=uid=>delivery.name==='supabase'&&get('SELECT subject FROM auth_links WHERE uid=? AND issuer=?',uid,delivery.issuer)?.subject
  const mandatory=(u,f)=>!admin(u)&&(policy==='email'||(policy==='required'&&!f.secret)||!!linked(u.id))
  const active=uid=>{
    const u=user(uid)
    check(u&&!u.blocked&&u.ban<=Date.now(),'Account unavailable.',403)
    return u
  }
  function audit(uid,kind){
    local.alert(uid,'Security: '+kind)
  }
  function revoke(uid,keep=''){
    run('DELETE FROM sessions WHERE uid=? AND id<>?',uid,keep)
    run('DELETE FROM factor_steps WHERE uid=?',uid)
    run('DELETE FROM challenges WHERE uid=?',uid)
    run('DELETE FROM trusted WHERE uid=?',uid)
    run('DELETE FROM browser_sessions WHERE sid=?',keep)
  }
  function unlock(sid,uid){
    run('INSERT OR REPLACE INTO unlocked VALUES(?,?,?)',sid,uid,Date.now()+5*minute)
  }
  function authorized(s){
    check(get('SELECT 1 FROM unlocked WHERE sid=? AND uid=? AND expires>?',s.id,s.uid,Date.now()),'Verify your passkey to manage security.',428)
  }
  function browser(cookie,uid){
    if(!days)return
    const raw=cookie?.split(/;\s*/).find(x=>x.startsWith(cookieName+'='))?.slice(cookieName.length+1)
    if(raw)return get('SELECT ref FROM trusted WHERE uid=? AND digest=? AND expires>?',uid,hash('device',raw),Date.now())?.ref
  }
  function recognize(sid,uid,cookie){
    const ref=browser(cookie,uid)
    if(ref)run('INSERT INTO browser_sessions VALUES(?,?)',sid,ref)
    else if(days&&get('SELECT 1 FROM trusted WHERE uid=? AND expires>?',uid,Date.now()))audit(uid,'Sign-in from an untrusted browser')
  }
  function step(sid,uid,kind,network,proof=null,extra={}){
    check(get('SELECT 1 FROM sessions WHERE id=? AND expires>?',sid,Date.now()),'Session expired.',401)
    run(`INSERT OR REPLACE INTO factor_steps(sid,uid,kind,network,expires,proof,extra)
      VALUES(?,?,?,?,?,?,?)`,sid,uid,kind,network,Date.now()+5*minute,proof,JSON.stringify(extra))
  }
  function attempt(s,net,kind){
    check(s,invalid,403)
    const row=get(`UPDATE factor_steps SET tries=tries+1 WHERE sid=? AND network=? AND kind=?
      AND tries<5 AND expires>? RETURNING *`,s.id,net,kind,Date.now())
    check(row,invalid,403)
    limit('mfa-attempt:'+row.uid,12,10*minute)
    return {...row,extra:JSON.parse(row.extra)}
  }
  function consume(row){
    check(run('DELETE FROM factor_steps WHERE sid=? AND uid=? AND kind=? AND expires=? AND expires>?',
      row.sid,row.uid,row.kind,row.expires,Date.now()).changes,invalid,403)
  }
  async function sendCode(sid,u,kind,network,extra={}){
    const subject=linked(u.id)
    check(delivery.mail||subject,'Email delivery is unavailable. Contact the site operator.',503)
    limit('mfa-email:'+u.id,5,60*minute)
    const code=String(randomInt(10000000,100000000))
    const proof=subject?'supabase':hash(`${kind}:${sid}`,code)
    step(sid,u.id,kind,network,proof,extra)
    try{
      if(subject)await delivery.send(u.email,false)
      else{
        const purpose={login:'sign-in',verify:'security verification',email:'email MFA setup',recover:'account recovery'}[kind]
        await delivery.mail.sendMail({to:u.email,from:env.MAIL_FROM,subject:`${config.brand} ${purpose} code`,
          text:`Your ${purpose} code is ${code}. It expires in five minutes. Never share this code.`})
      }
    }catch{
      run('DELETE FROM factor_steps WHERE sid=? AND proof=?',sid,proof)
      check(false,'Email delivery failed. Restart verification.',503)
    }
  }
  async function checkEmail(row,code){
    check(typeof code==='string'&&/^\d{6,10}$/.test(code),invalid,403)
    if(row.proof==='supabase'){
      const subject=linked(row.uid)
      check(subject&&await delivery.verify(active(row.uid).email,code)===subject,invalid,403)
    }else check(row.proof&&timingSafeEqual(Buffer.from(row.proof),Buffer.from(hash(`${row.kind}:${row.sid}`,code))),invalid,403)
  }
  function authenticator(u,secret){
    return new TOTP({issuer:config.brand,label:u.email,secret:Secret.fromBase32(secret),digits:6,period:30,algorithm:'SHA1'})
  }
  function validate(u,secret,code){
    check(typeof code==='string'&&/^\d{6}$/.test(code),invalid,403)
    const timestamp=Date.now()
    const delta=authenticator(u,crypt(secret,true)).validate({token:code,timestamp,window:1})
    check(delta!==null,invalid,403)
    return Math.floor(timestamp/30000)+delta
  }
  function backup(uid,value){
    const code=String(value||'').replace(/[-\s]/g,'').toLowerCase()
    const digest=hash('backup:'+uid,code)
    check(/^[0-9a-f]{32}$/.test(code)&&get('SELECT 1 FROM backups WHERE uid=? AND digest=?',uid,digest),invalid,403)
    return digest
  }
  async function manage(u,s,b,cookie,setCookie){
    const uid=u.id,f=settings(uid)
    if(b.action==='list'){
      run('DELETE FROM trusted WHERE expires<=?',Date.now())
      const current=browser(cookie,uid)
      return {keys:keys(uid),social:config.social.linked(uid),totp:!!f.secret,email:!!f.email||mandatory(u,f),required:mandatory(u,f),
        canEmail:!!delivery.mail||!!linked(uid),policy,days,
        remaining:get('SELECT count(*) n FROM backups WHERE uid=?',uid).n,
        trusted:all('SELECT ref,label,expires FROM trusted WHERE uid=? ORDER BY expires DESC',uid).map(d=>({...d,current:d.ref===current}))}
    }
    authorized(s)
    limit('mfa-settings:'+uid,30,10*minute)
    if(b.action==='add'){
      check(keys(uid).length<10,'Remove a passkey before adding another.')
      return local.options(s.id,'add',u.email,uid)
    }
    if(b.action==='beginTotp'){
      check(!f.secret,'Authenticator is already enabled.')
      const secret=new Secret({size:20}).base32
      step(s.id,uid,'totp',s.network,crypt(secret))
      return {secret,qr:await QRCode.toDataURL(authenticator(u,secret).toString(),{width:240})}
    }
    if(b.action==='beginEmail'){
      check(!admin(u)&&!mandatory(u,f)&&!f.email,'Email MFA cannot be changed.',403)
      await sendCode(s.id,u,'email',s.network)
      return {}
    }
    if(b.action==='trust'){
      check(days&&!browser(cookie,uid)&&get('SELECT count(*) n FROM trusted WHERE uid=? AND expires>?',uid,Date.now()).n<10,'Browser already trusted or limit reached.')
      const raw=token(),ref=token()
      run('INSERT INTO trusted VALUES(?,?,?,?,?)',uid,ref,hash('device',raw),label(b.label),Date.now()+days*day)
      run('INSERT OR REPLACE INTO browser_sessions VALUES(?,?)',s.id,ref)
      setCookie(`${cookieName}=${raw}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${days*86400}${secure?'; Secure':''}`)
      audit(uid,'Browser trusted')
      return {}
    }
    if(b.action==='forget'){
      const current=browser(cookie,uid)
      check(run('DELETE FROM trusted WHERE uid=? AND ref=?',uid,String(b.ref)).changes,'Browser unavailable.')
      run('DELETE FROM sessions WHERE uid=? AND id<>? AND id IN (SELECT sid FROM browser_sessions WHERE ref=?)',uid,s.id,b.ref)
      if(current===b.ref)setCookie(`${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure?'; Secure':''}`)
      audit(uid,'Browser removed from trusted list')
      return {}
    }
    const row=['enableEmail','enableTotp'].includes(b.action)&&attempt(s,s.network,b.action==='enableEmail'?'email':'totp')
    if(b.action==='enableEmail')await checkEmail(row,b.code)
    return transaction(()=>{
      authorized(s)
      active(uid)
      if(row)consume(row)
      run('INSERT OR IGNORE INTO factors(uid) VALUES(?)',uid)
      let codes
      switch(b.action){
        case 'codes':
          codes=Array.from({length:10},()=>randomBytes(16).toString('hex').match(/.{8}/g).join('-'))
          run('DELETE FROM backups WHERE uid=?',uid)
          for(const code of codes)run('INSERT INTO backups VALUES(?,?)',uid,hash('backup:'+uid,code.replaceAll('-','')))
          audit(uid,'Recovery codes replaced')
          break
        case 'remove':
          check(keys(uid).length>1,'Keep at least one passkey.')
          check(run('DELETE FROM passkeys WHERE uid=? AND credential=(SELECT credential FROM key_names WHERE ref=?)',uid,String(b.ref)).changes,'Passkey unavailable.')
          audit(uid,'Passkey removed')
          break
        case 'enableTotp':
          run('UPDATE factors SET secret=?,lastStep=? WHERE uid=?',row.proof,validate(u,row.proof,b.code),uid)
          audit(uid,'Authenticator enabled')
          break
        case 'disableTotp':
          check(f.secret&&(policy!=='required'||admin(u)||f.email||linked(uid)),'Enable email MFA first.')
          run('UPDATE factors SET secret=NULL,lastStep=-1 WHERE uid=?',uid)
          audit(uid,'Authenticator disabled')
          break
        case 'enableEmail':
        case 'disableEmail':
          check(!admin(u)&&!mandatory(u,f),'Email MFA cannot be changed.',403)
          run('UPDATE factors SET email=? WHERE uid=?',Number(b.action==='enableEmail'),uid)
          audit(uid,b.action==='enableEmail'?'Email MFA enabled':'Email MFA disabled')
          break
        default:check(false,'Unknown security setting.')
      }
      revoke(uid,s.id)
      return codes?{codes}:{}
    })
  }
  async function afterPasskey(s,net,result,b,complete){
    const {uid,mode,newKey}=result
    const u=active(uid)
    if(mode==='add'||mode==='recover'){
      return transaction(()=>{
        check(!get('SELECT 1 FROM passkeys WHERE credential=?',newKey.id),'That passkey is already registered.')
        if(mode==='recover'){
          const row=get("SELECT * FROM factor_steps WHERE sid=? AND uid=? AND network=? AND kind='replace'",s.id,uid,net)
          check(row,invalid,403)
          consume(row)
          check(run('DELETE FROM backups WHERE uid=? AND digest=?',uid,row.proof).changes,invalid,403)
          run('DELETE FROM backups WHERE uid=?',uid)
          run('DELETE FROM passkeys WHERE uid=?',uid)
          run('DELETE FROM social_links WHERE uid=?',uid)
          run('UPDATE factors SET secret=NULL,lastStep=-1 WHERE uid=?',uid)
          revoke(uid)
          run('DELETE FROM sessions WHERE id=?',s.id)
          audit(uid,'Account recovered; replace recovery codes and authenticator')
        }else{
          authorized(s)
          check(s.uid===uid&&s.network===net&&keys(uid).length<10,'Verify again.',403)
          audit(uid,'Passkey added')
        }
        run('INSERT INTO passkeys VALUES(?,?,?,?)',uid,newKey.id,newKey.publicKey,newKey.counter)
        if(mode==='add')run('UPDATE key_names SET label=? WHERE credential=?',label(b.label),newKey.id)
        return mode==='recover'?{recovered:true}:{added:true}
      })
    }
    check(mode==='login'||mode==='verify','Invalid authentication mode.',403)
    const f=settings(uid)
    // Linked Supabase login already verified the mailbox before the passkey.
    const email=!!(f.email||mandatory(u,f))&&!(mode==='login'&&linked(uid))
    const totp=!!f.secret
    if(!email&&!totp)return complete(result)
    const extra={credential:result.credential,email,totp}
    if(email)await sendCode(s.id,u,mode,net,extra)
    else step(s.id,uid,mode,net,null,extra)
    return {factorRequired:true,email,totp}
  }
  async function confirm(s,net,b,complete){
    const mode=s?.uid?'verify':'login'
    const row=attempt(s,net,mode)
    const {uid,extra}=row
    if(extra.email)await checkEmail(row,b.emailCode)
    return transaction(()=>{
      consume(row)
      const u=active(uid)
      check(get('SELECT 1 FROM sessions WHERE id=? AND expires>?',s.id,Date.now())&&
        get('SELECT 1 FROM passkeys WHERE uid=? AND credential=?',uid,extra.credential),invalid,403)
      if(extra.totp){
        const f=settings(uid)
        const n=validate(u,f.secret,b.totp)
        check(run('UPDATE factors SET lastStep=? WHERE uid=? AND lastStep<?',n,uid,n).changes,'Code already used. Wait for a new code.',403)
      }
      return complete({uid,mode,op:admin(u)})
    })
  }
  async function recover(s,net,b,rotate){
    check(!s?.uid,'Sign out before recovering an account.',403)
    limit('recovery:'+net,10,15*minute)
    if(b.action==='confirm'){
      const row=attempt(s,net,'recover')
      await checkEmail(row,b.code)
      const u=active(row.uid)
      consume(row)
      step(s.id,u.id,'replace',net,row.extra.digest)
      return local.options(s.id,'recover',u.email,u.id)
    }
    check(b.action==='start','Invalid recovery action.')
    const handle=String(b.handle).trim().toLowerCase()
    check(handle.length<=254,invalid,403)
    const u=get('SELECT * FROM users WHERE email=? AND blocked=0 AND ban<=?',handle,Date.now())
    check(u,invalid,403)
    const digest=backup(u.id,b.backup)
    const sid=rotate(null,handle)
    if(admin(u)){
      // protection.finish checks the existing operator password before replacement.
      step(sid,u.id,'replace',net,digest)
      return {...await local.options(sid,'recover',handle,u.id),operator:true}
    }
    await sendCode(sid,u,'recover',net,{digest})
    return {emailRequired:true}
  }
  return {policy,manage,unlock,recognize,revoke,afterPasskey,confirm,recover,authorized}
}
