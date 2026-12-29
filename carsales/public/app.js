import { normalize, cityIndex, geography } from './locality.js'
import { request, accountCall, memberLogin, recover, securityPanel } from './identity.js'

const $ = selector => document.querySelector(selector)
const form = $('#search'), modal = $('dialog'), panel = $('#panel'), sort = $('#sort')
const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const fmt = n => n.toLocaleString('ro-RO')
const price = new Intl.NumberFormat('ro-RO',{style:'currency',currency:'RON',currencyDisplay:'code',maximumFractionDigits:0})
const icon = name => `<svg class="icon" aria-hidden="true"><use href="/icons.svg#${name}"></use></svg>`
const title = c => `${c.year} ${esc(c.make)} ${esc(c.model)}`
const values = f => Object.fromEntries(new FormData(f))
const labels = {price:'Preț (RON)',km:'Kilometraj (km)',year:'An de fabricație',body:'Caroserie',fuel:'Combustibil',transmission:'Cutie de viteze'}
let cityNames = new Map()
let geo, fields = []
const definition = key=>fields.find(f=>f.key===key)
const labelOf = key=>esc(definition(key)?.label || labels[key])
function customFields(scope,data={}) {
  return fields.filter(f=>f.scope===scope && f.enabled && f.custom).map(f=>{
    const attrs = `name="${f.key}" ${f.required?'required':''}`
    const value = data[f.key] ?? ''
    const control = f.type==='select'
      ? `<select ${attrs}><option value="">Alege</option>${f.options.map(v=>`<option ${value===v?'selected':''}>${esc(v)}</option>`).join('')}</select>`
      : `<input type="${f.type}" ${attrs} ${f.type==='number'?'step="any"':''} maxlength="250" value="${esc(value)}">`
    return `<label>${esc(f.label)}${f.required?'':' (opțional)'}${control}</label>`
  }).join('')
}
function publicFields(car) {
  return fields.filter(f=>f.enabled && f.custom && f.scope!=='profile' && car[f.key]!=null)
    .map(f=>`<p><strong>${esc(f.label)}:</strong> ${esc(car[f.key])}</p>`).join('')
}
let me = {}, inventory = [], criteria = {}, choices, ranges, sequence = 0, timer
let cities = [], sectors = []
const unavailable = new Set()
const available = car=>!unavailable.has(car.id)
const demoKey = 'motorlane.demo'
document.querySelectorAll('[data-icon]').forEach(i=>i.outerHTML=icon(i.dataset.icon))

async function api(path,body) {
  const headers = {}
  const demo = sessionStorage.getItem(demoKey)
  if (demo) headers['X-Motorlane-Demo'] = demo
  try {
    return await request(path,body,headers)
  } catch(e) {
    if (demo && [401,403].includes(e.status) && path==='me') {
      sessionStorage.removeItem(demoKey)
      return api('me')
    }
    throw e
  }
}
function error(e) {
  $(modal.open ? '#problem' : '#error').textContent = e.message
}
window.addEventListener('unhandledrejection',e=>error(e.reason))
function toast(message) {
  clearTimeout(timer)
  $('#toast').textContent = message
  timer = setTimeout(()=>$('#toast').textContent='',3000)
}
function show(html,submit) {
  panel.innerHTML = html
  $('#problem').textContent = ''
  if (!modal.open) modal.showModal()
  modal.scrollTop = 0
  if (submit) panel.querySelector('form').onsubmit = async event=>{
    event.preventDefault()
    const f = event.currentTarget
    const button = f.querySelector('button:not([type=button])')
    button.disabled = true
    try { await submit(values(f),f) } catch(e) { error(e) }
    finally { button.disabled = false }
  }
}
$('#close').onclick = ()=>modal.close()
modal.onclose = ()=>{ if (!modal.open) panel.replaceChildren() }

