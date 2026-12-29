function operatorPassword(){
  return input('password','Operator password','','type="password" minlength="12" maxlength="128" autocomplete="current-password"')
}
const providerNames={google:'Google',facebook:'Facebook',apple:'Apple',microsoft:'Microsoft'}
function socialButtons(linked){
  const list=[...new Set([...(data.socialProviders||[]),...(linked||[])])]
  if(!list.length)return ''
  return (linked?'<h3>Connected accounts</h3>':'<h3>Or continue with a provider</h3>')+
    list.map(id=>linked?.includes(id)?button('securityUnlink','Disconnect '+providerNames[id],'secondary',id):
      button('securitySocial',(linked?'Connect ':'Continue with ')+providerNames[id],'secondary',id)).join('')+
    '<p>A passkey is still required. Already a member? Connect a provider under Manage MFA & recovery first.</p>'
}
async function resumeSocial(status){
  if(status==='failed')return modal('Sign-in not completed','The provider declined or the request expired. Start again from your account or sign-in screen.')
  if(status==='linked')return securityPanel()
  const result=await api('social',{action:'continue'})
  if(!result.signup)return localForm('login',{}, {dataset:{}},result)
  modal('Not connected yet','<p>To connect '+providerNames[result.signup]+' to an existing account, sign in with your email and passkey, then open Manage MFA & recovery.</p>'+
    button('login','Sign in to an existing account')+
    (data.mailEnabled?button('securitySignup','Create an account with '+providerNames[result.signup],'primary',result.signup):'<p>Registration is closed.</p>'))
}
function login(){
  if(!data.ready)return modal('Sign in','Use HTTPS or localhost to use passkeys.')
  if(data.setup)return modal('Set up the operator',`<p>First run only. Use the setup code from the container and choose a password of 12 or more characters. Save your operator passkey securely.</p>`+
    form('setup',input('bootstrap','Private setup code','','type="password" autocomplete="off"')+operatorPassword(),'Enroll operator passkey'))
  modal('Sign in',form('login',input('handle','Email or operator','','autocomplete="username webauthn"')+
    '<div id="opPassword"></div>','Sign in with passkey')+button('securityRecover','Recover account')+
    (data.mailEnabled?button('join','Create account'):'<p>Registration is closed until email verification is configured.</p>')+socialButtons())
  const handle=$('[name=handle]')
  handle.oninput=()=>$('#opPassword').innerHTML=handle.value.trim().toLowerCase()==='operator'?operatorPassword():''
}
function join(provider){
  modal('Create account','<p>Adults only. Verify your email and create your account with a passkey. We’ll then email you a second code to submit a private ID and selfie. You cannot participate until approved.</p>'+
    form('email',input('handle','Email address','','type="email"')+'<div id="human"></div>','Email my code'))
  mountTurnstile()
  if(provider)dialog.querySelector('form').dataset.provider=provider
}
function verifyAgain(operator,settings=false){
  modal('Verify your session',form('verify',`<p>${settings?'Confirm your identity to manage security for five minutes.':'Confirm your identity, then repeat the action.'}</p>`+(operator?operatorPassword():''),'Use passkey'))
  if(settings)dialog.querySelector('form').dataset.settings='true'
}
function reviewForm(code){
  modal('Submit for review',form('register',`<div class="box"><b>Private · operator only</b>
    <p>Write <b>${esc(code)}</b> on paper. Take a selfie holding it beside your face. Your ID and selfie are encrypted locally and removed on decision or after 72 hours.</p></div>
    <label>Private photo ID<input required type="file" name="document" accept="image/jpeg,image/png,image/webp"></label>
    <label>Private selfie with code<input required type="file" name="selfie" capture="user" accept="image/jpeg,image/png,image/webp"></label>
    <h3>Member profile</h3>${fields()}
    <label>4–6 separate member photos, portrait first<input required type="file" name="photos" multiple accept="image/jpeg,image/png,image/webp"></label>
    <small>All files combined: 11 MB maximum. Do not upload your ID or verification selfie as a member photo.</small>
    <label class="row"><input name="consent" type="checkbox" required>I am 18+ and agree to private manual review and duplicate identity checks using keyed fingerprints.</label>`,'Submit for review'))
}
async function submitReview(f,b){
  const photos=[...f.elements.photos.files]
  if(photos.length<4||photos.length>6||[...photos,b.selfie,b.document].reduce((n,x)=>n+x.size,0)>11000000)throw Error('Select 4–6 profile pictures. All files combined must be under 11 MB.')
  const read=x=>new Promise((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>resolve(reader.result.split(',')[1])
    reader.onerror=reject
    reader.readAsDataURL(x)
  })
  await api('register',{...b,consent:b.consent==='on',photos:await Promise.all(photos.map(read)),document:await read(b.document),selfie:await read(b.selfie)})
  modal('Awaiting review','Your account is not active yet. Sign in with your passkey after approval. Unreviewed requests expire in 72 hours.')
}
async function localForm(a,b,f,socialOptions){
  if(a==='decision'){
    const result=await api(a,{...b,uid:target,confirm:b.confirm==='on',distinct:b.distinct==='on',result:'approve'})
    if(result.warning){
      if(result.duplicate)f.querySelector('button').remove()
      else $('#distinct').innerHTML='<label class="row"><input type="checkbox" name="distinct" required>I reviewed this possible name and birth date collision and confirmed a different person.</label>'
      throw Error(result.warning+'. Review before continuing.')
    }
    await adminPanel()
    return
  }
  const response=b['cf-turnstile-response']
  if(a==='email'){
    if(f.dataset.provider)await api('social',{action:'signup',provider:f.dataset.provider,email:b.handle,response})
    else await api('email',{email:b.handle,response})
    return modal('Verify email',(data.provider==='supabase'?'<p>After creating your passkey, allow up to 90 seconds for the second email.</p>':'')+form('join',input('code','Email verification code','','inputmode="numeric" maxlength="10" autocomplete="one-time-code"'),'Create passkey'))
  }
  if(a==='activate'){
    const {code}=await api('options',{mode:a,code:b.code})
    return reviewForm(code)
  }
  const {enroll,options,emailRequired}=socialOptions||await api('options',{mode:a,handle:b.handle,code:b.code,response})
  if(emailRequired)return modal('Verify email',form('linkedLogin',input('code','Email verification code','','inputmode="numeric" maxlength="10" autocomplete="one-time-code"'),'Continue with passkey'))
  const credential=await SimpleWebAuthnBrowser[enroll?'startRegistration':'startAuthentication']({optionsJSON:options})
  const result=await api('finish',{response:credential,bootstrap:b.bootstrap,password:b.password})
  if(result.factorRequired){
    modal('Complete verification',form('securityFactor','<p>Enter the requested codes within five minutes.</p>'+
      (result.email?otpInput('emailCode','Code from your email'):'')+
      (result.totp?otpInput('totp','Authenticator app code'):''),
      'Verify codes'))
    if(f.dataset.settings)dialog.querySelector('form').dataset.settings='true'
    return
  }
  if(f.dataset.settings)return securityPanel()
  if(result.activationRequired)return modal('Account created',`<p>Your account is inactive. Enter the new code we emailed you to submit your selfie and ID for approval. The code expires in 10 minutes. To get another code, sign in with your passkey within 72 hours.</p>`+
    form('activate',input('code','Selfie review email code','','inputmode="numeric" maxlength="10" autocomplete="one-time-code"'),'Continue to selfie review'))
  dialog.close()
  await refresh()
  if(me?.admin)return adminPanel()
  notify(a==='verify'?'Verified. Please repeat the action.':'Signed in')
}
async function reviewIdentity(id){
  const r=await api('review',{uid:id})
  target=id
  modal('Private identity review',`<p>Check the original ID, expiry, date of birth, and likeness across both portraits. Confirm the selfie shows handwritten code <b>${esc(r.code)}</b>. Reject altered, unreadable or underage submissions.</p>`+
    ['document','selfie','portrait'].map((k,i)=>`<details><summary>${['Private ID','Private selfie','Profile portrait'][i]}</summary><img class="proof" alt="${k}" src="data:image/webp;base64,${r[k]}"></details>`).join('')+
    '<small>Enter values from the ID. Only age and keyed fingerprints are retained, not raw identity fields.</small>'+
    form('decision',input('first','Legal first name')+input('last','Legal last name')+input('dob','Date of birth','','type="date"')+
      input('country','Issuing country (two-letter code)','','pattern="[A-Za-z]{2}"')+
      '<label>Document type<select name="type"><option>Passport</option><option>National ID</option><option>Driving licence</option></select></label>'+
      input('number','Document number','','autocomplete="off"')+
      '<label class="row"><input required type="checkbox" name="confirm">I verified an unexpired adult ID, matching portraits and the handwritten code.</label><div id="distinct"></div>','Approve account')+
    button('rejectIdentity','Reject and delete submission','danger',id))
  dialog.querySelector('form').autocomplete='off'
}
async function devices(ref){
  const r=await api(ref?'revoke':'devices',ref?{ref}:{})
  modal('Security & sessions',(!data.demo?button('securityManage',icon('shield-check')+'Manage MFA & recovery','dark'):'')+
    '<h3>Active sessions</h3>'+r.devices.map(d=>`<div class="box"><b>${esc(d.device)}</b> · ${date(d.created)} ${time(d.created)} ET${d.current?' · This device':button('revoke','Sign out device','secondary',d.ref)}</div>`).join('')+
    '<h3>Security alerts</h3>'+r.alerts.map(x=>`<p>${esc(x.kind)} · ${date(x.at)} ${time(x.at)} ET</p>`).join(''))
}

