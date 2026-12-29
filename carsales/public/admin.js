import { geography } from './locality.js'
import { request as api, accountCall, operatorLogin, passwordField, recover } from './identity.js'

const $ = selector=>document.querySelector(selector)
const esc = value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const content = $('#content')
const tabs = {car:'Anunț auto',seller:'Date vânzător',profile:'Profil',places:'Județe și localități'}
const types = {text:'Text',number:'Număr',email:'E-mail',select:'Listă de opțiuni'}
let config, geo, current='car'
function message(text,bad=false) {
  $('#message').textContent = text
  $('#message').className = bad?'bad':''
}
function submit(form,handler) {
  form.onsubmit = async event=>{
    event.preventDefault()
    const button = form.querySelector('button[type=submit]')
    button.disabled = true
    try { await handler(Object.fromEntries(new FormData(form))) }
    catch(e) { message(e.message,true) }
    finally { button.disabled = false }
  }
}
async function login() {
  const {setup}=await accountCall('info')
  content.innerHTML = `<form class="adminCard authCard">
    <h2>${setup?'Activează contul de administrator':'Autentificare administrator'}</h2>
    ${setup?'<label>Cod de configurare IdentityHub<input name="bootstrap" type="password" required autocomplete="off"></label>':''}
    <p>${setup?'Alege o parolă de cel puțin 12 caractere și creează o cheie de acces.':'Confirmă parola și cheia de acces.'}</p>
    ${setup?passwordField.replace('current-password','new-password'):passwordField}
    <button type="submit" class="primary">${setup?'Activează contul':'Intră în cont'}</button>
    ${setup?'':'<button type="button" class="link" id="recover">Recuperează cheia de acces</button>'}</form>`
  if ($('#recover')) $('#recover').onclick = ()=>recover(true).catch(e=>message(e.message,true))
  submit($('form'),async data=>{
    await operatorLogin(data)
    location.replace('/admin')
  })
}
async function reload() {
  const [settings,cities] = await Promise.all([api('config'),api('cities')])
  config = settings
  geo = geography(cities,settings)
}
function page(key) {
  current = key
  message('')
  for (const button of document.querySelectorAll('#tabs button')) button.setAttribute('aria-pressed',button.dataset.key===key)
  if (key==='places') return places()
  const fields = config.fields.filter(f=>f.scope===key)
  content.innerHTML = `<div class="adminGrid"><div class="adminCard">
    <div class="adminRow"><h2>${tabs[key]}</h2><button class="link" id="newField">+ Adaugă câmp</button></div>
    <p>${key==='profile'?'Câmpurile personalizate sunt private. Numele este public în anunțuri.':'Aceste date sunt publice în fiecare anunț.'}</p>
    ${fields.map(f=>`<button class="fieldRow" data-key="${f.key}">${esc(f.label)}<small>${!f.enabled?'Ascuns':f.required?'Obligatoriu':'Opțional'}</small></button>`).join('')}
    </div><div id="fieldEditor"></div></div>`
  $('#newField').onclick = ()=>edit()
  for (const button of content.querySelectorAll('.fieldRow')) button.onclick = ()=>edit(fields.find(f=>f.key===button.dataset.key))
  edit()
}
function edit(f={enabled:true}) {
  const editor = $('#fieldEditor')
  editor.innerHTML = `<form class="adminCard">
    <h2>${f.key?'Editează câmpul':'Câmp nou'}</h2>
    <label>Etichetă<input name="label" required maxlength="60" value="${esc(f.label)}"></label>
    ${f.key?'':`<label>Tip<select name="type">${Object.entries(types).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select></label>`}
    <label id="options" hidden>Opțiuni, câte una pe rând<textarea name="options">${esc(f.options?.join('\n'))}</textarea></label>
    ${f.locked?'<small>Câmp esențial. Eticheta poate fi schimbată, dar câmpul rămâne obligatoriu.</small>':`
      <div class="checks"><label><input type="checkbox" name="enabled" ${f.enabled?'checked':''}>Vizibil</label>
      <label><input type="checkbox" name="required" ${f.required?'checked':''}>Obligatoriu</label></div>`}
    <button type="submit" class="primary">Salvează câmpul</button></form>`
  const form = editor.querySelector('form')
  function update() {
    $('#options').hidden = (f.type || form.elements.type.value)!=='select'
    if (!f.locked) form.elements.required.disabled = !form.elements.enabled.checked
  }
  form.onchange = update
  update()
  submit(form,async data=>{
    await api('admin/fields',{key:f.key,scope:current,label:data.label,type:data.type,
      enabled:!!data.enabled,required:!!data.required,options:data.options.split('\n').map(v=>v.trim()).filter(Boolean)})
    await reload()
    page(current)
    message('Câmp salvat. Reîncarcă paginile deschise pentru a vedea modificările.')
  })
}
function places(selected='') {
  content.innerHTML = `<div class="adminGrid">
    <form class="adminCard" id="counties"><h2>Județe</h2>
      <label>Județ<select name="county"><option value="">+ Județ nou</option></select></label>
      <label>Denumire județ<input name="name" maxlength="80" required></label>
      <button type="submit" class="primary">Salvează județul</button>
      <small>Redenumirea păstrează legăturile cu localitățile, anunțurile și căutările salvate.</small>
    </form><form class="adminCard" id="towns"><h2>Localități</h2>
      <fieldset><legend id="countyName"></legend>
      <label>Localitate<select name="town"></select></label>
      <label>Denumire localitate<input name="name" maxlength="80" required></label>
      <div id="coordinates">
        <label>Cod poștal nou<input name="zip" pattern="[0-9]{6}" maxlength="6" required></label>
        <label>Latitudine<input name="lat" type="number" min="43" max="49" step="any" required></label>
        <label>Longitudine<input name="lon" type="number" min="20" max="30" step="any" required></label>
      </div><button type="submit" class="primary">Salvează localitatea</button></fieldset>
      <small>Coordonatele sunt folosite pentru căutarea în apropiere.</small>
    </form></div>`
  const county = $('#counties select'), town = $('#towns select')
  for (const k of geo.keys) county.add(new Option(geo.countyLabel(k),k))
  county.value = selected
  town.onchange = ()=>{
    $('#towns [name=name]').value = town.value ? geo.cityLabel(town.value) : ''
    $('#coordinates').hidden = !!town.value
    for (const input of document.querySelectorAll('#coordinates input')) input.disabled = !!town.value
  }
  county.onchange = ()=>{
    const key = county.value
    $('#counties [name=name]').value = key ? geo.countyLabel(key) : ''
    $('#countyName').textContent = key ? geo.countyLabel(key) : 'Selectează mai întâi un județ'
    $('#towns fieldset').disabled = !key
    town.replaceChildren(new Option('+ Localitate nouă',''))
    for (const city of geo.byCounty.get(key)||[]) town.add(new Option(geo.cityLabel(city),city))
    $('#coordinates').querySelectorAll('input').forEach(input=>input.value='')
    town.onchange()
  }
  county.onchange()
  async function save(data) {
    await api('admin/locations',data)
    await reload()
    places(county.value || data.name.trim())
    message('Modificările au fost salvate.')
  }
  submit($('#counties'),data=>save({kind:'county',key:county.value,name:data.name}))
  submit($('#towns'),data=>save({...data,kind:'city',county:county.value,key:town.value}))
}
async function start() {
  if (location.hash) history.replaceState(null,'','/admin')
  if (sessionStorage.getItem('motorlane.demo')) return message('Revino la contul de administrator din pagina principală.',true)
  const me = await api('me')
  if (!me.user) return login()
  if (!me.admin) return message('Nu ai drepturi de administrator.',true)
  await reload()
  $('#tabs').hidden = false
  $('#tabs').innerHTML = Object.entries(tabs).map(([key,label])=>`<button data-key="${key}">${label}</button>`).join('')+
    '<a href="/#sectors">Sectoare</a><a href="/#demos">Conturi demo</a>'
  for (const b of document.querySelectorAll('#tabs button')) b.onclick = ()=>page(b.dataset.key)
  page(current)
}
start().catch(e=>message(e.message,true))