function select(key,value='',optional=false) {
  return `<select name="${key}" aria-label="${labelOf(key)}">${optional?'<option value="">Oricare</option>':!definition(key).required?'<option value="">Nespecificat</option>':''}
    ${choices[key].map(v=>`<option ${v===value?'selected':''}>${esc(v)}</option>`).join('')}</select>`
}
function suggest(input,changed) {
  const update = ()=>{
    const prefix = normalize(input.value)
    const options = cities.filter(city=>normalize(geo.full(city)).startsWith(prefix)).slice(0,40)
    input.list.replaceChildren(...options.map(city=>new Option(geo.full(city),geo.full(city))))
  }
  input.oninput = ()=>{update();changed()}
  input.onfocus = update
}
function localSectors(city) {
  return sectors.filter(s=>s.city===cityNames.get(normalize(city)))
}
function sectorOptions(list,value,placeholder) {
  return `<option value="">${placeholder}</option>`+list.map(s=>
    `<option value="${s.id}" ${s.id===Number(value)?'selected':''}>${esc(s.name)}</option>`).join('')
}
function syncArea(value) {
  const list = localSectors(form.elements.city.value)
  $('#sectorFilter').hidden = !list.length
  form.elements.sectorId.innerHTML = sectorOptions(list,value,'Toate sectoarele')
}
function area(c) {
  const sector = sectors.find(s=>s.id===c.sectorId)
  const name = geo.full(c.city)
  return esc(sector ? `${name} · ${sector.name}` : name)
}
function countyChanged(selected='') {
  const county = form.elements.county.value
  $('#cityFilter').hidden = !!county
  $('#townFilter').hidden = !county
  $('#town').replaceChildren(new Option('Toate localitățile',''))
  for (const city of geo.byCounty.get(county)||[]) $('#town').add(new Option(geo.cityLabel(city),city))
  $('#town').value = selected
  form.elements.city.value = selected ? geo.full(selected) : ''
  syncArea()
}
form.elements.county.onchange = ()=>{countyChanged();search()}
$('#town').onchange = ()=>{
  form.elements.city.value = $('#town').value ? geo.full($('#town').value) : ''
  syncArea()
  search()
}
suggest(form.elements.city,()=>syncArea())
form.elements.city.onchange = ()=>search()
form.elements.sectorId.onchange = ()=>search()
function buildFilters() {
  $('#filters').innerHTML = Object.entries(ranges).map(([key,[min,max]])=>`
    <details open><summary>${labelOf(key)}${icon('chevron-down')}</summary><div class="pair">
    ${['Min','Max'].map(side=>`<label><input type="number" min="${key==='price'?0:min}" max="${max}"
      name="${key+side}" placeholder="${side}" aria-label="${labelOf(key)} – ${side}"></label>`).join('<span>–</span>')}
    </div></details>`).join('') + Object.keys(choices).filter(key=>definition(key).enabled).map(key=>`
      <details><summary>${labelOf(key)}${icon('chevron-down')}</summary>${select(key,'',true)}</details>`).join('')
}
async function search() {
  if (!form.reportValidity()) return false
  const request = ++sequence
  const query = values(form)
  query.city = query.county ? $('#town').value : cityNames.get(normalize(query.city)) || query.city
  const data = await api('cars?'+new URLSearchParams(query))
  if (request !== sequence) return false
  if (!choices) {
    choices = data.choices
    ranges = data.ranges
    buildFilters()
  }
  inventory = data.inventory.filter(available)
  criteria = data.criteria
  $('#error').textContent = ''
  sort.querySelector('[value=distance]').disabled = !criteria.zip
  if (!criteria.zip && sort.value==='distance') sort.value='latest'
  render()
  return true
}
function apply(f={}) {
  form.reset()
  for (const [key,value] of Object.entries(f)) {
    if (key!=='sectorId' && form.elements.namedItem(key)) form.elements.namedItem(key).value = value
  }
  countyChanged(f.city)
  syncArea(f.sectorId)
  modal.close()
  $('aside').classList.remove('open')
  return search()
}
form.onsubmit = async e=>{
  e.preventDefault()
  if (await search()) $('aside').classList.remove('open')
}
$('#filters').onchange = search
form.elements.radius.onchange = ()=>{
  if (form.elements.zip.value) search()
  else form.elements.zip.focus()
}
$('#resetFilters').onclick = $('#home').onclick = $('#browse').onclick = ()=>apply()
$('#toggle').onclick = ()=>$('aside').classList.toggle('open')
sort.onchange = render
const liked = id => me.favorites?.some(c=>c.id===id)
function heart(id) {
  return `<button type="button" class="heart ${liked(id)?'liked':''}" data-like="${id}" aria-label="${liked(id)?'Elimină din favorite':'Adaugă la favorite'}">${icon('heart')}</button>`
}
function render() {
  const key = sort.value
  const list = [...inventory]
  if (key!=='latest') list.sort((a,b)=>key==='high'?b.price-a.price:key==='year'?b.year-a.year:a[key]-b[key])
  $('#count').textContent = `(${list.length})`
  $('#grid').innerHTML = list.map(c=>`
    <article>
      <button type="button" class="card" data-car="${c.id}">
        <img src="${c.photo}" alt="${title(c)}" loading="lazy">
        <span class="info">
          <strong>${title(c)}</strong><b>${price.format(c.price)}</b>
          <span class="spec">${icon('gauge')}${fmt(c.km)} km ${c.fuel?`<em></em>${esc(c.fuel)}`:''}</span>
          <span class="place">${icon('map-pin')}${area(c)}${c.distance!=null?` · ${fmt(c.distance)} km`:''}</span>
        </span>
      </button>${heart(c.id)}
    </article>`).join('') || `<div class="empty"><h3>Nu am găsit nicio mașină</h3>Mărește raza de căutare sau elimină câteva filtre.<br><button type="button" class="link" id="clear">Resetează filtrele</button></div>`
  if ($('#clear')) $('#clear').onclick = ()=>apply()
}
async function refresh() {
  me = await api('me')
  if (me.user) {
    me.favorites = me.favorites.filter(available)
    me.alerts = me.alerts.filter(available)
  }
  $('#demoBar').hidden = !(me.user?.id<0)
  $('#demoBar span').textContent = me.user?.id<0 ? `Demo: ${me.user.name}` : ''
  $('#account span').textContent = me.user?.name || 'Intră în cont'
  $('#alerts').hidden = !me.user
  $('#alerts b').textContent = me.alerts?.filter(a=>!a.seen).length || ''
  render()
}
async function auth(next,register=false) {
  const info=await accountCall('info')
  const profileFields=`<label>${labelOf('name')}<input name="name" maxlength="60" autocomplete="name" required></label>${customFields('profile')}`
  show(`<h2>${register?'Creează un cont':'Intră în cont'}</h2>
    <p>${register?'Confirmă adresa de e-mail, creează o cheie de acces și introdu codul de activare.':'Folosește adresa de e-mail și cheia de acces.'}</p>
    <form>${register?profileFields:''}
    <label>${labelOf('email')}<input name="email" type="email" autocomplete="email" required></label>
    <button class="primary">${register?'Trimite codul':'Intră în cont'}</button></form>
    ${info.signup?`<button class="link" id="switch">${register?'Ai deja cont? Autentifică-te':'Nu ai cont? Creează unul'}</button>`:
      '<p>Înregistrarea conturilor noi nu este disponibilă momentan.</p>'}
    <div class="actions"><button id="recover">Recuperează contul</button><a href="/admin">Administrator</a></div>`,
    async input=>{
      await memberLogin(input,register,profileFields)
      await refresh()
      modal.close()
      await next()
    })
  if ($('#switch')) $('#switch').onclick = ()=>auth(next,!register)
  $('#recover').onclick = ()=>recover()
}
const gated = action => me.user ? action() : auth(action)
function details(c) {
  if (!c || (!c.sold && !available(c))) return showUnavailable()
  show(`<img class="cover" data-details="${c.id}" src="${c.photo}" alt="${title(c)}">
    <h2>${title(c)}</h2><h3>${price.format(c.price)} · ${fmt(c.km)} km</h3>
    <p>${[`${area(c)} ${c.zip}`,esc(c.body),esc(c.fuel),esc(c.transmission)].filter(Boolean).join(' · ')}</p>
    ${publicFields(c)}
    ${c.demo?`<strong>Anunț demonstrativ · ${esc(c.name)} · Nu este de vânzare</strong>`:''}
    <p class="description">${esc(c.description)}</p>
    ${c.contact && !c.sold?`<h3>Vânzător: ${esc(c.name)}</h3><a class="primary" href="mailto:${esc(c.contact)}">${icon('mail')}${esc(c.contact)}</a>`:''}
    ${!c.sold && c.owner!==me.user?.id && c.demo===(me.user?.id<0)?'<button class="link" id="contactSeller">Scrie vânzătorului</button>':''}
    ${c.sold?'<p>Vândută</p>':`<button class="link" data-like="${c.id}">${icon('heart')}${liked(c.id)?'Elimină din favorite':'Adaugă la favorite'}</button>`}`)
  if ($('#contactSeller')) $('#contactSeller').onclick=()=>gated(async()=>{
    const existing=(await api('messages')).find(t=>t.car===c.id)
    await conversation(existing || {car:c.id,name:c.name,title:`${c.make} ${c.model}`})
  })
}
async function inbox() {
  const threads=await api('messages')
  show(`<h2>Mesaje</h2>${threads.map(t=>`<div class="entry">
    <button class="link" data-thread="${t.id}">${esc(t.name)} · ${esc(t.title)}</button>
    ${t.unread?`<strong>${t.unread} necitite</strong>`:''}
    ${t.closed?'<small>Închisă</small>':''}</div>`).join('') || '<p>Nu ai încă mesaje. Deschide un anunț pentru a contacta vânzătorul.</p>'}
    <button class="link" id="reloadMessages">Actualizează</button>`)
  $('#reloadMessages').onclick=inbox
  for (const t of threads) $(`[data-thread="${t.id}"]`).onclick=()=>conversation(t)
}
async function conversation(thread) {
  const {messages,closed}=thread.id?await api(`messages/${thread.id}/read`,{}):{messages:[]}
  show(`<button class="link" id="backToMessages">Înapoi la mesaje</button>
    <h2>${esc(thread.title)}</h2><h3>${esc(thread.name)}</h3>
    ${messages.map(m=>`<div class="entry"><small>${m.mine?'Tu':esc(thread.name)} · ${new Date(m.sent).toLocaleString('ro-RO')}</small>
      <p class="description">${esc(m.body)}</p></div>`).join('')}
    ${closed?'<p>Anunțul nu mai este activ. Conversația este închisă.</p>':`<form>
      <label>Mesaj<textarea name="text" required maxlength="2000" rows="3"></textarea></label>
      <button class="primary">Trimite mesajul</button></form>`}`,async({text})=>{
    const result=await api('messages',thread.id?{thread:thread.id,text}:{car:thread.car,text})
    await conversation({...thread,id:result.thread})
  })
  $('#backToMessages').onclick=inbox
  panel.querySelector('textarea')?.scrollIntoView({block:'nearest'})
}
function showUnavailable() {
  show('<h2>Anunț indisponibil</h2><p>Mașina a fost vândută sau anunțul a fost șters.</p>')
}
function retire(ids) {
  if (!ids.length) return
  for (const id of ids) unavailable.add(id)
  inventory = inventory.filter(available)
  if (me.user) {
    me.favorites = me.favorites.filter(available)
    me.alerts = me.alerts.filter(available)
    $('#alerts b').textContent = me.alerts.filter(a=>!a.seen).length || ''
  }
  render()
  if (!modal.open) return
  if (unavailable.has(Number(panel.querySelector('[data-details]')?.dataset.details))) showUnavailable()
  else if ($('#savedCars')) saved()
  else if ($('#notifications')) notifications()
}
function watchAvailability() {
  const stream = new EventSource('/api/availability')
  stream.addEventListener('unavailable',event=>retire([Number(event.data)]))
  stream.addEventListener('active',event=>{
    const active = new Set(JSON.parse(event.data))
    const visible = [...inventory,...(me.favorites||[]),...(me.alerts||[])]
    retire(visible.filter(c=>!active.has(c.id)).map(c=>c.id))
  })
}
function findCar(id) {
  return [...(me.mine||[]),...inventory,...(me.favorites||[]),...(me.alerts||[])].find(c=>c.id===id)
}
document.addEventListener('click',async e=>{
  const button = e.target.closest('button')
  if (!button) return
  const {car,like} = button.dataset
  if (car) details(findCar(+car))
  if (!like) return
  const id = Number(like)
  const fromDetails = !!panel.querySelector('[data-details]')
  // Capture intent before sign-in: a guest's Save must never undo an existing favorite.
  const save = !liked(id)
  await gated(async()=>{
    if (unavailable.has(id)) return showUnavailable()
    await api('favorites/'+like,{save})
    await refresh()
    if (fromDetails) details(findCar(id))
    else if ($('#savedCars')) saved()
    else toast(save?'Mașina a fost adăugată la favorite':'Mașina a fost eliminată din favorite')
  })
})

