import {startRegistration, startAuthentication} from '@simplewebauthn/browser'

const $ = (selector, root = document) => root.querySelector(selector)
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]))
const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${{
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  pin: '<path d="M20 10c0 6-8 11-8 11S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>',
  bag: '<rect x="3" y="7" width="18" height="14" rx="3"/><path d="M8 7V4h8v3M3 12h18M10 12v3h4v-3"/>',
  bookmark: '<path d="M6 3h12v18l-6-4-6 4Z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  message: '<path d="M21 11a9 9 0 0 1-9 9H3l2-5a9 9 0 1 1 16-4Z"/>'
}[name] || ''}</svg>`
const main = $('#main')
const modal = $('#modal')
let schema, user = null, accountInfo = {}, currentThread = null, auth = {}, jobs = [], total = 0
let filters = {kind: 'work', q: '', location: '', type: '', category: '', workplace: '', offset: 0}
const isService = type => schema.serviceTypes.includes(type)
const kindTypes = () => Object.keys(schema.postings).filter(type => isService(type) === (filters.kind === 'service'))
const workTypes = () => Object.keys(schema.postings).filter(type => !isService(type))
let sort = 'newest', requestGeneration = 0, routeGeneration = 0, toastTimer
let saved = new Set(), savedFor = null
const savedKey = () => `worklane-saved:${user.id}`
function loadSaved() {
  const owner = user?.id ?? null
  if (owner === savedFor) return
  savedFor = owner
  saved = new Set()
  if (owner === null) return
  try { saved = new Set(JSON.parse(localStorage.getItem(savedKey()) || '[]').filter(Number.isSafeInteger)) } catch { saved = new Set() }
}
const label = type => schema.labels[type] || type.replaceAll('_', ' ')
const toast = message => {
  const node = $('#toast')
  node.textContent = message
  node.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { node.hidden = true }, 5000)
}
async function api(path, body) {
  const response = await fetch(`/api${path}`, body === undefined ? {} : {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)
  })
  const data = await response.json()
  if (!response.ok) {
    const error = Object.assign(new Error(data.error), {status: response.status})
    if (error.status === 428) { showAuth('verify'); error.message = 'Verify your session, then retry your action.' }
    throw error
  }
  return data
}
const account = (action, body = {}) => api(`/account/${action}`, body)
function openModal(html) {
  $('#modal-content').innerHTML = html
  if (!modal.open) modal.showModal()
}
function errorMessage(error) {
  const existing = $('.form-error', modal)
  if (existing) existing.remove()
  if (modal.open) $('#modal-content').insertAdjacentHTML('beforeend', `<p class="form-error" role="alert">${escape(error.message)}</p>`)
  else toast(error.message)
}
function updateHeader() {
  loadSaved()
  $('#account-button').textContent = user ? user.name : 'Sign in'
  for (const link of document.querySelectorAll('.nav-link[data-member]')) link.hidden = !user
  if (!user) $('#unread').hidden = true
  const banner = $('#impersonation-banner')
  banner.hidden = !user?.impersonating
  banner.innerHTML = user?.impersonating ? `Administrator view: you are acting as <strong>${escape(user.impersonating.as)}</strong>. Messages and listings are changed as this member. <button class="button outline" data-stop-impersonating>Stop</button>` : ''
  for (const link of document.querySelectorAll('.nav-link')) link.classList.toggle('active', link.hash === (location.hash || '#browse'))
}
async function refreshUser() {
  user = await api('/me')
  updateHeader()
}
function option(value, text, selected) {
  return `<option value="${escape(value)}"${selected === value ? ' selected' : ''}>${escape(text)}</option>`
}
function pay(job) {
  const f = job.fields
  if (f.payMin == null && f.payMax == null) return isService(job.type) ? 'Quote on request' : 'Pay not specified'
  const amount = value => Number(value).toLocaleString(undefined, {maximumFractionDigits: 2})
  const range = f.payMin != null && f.payMax != null ? `${amount(f.payMin)} - ${amount(f.payMax)}` :
    f.payMin != null ? `From ${amount(f.payMin)}` : `Up to ${amount(f.payMax)}`
  return `${escape(f.currency || '')} ${range} <small>${escape(f.payPeriod?.toLowerCase() || '')}</small>`
}
function card(job, editable = false) {
  const f = job.fields
  return `<article class="job-card">
    <div class="card-top">${job.photo ? `<img class="job-photo" alt="" src="${escape(job.photo)}">` : `<div class="company-icon">${escape((f.company || 'W').slice(0, 2).toUpperCase())}</div>`}
    <div class="job-heading"><button class="job-title" data-job="${job.id}">${escape(f.title || label(job.type))}</button><p class="job-company">${escape(f.company || f.category || '')}</p></div>
    <button class="save-button ${saved.has(job.id) ? 'saved' : ''}" data-save="${job.id}" aria-label="${saved.has(job.id) ? 'Unsave' : 'Save'} ${escape(f.title)}" aria-pressed="${saved.has(job.id)}">${icon('bookmark')}</button></div>
    <div class="job-meta"><span>${icon('pin')}${escape(f.location || (isService(job.type) ? 'Service area not specified' : 'Location not specified'))}</span><span>${icon('bag')}${escape(f.workplace || label(job.type))}</span>${f.duration ? `<span>${icon('clock')}${escape(f.duration)}</span>` : ''}</div>
    <p class="description-preview">${escape(f.description || '')}</p>
    <div class="card-bottom"><div class="tags"><span class="tag type-tag">${escape(label(job.type))}</span>${String(f.skills || '').split(',').filter(Boolean).slice(0, 3).map(skill => `<span class="tag">${escape(skill.trim())}</span>`).join('')}</div><span class="pay">${pay(job)}</span></div>
    ${editable ? `<div class="inline-actions"><button class="button outline" data-edit="${job.id}">Edit posting</button><button class="button outline" data-close-job="${job.id}">${isService(job.type) ? 'Close listing' : 'Close job'}</button></div>` : ''}
  </article>`
}
function empty(title, text, action = '') {
  return `<div class="empty">${icon('bag')}<h3>${escape(title)}</h3><p>${escape(text)}</p>${action}</div>`
}
function browseShell() {
  const service = filters.kind === 'service'
  const categories = [...new Set(kindTypes().flatMap(type => schema.postings[type]).filter(field => field.key === 'category').flatMap(field => field.options || []))]
  main.innerHTML = `<div class="kind-tabs" role="tablist" aria-label="What are you looking for?"><a class="kind-tab ${service ? '' : 'active'}" href="#browse" role="tab" aria-selected="${!service}">Find work</a><a class="kind-tab ${service ? 'active' : ''}" href="#services" role="tab" aria-selected="${service}">Hire a service</a></div>
  ${service ? `<section class="hero service-hero"><div><div class="eyebrow">Local help you can trust</div><h1>Garden. Home. Plumbing.<br><em>Find a pro.</em></h1><p>Browse services from skilled individuals and small businesses, compare rates, then message them directly.</p></div></section>` : `<section class="hero">
    <div><div class="eyebrow">Make your next move</div><h1>Good work.<br>Great possibilities.<br><em>Find yours.</em></h1><p>From a quick task to a career-defining role. Discover work that fits your skills, your schedule, and your ambition.</p>
    <div class="hero-note"><div class="avatars" aria-hidden="true"><span>W</span><span>O</span><span>R</span><span>K</span></div><span>One community. Every kind of opportunity.</span></div></div>
    <div class="hero-art" aria-hidden="true"><div class="orb"></div><div class="opportunity"><div class="art-icon">${icon('bag')}</div><h3>Your next chapter</h3><p>Work that works for you.</p><div class="art-tags"><span>Your skills</span><span>Your schedule</span></div><div class="art-bottom"><span>One-off to full-time</span>${icon('arrow')}</div></div><div class="float-note">A little task. A big opportunity.</div></div>
  </section>`}
  <form id="search-form" class="search-box"><div class="search-field">${icon('search')}<input name="q" aria-label="Search jobs" placeholder="${service ? 'Service, trade, or keyword' : 'Job title, keyword, or skill'}" value="${escape(filters.q)}"></div><div class="search-field location">${icon('pin')}<input name="location" aria-label="Search location" placeholder="${service ? 'Your city or area' : 'City or location'}" value="${escape(filters.location)}"></div><button class="button primary">${service ? 'Find services' : 'Find opportunities'} ${icon('arrow')}</button></form>
  <div class="quick-types"><span>Explore:</span><button class="chip ${!filters.type ? 'active' : ''}" data-type="">${service ? 'All services' : 'All work'}</button>${kindTypes().map(type => `<button class="chip ${filters.type === type ? 'active' : ''}" data-type="${escape(type)}">${escape(label(type))}</button>`).join('')}</div>
  <div class="workspace"><aside class="sidebar" aria-label="Job filters"><div class="filter-heading"><h3>Filters</h3><button class="text-button" data-reset>Reset all</button></div>
  <div class="filter-group"><h4>${service ? 'Listing type' : 'Job type'}</h4><select id="type-filter" aria-label="Job type filter">${option('', service ? 'All service types' : 'All job types', filters.type)}${kindTypes().map(type => option(type, label(type), filters.type)).join('')}</select></div>
  <div class="filter-group"><h4>Category</h4><select id="category-filter" aria-label="Category filter">${option('', 'All categories', filters.category)}${categories.map(category => option(category, category, filters.category)).join('')}</select></div>
  <div class="filter-group arrangement"><h4>${service ? 'Where the work happens' : 'Work arrangement'}</h4>${['', ...(service ? schema.postings.service.find(field => field.key === 'workplace').options : ['Remote', 'Hybrid', 'On-site'])].map(value => `<label><input type="radio" name="workplace" value="${escape(value)}"${filters.workplace === value ? ' checked' : ''}>${escape(value || 'Any')}</label>`).join('')}</div>
  <div class="poster-banner">${service ? `<h3>Run a business or offer a skill?</h3><p>Advertise your services to people nearby.</p><button class="button primary" data-post="service">Advertise your services ${icon('arrow')}</button>` : `<h3>Good people.<br>Great potential.</h3><p>Find the right person for your next project or role.</p><button class="button primary" data-post>Post a job ${icon('arrow')}</button>`}</div></aside>
  <section aria-label="Results"><div class="results-heading"><div><h2>${service ? 'Find a service provider' : 'Find your next opportunity'}</h2><p id="result-count">Finding opportunities...</p></div><select id="sort" class="sort-select" aria-label="Sort jobs">${option('newest', 'Newest first', sort)}${option('pay', 'Highest pay', sort)}</select></div><div id="job-results" class="job-list"></div><button class="button outline load-more" id="load-more" hidden>Load more</button></section></div>`
}
function renderResults() {
  const list = [...jobs]
  if (sort === 'pay') list.sort((a, b) => Number(b.fields.payMax ?? b.fields.payMin ?? -1) - Number(a.fields.payMax ?? a.fields.payMin ?? -1))
  $('#result-count').textContent = `${filters.kind === 'service' ? `${total} ${total === 1 ? 'service' : 'services'} available` : `${total} ${total === 1 ? 'opportunity' : 'opportunities'} to make your next move`}`
  $('#job-results').innerHTML = list.length ? list.map(job => card(job)).join('') : empty(
    filters.kind === 'service' ? 'No services listed yet' : 'Your next opportunity is on its way',
    Object.values(filters).some(value => !!value) ? 'Try a different keyword or reset your filters to see more opportunities.' : filters.kind === 'service' ? 'Be the first local pro to advertise your services.' : 'Be the first to post a task, a contract, or a role. Great work starts with a connection.',
    filters.kind === 'service' ? '<button class="button primary" data-post="service">Advertise your services</button>' : '<button class="button primary" data-post>Post the first job</button>'
  )
  $('#load-more').hidden = jobs.length >= total
}
async function fetchJobs(append = false) {
  const generation = ++requestGeneration
  const params = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== ''))
  params.set('sort', sort)
  const data = await api(`/jobs?${params}`)
  if (generation !== requestGeneration || !$('#job-results')) return
  jobs = append ? [...jobs, ...data.jobs] : data.jobs
  total = data.total
  renderResults()
}
async function route() {
  const generation = ++routeGeneration
  updateHeader()
  currentThread = null
  const view = location.hash.slice(1) || 'browse'
  if (view === 'browse' || view === 'services') {
    const kind = view === 'services' ? 'service' : 'work'
    if (filters.kind !== kind) filters = {kind, q: '', location: '', type: '', category: '', workplace: '', offset: 0}
    browseShell(); await fetchJobs(); return
  }
  main.innerHTML = '<p class="loading">Loading...</p>'
  if (!user && ['saved', 'mine', 'messages'].includes(view)) {
    const copy = {saved: ['Your saved opportunities', 'Sign in to save jobs and services and find them here on any visit.'], mine: ['Your listings', 'Sign in to post jobs, advertise your services and manage your listings.'], messages: ['Your conversations', 'Sign in to message posters and service providers.']}[view]
    main.innerHTML = `<div class="page-content"><div class="page-title"><h1>${copy[0]}</h1></div>${empty('A connection starts with you', copy[1], '<button class="button primary" data-login>Sign in</button>')}</div>`
    return
  }
  if (view === 'saved') {
    const data = await Promise.all([...saved].map(id => api(`/jobs/${id}`).catch(error => {
      if (error.status === 404) return null
      throw error
    })))
    const active = data.filter(Boolean)
    if (generation !== routeGeneration) return
    main.innerHTML = `<div class="page-content"><div class="page-title"><div><h1>Saved opportunities</h1><p>Keep a little room for your next big thing. Saved on this browser.</p></div></div><div class="job-list">${active.length ? active.map(job => card(job)).join('') : empty('Build your shortlist', 'Tap the bookmark on a job to keep it here. Closed jobs are no longer shown.', '<a class="button primary" href="#browse">Find work</a>')}</div></div>`
    return
  }
  if (view === 'mine') {
    jobs = await api('/mine')
    if (generation !== routeGeneration) return
    main.innerHTML = `<div class="page-content"><div class="page-title"><div><h1>Your listings</h1><p>Jobs you are hiring for and services you advertise.</p></div><button class="button primary" data-post>+ New listing</button></div><div class="job-list">${jobs.length ? jobs.map(job => card(job, true)).join('') : empty('Your first posting belongs here', 'Post a one-off task, contract, or ongoing role. All your active postings will appear here.', '<button class="button primary" data-post>Create a posting</button>')}</div></div>`
  } else if (view === 'messages') {
    main.innerHTML = `<div class="page-content"><div class="page-title"><div><h1>Your conversations</h1><p>Ask a question. Share your experience. Make a connection.</p></div></div><div class="inbox"><div class="thread-list" id="thread-list"></div><div class="conversation" id="conversation">${empty('Good work starts with a hello', 'Choose a conversation, or message a poster from a job listing.')}</div></div></div>`
    await refreshInbox()
  } else { location.hash = 'browse' }
}
async function navigate(view) {
  history.pushState(null, '', `#${view}`)
  await route()
}
async function refreshInbox() {
  if (!user) return
  const threads = await api('/threads')
  const unread = threads.reduce((sum, thread) => sum + thread.unread, 0)
  $('#unread').hidden = !unread
  $('#unread').textContent = unread
  if (!$('#thread-list')) return
  $('#thread-list').innerHTML = threads.length ? threads.map(thread => `<button class="thread-button ${currentThread === thread.id ? 'active' : ''}" data-thread="${thread.id}"><strong>${escape(thread.name)}${thread.unread ? ` <span class="badge">${thread.unread}</span>` : ''}</strong><span>${escape(thread.title)}${thread.closed ? ' (closed)' : ''}</span></button>`).join('') : '<p class="hint">No conversations yet.</p>'
}
async function conversation(thread, refresh = false) {
  currentThread = thread
  const data = await api(`/threads/${thread}/read`, {})
  if (currentThread !== thread || !$('#conversation')) return
  const draft = refresh ? $('#reply-text')?.value || '' : ''
  $('#conversation').innerHTML = `<h3>Conversation</h3><div class="chat-scroll" id="chat-scroll">${data.messages.map(message => `<div class="bubble ${message.mine ? 'mine' : ''}">${escape(message.body)}<time datetime="${escape(message.sent)}">${escape(new Date(message.sent).toLocaleString())}</time></div>`).join('')}</div>${data.closed ? '<p class="closed-note">This job is closed. Your conversation remains available, but replies are disabled.</p>' : `<form id="reply-form" class="message-form"><textarea id="reply-text" name="text" aria-label="Your message" placeholder="Write a message..." required maxlength="2000">${escape(draft)}</textarea><button class="button primary">Send</button></form>`}`
  $('#chat-scroll').scrollTop = $('#chat-scroll').scrollHeight
  await refreshInbox()
}
async function showJob(id) {
  const job = await api(`/jobs/${id}`)
  const f = job.fields
  openModal(`<h2 id="modal-title" class="detail-title">${escape(f.title || label(job.type))}</h2><p class="detail-company">${escape(f.company || '')}</p><span class="tag type-tag">${escape(label(job.type))}</span><dl class="detail-fields">${schema.postings[job.type].filter(field => !['title', 'company', 'description'].includes(field.key) && f[field.key] != null).map(field => `<div><dt>${escape(field.label)}</dt><dd>${escape(f[field.key])}</dd></div>`).join('')}</dl><section class="detail-section"><h3>${isService(job.type) ? 'About this service' : 'About the opportunity'}</h3><p class="prose">${escape(f.description || '')}</p></section><section class="detail-section">${user?.id === job.owner ? `<button class="button primary" data-edit="${job.id}">Edit this ${isService(job.type) ? 'listing' : 'posting'}</button>` : `<h3>${isService(job.type) ? 'Request a quote' : 'Say hello to the poster'}</h3><p class="hint">${isService(job.type) ? 'Describe the job, location and timing. Messages are private between you and the provider.' : 'Ask about the role or introduce yourself. Messages are private between you and the poster.'}</p>${user ? `<form id="interest-form" data-posting="${job.id}"><textarea name="text" aria-label="Message to poster" maxlength="2000" required placeholder="${isService(job.type) ? 'Hi! I need help with... It is at... I would like it done by...' : 'Hi! I\'d love to help. Here\'s a little about my experience...'}"></textarea><div class="form-actions"><button class="button primary">Send message ${icon('arrow')}</button></div></form>` : '<button class="button primary" data-login>Sign in to message</button>'}`}</section>`)
}
function fieldInput(field, value = '') {
  const key = escape(field.key), required = field.required ? ' required' : '', max = field.maxLength || 250
  let input
  if (field.type === 'select') input = `<select name="${key}"${required}><option value="">Choose...</option>${field.options.map(valueOption => option(valueOption, valueOption, String(value))).join('')}</select>`
  else if (max > 500) input = `<textarea name="${key}"${required} maxlength="${max}">${escape(value)}</textarea>`
  else input = `<input name="${key}" type="${field.type === 'number' ? 'number' : field.type === 'email' ? 'email' : 'text'}"${field.type === 'number' ? ' step="any"' : ` maxlength="${max}"`} value="${escape(value)}"${required}>`
  return `<div class="field ${max > 500 ? 'full' : ''}"><label>${escape(field.label)}${field.required ? ' *' : ''}${input}</label></div>`
}
function requireSignIn() {
  if (user) return true
  showAuth()
  return false
}
function showPost(job, preset = '') {
  if (!requireSignIn()) return
  const type = job?.type || (schema.postings[preset] ? preset : Object.keys(schema.postings)[0])
  const choices = types => types.map(value => option(value, label(value), type)).join('')
  openModal(`<h2 id="modal-title">${job ? (isService(type) ? 'Edit your service listing' : 'Edit your posting') : 'Create a listing'}</h2><p class="form-intro">Hiring for a task or role, or advertising your services? Choose the listing type, then fill in the details.</p><form id="post-form"${job ? ` data-id="${job.id}"` : ''}><div class="field"><label>Listing type<select id="post-type" name="type"${job ? ' disabled' : ''}><optgroup label="I want to hire someone">${choices(workTypes())}</optgroup><optgroup label="I offer a service">${choices(Object.keys(schema.postings).filter(isService))}</optgroup></select></label></div><div class="form-grid" id="post-fields">${schema.postings[type].map(field => fieldInput(field, job?.fields[field.key] ?? '')).join('')}</div><div class="field"><label>Optional image<input type="file" name="photo" accept="image/jpeg,image/png,image/webp"></label><p class="hint">Up to 8 MiB. ${job?.photo ? 'Leave blank to keep your current image.' : 'A logo or project photo can help your posting stand out.'}</p></div><div class="form-actions"><button type="button" class="button outline" data-dismiss>Cancel</button><button class="button primary">${job ? 'Save changes' : 'Publish listing'}</button></div></form>`)
}
function showAuth(mode = 'login') {
  auth = {mode}
  renderAuth()
}
function renderAuth() {
  const titles = {login: 'Welcome back', signup: 'Your next chapter starts here', setup: 'Set up your site operator', verify: 'Verify your session', joincode: 'Check your email', activate: 'One more email check', review: 'Complete your identity review', factor: 'Complete sign-in', linkedLogin: 'Check your email', recovery: 'Recover your account', recoveryEmail: 'Confirm recovery email'}
  let fields = ''
  if (['login', 'signup', 'setup', 'verify', 'recovery'].includes(auth.mode)) {
    fields = `${auth.mode === 'signup' ? '<label>Email address<input name="email" type="email" autocomplete="email" required></label>' : ['login', 'recovery'].includes(auth.mode) ? '<label>Email or operator handle<input name="handle" autocomplete="username webauthn" required></label>' : ''}
      ${['login', 'setup', 'verify'].includes(auth.mode) ? `<label>Operator password (operators only)<input name="password" type="password" autocomplete="${auth.mode === 'setup' ? 'new-password' : 'current-password'}"${auth.mode === 'setup' || user?.operator ? ' required' : ''}></label>` : ''}
      ${auth.mode === 'setup' ? '<label>Private setup code<input name="bootstrap" autocomplete="off" required></label><p class="hint">Retrieve this privately from the IdentityHub container. Enroll a passkey and save recovery codes after setup.</p>' : ''}
      ${auth.mode === 'recovery' ? '<label>Offline recovery code<input name="backup" autocomplete="off" required></label><label>Existing operator password (operators only)<input name="password" type="password" autocomplete="current-password"></label>' : ''}
      <p class="hint">${auth.mode === 'signup' ? 'Signup uses email verification, a passkey, and private photo ID/selfie review by the site operator. Approved adults can post and message.' : 'Passkeys stay on your device or password manager. Member sign-in does not use a password.'}</p>`
  } else if (['joincode', 'activate', 'linkedLogin', 'recoveryEmail'].includes(auth.mode)) {
    fields = '<p class="form-intro">Enter the code from your latest IdentityHub email. Codes expire after ten minutes.</p><label>Email code<input name="code" inputmode="numeric" autocomplete="one-time-code" required></label>'
  } else if (auth.mode === 'factor') {
    fields = `${auth.email ? '<label>Email verification code<input name="emailCode" inputmode="numeric" autocomplete="one-time-code" required></label>' : ''}${auth.totp ? '<label>Authenticator code<input name="totp" inputmode="numeric" autocomplete="one-time-code" required maxlength="6"></label>' : ''}`
  } else if (auth.mode === 'review') {
    fields = `<p class="form-intro">Write this challenge on paper and include it in your selfie. Your document and selfie go only to IdentityHub's private review storage, never to public job listings.</p><span class="code">${escape(auth.code)}</span><label>Display name<input name="name" maxlength="60" required></label><div class="form-grid">${schema.profile.map(field => fieldInput(field)).join('')}</div><label>Photo ID<input type="file" name="document" accept="image/jpeg,image/png,image/webp" required></label><label>Selfie with handwritten challenge<input type="file" name="selfie" accept="image/jpeg,image/png,image/webp" required></label><label class="check-label"><input type="checkbox" name="consent" required>I consent to private adult identity verification and operator review of these images.</label>`
  }
  openModal(`<h2 id="modal-title">${escape(titles[auth.mode])}</h2>${['login', 'signup', 'setup', 'recovery'].includes(auth.mode) ? `<div class="auth-tabs"><button class="button ${auth.mode === 'login' ? 'primary' : 'outline'}" data-auth="login">Sign in</button>${accountInfo.signup ? `<button class="button ${auth.mode === 'signup' ? 'primary' : 'outline'}" data-auth="signup">Create account</button>` : ''}${accountInfo.setup ? `<button class="button outline" data-auth="setup">Operator setup</button>` : ''}<button class="button outline" data-auth="recovery">Recovery</button></div>` : ''}${!accountInfo.signup && auth.mode === 'login' ? `<p class="auth-state">${accountInfo.setup ? 'The site operator must enroll before member signup opens.' : 'New signup is closed until the operator configures email delivery.'}</p>` : ''}<form id="auth-form">${fields}<div class="form-actions"><button class="button primary">${auth.mode === 'review' ? 'Submit for review' : 'Continue'}</button></div></form>`)
}
async function passkey(result, credentials = {}) {
  if (!result.options) throw new Error('Request a fresh passkey challenge.')
  const response = result.enroll ? await startRegistration({optionsJSON: result.options}) : await startAuthentication({optionsJSON: result.options})
  return account('finish', {response, ...credentials})
}
async function finishAuth(result) {
  if (result.activationRequired) { auth.mode = 'activate'; renderAuth(); return }
  if (result.factorRequired) { auth = {...auth, mode: 'factor', email: result.email, totp: result.totp}; renderAuth(); return }
  modal.close()
  auth = {}
  accountInfo = await api('/account/info')
  await refreshUser()
  await route()
  toast(user ? 'You are signed in. Welcome to Worklane.' : 'Done. Sign in with your passkey to continue.')
}
async function fileData(file, maxBytes = 8 * 1024 * 1024) {
  if (!file || !file.size) return undefined
  if (file.size > maxBytes) throw new Error('Choose an image no larger than 8 MiB.')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('Could not read the image.'))
    reader.readAsDataURL(file)
  })
}
async function submitAuth(form) {
  const data = Object.fromEntries(new FormData(form))
  if (auth.mode === 'signup') {
    await account('email', {email: data.email})
    auth.mode = 'joincode'
    renderAuth()
  } else if (['login', 'setup', 'verify'].includes(auth.mode)) {
    const result = await account('options', {mode: auth.mode, handle: data.handle})
    if (result.emailRequired) { auth = {...auth, mode: 'linkedLogin', password: data.password}; renderAuth(); return }
    if (result.passwordLogin) { await finishAuth(await account('finish', {handle: data.handle, password: data.password})); return }
    await finishAuth(await passkey(result, {password: data.password, bootstrap: data.bootstrap}))
  } else if (auth.mode === 'joincode' || auth.mode === 'linkedLogin') {
    await finishAuth(await passkey(await account('options', {mode: auth.mode === 'joincode' ? 'join' : 'linkedLogin', code: data.code}), {password: auth.password}))
  } else if (auth.mode === 'activate') {
    const result = await account('options', {mode: 'activate', code: data.code})
    auth = {mode: 'review', code: result.code}
    renderAuth()
  } else if (auth.mode === 'factor') {
    await finishAuth(await account('factor', {emailCode: data.emailCode, totp: data.totp}))
  } else if (auth.mode === 'review') {
    const documentImage = await fileData(data.document)
    const selfie = await fileData(data.selfie)
    await account('register', {
      name: data.name, fields: collectFields(schema.profile, data), consent: data.consent === 'on', photos: [],
      document: documentImage?.split(',')[1], selfie: selfie?.split(',')[1]
    })
    modal.close()
    toast('Review submitted. Once the operator approves you, sign in with your passkey.')
  } else if (auth.mode === 'recovery' || auth.mode === 'recoveryEmail') {
    if (auth.mode === 'recovery') auth.password = data.password
    const result = await account('recovery', auth.mode === 'recovery' ? {action: 'start', handle: data.handle, backup: data.backup} : {action: 'confirm', code: data.code})
    if (result.emailRequired) { auth.mode = 'recoveryEmail'; renderAuth(); return }
    await finishAuth(await passkey(result, {password: auth.password}))
  }
}
function collectFields(definitions, data) {
  return Object.fromEntries(definitions.map(field => [field.key, data[field.key] ?? '']))
}
function showProfile() {
  openModal(`<h2 id="modal-title">Your Worklane account</h2><p class="form-intro">Your profile fields are private. Conversation participants see your display name.</p><form id="profile-form"><label>Display name<input name="name" required maxlength="60" value="${escape(user.name)}"></label><div class="form-grid">${schema.profile.map(field => fieldInput(field, user.fields[field.key] ?? '')).join('')}</div><div class="form-actions"><button class="button primary">Save profile</button></div></form><div class="account-options">${user.impersonating ? '' : '<button class="button outline" data-auth="verify">Verify session</button><button class="button outline" data-devices>Devices</button><button class="button outline" data-mfa>Security & MFA</button>'}${user.operator ? '<button class="button outline" data-admin>Operator review</button><button class="button outline" data-impersonate>View as a member</button>' : user.impersonating ? '' : '<button class="button danger" data-erase>Delete account</button>'}<button class="button outline" data-logout>Sign out</button></div>`)
}
async function showImpersonate() {
  const members = await api('/admin/members')
  openModal(`<h2 id="modal-title">View as a member</h2><p class="form-intro">Act as any approved member to check their flows. Every change you make is logged and appears as that member. Account security stays locked while you do this, and the session lasts one hour.</p><div class="review-list">${members.length ? members.map(item => `<div class="review-card"><p>${escape(item.name)}</p><button class="button outline" data-view-as="${escape(item.subject)}">View as</button></div>`).join('') : '<p class="auth-state">No approved members yet.</p>'}</div>`)
}
async function showAdmin() {
  const result = await account('admin')
  openModal(`<h2 id="modal-title">Identity review</h2><p class="form-intro">Review private evidence carefully. Approval requires matching ID, selfie, handwritten challenge, and adult age. Evidence stays in IdentityHub.</p><div class="review-list">${result.pending.length ? result.pending.map(item => `<div class="review-card"><p>Submitted ${escape(new Date(item.submitted).toLocaleString())}</p><button class="button outline" data-review="${escape(item.uid)}">Review submission</button></div>`).join('') : '<p class="auth-state">No pending reviews.</p>'}</div><section class="detail-section"><h3>Member moderation</h3><form id="moderation-form"><label>IdentityHub member ID<input name="uid" required></label><label>Action<select name="action"><option value="block">Block</option><option value="release">Release</option><option value="terminate">Terminate permanently</option></select></label><label>For termination, type TERMINATE<input name="confirm" autocomplete="off"></label><div class="form-actions"><button class="button danger">Apply action</button></div></form></section>`)
}
async function showReview(uid) {
  const result = await account('review', {uid})
  openModal(`<h2 id="modal-title">Review ${escape(result.name)}</h2><p class="hint">Handwritten challenge: <strong>${escape(result.code)}</strong></p><div class="review-images"><img alt="Private document for review" src="data:image/webp;base64,${escape(result.document)}"><img alt="Private selfie for review" src="data:image/webp;base64,${escape(result.selfie)}"></div><form id="review-form" data-uid="${escape(uid)}"><div class="form-grid">${[['first', 'First name'], ['last', 'Last name'], ['dob', 'Date of birth (YYYY-MM-DD)'], ['type', 'Document type'], ['number', 'Document number'], ['country', 'Issuing country']].map(([key, text]) => `<label>${text}<input name="${key}" required></label>`).join('')}</div><label class="check-label"><input type="checkbox" name="confirm" required>I verified the ID, likeness, handwritten challenge, and adult age.</label><label class="check-label"><input type="checkbox" name="distinct">I have manually resolved a possible name/date collision as a distinct person.</label><div class="form-actions"><button class="button danger" type="button" data-reject="${escape(uid)}">Reject</button><button class="button primary">Approve</button></div></form>`)
}
async function showDevices() {
  const result = await account('devices')
  openModal(`<h2 id="modal-title">Signed-in devices</h2><p class="hint">Verify your session before revoking a device if requested.</p><div>${(result.devices || result.sessions || (Array.isArray(result) ? result : [])).map(device => `<div class="device"><span>${escape(device.device || device.label || 'Browser')}<br>${escape(device.created ? new Date(device.created).toLocaleString() : '')}</span>${device.current ? '<span class="tag">This device</span>' : `<button class="button outline" data-revoke="${escape(device.ref)}">Revoke</button>`}</div>`).join('') || '<p class="hint">No other devices.</p>'}</div>`)
}
async function showMfa() {
  const result = await account('mfa', {action: 'list'})
  openModal(`<h2 id="modal-title">Account security</h2><p class="form-intro">A passkey is always required. Sensitive changes require fresh session verification. Site MFA policy: ${escape(accountInfo.mfaPolicy || 'optional')}.</p><p class="auth-state">TOTP: ${result.totp ? 'enabled' : 'not enabled'} | Email factor: ${result.email ? 'enabled' : 'not enabled'}</p><div class="account-options"><button class="button outline" data-auth="verify">Verify session</button><button class="button outline" data-security="beginTotp">Set up authenticator</button><button class="button outline" data-security="beginEmail">Set up email factor</button><button class="button outline" data-security="codes">Generate recovery codes</button><button class="button outline" data-security="disableTotp">Disable TOTP</button><button class="button outline" data-security="disableEmail">Disable email factor</button></div>`)
}
async function securityAction(action) {
  const result = await account('mfa', {action})
  if (action === 'beginTotp' || action === 'beginEmail') {
    openModal(`<h2 id="modal-title">${action === 'beginTotp' ? 'Set up your authenticator' : 'Check your email'}</h2>${result.qr ? `<img alt="Authenticator setup QR code" src="${escape(result.qr)}"><p class="hint">Manual setup key: ${escape(result.secret)}</p>` : '<p class="hint">Enter the verification code we sent you.</p>'}<form id="security-form" data-action="${action === 'beginTotp' ? 'enableTotp' : 'enableEmail'}"><label>Verification code<input name="code" required inputmode="numeric" autocomplete="one-time-code"></label><div class="form-actions"><button class="button primary">Enable factor</button></div></form>`)
  } else if (action === 'codes') {
    openModal(`<h2 id="modal-title">Save your recovery codes</h2><p class="form-intro">Shown only once. Keep these offline in a safe place. Generating codes signs out other sessions and replaces previous codes.</p><p class="prose">${escape((result.codes || []).join('\n'))}</p>`)
  } else { toast('Security settings updated.'); await showMfa() }
}
document.addEventListener('click', async event => {
  const target = event.target.closest('button, a')
  if (!target) return
  try {
    if (target.matches('.modal-close,[data-dismiss]')) modal.close()
    else if (target.id === 'account-button') user ? showProfile() : showAuth()
    else if (target.id === 'post-button' || target.hasAttribute('data-post')) showPost(undefined, target.dataset.post || (location.hash === '#services' ? 'service' : ''))
    else if (target.hasAttribute('data-impersonate')) await showImpersonate()
    else if (target.hasAttribute('data-view-as')) {
      await api('/admin/impersonate', {subject: target.dataset.viewAs})
      modal.close(); await refreshUser(); await navigate('browse'); toast('Now viewing as this member.')
    } else if (target.hasAttribute('data-stop-impersonating')) {
      await api('/admin/stop', {}); await refreshUser(); await route(); toast('Back to your administrator account.')
    } else if (target.hasAttribute('data-login')) showAuth()
    else if (target.hasAttribute('data-auth')) showAuth(target.dataset.auth)
    else if (target.hasAttribute('data-type')) {
      filters.type = target.dataset.type; filters.offset = 0; browseShell(); await fetchJobs()
    } else if (target.hasAttribute('data-reset')) {
      filters = {kind: filters.kind, q: '', location: '', type: '', category: '', workplace: '', offset: 0}; browseShell(); await fetchJobs()
    } else if (target.hasAttribute('data-job')) await showJob(Number(target.dataset.job))
    else if (target.hasAttribute('data-edit')) showPost(await api(`/jobs/${target.dataset.edit}`))
    else if (target.hasAttribute('data-save')) {
      if (!requireSignIn()) return
      const id = Number(target.dataset.save)
      saved.has(id) ? saved.delete(id) : saved.add(id)
      try { localStorage.setItem(savedKey(), JSON.stringify([...saved])) } catch { toast('Saved for this session only. Browser storage is unavailable.') }
      target.classList.toggle('saved', saved.has(id)); target.setAttribute('aria-pressed', saved.has(id))
      target.setAttribute('aria-label', saved.has(id) ? 'Unsave job' : 'Save job')
      if (location.hash === '#saved') await route()
    } else if (target.id === 'load-more') {
      filters.offset = jobs.length; await fetchJobs(true)
    } else if (target.hasAttribute('data-close-job')) {
      const job = await api(`/jobs/${target.dataset.closeJob}`)
      openModal(`<h2 id="modal-title">Close this opportunity?</h2><p class="form-intro">It will leave public search and replies will be disabled. Existing conversations stay readable.</p><form id="close-form" data-id="${job.id}" data-type="${escape(job.type)}"><div class="form-actions"><button type="button" class="button outline" data-dismiss>Keep open</button><button class="button primary">Close job</button></div></form>`)
    } else if (target.hasAttribute('data-thread')) await conversation(Number(target.dataset.thread))
    else if (target.hasAttribute('data-logout')) { await account('logout'); modal.close(); user = null; $('#unread').hidden = true; await route() }
    else if (target.hasAttribute('data-admin')) await showAdmin()
    else if (target.hasAttribute('data-review')) await showReview(target.dataset.review)
    else if (target.hasAttribute('data-reject')) { await account('decision', {uid: target.dataset.reject, result: 'reject'}); await showAdmin() }
    else if (target.hasAttribute('data-devices')) await showDevices()
    else if (target.hasAttribute('data-revoke')) { await account('revoke', {ref: target.dataset.revoke}); await showDevices() }
    else if (target.hasAttribute('data-mfa')) await showMfa()
    else if (target.hasAttribute('data-security')) await securityAction(target.dataset.security)
    else if (target.hasAttribute('data-erase')) openModal('<h2 id="modal-title">Permanently delete your account</h2><p class="form-intro">This erases your profile, postings, conversations, and IdentityHub account. This cannot be undone.</p><form id="erase-form"><label>Type DELETE to confirm<input name="confirm" required autocomplete="off"></label><div class="form-actions"><button class="button danger">Delete permanently</button></div></form>')
  } catch (error) { errorMessage(error) }
})
document.addEventListener('change', async event => {
  try {
    const target = event.target
    if (target.id === 'post-type') {
      const previous = Object.fromEntries(new FormData($('#post-form')))
      $('#post-fields').innerHTML = schema.postings[target.value].map(field => fieldInput(field, previous[field.key] || '')).join('')
    } else if (target.id === 'sort') { sort = target.value; filters.offset = 0; await fetchJobs() }
    else if (target.id === 'type-filter' || target.id === 'category-filter' || target.name === 'workplace') {
      filters[target.id === 'type-filter' ? 'type' : target.id === 'category-filter' ? 'category' : 'workplace'] = target.value
      filters.offset = 0; browseShell(); await fetchJobs()
    }
  } catch (error) { errorMessage(error) }
})
document.addEventListener('submit', async event => {
  const form = event.target
  event.preventDefault()
  const submit = $('button:not([type="button"])', form)
  if (submit?.disabled) return
  if (submit) submit.disabled = true
  try {
    const data = Object.fromEntries(new FormData(form))
    if (form.id === 'search-form') { filters = {...filters, q: data.q, location: data.location, offset: 0}; await fetchJobs() }
    else if (form.id === 'auth-form') await submitAuth(form)
    else if (form.id === 'post-form') {
      const type = $('#post-type').value
      await api('/jobs', {type, fields: collectFields(schema.postings[type], data), id: form.dataset.id ? Number(form.dataset.id) : undefined, photo: await fileData(data.photo)})
      modal.close(); toast(form.dataset.id ? 'Posting updated.' : 'Your listing is live.'); await navigate('mine')
    } else if (form.id === 'profile-form') {
      await api('/profile', {name: data.name, fields: collectFields(schema.profile, data)})
      await refreshUser(); modal.close(); toast('Profile updated.')
    } else if (form.id === 'interest-form') {
      const {thread} = await api('/messages', {posting: Number(form.dataset.posting), text: data.text})
      modal.close(); await navigate('messages'); await conversation(thread)
    } else if (form.id === 'reply-form') {
      await api('/messages', {thread: currentThread, text: data.text}); await conversation(currentThread)
    } else if (form.id === 'close-form') {
      await api(`/jobs/${form.dataset.id}/retire`, {type: form.dataset.type}); modal.close(); toast('Job closed.'); await route()
    } else if (form.id === 'review-form') {
      const result = await account('decision', {...data, uid: form.dataset.uid, result: 'approve', confirm: data.confirm === 'on', distinct: data.distinct === 'on'})
      if (result.warning) throw new Error(result.warning)
      toast('Member approved.'); await showAdmin()
    } else if (form.id === 'moderation-form') {
      await account(data.action, {uid: data.uid, confirm: data.confirm}); toast('Moderation applied.'); await showAdmin()
    } else if (form.id === 'erase-form') {
      await account('erase', {confirm: data.confirm}); user = null; modal.close(); $('#unread').hidden = true; await route(); toast('Account deleted.')
    } else if (form.id === 'security-form') {
      await account('mfa', {action: form.dataset.action, code: data.code}); await showMfa()
    }
  } catch (error) { errorMessage(error) }
  finally { if (submit) submit.disabled = false }
})
window.addEventListener('hashchange', () => route().catch(errorMessage))
modal.addEventListener('click', event => {
  if (event.target === modal) {
    const bounds = modal.getBoundingClientRect()
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) modal.close()
  }
})
try {
  schema = await api('/schema')
  await Promise.all([
    refreshUser().catch(() => { user = null; updateHeader() }),
    api('/account/info').then(info => { accountInfo = info }).catch(() => {})
  ])
  await route()
  if (user) refreshInbox().catch(() => {})
} catch (error) {
  main.innerHTML = empty('We could not connect', error.message, '<a class="button primary" href="/">Try again</a>')
}
setInterval(async () => {
  if (document.hidden || !user || modal.open) return
  try {
    if (currentThread && location.hash === '#messages' && !$('#reply-text')?.matches(':focus')) await conversation(currentThread, true)
    else await refreshInbox()
  } catch (error) { if (error.status === 401) { user = null; updateHeader() } }
}, 15000)
