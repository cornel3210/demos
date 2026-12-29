import {
  $,
  api,
  actions,
  forms,
  modal,
  button,
  input,
  submit,
  esc,
  icon,
  money,
  dialog,
  notify,
  demoRole,
  demoUpdates,
} from './ui.js'
import { identity } from './auth.js'
import { management } from './management.js'
import { grouped, pricing, promotion } from './menu.js'

const state = {}
const login = identity(state, refresh)
const prefix = demoRole ? `demo:${demoRole}:` : ''
const load = (key, fallback) => JSON.parse(localStorage.getItem(prefix + key) || 'null') ?? fallback
const store = (key, data) => localStorage.setItem(prefix + key, JSON.stringify(data))
const favorites = new Set(load('favorites', []))
let cart = load('cart', { items: {} }),
  editing = null,
  draft = null,
  category = '',
  onlyFav = false,
  filters = {},
  locationName = '',
  menuId
const restaurant = (id) => state.restaurants.find((r) => r.id === Number(id))
const symbols = ['🍔', '🍕', '🍗', '🥙', '🍣', '🌮', '🥗', '🍝', '🍩']
const norm = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim()
const fee = (r) => (r.fee ? money(r.fee) : 'Gratuit')
function showOffers(restaurants) {
  const cards = []
  const cuisines = new Set(),
    sections = new Set()
  for (const r of restaurants) {
    if (!r.open || !r.dishes.some((d) => d.open)) continue
    const deals = r.dishes.filter((d) => d.open && d.discount)
    if (r.promotion) deals.unshift(null)
    for (const d of deals) {
      cuisines.add(r.category)
      if (d) sections.add(d.section)
      cards.push(`<button class="deal" data-do="offer" data-id="${r.id}:${d?.id || ''}" data-cuisine="${esc(r.category)}" data-section="${esc(d?.section)}">
        <img src="${d?.image || r.image}" alt="">
        <span class="grow"><small>${esc(r.name)}</small>
        <b>${esc(d?.name || r.promotion)}</b>
        ${d ? `<span class="discount">−${d.discount}%</span> <del>${money(d.listPrice)}</del> <strong>${money(d.price)}</strong>` : '<strong>Vezi oferta →</strong>'}
        </span></button>`)
    }
  }
  $('#offers').innerHTML = cards.join('')
  const picker = $('#offerCategory')
  const previous = picker.value
  $('#promotions').hidden = !cards.length && !previous
  if (previous.startsWith('section:')) sections.add(previous.slice('section:'.length))
  if (previous.startsWith('cuisine:')) cuisines.add(previous.slice('cuisine:'.length))
  const options = (values, label, key) =>
    values.size
      ? `<optgroup label="${label}">${[...values]
          .sort((a, b) => a.localeCompare(b, 'ro'))
          .map((v) => `<option value="${key}:${esc(v)}">${esc(v)}</option>`)
          .join('')}</optgroup>`
      : ''
  picker.innerHTML = `<option value="">Toate categoriile</option>${options(cuisines, 'Tip restaurant', 'cuisine')}${options(sections, 'Secțiune meniu', 'section')}`
  picker.value = previous
  filterOffers()
}
function filterOffers() {
  const selected = $('#offerCategory').value
  for (const card of $('#offers').children) {
    card.hidden =
      !!selected &&
      selected !== `cuisine:${card.dataset.cuisine}` &&
      selected !== `section:${card.dataset.section}`
  }
  $('#emptyOffers').hidden = !selected || !!$('#offers .deal:not([hidden])')
  $('#offers').scrollTo({ left: 0, behavior: 'instant' })
  offerControls()
}
$('#offerCategory').onchange = filterOffers
function offerControls() {
  const el = $('#offers')
  const end = el.scrollWidth - el.clientWidth
  $('#offerControls').hidden = end <= 1
  $('[data-do=prevOffer]').disabled = el.scrollLeft < 1
  $('[data-do=nextOffer]').disabled = el.scrollLeft >= end - 1
}
new ResizeObserver(offerControls).observe($('#offers'))
$('#offers').onscroll = offerControls
function slide(direction) {
  $('#offers').scrollBy({ left: direction * ($('.deal:not([hidden])').offsetWidth + 16) })
}
function header() {
  if (demoRole) {
    $('#demo').hidden = false
    $('#demo').innerHTML =
      `<div class="wrap bar"><b>${esc(state.user.name)}</b>${button('roles', 'Schimbă rolul', 'outline')}<a href="/">Ieși din demo</a></div>`
    $('#partner').hidden = demoRole !== 'business'
    $('#basket').hidden = demoRole !== 'customer'
    $('.logo').href = location.search
  }
  $('#location').innerHTML =
    icon('map-pin') +
    `<span>${esc(locationName || state.user?.fields.address || 'București')}</span>` +
    icon('chevron-down')
  $('#account').innerHTML =
    icon('circle-user-round') + `<span>${state.user ? 'Contul meu' : 'Intră în cont'}</span>`
  $('#account').ariaLabel = state.user ? 'Contul meu' : 'Intră în cont'
  const count = Object.values(cart.items).reduce((a, b) => a + b, 0)
  $('#basket').innerHTML = icon('shopping-bag') + `<span>Coș</span><b>${count}</b>`
  $('#basket').ariaLabel = `Coș ${count}`
}
function render() {
  header()
  $('#categories').innerHTML = ['', ...state.categories]
    .map(
      (c, i) =>
        `<button data-do="category" data-id="${c}" aria-pressed="${category === c}">${i ? `<span>${symbols[i - 1]}</span>` : icon('layout-grid')}${c || 'Toate'}</button>`,
    )
    .join('')
  $('#favorites').classList.toggle('active', onlyFav)
  $('#filters').classList.toggle('active', !!(filters.free || filters.fast || filters.sort))
  $('#title').textContent = onlyFav ? 'Favorite' : category || 'Restaurante'
  const q = norm($('#search').value)
  const results = state.restaurants.filter(
    (r) =>
      (!category || r.category === category) &&
      (!onlyFav || favorites.has(r.id)) &&
      (!filters.free || !r.fee) &&
      (!filters.fast || r.minutes <= 30) &&
      norm(
        [r.name, r.category, r.promotion, ...r.dishes.flatMap((d) => [d.name, d.section])].join(' '),
      ).includes(q),
  )
  if (filters.sort) results.sort((a, b) => a[filters.sort] - b[filters.sort])
  showOffers(results)
  $('#grid').innerHTML =
    results
      .map(
        (r) => `<article>
 <button class="card" data-do="menu" data-id="${r.id}">
 <span class="picture"><img src="${r.image}" alt="">${!r.open || !r.fee ? `<span class="badge">${r.open ? 'Livrare gratuită' : 'Închis'}</span>` : ''}</span>
 <span class="bar"><strong>${esc(r.name)}</strong>${r.rating ? `<span class="rating">${icon('star')}${r.rating}</span>` : ''}</span>
 <span class="stats">${r.category} · ${icon('clock-3')} ${r.minutes}–${r.minutes + 10} min · ${icon('bike')} ${fee(r)}</span>${promotion(r)}</button>
 <button class="heart ${favorites.has(r.id) ? 'liked' : ''}" aria-pressed="${favorites.has(r.id)}" aria-label="Favorit ${esc(r.name)}" data-do="heart" data-id="${r.id}">${icon('heart')}</button></article>`,
      )
      .join('') ||
    `<div class="empty">Nu am găsit restaurante.${button('reset', 'Resetează filtrele', 'wide')}</div>`
  lucide.createIcons()
}
async function refresh() {
  const data = await api('state')
  if (state.user?.id !== data.user?.id) {
    draft = null
    if (state.user) locationName = ''
    editing = null
  }
  Object.assign(state, data)
  render()
}
if (demoRole === 'customer') {
  let revision = 0
  async function syncMenu() {
    const current = ++revision
    const { restaurants } = await api('state')
    if (current !== revision || !state.user) return
    // Keep the displayed quote intact until checkout succeeds or the server requests reconfirmation.
    if ($('#order')) {
      dialog.addEventListener('close', requestMenu, { once: true })
      return
    }
    state.restaurants = restaurants
    render()
    if ($('#panel .cover')) menu(menuId, true)
    else if ($('#panel [data-do=clear]')) basket(true)
  }
  function requestMenu() {
    syncMenu().catch(() => notify('Meniul nu s-a actualizat. Reîncarcă pagina.'))
  }
  demoUpdates?.addEventListener('message', (e) => {
    if (e.data === 'menu') requestMenu()
  })
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) requestMenu()
  })
}
$('#search').oninput = render
$('#search').onkeydown = (e) => {
  if (e.key === 'Enter') $('#restaurants').scrollIntoView()
}
function lines(r, items = cart.items) {
  return r.dishes.filter((d) => items[d.id]).map((d) => ({ ...d, qty: items[d.id] }))
}
function total(r, items) {
  return lines(r, items).reduce((n, d) => n + d.qty * d.price, r.fee)
}
function unavailable(r, target, mode) {
  return Object.keys(target.items)
    .filter((id) => !r.dishes.some((d) => d.id === +id))
    .map(
      (id) =>
        `<div class="bar line"><span class="grow">${target.items[id]} × Preparat retras</span>${button('remove', 'Elimină', 'danger', `${mode}:${id}`)}</div>`,
    )
    .join('')
}
function validBasket(r, items) {
  const dishes = lines(r, items)
  return (
    r.open &&
    dishes.length > 0 &&
    dishes.length === Object.keys(items).length &&
    dishes.every((d) => d.open)
  )
}
function product(d, qty = 0, mode, available = true) {
  return `<div class="bar line" data-dish="${d.id}"><img src="${d.image}" alt=""><div class="grow"><b>${esc(d.name)}</b><small>${esc(d.description)}</small>${pricing(d)}${!available ? '<small>Indisponibil</small>' : ''}</div>
 <div class="stepper">${qty ? button('minus', icon('minus') + `<span hidden>Elimină</span>`, '', `${mode}:${d.id}`) + qty : ''}${available && qty < 30 ? button('plus', icon('plus') + `<span hidden>Adaugă</span>`, '', `${mode}:${d.id}`) : ''}</div></div>`
}
function menu(id, keep = false) {
  const r = restaurant(id)
  menuId = r.id
  modal(
    r.name,
    `<img class="cover" alt="" src="${r.image}"><div class="stats">${icon('clock')} ${r.minutes}–${r.minutes + 10} min · ${icon('bike')} ${fee(r)}</div>
 ${r.rating ? '<small>Restaurant demonstrativ · fără livrare reală</small>' : ''}
 ${r.owner === state.user?.id ? button('business', 'Administrează meniul', 'outline wide') : ''}
 ${promotion(r)}
 ${demoRole === 'admin' ? button('roles', 'Alege profilul de test', 'primary wide') : grouped(r.dishes, (d) => product(d, cart.items[d.id], 'menu', r.open && d.open && r.owner !== state.user?.id)) || '<p>Meniul nu a fost publicat.</p>'}
 ${cart.restaurant === r.id ? button('basket', `Vezi coșul · ${money(total(r, cart.items) - r.fee)}`, 'primary wide menuCart') : ''}`,
    keep,
  )
}
function quantity(key, delta) {
  const [mode, id] = key.split(':')
  if (mode === 'menu' && menuId !== cart.restaurant) {
    if (cart.restaurant && !confirm('Înlocuiești coșul cu produse de la acest restaurant?')) return
    cart = { restaurant: menuId, items: {} }
  }
  const target = mode === 'edit' ? editing : cart
  const qty = delta === null ? 0 : (target.items[id] || 0) + delta
  if (qty > 0) target.items[id] = qty
  else delete target.items[id]
  if (mode === 'edit') return checkout(true)
  if (!Object.keys(cart.items).length) cart = { items: {} }
  if (cart.restaurant && !cart.request) {
    cart.request = crypto.randomUUID()
    api('cart', { id: cart.request }).catch(() => {})
  }
  store('cart', cart)
  header()
  if (mode === 'menu') menu(menuId, true)
  else basket(true)
}
function summary(r, items) {
  const savings = lines(r, items).reduce((sum, d) => sum + (d.listPrice - d.price) * d.qty, 0)
  return `<div class="stack box"><div class="bar">Produse <b>${money(total(r, items) - r.fee)}</b></div>${savings ? `<small class="pick">Ai economisit ${money(savings)}</small>` : ''}<div class="bar">Livrare <b>${fee(r)}</b></div><div class="bar"><h3>Total</h3><h3>${money(total(r, items))}</h3></div></div>`
}
function basket(keep = false) {
  editing = null
  const r = restaurant(cart.restaurant)
  if (!r && cart.restaurant)
    return modal(
      'Coșul tău',
      'Restaurantul nu mai este disponibil.' + button('clear', 'Golește coșul', 'wide danger'),
    )
  if (!r)
    return modal('Coșul tău', 'Coșul este gol.' + button('close', 'Descoperă meniurile', 'primary wide'))
  const dishes = lines(r)
  const valid = validBasket(r, cart.items)
  modal(
    'Coșul tău',
    `<h3>${esc(r.name)}</h3>${dishes.map((d) => product(d, d.qty, 'cart', d.open && r.open)).join('')}
 ${unavailable(r, cart, 'cart')}
 ${button('menu', 'Mai adaugă produse', 'wide', r.id)}
 ${summary(r, cart.items)}
 ${valid ? button('checkout', 'Continuă spre plată', 'primary wide') : '<p>Un produs sau restaurantul nu mai este disponibil.</p>'}
 ${button('clear', 'Golește coșul', 'wide danger')}`,
    keep,
  )
}
function delivery(data) {
  return `${input('address', 'Adresă în București', data.address, 'text', 'required minlength="5" maxlength="180" placeholder="Stradă, număr, bloc, apartament"')}
 ${input('sector', 'Sector', data.sector, 'number', 'required min="1" max="6"')}
 ${input('phone', 'Telefon', data.phone, 'tel', 'required placeholder="07xxxxxxxx" maxlength="16"')}
 ${input('note', 'Indicații pentru livrare', data.note, 'text', 'maxlength="220"')}`
}
function checkout(keep = false) {
  if (!state.user) return login(() => checkout())
  const target = editing || cart
  const r = restaurant(target.restaurant)
  if (!r || (!editing && !validBasket(r, target.items))) return basket()
  const values = keep
    ? Object.fromEntries(new FormData($('#order')))
    : editing || draft || { ...state.user.fields, address: locationName || state.user.fields.address }
  modal(
    editing ? 'Modifică comanda' : 'Finalizare comandă',
    `<h3>${esc(r.name)}</h3>
 ${
   editing
     ? unavailable(r, target, 'edit') +
       grouped(r.dishes, (d) => product(d, target.items[d.id], 'edit', d.open && r.open))
     : lines(r)
         .map(
           (d) =>
             `<div class="bar line"><span class="grow">${d.qty} × ${esc(d.name)}<small>${esc(d.description)}</small></span> <b>${money(d.price * d.qty)}</b></div>`,
         )
         .join('')
 }
 ${summary(r, target.items)}
 <form id="order">${delivery(values)}
 <label>Metodă de plată<select name="method"><option value="cash">Numerar la livrare</option>${state.card && !editing && !r.rating ? '<option value="card">Card prin Stripe</option>' : ''}</select></label>
 <small>Livrare estimată în ${r.minutes}–${r.minutes + 10} min. ${r.rating ? 'Comandă demonstrativă, fără livrare reală.' : ''}</small>
 ${validBasket(r, target.items) ? submit(editing ? 'Salvează modificările' : 'Plasează comanda · ' + money(total(r, target.items))) : '<p>Verifică disponibilitatea restaurantului și păstrează cel puțin un preparat disponibil.</p>'}
 ${button(editing ? 'history' : 'backToBasket', 'Înapoi')}</form>`,
    keep,
  )
  if (values.method === 'card' && $('#order option[value=card]')) $('#order select').value = 'card'
}
Object.assign(actions, {
  allOffers: () => {
    $('#offerCategory').value = ''
    render()
  },
  prevOffer: () => slide(-1),
  nextOffer: () => slide(1),
  offer: (key) => {
    const [shop, dish] = key.split(':')
    menu(shop)
    const line = $(`[data-dish="${dish}"]`)
    if (line) {
      line.classList.add('featured')
      line.scrollIntoView({ block: 'center' })
    }
  },
  location: () =>
    modal(
      'Livrare în București',
      `<form id="locationForm">${input('address', 'Stradă, număr, bloc, apartament', locationName || state.user?.fields.address, 'text', 'required minlength="5" maxlength="180"')}<small>Livrăm în toate cele șase sectoare.</small>${submit('Folosește adresa')}</form>`,
    ),
  menu,
  basket: () => basket(),
  backToBasket: () => {
    draft = Object.fromEntries(new FormData($('#order')))
    basket()
  },
  checkout: () => checkout(),
  plus: (key) => quantity(key, 1),
  minus: (key) => quantity(key, -1),
  remove: (key) => quantity(key, null),
  clear: () => {
    draft = null
    cart = { items: {} }
    store('cart', cart)
    render()
    basket()
  },
  category: (id) => {
    category = id
    render()
  },
  favorites: () => {
    onlyFav = !onlyFav
    render()
  },
  heart: (id) => {
    if (!favorites.delete(+id)) favorites.add(+id)
    store('favorites', [...favorites])
    render()
  },
  reset: () => {
    $('#offerCategory').value = ''
    filters = {}
    category = ''
    onlyFav = false
    $('#search').value = ''
    dialog.close()
    render()
  },
  filters: () =>
    modal(
      'Filtre',
      `<form id="filter"><label>Sortează după<select name="sort"><option value="">Recomandate</option><option value="minutes" ${filters.sort === 'minutes' ? 'selected' : ''}>Cel mai rapid</option><option value="fee" ${filters.sort === 'fee' ? 'selected' : ''}>Taxă de livrare</option></select></label>
 <label class="row"><input type="checkbox" name="free" ${filters.free ? 'checked' : ''}> Livrare gratuită</label><label class="row"><input type="checkbox" name="fast" ${filters.fast ? 'checked' : ''}> Începând de la cel mult 30 min</label>${submit('Aplică filtrele')}${button('reset', 'Resetează')}</form>`,
    ),
})
forms.locationForm = (b) => {
  locationName = b.address
  if (draft) draft.address = b.address
  dialog.close()
  render()
}
forms.filter = (b) => {
  filters = b
  dialog.close()
  render()
}
forms.order = async (b) => {
  const target = editing || cart,
    r = restaurant(target.restaurant)
  const items = lines(r, target.items).map(({ id, qty, price, name, description = '' }) => ({
    id,
    qty,
    price,
    name,
    description,
  }))
  if (!items.length || items.length !== Object.keys(target.items).length)
    throw Error('Verifică produsele alese.')
  let result
  try {
    result = await api('order', {
      ...b,
      sector: +b.sector,
      items,
      total: total(r, target.items),
      restaurant: r.id,
      minutes: r.minutes,
      shop: r.name,
      id: editing?.id,
      version: editing?.version,
      request: cart.request,
    })
  } catch (e) {
    if (e.status === 409) {
      await refresh()
      if (editing) await actions.history()
      else {
        draft = b
        basket()
      }
    }
    throw e
  }
  if (!editing) {
    draft = null
    cart = { items: {} }
    store('cart', cart)
  }
  editing = null
  locationName = b.address
  if (result.url) return location.assign(result.url)
  await refresh()
  await actions.history()
}
management(state, refresh, login, (o) => {
  editing = { ...o, items: Object.fromEntries(o.items.map((d) => [d.id, d.qty])) }
  checkout()
})
try {
  await refresh()
  if (demoRole === 'admin') actions.roles()
  if (demoRole === 'business') await actions.business()
  if (location.search === '?orders=1') {
    history.replaceState({}, '', '/')
    await actions.history()
  }
} catch (e) {
  if (demoRole)
    modal(
      'Mod demo',
      `<p>${esc(e.message)}</p><a class="primary wide" href="/">Înapoi la autentificare</a>`,
    )
  else notify(e.message)
}