function mini(c) {
  return `<button class="mini" data-car="${c.id}"><img src="${c.photo}" alt="">
    <span>${title(c)}<small>${c.sold?'Vândută':`${price.format(c.price)} · ${area(c)}`}</small></span></button>`
}
function searchName() {
  return [criteria.q,criteria.city?geo.full(criteria.city):criteria.county && geo.countyLabel(criteria.county),sectors.find(s=>s.id===criteria.sectorId)?.name,criteria.body,criteria.fuel,criteria.zip && `${criteria.radius} km de ${criteria.zip}`,
    criteria.priceMax && `Până la ${price.format(criteria.priceMax)}`].filter(Boolean).join(' · ').slice(0,80) || 'Mașini de vânzare'
}
$('#save').onclick = async()=>{
  if (!await search()) return
  gated(()=>show(`<h2>Salvează căutarea</h2><form>
    <label>Numele căutării<input name="name" maxlength="80" required value="${esc(searchName())}"></label>
    <label class="check"><input type="checkbox" name="enabled" checked>Anunță-mă în Motorlane când apar mașini noi care corespund căutării</label>
    <button class="primary">Salvează căutarea</button></form>`, async input=>{
    await api('searches',{...input,criteria})
    await refresh()
    modal.close()
    toast('Căutare salvată')
  }))
}
function saved() {
  show(`<h2>Căutări salvate</h2>${me.searches.map(s=>`
    <div class="entry">
      <button class="link" data-run="${s.id}">${icon('search')}${esc(s.name)}</button>
      <div class="actions"><button data-mute="${s.id}">${icon(s.enabled?'bell':'bell-off')}Notificări ${s.enabled?'activate':'dezactivate'}</button>
      <button data-remove="${s.id}">Șterge</button></div>
    </div>`).join('') || '<p>Apasă pe „Salvează căutarea” pentru a păstra filtrele aici.</p>'}
    <h3 id="savedCars">Mașini favorite</h3>${me.favorites.map(c=>`<div class="row">${mini(c)}${heart(c.id)}</div>`).join('') || '<p>Apasă pe inimă pentru a salva o mașină.</p>'}`)
  for (const s of me.searches) {
    $(`[data-run="${s.id}"]`).onclick = ()=>apply(s.criteria)
    const change = async body=>{
      await api('searches/'+s.id,body)
      await refresh()
      saved()
    }
    $(`[data-mute="${s.id}"]`).onclick = ()=>change({enabled:!s.enabled})
    $(`[data-remove="${s.id}"]`).onclick = ()=>change({remove:true})
  }
}
$('#saved').onclick = ()=>gated(saved)
function notifications() {
  show(`<h2 id="notifications">Notificări</h2>${me.alerts.map(c=>`<div class="entry">${c.seen?'':'<small>Anunț nou</small>'}${mini(c)}</div>`).join('') || '<p>Aici vor apărea mașinile noi care corespund căutărilor salvate.</p>'}`)
}
$('#alerts').onclick = async()=>{
  await refresh()
  notifications()
  await api('read',{})
  await refresh()
}
function switchDemo(id) {
  if (id) sessionStorage.setItem(demoKey,id)
  else sessionStorage.removeItem(demoKey)
  location.reload()
}
$('#exitDemo').onclick = ()=>switchDemo()
async function manageSectors() {
  sectors = await api('sectors')
  show(`<h2>Administrare sectoare</h2><p>Alege localitatea pentru care vrei să configurezi sectoarele.</p>
    <label>Localitate<input id="adminCity" list="adminCities" autocomplete="off" placeholder="Localitate, județ" value="${criteria.city?esc(geo.full(criteria.city)):''}"></label>
    <datalist id="adminCities"></datalist><div id="sectorRows"></div>
    <form><label>Sector nou<input name="name" required maxlength="60"></label>
    <button class="primary">Adaugă sector</button></form>`,data=>change(data))
  const city = $('#adminCity')
  async function change(data) {
    sectors = await api('sectors',{...data,city:cityNames.get(normalize(city.value)) || city.value})
    $('#problem').textContent = ''
    panel.querySelector('form').reset()
    draw()
    syncArea(criteria.sectorId)
    render()
  }
  function draw() {
    const list = localSectors(city.value)
    $('#sectorRows').innerHTML = list.map(s=>`<div class="sectorRow">
      <input aria-label="Numele sectorului" value="${esc(s.name)}" maxlength="60" id="name${s.id}">
      <button class="link" data-rename="${s.id}">Redenumește</button><button data-drop="${s.id}">Șterge</button></div>`).join('')
    for (const s of list) {
      $(`[data-rename="${s.id}"]`).onclick = ()=>change({id:s.id,name:$('#name'+s.id).value})
      $(`[data-drop="${s.id}"]`).onclick = ()=>{
        if (confirm(`Ștergi sectorul „${s.name}”?`)) return change({id:s.id,remove:true})
      }
    }
  }
  suggest(city,draw)
  draw()
}
function account() {
  show(`<h2>${esc(me.user.name)}</h2><p>${esc(me.user.email)}</p>
    <button class="link" id="profile">Editează profilul</button>
    <button class="link" id="inbox">Mesaje</button>
    ${me.user.id>0?'<button class="link" id="security">Securitatea contului</button>':''}
    ${me.admin?`<div class="adminActions"><a href="/admin" class="link">Panou de administrare</a><button class="link" id="manage">Administrare sectoare</button>
      ${me.demoUsers.length?'<button class="link" id="demos">Încearcă un cont demo</button>':''}</div>`:''}
    <div class="row"><h3>Anunțurile mele</h3><button id="add" class="link">+ Vinde mașina</button></div>
    ${me.mine.map(c=>`<div class="entry">${mini(c)}<div class="actions">
      ${c.sold?'':`<button data-edit="${c.id}">Editează</button><button data-sold="${c.id}">Marchează ca vândută</button>`}
      <button data-delete="${c.id}">Șterge</button></div></div>`).join('') || '<p>Nu ai publicat încă niciun anunț.</p>'}
    <button id="logout" class="link">${me.user.id<0?'Înapoi la administrare':'Deconectează-te'}</button>`)
  $('#inbox').onclick=inbox
  $('#profile').onclick = ()=>show(`<h2>Profilul meu</h2>
    <p>Numele apare pe anunțurile tale. Celelalte date de profil sunt private.</p>
    <form><label>${labelOf('name')}<input name="name" value="${esc(me.user.name)}" maxlength="60" required></label>
    ${customFields('profile',me.profile)}
    <button class="primary">Salvează profilul</button></form>`,async data=>{
    await api('profile',data)
    await refresh()
    account()
  })
  if ($('#manage')) $('#manage').onclick = manageSectors
  if ($('#security')) $('#security').onclick = ()=>securityPanel(show)
  if ($('#demos')) $('#demos').onclick = ()=>{
    show(`<h2>Încearcă un cont demo</h2><p>Modificările se păstrează în contul demo. Notificările sunt separate de cele ale conturilor reale.</p>
      ${me.demoUsers.map(u=>`<button class="wide primary" data-demo="${u.id}">${esc(u.name)}</button>`).join('')}`)
    panel.querySelectorAll('[data-demo]').forEach(b=>b.onclick=()=>switchDemo(b.dataset.demo))
  }
  $('#add').onclick = ()=>editor()
  $('#logout').onclick = async()=>{
    if (me.user.id<0) return switchDemo()
    await accountCall('logout')
    modal.close()
    await refresh()
    await apply()
  }
  for (const c of me.mine) {
    const change = async remove=>{
      if (!confirm(`${remove?'Ștergi anunțul':'Marchezi mașina ca vândută'}? Acțiunea este definitivă.`)) return
      await api('cars/'+c.id,{remove})
      await Promise.all([refresh(),search()])
      account()
    }
    if (!c.sold) {
      $(`[data-edit="${c.id}"]`).onclick = ()=>editor(c)
      $(`[data-sold="${c.id}"]`).onclick = ()=>change(false)
    }
    $(`[data-delete="${c.id}"]`).onclick = ()=>change(true)
  }
}
$('#account').onclick = ()=>gated(account)
$('#sell').onclick = ()=>gated(()=>editor())

