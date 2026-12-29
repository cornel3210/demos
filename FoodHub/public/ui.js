export const $ = (s) => document.querySelector(s)
export const demoRole = new URLSearchParams(location.search).get('demo')
export const demoUpdates =
  demoRole && 'BroadcastChannel' in window ? new BroadcastChannel('foodhub-demo') : null
export const dialog = $('dialog')
export const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )
export const money = (v) =>
  (v / 100).toLocaleString('ro-RO', { minimumFractionDigits: v % 100 ? 2 : 0 }) + ' lei'
export const icon = (name) => `<i data-lucide="${name}"></i>`
export const button = (action, label, cls = '', id = '') =>
  `<button type="button" data-do="${action}" data-id="${esc(id)}" class="${cls}">${label}</button>`
export const input = (name, label, value = '', type = 'text', attrs = 'required') =>
  `<label>${label}<input name="${name}" type="${type}" value="${esc(value)}" ${attrs}></label>`
export const submit = (label) => `<button class="primary">${label}</button>`
export function modal(title, body, keep = false) {
  const top = dialog.scrollTop
  $('#panel').innerHTML =
    `<div class="bar"><h2 id="modalTitle">${esc(title)}</h2><button type="button" class="circle" aria-label="Închide" data-do="close">${icon('x')}</button></div>` +
    body
  $('#error').textContent = ''
  if (!dialog.open) dialog.showModal()
  dialog.querySelectorAll('.stepper button').forEach((b) => b.setAttribute('aria-label', b.textContent))
  dialog.scrollTop = keep ? top : 0
  lucide.createIcons()
}
export function notify(msg) {
  $('#toast').textContent = msg
  $('#toast').hidden = false
  clearTimeout(notify.timer)
  notify.timer = setTimeout(() => ($('#toast').hidden = true), 4000)
}
export async function api(action, body = {}) {
  const res = await fetch('/api/' + action, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(demoRole ? { 'X-FoodHub-Demo': demoRole } : {}) },
    body: JSON.stringify(body),
  })
  const data = await res.json()
  if (!res.ok) throw Object.assign(Error(data.error), { status: res.status })
  if (['dish', 'restaurant', 'retire'].includes(action)) demoUpdates?.postMessage('menu')
  if (['order', 'change'].includes(action)) demoUpdates?.postMessage('orders')
  return data
}
export function image(file, raw = false) {
  if (!file?.size) return
  if (file.size > (raw ? 5 : 8) * 1024 * 1024) throw Error('Fotografia este prea mare.')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(Error('Eroare la citirea fotografiei.'))
    reader.onload = () => resolve(raw ? reader.result.split(',')[1] : reader.result)
    reader.readAsDataURL(file)
  })
}
export const actions = { close: () => dialog.close() },
  forms = {}
let pending = false
async function run(fn, control) {
  if (pending || !fn) return
  pending = true
  if (control) control.disabled = true
  $('#error').textContent = ''
  try {
    await fn()
  } catch (e) {
    if (e.status === 428 || e.status === 401) actions.revalidate(e.status)
    else if (dialog.open) $('#error').textContent = e.message
    else notify(e.message)
  } finally {
    pending = false
    if (control) control.disabled = false
  }
}
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-do]')
  if (el) run(() => actions[el.dataset.do](el.dataset.id), el)
})
document.addEventListener('submit', (e) => {
  e.preventDefault()
  const data = Object.fromEntries(new FormData(e.target))
  run(() => forms[e.target.dataset.form || e.target.getAttribute('id')](data, e.target), e.submitter)
})
dialog.addEventListener('click', (e) => {
  if (e.target === dialog) dialog.close()
})
dialog.addEventListener('close', () => {
  if (!dialog.open) $('#panel').replaceChildren()
})
