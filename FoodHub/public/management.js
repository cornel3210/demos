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
  demoUpdates,
  image,
} from './ui.js'
import { grouped, pricing, promotion, sectionInput } from './menu.js'

const status = {
  new: 'În așteptare',
  preparing: 'În preparare',
  driving: 'Pe drum',
  delivered: 'Livrată',
  cancelled: 'Anulată',
  rejected: 'Refuzată',
  unpaid: 'Plată în așteptare',
  expired: 'Plată expirată',
}
const steps = ['new', 'preparing', 'driving', 'delivered']
const time = (t) =>
  new Date(t).toLocaleTimeString('ro-RO', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Bucharest',
  })
const amount = (key, label, value) =>
  input(
    key,
    label,
    value / 100,
    'number',
    `required min="${key === 'price' ? 1 : 0}" max="${key === 'price' ? 999.99 : 100}" step="0.01"`,
  )
const photo = input(
  'photo',
  'Fotografie (opțional, până la 8 MB)',
  '',
  'file',
  'accept="image/jpeg,image/webp,image/png"',
)
const active = (o, label) =>
  `<label class="row"><input name="open" type="checkbox" ${o?.open === false ? '' : 'checked'}>${label}</label>`
export function management(state, refresh, login, edit) {
  let records = [],
    lastView
  const mine = () => state.restaurants.find((r) => r.owner === state.user.id)
  const record = (id) => records.find((o) => o.id === id)
  async function business() {
    if (!state.user) return login(business)
    await refresh()
    const r = mine()
    if (!r) return actions.shop()
    modal(
      r.name,
      `<div class="stack">
     <div class="row">${button('queue', icon('receipt-text') + ' Comenzi primite', 'primary')}${button('shop', icon('settings') + ' Setări', 'outline')}</div>
     <p>${r.open ? 'Deschis' : 'Închis'} · ${r.minutes} min · Livrare ${money(r.fee)}</p>
     ${promotion(r)}
     <div class="bar"><h3>Meniu</h3>${button('dish', icon('plus') + ' Adaugă preparat', 'outline')}</div>
     ${grouped(r.dishes, (d) => `<div class="bar line"><img alt="" src="${d.image}"><div class="grow"><b>${esc(d.name)}</b>${pricing(d)} ${d.open ? '' : '· Indisponibil'}</div>${button('dish', 'Editează', '', d.id)}</div>`) || 'Adaugă primul preparat pentru a primi comenzi.'}</div>`,
    )
  }
  function order(o, seller) {
    const index = steps.indexOf(o.status)
    const ongoing = index >= 0 && index < 3
    const id = o.id
    const paid =
      o.method === 'cash'
        ? o.status === 'delivered'
          ? 'Numerar încasat'
          : 'Numerar la livrare'
        : o.refund
          ? o.refund === 'succeeded'
            ? 'Rambursată'
            : 'Rambursare în curs'
          : index >= 0
            ? 'Card achitat'
            : 'Card'
    let controls = ''
    if (!seller && o.status === 'new' && o.method === 'cash')
      controls = button('edit', 'Modifică', 'outline', id) + button('cancel', 'Anulează', 'danger', id)
    if (!seller && o.status === 'unpaid')
      controls = button('payment', 'Verifică sau reia plata', 'primary', id)
    if (seller && ongoing) {
      const label = [
        'Acceptă comanda',
        'Trimite la livrare',
        o.method === 'cash' ? 'Confirmă livrarea și încasarea' : 'Confirmă livrarea',
      ][index]
      controls = `<form data-form="advance" data-order="${id}">${input('minutes', 'Minute rămase', Math.max(1, Math.ceil((o.eta - Date.now()) / 60000)), 'number', 'required min="1" max="240"')}
     <div class="row">${submit(label)}${index ? button('eta', 'Actualizează ETA', 'outline', id) : button('rejectOrder', 'Refuză', 'danger', id)}</div></form>`
    }
    return `<section class="box"><div class="bar"><b>${esc(o.shop)}</b><small>#${id.slice(0, 6)}</small></div>
     <small>${new Date(o.created).toLocaleString('ro-RO', { timeZone: 'Europe/Bucharest' })}</small>
     <h3>${status[o.status]}</h3>
     ${index >= 0 ? `<progress max="4" value="${index + 1}"></progress>` : ''}
     ${ongoing ? `<p>${o.eta > Date.now() ? `Sosire estimată: ${time(o.eta)}–${time(o.eta + 600000)}` : 'Estimare depășită · așteaptă actualizarea restaurantului'}</p>` : ''}
     ${o.items.map((d) => `<div class="bar">${d.qty} × ${esc(d.name)} ${d.discount ? `(−${d.discount}%)` : ''} <span>${money(d.price * d.qty)}</span></div>`).join('')}
     <div class="bar">Livrare <span>${money(o.fee)}</span></div>
     <div class="bar"><b>${paid}</b><b>${money(o.total)}</b></div>
     <p>${esc(o.address)}, sector ${o.sector} · ${esc(o.phone)}</p><small>${esc(o.note)}</small>
     <div class="row">${controls}</div></section>`
  }
  async function history(seller = false, auto = false) {
    if (!state.user) return login(() => history(seller))
    const marker = $('#orders')
    const rows = (await api('history')).filter((o) => (seller ? o.seller : o.buyer) === state.user.id)
    if (
      auto &&
      (!dialog.open ||
        !marker ||
        marker !== $('#orders') ||
        marker.querySelector('input:focus') ||
        marker.dataset.dirty)
    )
      return
    const signature = JSON.stringify(rows) + Math.floor(Date.now() / 60000)
    if (auto && signature === lastView) return
    records = rows
    lastView = signature
    modal(
      seller ? 'Comenzi primite' : 'Comenzile mele',
      `<div id="orders" data-seller="${seller}">${rows.map((o) => order(o, seller)).join('') || 'Nu ai comenzi încă.'}</div>
   ${button(seller ? 'queue' : 'history', icon('refresh-cw') + ' Actualizează', 'wide')}${button(seller ? 'business' : 'account', 'Înapoi', 'wide')}`,
      auto,
    )
  }
  document.addEventListener('input', (e) => {
    const panel = e.target.closest('#orders')
    if (panel) panel.dataset.dirty = '1'
  })
  function refreshOrders() {
    const panel = $('#orders')
    if (dialog.open && panel && !document.hidden)
      history(panel.dataset.seller === 'true', true).catch(() => {
        if (panel === $('#orders'))
          $('#error').textContent = 'Actualizare indisponibilă. Reîncearcă manual.'
      })
  }
  setInterval(refreshOrders, 10000)
  document.addEventListener('visibilitychange', refreshOrders)
  demoUpdates?.addEventListener('message', (e) => {
    if (e.data === 'orders') refreshOrders()
  })
  async function change(id, status, minutes) {
    const o = record(id)
    try {
      await api('change', { id, version: o.version, status, minutes })
    } catch (e) {
      if (e.status === 409) await history(o.seller === state.user.id)
      throw e
    }
    await history(o.seller === state.user.id)
  }
  Object.assign(actions, {
    business,
    history: () => history(),
    queue: () => history(true),
    payment: async (id) => {
      const result = await api('payment', { id })
      if (result.url) return location.assign(result.url)
      await history()
    },
    shop: () => {
      const r = mine()
      modal(
        r ? 'Setări restaurant' : 'Deschide un restaurant',
        `<form id="restaurant">
     ${input('name', 'Nume restaurant', r?.name, 'text', 'required maxlength="65"')}
     ${input('promotion', 'Anunț promoțional (opțional)', r?.promotion, 'text', 'maxlength="140" placeholder="Ex. Oferta săptămânii"')}
     <small>Anunțul apare pe card și în meniu. Setează reducerea la fiecare preparat.</small>
     <label>Categorie<select name="category">${state.categories.map((c) => `<option ${c === r?.category ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
     ${amount('fee', 'Taxă livrare (lei)', r?.fee ?? 0)}
     ${input('minutes', 'Timp de livrare (minute)', r?.minutes ?? 30, 'number', 'required min="5" max="180"')}
     ${photo}${active(r, 'Accept comenzi în București')}${submit('Salvează restaurantul')}</form>`,
      )
    },
    dish: (id) => {
      const d = mine().dishes.find((d) => d.id === +id)
      modal(
        d ? 'Editează preparatul' : 'Adaugă preparat',
        `<form id="dish">
     <input type="hidden" name="id" value="${d?.id || ''}">
     ${input('name', 'Denumire', d?.name, 'text', 'required maxlength="65"')}
     ${sectionInput(mine().dishes, d)}
     ${input('description', 'Ingrediente, gramaj și alergeni', d?.description, 'text', 'required maxlength="250"')}
     ${amount('price', 'Preț întreg (lei)', d?.listPrice ?? 100)}
     ${input('discount', 'Reducere (%)', d?.discount ?? 0, 'number', 'required min="0" max="99" step="1"')}
     <label class="row"><input name="recommended" type="checkbox" ${d?.recommended ? 'checked' : ''}> Recomandarea casei</label>
     ${photo}${active(d, 'Disponibil')}
     ${submit('Salvează preparatul')}${d ? button('retire', 'Retrage din meniu', 'danger', d.id) : ''}</form>`,
      )
    },
    retire: async (id) => {
      if (confirm('Retragi preparatul?')) {
        await api('retire', { id: +id })
        await business()
      }
    },
    edit: async (id) => {
      await refresh()
      edit(record(id))
    },
    cancel: (id) => confirm('Anulezi comanda?') && change(id, 'cancelled'),
    rejectOrder: (id) =>
      confirm('Refuzi această comandă? Pentru card se cere rambursarea.') && change(id, 'rejected'),
    eta: (id) => change(id, record(id).status, +$(`[data-order="${id}"] input`).value),
  })
  forms.advance = ({ minutes }, form) => {
    const id = form.dataset.order
    return change(id, steps[steps.indexOf(record(id).status) + 1], +minutes)
  }
  forms.restaurant = async (b) => {
    await api('restaurant', {
      ...b,
      minutes: +b.minutes,
      fee: Math.round(b.fee * 100),
      open: !!b.open,
      photo: await image(b.photo),
    })
    await business()
  }
  forms.dish = async (b) => {
    await api('dish', {
      ...b,
      id: +b.id || undefined,
      price: Math.round(b.price * 100),
      discount: +b.discount,
      recommended: !!b.recommended,
      open: !!b.open,
      photo: await image(b.photo),
    })
    await business()
  }
}
