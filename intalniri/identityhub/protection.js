import {createHmac,timingSafeEqual,randomBytes,scrypt} from 'node:crypto'
import {promisify} from 'node:util'
import {generateRegistrationOptions,generateAuthenticationOptions,verifyRegistrationResponse,verifyAuthenticationResponse} from '@simplewebauthn/server'

function check(value,message,status=403){
  if(!value)throw Object.assign(new Error(message),{status})
}
export function identityKeys(secret,document){
  const normalize=x=>String(x??'').normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}]/gu,'')
  const {first_name,last_name,number,issuing_country,type,dob}=document
  const digest=(label,parts)=>createHmac('sha256',secret).update(JSON.stringify([label,...parts.map(normalize)])).digest('hex')
  check([first_name,last_name,number,issuing_country,type,dob?.year,dob?.month,dob?.day].every(x=>normalize(x)),'Verified identity fields unavailable. Contact support.')
  return {document:digest('document',[issuing_country,type,number]),person:digest('person',[first_name,last_name,dob.year,dob.month,dob.day])}
}

export function protection(db,config,mail){
  const run=(sql,...args)=>db.prepare(sql).run(...args)
  const get=(sql,...args)=>db.prepare(sql).get(...args)
  const all=(sql,...args)=>db.prepare(sql).all(...args)
  const rpID=new URL(config.origin).hostname
  const env=config.env||process.env
  const adminEmail=config.demo?null:env.ADMIN_EMAIL
  const brand=config.brand||'PlusOne'
  const passwordHash=promisify(scrypt)
  db.exec(`
    CREATE TABLE IF NOT EXISTS passkeys(uid TEXT NOT NULL,credential TEXT PRIMARY KEY,key BLOB,counter INTEGER);
    CREATE TABLE IF NOT EXISTS challenges(sid TEXT PRIMARY KEY,challenge TEXT,mode TEXT,expires INTEGER,uid TEXT,handle TEXT);
    CREATE TABLE IF NOT EXISTS operator(uid TEXT PRIMARY KEY,salt BLOB,verifier BLOB);
    CREATE TABLE IF NOT EXISTS pending_links(sid TEXT PRIMARY KEY,issuer TEXT,subject TEXT);
    CREATE TABLE IF NOT EXISTS inactive(uid TEXT PRIMARY KEY,handle TEXT UNIQUE,identity TEXT,expires INTEGER);
    CREATE TRIGGER IF NOT EXISTS clear_link AFTER DELETE ON sessions BEGIN DELETE FROM pending_links WHERE sid=old.id; END;
    CREATE TABLE IF NOT EXISTS devices(sid TEXT PRIMARY KEY,uid TEXT,ref TEXT UNIQUE,created INTEGER,device TEXT,mfa INTEGER DEFAULT 0);
    CREATE TRIGGER IF NOT EXISTS session_cleanup AFTER DELETE ON sessions BEGIN
      DELETE FROM challenges WHERE sid=old.id;
      DELETE FROM devices WHERE sid=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS watch_activity AFTER INSERT ON activity
      WHEN new.action='challenge_required' BEGIN
      INSERT INTO alerts(uid,kind,at) VALUES(new.uid,'Human check required',new.at);
    END;
  `)
  if(get("SELECT pk FROM pragma_table_info('passkeys') WHERE name='uid'").pk){
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE passkeys RENAME TO single_keys;
      CREATE TABLE passkeys(uid TEXT NOT NULL,credential TEXT PRIMARY KEY,key BLOB,counter INTEGER);
      INSERT INTO passkeys SELECT uid,credential,key,counter FROM single_keys;
      DROP TABLE single_keys;
      COMMIT;`)
  }
  db.exec('CREATE INDEX IF NOT EXISTS keys_by_user ON passkeys(uid)')
  function alert(uid,kind){
    run('INSERT INTO alerts(uid,kind,at) VALUES(?,?,?)',uid,kind,Date.now())
  }
  function signedIn(sid,uid,agent,network){
    const device=(/Android|iPhone|iPad|Windows|Macintosh|Linux/i.exec(agent||'')||['Browser'])[0]
    const seen=get("SELECT 1 FROM activity WHERE uid=? AND action='login' AND network=?",uid,network)
    run('INSERT INTO devices(sid,uid,ref,created,device) VALUES(?,?,?,?,?)',sid,uid,db.prepare('SELECT lower(hex(randomblob(16))) id').get().id,Date.now(),device)
    run("INSERT INTO activity(uid,network,action,at) VALUES(?,?,'login',?)",uid,network,Date.now())
    alert(uid,seen?'New sign-in':'Sign-in from a new network')
  }
  function ready(){return !!get('SELECT 1 FROM operator')}
  async function options(sid,mode,handle,uid){
    check(['join','setup','login','verify','add','recover'].includes(mode)&&typeof handle==='string','Unknown sign-in request.')
    const enroll=['join','setup','add','recover'].includes(mode)
    if(mode==='join'||mode==='setup'){
      check(!get('SELECT 1 FROM users WHERE email=?',handle)&&!get('SELECT 1 FROM pending WHERE handle=?',handle)&&!get('SELECT 1 FROM inactive WHERE handle=?',handle),'Account already created. Sign in with your passkey to continue or wait for review.')
      uid=randomBytes(32).toString('hex')
    }else if(mode==='login')uid=get('SELECT id FROM users WHERE email=?',handle)?.id
    const inactive=mode==='login'&&!uid&&get('SELECT * FROM inactive WHERE handle=? AND expires>?',handle,Date.now())
    if(inactive){mode='resume';uid=inactive.uid}
    const keys=inactive?[{id:JSON.parse(inactive.identity).credential}]:uid?all('SELECT credential id FROM passkeys WHERE uid=?',uid):[]
    check(enroll||keys.length,'Sign-in unavailable. Check your account or wait for approval.')
    const options=!enroll?await generateAuthenticationOptions({rpID,userVerification:'required',allowCredentials:keys}):
      await generateRegistrationOptions({rpID,rpName:brand,userName:handle,userID:Buffer.from(uid,'hex'),excludeCredentials:keys,attestationType:'none',authenticatorSelection:{residentKey:'preferred',userVerification:'required'}})
    check(get('SELECT 1 FROM sessions WHERE id=? AND expires>?',sid,Date.now()),'Sign in again.')
    run('INSERT OR REPLACE INTO challenges VALUES(?,?,?,?,?,?)',sid,options.challenge,mode,Date.now()+180000,uid,handle)
    return {enroll,options}
  }
  async function finish(s,b){
    const challenge=get('DELETE FROM challenges WHERE sid=? RETURNING *',s.id)
    check(challenge&&challenge.expires>Date.now(),'Request a fresh passkey challenge.')
    const {mode,uid,handle}=challenge
    const inactive=mode==='resume'&&get('SELECT * FROM inactive WHERE uid=? AND expires>?',uid,Date.now())
    const key=inactive?JSON.parse(inactive.identity):['login','verify'].includes(mode)&&
      get('SELECT * FROM passkeys WHERE uid=? AND credential=?',uid,String(b.response?.id))
    if(mode==='resume'){
      check(inactive,'Activation expired.')
      key.key=Buffer.from(key.key,'base64')
    }
    const op=mode==='setup'||!!get('SELECT 1 FROM operator WHERE uid=?',uid)
    check((['verify','add'].includes(mode)?s.uid===uid:!s.uid)&&!!key===['login','verify','resume'].includes(mode),'Invalid sign-in.')
    let salt,verifier
    if(op&&mode!=='add'){
      check(typeof b.password==='string'&&b.password.length>=12&&b.password.length<=128,'Enter your administrator password (12–128 characters).')
      const credentials=get('SELECT * FROM operator WHERE uid=?',uid)
      if(mode==='setup'){
        const entered=Buffer.from(String(b.bootstrap||''))
        check(!ready()&&config.bootstrap?.length>=32&&entered.length===Buffer.byteLength(config.bootstrap)&&timingSafeEqual(entered,Buffer.from(config.bootstrap)),'Invalid setup code.')
      }
      salt=credentials?.salt||randomBytes(16)
      verifier=await passwordHash(b.password,salt,64,{N:32768,r:8,p:1,maxmem:67108864})
      if(credentials&&!timingSafeEqual(verifier,credentials.verifier)){
        alert(uid,'Admin authentication failed')
        check(false,'Authentication failed.')
      }
    }
    const params={response:b.response,expectedOrigin:config.origin,expectedRPID:rpID,expectedChallenge:challenge.challenge,requireUserVerification:true}
    let result
    try{
      result=key?await verifyAuthenticationResponse({...params,credential:{id:key.credential,publicKey:new Uint8Array(key.key),counter:key.counter}}):
        await verifyRegistrationResponse(params)
      check(result.verified,'Passkey not verified.')
    }catch{
      alert(uid,'Passkey verification failed')
      check(false,'Passkey verification failed.')
    }
    check(get('SELECT 1 FROM sessions WHERE id=? AND expires>?',s.id,Date.now()),'Sign in again.',401)
    if(key){
      if(mode==='resume'){
        const identity=JSON.parse(inactive.identity)
        identity.counter=result.authenticationInfo.newCounter
        check(run('UPDATE inactive SET identity=? WHERE uid=? AND identity=? AND expires>?',JSON.stringify(identity),uid,inactive.identity,Date.now()).changes,'Activation expired.')
        return {mode,uid,handle}
      }
      const u=get('SELECT * FROM users WHERE id=?',uid)
      check(u&&!u.blocked&&u.ban<=Date.now(),'Account restricted.')
      check(run('UPDATE passkeys SET counter=? WHERE uid=? AND credential=? AND counter=?',result.authenticationInfo.newCounter,uid,key.credential,key.counter).changes,'Request a new challenge.')
      return {mode,uid,op,credential:key.credential}
    }else{
      const c=result.registrationInfo.credential
      if(mode==='add'||mode==='recover')return {mode,uid,op,newKey:c}
      if(mode==='join'){
        const link=get('SELECT issuer,subject FROM pending_links WHERE sid=?',s.id)
        const identity={uid,handle,link,credential:c.id,key:Buffer.from(c.publicKey).toString('base64'),counter:c.counter}
        const create=()=>check(!get('SELECT 1 FROM users WHERE email=?',handle)&&!get('SELECT 1 FROM pending WHERE handle=?',handle)&&
          run('INSERT OR IGNORE INTO inactive VALUES(?,?,?,?)',uid,handle,JSON.stringify(identity),Date.now()+72*3600000).changes,'Account already created.')
        if(config.social)config.social.createInactive(s.id,uid,create)
        else create()
        return {mode,uid,handle}
      }
      check(!ready(),'Operator already enrolled.')
      db.exec('BEGIN IMMEDIATE')
      try{
        run("INSERT INTO users(id,email,verification,name,age) VALUES(?,?,'local-operator','Administrator',0)",uid,handle)
        run('INSERT INTO operator VALUES(?,?,?)',uid,salt,verifier)
        config.publish?.('operator',uid)
        run('INSERT INTO passkeys VALUES(?,?,?,?)',uid,c.id,c.publicKey,c.counter)
        db.exec('COMMIT')
      }catch(error){db.exec('ROLLBACK');throw error}
      alert(uid,'Administrator passkey enrolled')
    }
    return {mode,uid,op}
  }
  function sessions(u,s,b){
    if(b.ref){
      check(typeof b.ref==='string'&&run('DELETE FROM sessions WHERE uid=? AND id<>? AND id IN (SELECT sid FROM devices WHERE ref=?)',u.id,s.id,b.ref).changes,'Session unavailable.')
      alert(u.id,'Device signed out remotely')
    }
    return {devices:all(`SELECT d.ref,d.created,d.device,s.expires,s.id=? current FROM devices d JOIN sessions s ON d.sid=s.id
      WHERE s.uid=? AND s.expires>? ORDER BY d.created DESC`,s.id,u.id,Date.now()),
      alerts:all('SELECT kind,at FROM alerts WHERE uid=? ORDER BY id DESC LIMIT 20',u.id)}
  }
  let sending=false
  async function deliver(){
    if(!mail||sending)return
    sending=true
    try{
      const now=Date.now()
      const pending=all(`SELECT a.*,u.email FROM alerts a LEFT JOIN users u ON u.id=a.uid
        WHERE sent=0 AND retry<=? AND at>? ORDER BY id LIMIT 20`,now,now-86400000)
      for(const a of pending){
        const member=/^New sign-in|^Sign-in|^Device signed|^Human check|^Administrator passkey|^Security:/.test(a.kind)
        const to=member?(a.email==='operator'?adminEmail:a.email):adminEmail
        if(!to)continue
        try{
          await mail.sendMail({to,from:env.MAIL_FROM,subject:`${brand} security notification`,
            text:`${a.kind} at ${new Date(a.at).toISOString()} UTC.\n${member?'If unexpected, open the site directly, revoke unfamiliar sessions and secure your email account.':`Review alert ${a.id} in the admin console.`}`})
          run('UPDATE alerts SET sent=1 WHERE id=?',a.id)
        }catch{run('UPDATE alerts SET retry=? WHERE id=?',Date.now()+300000,a.id)}
      }
    }finally{sending=false}
  }
  if(mail)setInterval(deliver,15000).unref()
  return {ready,options,finish,sessions,alert,signedIn,deliver}
}
