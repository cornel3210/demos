import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import {delivery} from './delivery.js'
import {protection} from './protection.js'
const day = 86400000

export const token = () => randomBytes(32).toString('hex')
export function requireThat(ok, message = 'Invalid request', status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status })
}

export function security(db, config,transport) {
  const { origin, secret, demo } = config
  const env = config.env || process.env
  const brand = config.brand || 'PlusOne'
  const hourly=config.hourly??{create:6,pitch:30,message:120,report:8,inquire:10,ask:30,answer:45}
  const repeated=config.repeated??['pitch','inquire','ask']
  const hash = (value) => createHmac('sha256', secret).update(value).digest('hex')
  const site = env.TURNSTILE_SITE_KEY
  const ready=!demo && (origin.startsWith('https://')||new URL(origin).hostname==='localhost')
  if(!demo&& (!!site!==!!env.TURNSTILE_SECRET || [site,env.TURNSTILE_SECRET].some(k=>/^[123]x0+/.test(k))))throw Error('Configure both production Turnstile keys or neither.')
  const provider=!ready?{name:'off'}:transport?(transport.name==='supabase'?transport:{name:'smtp',mail:transport}):delivery(env)
  const mail=provider.mail
  const supabase=provider.name==='supabase'
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, uid TEXT, email TEXT, code TEXT,
      attempts INTEGER DEFAULT 0, identity TEXT, network TEXT, checked INTEGER, expires INTEGER);
    CREATE TABLE IF NOT EXISTS activity(uid TEXT, network TEXT, action TEXT, at INTEGER, fingerprint TEXT);
    CREATE INDEX IF NOT EXISTS activity_user ON activity(uid,at);
    CREATE INDEX IF NOT EXISTS activity_ip ON activity(network,at);
    CREATE INDEX IF NOT EXISTS activity_time ON activity(at);
    CREATE TABLE IF NOT EXISTS limits(k TEXT PRIMARY KEY,n INTEGER,until INTEGER);
    CREATE TABLE IF NOT EXISTS activation_sessions(sid TEXT PRIMARY KEY,uid TEXT);
    CREATE TRIGGER IF NOT EXISTS clear_activation AFTER DELETE ON sessions BEGIN
      DELETE FROM activation_sessions WHERE sid=old.id;
    END;
  `)
  const local=protection(db,config,mail)
  function clean() {
    db.prepare('DELETE FROM inactive WHERE expires<=?').run(Date.now())
    if(config.social)db.prepare('DELETE FROM social_flows WHERE expires<=?').run(Date.now())
    db.prepare('DELETE FROM pending WHERE submitted<?').run(Date.now()-3*day)
    db.prepare('DELETE FROM alerts WHERE at<?').run(Date.now()-30*day)
    db.prepare('DELETE FROM activity WHERE at<?').run(Date.now() - 7 * day)
    for (const [table, col] of [
      ['limits', 'until'],
      ['sessions', 'expires'],
    ])
      db.prepare(`DELETE FROM ${table} WHERE ${col}<?`).run(Date.now())
  }
  clean()
  setInterval(clean, 600000).unref()
  function limit(key, max, ms = 60000) {
    const now = Date.now()
    const row = db
      .prepare(
        `INSERT INTO limits VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET
      n=CASE WHEN until<=? THEN 1 ELSE n+1 END,until=CASE WHEN until<=? THEN excluded.until ELSE until END RETURNING n`,
      )
      .get(hash(key), now + ms, now, now)
    requireThat(row.n <= max, 'Too many requests. Try again later.', 429)
  }
  function context(req, res) {
    const ip = config.siteId ? req.socket.remoteAddress : env.TRUST_PROXY === '1' ? req.headers['x-real-ip'] : req.socket.remoteAddress
    requireThat(typeof ip === 'string' && ip.length < 60, 'Invalid proxy configuration', 403)
    const net = hash(ip)
    const cookie = (origin.startsWith('https:') ? '__Host-' : '') + (config.siteId ? `idh-${config.siteId}` : 'plusone')
    const id = hash(
      req.headers.cookie
        ?.split(/;\s*/)
        .find((x) => x.startsWith(cookie + '='))
        ?.slice(cookie.length + 1) || '',
    )
    const s = db.prepare('SELECT * FROM sessions WHERE id=? AND expires>?').get(id, Date.now())
    limit('api' + (s?.uid || net), 240)
    const log = (action, fp = null) =>
      db.prepare('INSERT INTO activity VALUES(?,?,?,?,?)').run(s?.uid || null, net, action, Date.now(), fp)
    let rotated
    function rotate(uid = null, email = null, code = null,op=false) {
      const raw = token()
      db.prepare('DELETE FROM sessions WHERE id=?').run(id)
      if (uid || email)
        db.prepare(
          'INSERT INTO sessions(id,uid,email,code,network,checked,expires) VALUES(?,?,?,?,?,?,?)',
        ).run(
          hash(raw),
          uid,
          email,
          code,
          net,
          Date.now(),
          Date.now() + (uid ? 7 * day : code ? 600000 : 1800000),
        )
      res.setHeader(
        'Set-Cookie',
        `${cookie}=${raw}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${uid ? 604800 : email ? 1800 : 0}${cookie.startsWith('__') ? '; Secure' : ''}`,
      )
      if(uid){
        local.signedIn(hash(raw),uid,req.headers['user-agent'],net)
        config.factors?.recognize(hash(raw),uid,req.headers.cookie)
        if(op)db.prepare('UPDATE devices SET mfa=? WHERE sid=?').run(Date.now(),hash(raw))
      }
      rotated=hash(raw)
      return rotated
    }
    async function challenge(response, action) {
      if(!site)return
      requireThat(
        typeof response === 'string' && response.length > 5 && response.length <= 2048,
        'Complete the human check.',
        403,
      )
      const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response, remoteip: ip }),
        signal: AbortSignal.timeout(8000),
      })
      const v = await r.json()
      requireThat(
        r.ok && v.success === true && v.hostname === new URL(origin).hostname && v.action === action,
        'Human check failed. Please retry.',
        403,
      )
    }
    function guard(action, b) {
      requireThat(s?.uid, 'Sign in to continue.', 401)
      const read = action === 'state'
      if (!read) limit('user' + s.uid, 60)
      const fp = repeated.includes(action)
        ? hash(
            String(b.pitch ?? b.text)
              .toLowerCase()
              .replace(/\s+/g, ''),
          )
        : null
      const stats = db
        .prepare(
          `SELECT count(*) n, count(CASE WHEN fingerprint=? THEN 1 END) repeats
        FROM activity WHERE uid=? AND at>? AND at>=?`,
        )
        .get(fp, s.uid, Date.now() - 60000, s.checked)
      if (
        !demo &&
        (s.network !== net ||
          Date.now() - s.checked > 12 * 3600000 ||
          stats.n >= 20 ||
          stats.repeats >= 2 ||
          !s.checked ||
          (db.prepare('SELECT 1 FROM operator WHERE uid=?').get(s.uid)&&
           (!db.prepare('SELECT mfa FROM devices WHERE sid=?').get(s.id)?.mfa||
            (['terminate','block','release','startTest','viewAs','review','decision','addField','testProfile','revoke'].includes(action)&&Date.now()-s.checked>600000))))
      ) {
        if (s.checked) {
          log('challenge_required')
          db.prepare('UPDATE sessions SET checked=0 WHERE id=?').run(id)
        }
        requireThat(false, 'Please verify you’re still here.', 428)
      }
      if (read) return
      log(action, fp)
      if (Object.hasOwn(hourly,action))limit(action+s.uid,hourly[action],3600000)
    }
    function complete(result){
      if(result.mode==='verify'){
        requireThat(db.prepare('UPDATE sessions SET network=?,checked=? WHERE id=? AND uid=?').run(net,Date.now(),id,result.uid).changes,'Sign in again.',401)
        if(result.op)db.prepare('UPDATE devices SET mfa=? WHERE sid=?').run(Date.now(),id)
        config.factors?.unlock(id,result.uid)
        log('challenge_passed')
      }else rotate(result.uid,null,null,result.op)
      return {}
    }
    async function auth(action, b) {
      if (action === 'logout') {
        rotate()
        return {}
      }
      requireThat(ready, 'Sign-in requires configured verification services.', 503)
      if(action==='factor')return config.factors.confirm(s,net,b,complete)
      if(action==='recovery')return config.factors.recover(s,net,b,rotate)
      limit('auth' + net, 15, 600000)
      if(action==='finish'){
        requireThat(s,'Start again.',401)
        const result=await local.finish(s,b)
        if(result.mode==='join'||result.mode==='resume'){
          const {uid,handle}=result
          requireThat(mail||supabase,'Activation email is unavailable.',503)
          limit('activation'+handle,4,3600000)
          const code=String(randomInt(10000000,100000000))
          const sid=rotate(null,handle,supabase?'supabase-activate':hash('activate:'+uid+':'+code))
          db.prepare('INSERT INTO activation_sessions VALUES(?,?)').run(sid,uid)
          log('activation_requested')
          try{
            if(supabase)await provider.send(handle,false,()=>!!db.prepare('SELECT 1 FROM sessions WHERE id=? AND expires>?').get(sid,Date.now()))
            else await mail.sendMail({from:env.MAIL_FROM,to:handle,subject:`Complete your ${brand} selfie review`,
              text:`Your account was created but is not active. Enter this code in ${brand}: ${code}\nIt expires in ten minutes. Submit a private selfie with the handwritten challenge and a photo ID for operator approval. Never reply with photos. If you closed the page, sign in at ${origin} with your passkey for a new code.`})
          }catch{
            db.prepare('DELETE FROM sessions WHERE id=?').run(sid)
            requireThat(false,'Account inactive. Email delivery failed. Wait a minute, then sign in with your passkey to retry.',503)
          }
          return {activationRequired:true}
        }
        if(config.factors&&result.mode!=='setup')return config.factors.afterPasskey(s,net,result,b,complete)
        return complete(result)
      }
      if(action==='options'&&b.mode==='verify'){
        requireThat(s?.uid,'Sign in again.',401)
        return local.options(s.id,'verify','',s.uid)
      }
      requireThat(!s?.uid,'Sign out first.')
      if(action==='options'&&!['join','linkedLogin','activate'].includes(b.mode)){
        requireThat(['setup','login'].includes(b.mode))
        if(b.mode==='setup')requireThat(!local.ready()&&config.bootstrap,'Setup closed.',403)
        const handle=b.mode==='setup'?'operator':String(b.handle).trim().toLowerCase()
        requireThat(handle.length<=254&&handle.length>0)
        if(supabase&&b.mode==='login'&&handle!=='operator'){
          const linked=db.prepare('SELECT 1 FROM auth_links l JOIN users u ON l.uid=u.id WHERE u.email=? AND l.issuer=?').get(handle,provider.issuer)
          if(linked){
            limit('mail'+handle,4,3600000)
            await provider.send(handle,false)
            rotate(null,handle,'supabase-login')
            return {emailRequired:true}
          }
        }
        return local.options(rotate(null,handle),b.mode,handle)
      }
      requireThat(local.ready(),'An operator must enroll first.',503)
      requireThat(mail||supabase,'Registration is closed until email verification is configured.',503)
      if (action === 'email') {
        const email = String(b.email).trim().toLowerCase()
        requireThat(
          email.length <= 254 && /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email),
          'Enter a valid email.',
        )
        await challenge(b.response, 'register')
        limit('mail' + email, 4, 3600000)
        if(supabase){
          await provider.send(email,true)
          rotate(null,email,'supabase-join')
          log('code_sent')
          return {}
        }
        const code = String(randomInt(10000000, 100000000))
        try{await mail.sendMail({
          from: env.MAIL_FROM,
          to: email,
          subject: `Verify your ${brand} email`,
          text: `Your code is ${code}. It expires in ten minutes. Never share this code.`,
        })}catch{requireThat(false,'Verification email could not be delivered. Try again later.',503)}
        rotate(null, email, hash(code))
        log('code_sent')
        return {}
      }
      requireThat(action==='options'&&['join','linkedLogin','activate'].includes(b.mode))
      requireThat(s?.email&&s.network===net,'Request a code first.',403)
      requireThat(s.code && db.prepare('UPDATE sessions SET attempts=attempts+1 WHERE id=? AND expires>? AND attempts<5').run(id,Date.now()).changes, 'Request a new code.', 403)
      const linked=b.mode==='linkedLogin'
      const activate=b.mode==='activate'
      const account=db.prepare('SELECT i.* FROM activation_sessions a JOIN inactive i ON i.uid=a.uid WHERE a.sid=? AND i.handle=? AND i.expires>?').get(id,s.email,Date.now())
      requireThat(activate===!!account,'Request a new code.',403)
      let subject
      if(supabase){
        requireThat(s.code===(activate?'supabase-activate':linked?'supabase-login':'supabase-join'),'Request a fresh email code.',403)
        subject=await provider.verify(s.email,b.code)
        requireThat(db.prepare('SELECT 1 FROM sessions WHERE id=? AND expires>?').get(s.id,Date.now()),'Code expired.',403)
      }
      const expected=hash(activate?`activate:${account.uid}:${b.code}`:String(b.code))
      if(supabase?!subject:linked||s.code.length!==64||!timingSafeEqual(Buffer.from(expected),Buffer.from(s.code))){
        if(s.attempts===4)local.alert(null,'Email code attempts exhausted')
        requireThat(false,'Incorrect code.',403)
      }
      const handle=s.email
      if(activate){
        const identity=JSON.parse(account.identity)
        if(supabase)requireThat(identity.link?.issuer===provider.issuer&&identity.link.subject===subject,'Account verification failed.',403)
        identity.code=randomBytes(3).toString('hex').toUpperCase()
        const sid=rotate(null,handle)
        db.prepare('UPDATE sessions SET identity=? WHERE id=?').run(JSON.stringify(identity),sid)
        return {code:identity.code}
      }
      if(linked){
        requireThat(db.prepare('SELECT 1 FROM auth_links l JOIN users u ON l.uid=u.id WHERE u.email=? AND l.issuer=? AND l.subject=?').get(handle,provider.issuer,subject),'Account verification failed.',403)
        return local.options(rotate(null,handle),'login',handle)
      }
      limit('identity'+net,5,3600000)
      const social=config.social&&db.prepare('SELECT * FROM social_signup WHERE sid=?').get(id)
      const sid=rotate(null,handle)
      if(social)db.prepare('INSERT INTO social_signup VALUES(?,?,?)').run(sid,social.provider,social.subject)
      if(subject)db.prepare('INSERT INTO pending_links VALUES(?,?,?)').run(sid,provider.issuer,subject)
      return local.options(sid,'join',handle)
    }
    return { s, guard, rotate, rotated:()=>rotated, auth, log }
  }
  return {context,site:ready?site:null,local,ready,mailEnabled:!!mail||supabase,provider:provider.name,delivery:provider,limit}
}
