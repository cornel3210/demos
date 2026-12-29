const escape = value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
export const passwordField = `<label>Parola administratorului<input type="password" name="password" minlength="12" maxlength="128" autocomplete="current-password" required></label>`
const codeField = (name='code',title='Cod din e-mail')=>`<label>${title}<input name="${name}" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6,10}" required></label>`

function ask(title,fields,button='Continuă') {
  return new Promise((resolve,reject)=>{
    const dialog=document.createElement('dialog')
    dialog.innerHTML=`<h2>${title}</h2><form>${fields}<button class="primary">${button}</button><button type="button">Anulează</button></form>`
    document.body.append(dialog)
    const form=dialog.querySelector('form')
    form.onsubmit=e=>{
      e.preventDefault()
      resolve(Object.fromEntries(new FormData(form)))
      dialog.close('ok')
    }
    form.querySelector('[type=button]').onclick=()=>dialog.close()
    dialog.onclose=()=>{
      dialog.remove()
      if (dialog.returnValue!=='ok') reject(new Error('Operațiunea a fost anulată.'))
    }
    dialog.showModal()
  })
}
let verification
export async function request(path,body,headers={},retry=true) {
  const response=await fetch('/api/'+path,{method:body===undefined?'GET':'POST',
    headers:body===undefined?headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)})
  const result=await response.json()
  if (response.status===428 && retry) {
    verification ??= verify(result.operator).finally(()=>{verification=null})
    await verification
    return request(path,body,headers,false)
  }
  if (!response.ok) throw Object.assign(new Error(result.error),{status:response.status})
  return result
}
export const accountCall = (action,body={})=>request('identity/'+action,body)
async function passkey({options,enroll},extra={}) {
  if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON) throw new Error('Folosește un browser actualizat cu suport pentru chei de acces.')
  const credential=enroll
    ? await navigator.credentials.create({publicKey:PublicKeyCredential.parseCreationOptionsFromJSON(options)})
    : await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(options)})
  const result=await accountCall('finish',{response:credential.toJSON(),...extra})
  if (result.factorRequired) {
    const codes=await ask('Confirmă autentificarea',
      (result.email?codeField('emailCode'):'')+(result.totp?codeField('totp','Cod din aplicația de autentificare'):''))
    return accountCall('factor',codes)
  }
  return result
}
async function verify(operator) {
  const extra=await ask('Confirmă identitatea',operator?passwordField:'<p>Confirmă din nou cheia de acces pentru a continua.</p>')
  await passkey(await accountCall('options',{mode:'verify'}),extra)
}
export async function operatorLogin(input) {
  const options=await accountCall('options',{mode:input.bootstrap?'setup':'login',handle:'operator'})
  await passkey(options,{password:input.password,bootstrap:input.bootstrap?.trim()})
}
export async function memberLogin(input,register,profileFields) {
  let options
  if (register) {
    await accountCall('email',{email:input.email,response:input['cf-turnstile-response']})
    const {code}=await ask('Confirmă adresa de e-mail',codeField())
    options=await accountCall('options',{mode:'join',code})
  } else {
    options=await accountCall('options',{mode:'login',handle:input.email})
    if (options.emailRequired) {
      const {code}=await ask('Confirmă autentificarea',codeField())
      options=await accountCall('options',{mode:'linkedLogin',code})
    }
  }
  const result=await passkey(options)
  if (result.activationRequired) {
    const {code}=await ask('Activează contul','<p>Am trimis un al doilea cod pentru activare.</p>'+codeField())
    await accountCall('options',{mode:'activate',code})
    const profile=register?input:await ask('Completează profilul',profileFields)
    await accountCall('register',profile)
  }
}
export async function recover(operator=false) {
  const input=await ask('Recuperarea contului',`${operator?passwordField:'<label>E-mail<input name="handle" type="email" required></label>'}
    <label>Cod de recuperare<input name="backup" autocomplete="off" required></label>`)
  let options=await accountCall('recovery',{action:'start',handle:operator?'operator':input.handle,backup:input.backup})
  if (options.emailRequired) options=await accountCall('recovery',{action:'confirm',...await ask('Confirmă recuperarea',codeField())})
  await passkey(options,{password:input.password})
  await ask('Cheia a fost înlocuită','<p>Autentifică-te din nou, apoi generează alte coduri de recuperare.</p>','Închide')
}
export async function securityPanel(show) {
  const mfa=(action,body={})=>accountCall('mfa',{action,...body})
  const [settings,{devices}]=await Promise.all([mfa('list'),accountCall('devices')])
  show(`<h2>Securitatea contului</h2>
    <h3>Chei de acces</h3>${settings.keys.map(k=>`<div class="row">${escape(k.label)}
    ${settings.keys.length>1?`<button data-key="${escape(k.ref)}">Elimină</button>`:''}</div>`).join('')}
    <button class="link" id="newKey">Adaugă o cheie de acces</button>
    <h3>Verificare în doi pași</h3>
    <button class="link" id="totp">${settings.totp?'Dezactivează':'Configurează'} aplicația de autentificare</button>
    ${settings.canEmail&&!settings.required?`<button class="link" id="emailFactor">${settings.email?'Dezactivează':'Activează'} verificarea prin e-mail</button>`:''}
    <h3>Recuperare</h3><p>Coduri disponibile: ${settings.remaining}</p>
    <button class="link" id="backups">Generează coduri noi</button>
    <h3>Dispozitive</h3>${devices.map(d=>`<div class="row">${escape(d.device)}
      ${d.current?'Sesiunea curentă':`<button data-device="${escape(d.ref)}">Deconectează</button>`}</div>`).join('')}`)
  const reload=()=>securityPanel(show)
  const bind=(selector,fn)=>document.querySelectorAll('#panel '+selector).forEach(b=>b.onclick=async()=>{await fn(b);await reload()})
  bind('[data-device]',b=>accountCall('revoke',{ref:b.dataset.device}))
  bind('[data-key]',b=>mfa('remove',{ref:b.dataset.key}))
  bind('#newKey',async()=>{
    const label=await ask('Cheie de acces','<label>Denumire<input name="label" maxlength="48" required></label>')
    await passkey(await mfa('add'),label)
  })
  bind('#totp',async()=>{
    if (settings.totp) return mfa('disableTotp')
    const {qr}=await mfa('beginTotp')
    await mfa('enableTotp',await ask('Scanează codul QR',`<img width="240" alt="Cod QR" src="${escape(qr)}">${codeField('code','Cod din aplicație')}`))
  })
  bind('#emailFactor',async()=>{
    if (settings.email) return mfa('disableEmail')
    await mfa('beginEmail')
    await mfa('enableEmail',await ask('Confirmă adresa',codeField()))
  })
  bind('#backups',async()=>{
    if (!confirm('Înlocuiești toate codurile de recuperare anterioare?')) return
    const {codes}=await mfa('codes')
    await ask('Păstrează codurile în siguranță',`<p>Se afișează o singură dată.</p><textarea rows="11" readonly>${codes.map(escape).join('\n')}</textarea>`,'Am salvat codurile')
  })
}
