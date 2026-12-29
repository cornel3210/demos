const D = (window.D = {})
const $ = s => document.querySelector(s)

function h(tag, attrs, ...kids) {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v)
    else if (v === true) e.setAttribute(k, '')
    else if (v !== false && v != null) e.setAttribute(k, v)
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(c))
  return e
}
D.h = h
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter(c => c != null && c !== false))
D.fill = fill

let timer
function notify(text) {
  const n = $('#notice')
  n.textContent = text
  n.classList.add('show')
  clearTimeout(timer)
  timer = setTimeout(() => n.classList.remove('show'), 3500)
}
D.notify = notify

D.api = async function api(action, body) {
  const r = await fetch('/api/' + action, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  const result = await r.json().catch(() => ({}))
  if (r.status === 428) {
    D.verifyAgain?.(result.operator, action === 'mfa')
    throw Object.assign(Error(''), { handled: true })
  }
  if (!r.ok) throw Object.assign(Error(result.error || 'Request failed.'), { status: r.status })
  return result
}
const api = D.api

const dialog = () => $('dialog')
D.modal = function modal(title, ...content) {
  const d = dialog()
  fill(d,h('h2', { id: 'dialog-title' }, title), ...content,
    h('div', { class: 'row-actions' }, h('button', { class: 'secondary', type: 'button', onclick: () => d.close() }, 'Close')))
  if (!d.open) d.showModal()
  return d
}
D.closeModal = () => dialog().open && dialog().close()

// Wraps a submit handler: disables the button, reports errors inline.
D.form = function form(handler, label, ...fields) {
  const error = h('p', { class: 'error', role: 'alert' })
  const button = h('button', { type: 'submit' }, label)
  const f = h('form', {
    onsubmit: async e => {
      e.preventDefault()
      error.textContent = ''
      button.disabled = true
      try { await handler(Object.fromEntries(new FormData(f)), f) }
      catch (err) { if (!err.handled) error.textContent = err.message }
      finally { button.disabled = false }
    },
  }, ...fields, error, button)
  return f
}
D.input = (name, label, attrs = {}) => h('label', {}, label, h('input', { name, ...attrs }))

const stars = rating => rating == null ? h('span', { class: 'muted' }, 'No reviews yet')
  : h('span', { class: 'stars', title: rating.toFixed(1) + ' out of 5' }, '★'.repeat(Math.round(rating)) + '☆'.repeat(5 - Math.round(rating)), ' ', h('small', {}, rating.toFixed(1)))
const when = v => {
  const d = new Date(typeof v === 'number' && v < 1e12 ? v * 1000 : v)
  return isNaN(d) ? '' : d.toLocaleDateString()
}
const safeUrl = v => (/^https?:\/\/[^\s]+$/i.test(v || '') ? v : null)
// Downscale in the browser so large camera photos stay within the request limit.
async function fileData(file) {
  const bitmap = await createImageBitmap(file)
  const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85))
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result)
    r.onerror = reject
    r.readAsDataURL(blob)
  })
}

let state
let poll
const main = () => $('#main')
const go = hash => { location.hash = hash }

async function refresh() {
  state = D.state = await api('state')
  renderNav()
}
D.refresh = async () => { await refresh(); await route() }

function renderNav() {
  const me = state.me
  const nav = $('#account')
  fill(nav,
    me?.role === 'owner' && h('a', { class: 'btn secondary', href: '#/mine' }, 'My businesses'),
    me && !me.operator && h('a', { class: 'btn secondary', href: '#/inbox' }, 'Messages'),
    me?.impersonating && h('span', { class: 'badge owner' }, 'Viewing as ' + me.name + ' (' + me.role + ')'),
    me?.impersonating && h('button', { class: 'secondary', onclick: async () => { await api('unimpersonate', {}); location.hash = '#/'; await D.refresh() } }, 'Stop viewing as'),
    me && !me.impersonating && h('button', { class: 'secondary', onclick: () => D.security() }, 'Security'),
    me && !me.impersonating && h('small', {}, me.name + (me.operator ? ' (operator)' : '')),
    me ? h('button', { class: 'secondary', onclick: () => D.signOut() }, 'Sign out')
      : h('button', { onclick: () => D.signIn() }, 'Sign in / Join'),
    me?.admin && h('button', { class: 'secondary', onclick: () => D.operatorConsole() }, 'Console'),
  )
  document.title = state.name === 'directory' ? 'Business Directory' : state.name
}