const otpInput=(name,title)=>input(name,title,'','inputmode="numeric" maxlength="10" autocomplete="one-time-code"')
const securityApi=(action,body={})=>api('mfa',{...body,action})
async function securityPanel(){
  const r=await securityApi('list')
  modal('MFA & recovery',
    '<p>A passkey is always required. Changes to factors or recovery codes sign out other sessions and clear browser trust.</p>'+
    (me.admin?'':socialButtons(r.social))+
    '<h3>Passkeys</h3>'+r.keys.map(k=>`<div class="box"><b>${esc(k.label)}</b>${r.keys.length>1?button('securityRemove','Remove passkey','danger',k.ref):''}</div>`).join('')+
    (r.keys.length<10?button('securityAdd','Add a passkey'):'')+
    '<h3>Two-step verification</h3>'+
    (r.totp?button('securityDisableTotp','Disable authenticator app'):button('securityTotp','Set up authenticator app'))+
    (me.admin?'<p>Operator password required at sign-in.</p>':
      r.required?'<p>Email codes are required by this site or your linked account.</p>':
      r.email?button('securityDisableEmail','Disable email MFA'):
      r.canEmail?button('securityEmail','Enable email MFA'):'<p>Email MFA is unavailable until email delivery is configured.</p>')+
    (!me.admin&&r.policy==='required'?'<small>Keep at least one extra factor: email or authenticator.</small>':'')+
    `<h3>Recovery codes · ${r.remaining} left</h3><p>Store these offline. Recovery requires a code and ${me.admin?'your operator password':'access to your verified email'}.</p>`+
    button('securityCodes',r.remaining?'Replace recovery codes':'Generate recovery codes')+
    (r.days?`<h3>Trusted browsers</h3><p>Recognize this browser for ${r.days} days. This never skips verification. Once you trust a browser, sign-ins from unfamiliar browsers raise an alert.</p>`+
      r.trusted.map(d=>`<div class="box"><b>${esc(d.label)}</b>${d.current?' · This browser':''}<p>Until ${date(d.expires)}</p>${button('securityForget','Forget browser','danger',d.ref)}</div>`).join('')+
      (r.trusted.some(d=>d.current)?'':button('securityTrust','Trust this browser')):'')+
    button('devices','Back to sessions','dark'))
}
async function securityClick(a,id){
  if(a==='securitySocial'){
    const {url}=await api('social',{action:'start',provider:id,link:!!me})
    return location.assign(url)
  }
  if(a==='securitySignup')return join(id)
  if(a==='securityUnlink'){
    await api('social',{action:'unlink',provider:id})
    return securityPanel()
  }
  if(a==='securityRecover')return modal('Recover account',
    '<p>Use one saved code and your verified mailbox or operator password. A new passkey replaces all old keys. Recovery signs out all devices and clears connected accounts, your authenticator, trusted browsers and remaining codes.</p>'+
    form('securityStart',input('handle','Email or operator','','autocomplete="username"')+
      input('backup','Recovery code','','type="password" autocomplete="off" maxlength="48"'),'Start recovery'))
  if(a==='securityManage')return verifyAgain(me.admin,true)
  if(a==='securityPanel')return securityPanel()
  if(a==='securityAdd'||a==='securityTrust'){
    const adding=a==='securityAdd'
    const title=adding?'Add a passkey':'Trust this browser'
    return modal(title,form(a,input('label',adding?'Passkey name':'Browser name','','maxlength="48"'),title))
  }
  if(a==='securityTotp'){
    const {qr,secret}=await securityApi('beginTotp')
    return modal('Set up authenticator',
      `<p>Scan with Microsoft Authenticator, Google Authenticator or another TOTP app. Keep this setup key private.</p>
      <img class="auth-qr" alt="Authenticator setup QR code" src="${esc(qr)}"><code>${esc(secret)}</code>`+
      form('securityEnableTotp',otpInput('code','Six-digit app code'),'Enable authenticator'))
  }
  if(a==='securityEmail'){
    await securityApi('beginEmail')
    return modal('Verify email MFA',form('securityEnableEmail',otpInput('code','Code sent to your account email'),'Enable email MFA'))
  }
  const changes={
    securityCodes:['codes','Generate new codes','Previous codes will stop working. Save the new set before closing.'],
    securityDisableTotp:['disableTotp','Disable authenticator','Sign-in will no longer ask for an authenticator code.'],
    securityDisableEmail:['disableEmail','Disable email MFA','Sign-in will no longer ask for an email code.'],
    securityRemove:['remove','Remove passkey','Make sure you can sign in with a remaining key.'],
    securityForget:['forget','Forget browser','Other sessions linked to this browser will be signed out.']
  }
  if(changes[a]){
    const [action,title,message]=changes[a]
    modal(title,form('securityChange',`<p>${message}</p>`,title)+button('securityPanel','Cancel'))
    Object.assign(dialog.querySelector('form').dataset,{action,ref:id})
  }
}
async function securityForm(a,b,f){
  if(a==='securityFactor'){
    const signingIn=!me
    await api('factor',b)
    if(f.dataset.settings)return securityPanel()
    dialog.close()
    await refresh()
    if(me?.admin)return adminPanel()
    return notify(signingIn?'Signed in':'Verified. Please repeat the action.')
  }
  if(a==='securityStart'||a==='securityConfirm'){
    const r=await api('recovery',{...b,action:a==='securityStart'?'start':'confirm'})
    if(r.emailRequired)return modal('Verify recovery email',form('securityConfirm',otpInput('code','Email recovery code'),'Continue'))
    modal('Replace passkeys',form('securityReplace',(r.operator?operatorPassword():'')+
      '<p>Use a new authenticator or remove the old passkey from your device first.</p>','Create replacement passkey'))
    dialog.querySelector('form').registrationOptions=r.options
    return
  }
  if(a==='securityReplace'||a==='securityAdd'){
    const optionsJSON=f.registrationOptions||(await securityApi('add')).options
    const response=await SimpleWebAuthnBrowser.startRegistration({optionsJSON})
    const result=await api('finish',{...b,response})
    if(result.recovered)return modal('Account recovered','<p>Sign in with your new passkey. Generate new recovery codes and set up your authenticator again.</p>'+button('login','Sign in','dark'))
  }else{
    const action={securityTrust:'trust',securityEnableTotp:'enableTotp',securityEnableEmail:'enableEmail'}[a]||f.dataset.action
    const {codes}=await securityApi(action,{...b,ref:f.dataset.ref})
    if(codes)return modal('Save your recovery codes','<p>Each code is single-use. Store these offline or in a password manager. They will not be shown again.</p>'+
      `<pre class="backup-codes">${codes.join('\n')}</pre>`+button('securityPanel','I saved my codes','dark'))
  }
  return securityPanel()
}