async function editor(c={}) {
  sectors = await api('sectors')
  const input = (key,attrs='')=>`<label>${labelOf(key)}<input name="${key}" value="${esc(c[key])}" ${attrs} required></label>`
  const desc = definition('description')
  show(`<h2>${c.id?'Editează anunțul':'Vinde mașina'}</h2>
    <form><div class="fields">
      ${input('make','maxlength="40"')}${input('model','maxlength="60"')}
      ${Object.entries(ranges).map(([key,[min,max]])=>input(key,`type="number" min="${min}" max="${max}"`)).join('')}
      ${input('zip','inputmode="numeric" pattern="[0-9]{6}" maxlength="6"')}
      ${Object.keys(choices).filter(key=>definition(key).enabled).map(key=>`<label>${labelOf(key)}${select(key,c[key])}</label>`).join('')}
      ${customFields('car',c)}
    </div>
    <div id="sellerArea" aria-live="polite"></div>
    ${desc.enabled?`<label>${labelOf('description')}<textarea name="description" maxlength="2000" ${desc.required?'required':''}>${esc(c.description)}</textarea></label>`:''}
    <label>${labelOf('photo')}${c.id?' (înlocuire opțională)':''} · maximum 8 MB<input type="file" name="photo" accept="image/jpeg,image/png,image/webp" ${c.id?'':'required'}></label>
    ${me.user.id<0?'<small>Anunț demonstrativ. Datele de contact nu sunt publice.</small>':`<strong>Date publice de contact</strong>${input('contact','type="email" maxlength="254"')}${customFields('seller',c)}`}
    <button class="primary">${c.id?'Salvează modificările':'Publică anunțul'}</button></form>`,async data=>{
    const file = data.photo
    if (file.size>8388608) throw new Error('Alege o fotografie de cel mult 8 MB.')
    data.photo = file.size ? await new Promise((resolve,reject)=>{
      const reader = new FileReader()
      reader.onload = ()=>resolve(reader.result)
      reader.onerror = ()=>reject(reader.error)
      reader.readAsDataURL(file)
    }) : null
    await api('cars',{...data,id:c.id})
    await Promise.all([refresh(),apply()])
    account()
  })
  const zip = panel.querySelector('[name=zip]')
  const areaBox = $('#sellerArea')
  async function loadArea() {
    const value = zip.value
    areaBox.replaceChildren()
    if (!/^\d{6}$/.test(value)) return
    try {
      const {city} = await api('cities?zip='+value)
      if (zip.value!==value) return
      const list = localSectors(city)
      areaBox.innerHTML = `<strong>${esc(geo.full(city))}</strong>`+(list.length?
        `<label>Sector<select name="sectorId" required>${sectorOptions(list,c.sectorId,'Alege sectorul')}</select></label>`:'')
    } catch(e) {
      if (zip.value===value) areaBox.textContent = e.message
    }
  }
  zip.oninput = loadArea
  await loadArea()
}
async function start() {
  // Resolve an expired or revoked demo selection before loading public data.
  await refresh()
  const config = await api('config')
  fields = config.fields
  const locations = await Promise.all([api('cities'),api('sectors')])
  cities = locations[0]
  sectors = locations[1]
  geo = geography(cities,config)
  const names = cityIndex(cities.map(geo.full))
  const canonical = new Map(cities.map(key=>[geo.full(key),key]))
  cityNames = new Map([...names].map(([name,label])=>[name,canonical.get(label)]))
  for (const key of geo.keys) form.elements.county.add(new Option(geo.countyLabel(key),key))
  await search()
  if (me.admin && ['#sectors','#demos'].includes(location.hash)) {
    account()
    $(location.hash==='#sectors'?'#manage':'#demos')?.click()
    history.replaceState(null,'','/')
  }
}
await start()
watchAvailability()
setInterval(async()=>{
  if (me.user && !document.hidden && !modal.open) await refresh()
},30000)