function requireSignIn(text) {
  return h('p', {}, h('button', { class: 'link', onclick: () => D.signIn() }, 'Sign in'), ' ' + text)
}

async function browse(params) {
  const field = state.schema.find(f => f.key === 'category')
  const q = new URLSearchParams(params)
  const data = await api('browse?' + q)
  const filters = h('form', {
    class: 'filters',
    onsubmit: e => {
      e.preventDefault()
      const v = Object.fromEntries(new FormData(e.target))
      for (const k of Object.keys(v)) if (!v[k]) delete v[k]
      go('#/?' + new URLSearchParams(v))
    },
  },
  h('label', {}, 'Search', h('input', { name: 'q', value: params.q || '', placeholder: 'Name, service, keyword' })),
  h('label', {}, 'Type', h('select', { name: 'category' }, h('option', { value: '' }, 'All types'),
    (field?.options || []).map(o => h('option', { value: o, selected: params.category === o }, o)))),
  h('label', {}, 'City', h('input', { name: 'city', value: params.city || '' })),
  h('label', {}, 'Sort', h('select', { name: 'sort' },
    [['', 'Newest'], ['rating', 'Top rated'], ['reviews', 'Most reviewed']].map(([v, t]) => h('option', { value: v, selected: (params.sort || '') === v }, t)))),
  h('button', { type: 'submit' }, 'Search'))
  const page = Number(params.page) || 0
  const link = p => '#/?' + new URLSearchParams({ ...params, page: p })
  fill(main(),
    h('h1', {}, 'Find a trusted local business'), filters,
    h('p', { class: 'muted' }, data.total + ' business' + (data.total === 1 ? '' : 'es') + ' found'),
    h('div', { class: 'grid' }, data.items.map(b => h('article', { class: 'card' },
      b.photo && h('img', { class: 'thumb', src: b.photo, alt: '', loading: 'lazy' }),
      h('a', { class: 'title', href: '#/b/' + b.id }, b.fields.title),
      h('div', {}, h('span', { class: 'badge' }, b.fields.category), ' ', h('small', {}, b.fields.city)),
      stars(b.rating), h('small', {}, b.reviews + ' review' + (b.reviews === 1 ? '' : 's'))))),
    data.total === 0 && h('p', {}, 'No businesses match yet.'),
    h('div', { class: 'pager' },
      page > 0 && h('a', { class: 'btn secondary', href: link(page - 1) }, 'Previous'),
      (page + 1) * data.size < data.total && h('a', { class: 'btn secondary', href: link(page + 1) }, 'Next')))
}