async function screenTicket(file,venue,date){
  if(file.size>5000000||!['image/jpeg','image/png','image/webp'].includes(file.type))throw Error('Choose a PNG, JPEG or WebP up to 5 MB.')
  const submitter=$('dialog form button:not([type=button])')
  submitter.textContent='Checking on this device…'
  let worker
  try{
    if(!window.Tesseract)await new Promise((resolve,reject)=>{
      const script=document.createElement('script')
      script.src='/ocr.js';script.onload=resolve;script.onerror=reject;document.head.append(script)
    })
    worker=await Tesseract.createWorker('eng',1,{workerPath:'/worker.js',corePath:'/core.js',langPath:location.origin,workerBlobURL:false,cacheMethod:'none'})
    const {data:{text}}=await worker.recognize(file)
    const normalized=x=>x.toLowerCase().replace(/[^a-z0-9]/g,'')
    const ref=text.match(/\b(?:booking|order|confirmation|reservation|reference|ticket)(?:\s+(?:code|number|id|ref))?[ :#-]+([A-Z0-9-]{6,40})\b/i)?.[1]
    if(!ref)throw Error('No labeled booking reference found. Choose a clearer screenshot.')
    const [year,m,d]=date.split('-')
    const dt=new Date(date+'T12:00:00Z')
    const formats=[date,`${m}/${d}/${year}`,`${+m}/${+d}/${year}`,...['short','long'].map(month=>dt.toLocaleDateString('en-US',{month,day:'numeric',year:'numeric',timeZone:'UTC'}))]
    const digest=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('')
    // Allowlist derived values only. Never upload the source pixels, OCR text or booking code.
    return {image:await digest(await file.arrayBuffer()),reference:await digest(new TextEncoder().encode(normalized(ref))),
      venue:normalized(text).includes(normalized(data.venues[venue].name))?venue:-1,
      date:formats.some(v=>normalized(text).includes(normalized(v)))?date:null}
  }finally{
    if(worker)await worker.terminate()
    submitter.textContent='Publish event'
  }
}