async function business(id) {
  id = Number(id)
  const { business: b, discussion } = await api('business/' + id)
  const me = state.me
  const canTalk = me && !me.operator && !b.mine
  const labels = Object.fromEntries(state.schema.map(f => [f.key, f.label]))
  const facts = h('dl', { class: 'facts' })
  for (const key of ['address', 'city', 'phone', 'email', 'website', 'hours']) {
    const v = b.fields[key]
    if (!v) continue
    const link = key === 'website' ? safeUrl(v) : null
    facts.append(h('dt', {}, labels[key] || key),
      h('dd', {}, link ? h('a', { href: link, rel: 'noopener noreferrer nofollow', target: '_blank' }, v) : v))
  }

  const reload = async () => { await business(id) }
  const act = (action, body, done) => async () => {
    try { await api(action, body); notify(done); await reload() } catch (e) { notify(e.message) }
  }

  const askForm = canTalk && !discussion.closed && D.form(async (v, f) => {
    await api('post', { posting: id, kind: v.kind, text: v.text, rating: v.kind === 'review' ? Number(v.rating) : undefined })
    notify('Posted'); await reload()
  }, 'Post',
  h('label', {}, 'Type', h('select', { name: 'kind', onchange: e => { e.target.form.rating.parentElement.hidden = e.target.value !== 'review' } },
    h('option', { value: 'question' }, 'Question or feedback'), h('option', { value: 'review' }, 'Review'))),
  h('label', { hidden: true }, 'Rating', h('select', { name: 'rating' }, [5, 4, 3, 2, 1].map(n => h('option', { value: n }, '★'.repeat(n))))),
  h('label', {}, 'Your message', h('textarea', { name: 'text', required: true, maxlength: 250 })))

  const replyBox = entry => D.form(async v => {
    await api('reply', { entry: entry.id, text: v.text }); notify('Reply posted'); await reload()
  }, 'Reply', h('textarea', { name: 'text', required: true, maxlength: 250, 'aria-label': 'Reply' }))

  const one = (e, reply) => h('div', { class: reply ? 'reply' : 'entry' },
    h('div', {}, h('strong', {}, e.author.name), ' ',
      e.author.owner && h('span', { class: 'badge owner' }, 'Business owner'), ' ',
      !reply && h('span', { class: 'badge' }, e.kind === 'review' ? 'Review' : 'Question'), ' ',
      e.rating ? h('span', { class: 'stars' }, '★'.repeat(e.rating)) : null, ' ', h('small', {}, when(e.posted))),
    h('p', {}, e.body),
    (e.mine || me?.operator) && h('button', { class: 'link', onclick: act('unpost', { id: e.id }, 'Removed') }, 'Delete'),
    !reply && me && (b.mine || e.mine) && !discussion.closed && replyBox(e),
    ...(e.replies || []).map(r => one(r, true)))

  fill(main(),
    h('a', { href: '#/' }, '← All businesses'),
    h('div', { class: 'card' },
      b.photo && h('img', { class: 'hero', src: b.photo, alt: '' }),
      h('h1', {}, b.fields.title, b.closed && h('small', {}, ' (closed)')),
      h('div', {}, h('span', { class: 'badge' }, b.fields.category), ' ', stars(b.rating), ' ', h('small', {}, b.reviews + ' reviews')),
      b.fields.description && h('p', {}, b.fields.description), facts,
      h('div', { class: 'row-actions' },
        canTalk && !b.closed && h('button', { onclick: () => messageDialog(b) }, 'Message this business'),
        !me && requireSignIn('to message this business or join the discussion.'),
        b.mine && h('a', { class: 'btn secondary', href: '#/edit/' + b.id }, 'Edit listing'))),
    h('div', { class: 'card' }, h('h2', {}, 'Questions & reviews'),
      askForm || (!me ? requireSignIn('to ask a question or leave a review.')
        : b.mine ? h('p', { class: 'muted' }, 'Reply to customers below.') : null),
      discussion.entries.length ? discussion.entries.map(e => one(e)) : h('p', { class: 'muted' }, 'No questions or reviews yet.')))
}

function messageDialog(b) {
  D.modal('Message ' + b.fields.title, D.form(async v => {
    const { thread } = await api('message', { posting: b.id, text: v.text })
    D.closeModal(); go('#/inbox/' + thread)
  }, 'Send privately', h('label', {}, 'Message', h('textarea', { name: 'text', required: true, maxlength: 2000 }))))
}

async function inbox() {
  const list = await api('inbox')
  fill(main(),h('h1', {}, 'Messages'),
    list.length ? list.map(t => h('a', { class: 'card', href: '#/inbox/' + t.id, style: null },
      h('strong', {}, t.title), ' with ', t.name, ' ', t.unread > 0 && h('span', { class: 'badge' }, t.unread + ' new'), t.closed && h('small', {}, ' (closed)')))
      : h('p', { class: 'muted' }, 'No conversations yet. Open a business and choose “Message this business”.'))
}

async function thread(id) {
  const load = async () => {
    const t = await api('thread', { thread: id, read: true })
    const chat = h('div', { class: 'chat' }, t.messages.map(m =>
      h('div', { class: 'bubble' + (m.mine ? ' mine' : '') }, m.body, h('br'), h('small', {}, when(m.sent)))))
    const box = $('#chat')
    if (box) box.replaceChildren(chat)
    return t
  }
  fill(main(),h('a', { href: '#/inbox' }, '← Messages'), h('h1', {}, 'Conversation'), h('div', { id: 'chat' }))
  const t = await load()
  main().append(t.closed ? h('p', { class: 'muted' }, 'This business is closed; the conversation is read-only.')
    : D.form(async (v, f) => { await api('message', { thread: id, text: v.text }); f.reset(); await load() }, 'Send',
      h('textarea', { name: 'text', required: true, maxlength: 2000, 'aria-label': 'Message' })))
  poll = setInterval(() => load().catch(() => {}), 15000)
}

async function dashboard() {
  const list = await api('mine')
  const row = b => h('div', { class: 'card' },
    h('strong', {}, b.fields.title), ' ', b.closed && h('span', { class: 'badge' }, 'Closed'), ' ', stars(b.rating),
    h('div', { class: 'row-actions' },
      h('a', { class: 'btn secondary', href: '#/b/' + b.id }, 'View & reply'),
      h('a', { class: 'btn secondary', href: '#/edit/' + b.id }, 'Edit'),
      !b.closed && h('button', { class: 'secondary', onclick: async () => { await api('retire', { id: b.id, remove: false }); dashboard() } }, 'Close'),
      h('button', { class: 'danger', onclick: async () => {
        if (!confirm('Delete this listing and its discussion permanently?')) return
        await api('retire', { id: b.id, remove: true }); dashboard()
      } }, 'Delete')))
  fill(main(),h('h1', {}, 'My businesses'), h('a', { class: 'btn', href: '#/edit/new' }, 'Add a business'),
    list.length ? list.map(row) : h('p', { class: 'muted' }, 'You have not listed a business yet.'))
}

async function editor(id) {
  const existing = id === 'new' ? null : (await api('mine')).find(b => String(b.id) === id)
  if (id !== 'new' && !existing) return fill(main(),h('p', {}, 'Listing not found.'))
  const value = k => existing?.fields[k] ?? ''
  const control = f => {
    const common = { name: f.key, required: !!f.required }
    if (f.type === 'select') return h('select', common, !f.required && h('option', { value: '' }, '—'),
      f.options.map(o => h('option', { value: o, selected: value(f.key) === o }, o)))
    if (f.type === 'longtext') return h('textarea', { ...common, maxlength: 2000 }, value(f.key))
    return h('input', { ...common, type: f.type === 'email' ? 'email' : 'text', value: value(f.key), maxlength: 250 })
  }
  const form = D.form(async (v, f) => {
    const fields = {}
    for (const field of state.schema) if (v[field.key]) fields[field.key] = v[field.key]
    const file = f.elements.photo.files[0]
    const body = { fields }
    if (existing) body.id = existing.id
    if (file) body.photo = await fileData(file)
    await api('publish', body)
    notify('Saved'); go('#/mine')
  }, 'Save listing',
  state.schema.filter(f => f.enabled !== false && f.type !== 'photo').map(f => h('label', {}, f.label + (f.required ? ' *' : ''), control(f))),
  h('label', {}, 'Photo (JPEG, PNG or WebP)', h('input', { type: 'file', name: 'photo', accept: 'image/jpeg,image/png,image/webp' })))
  fill(main(),h('a', { href: '#/mine' }, '← My businesses'), h('h1', {}, existing ? 'Edit business' : 'Add a business'), h('div', { class: 'card' }, form))
}

async function route() {
  clearInterval(poll)
  const [path, query = ''] = location.hash.replace(/^#/, '').split('?')
  const parts = path.split('/').filter(Boolean)
  const me = state.me
  try {
    if (parts[0] === 'b' && /^\d+$/.test(parts[1])) return await business(Number(parts[1]))
    if (parts[0] === 'inbox' && me && !me.operator) return parts[1] ? await thread(Number(parts[1])) : await inbox()
    if (parts[0] === 'mine' && me?.role === 'owner') return await dashboard()
    if (parts[0] === 'edit' && me?.role === 'owner') return await editor(parts[1])
    if (parts.length && !['b'].includes(parts[0]) && !path.startsWith('social-')) {
      if (!me) { fill(main(),h('h1', {}, 'Sign in required'), requireSignIn('to continue.')); return }
    }
    return await browse(Object.fromEntries(new URLSearchParams(query)))
  } catch (e) {
    if (e.handled) return
    fill(main(),h('p', { class: 'error' }, e.message || 'Something went wrong.'), h('a', { href: '#/' }, 'Back to the directory'))
  }
}

addEventListener('hashchange', () => { if (state) route() })
addEventListener('DOMContentLoaded', async () => {
  $('#brand').addEventListener('click', () => go('#/'))
  try { await refresh() } catch (e) { main().textContent = e.message; return }
  await route()
  if (location.hash.startsWith('#social-')) D.social?.(location.hash.slice(8))
})
