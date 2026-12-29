const $ = (s) => document.querySelector(s),
  dialog = $('dialog')
const categories = ['Dining', 'Live music', 'Arts & theater', 'Sports & outdoors', 'Other']
const symbols = ['utensils', 'music-2', 'drama', 'volleyball', 'sparkles']
const costs = ['My treat', 'Split 50/50', 'Cover your ticket']
const prompts = ['My ideal Sunday', 'My favorite NYC spot', 'Ask me about']
const pages = {
  discover: ['Discover', 'compass'],
  saved: ['Saved', 'bookmark'],
  plans: ['My plans', 'calendar-days'],
  messages: ['Messages', 'message-circle'],
}
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )
const icon = (i, c = '') => `<i data-lucide="${i}" class="${c}"></i>`
const paint = () => lucide.createIcons()
const button = (a, label, c = 'secondary', id = '') =>
  `<button type="button" class="${c}" data-action="${a}" data-id="${esc(id)}">${label}</button>`
const submit = (t) => `<button class="primary">${t}</button>`
const input = (name, label, value = '', attr = '') =>
  `<label>${label}<input required name="${name}" value="${esc(value)}" ${attr}></label>`
const select = (name, label, values, value = 0) =>
  `<label>${label}<select name="${name}">${values.map((v, i) => `<option value="${i}" ${value == i ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></label>`
const form = (a, html, cta) => `<form data-form="${a}">${html}${submit(cta)}</form>`
const fmt = (t, options) => new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York', ...options })
const time = (t) => fmt(t, { hour: 'numeric', minute: '2-digit' })
const date = (t) => fmt(t, { weekday: 'short', month: 'short', day: 'numeric' })
const iso = (t) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
const hour = 3600000
let data,
  me,
  page,
  current,
  target,
  noticeTimer,
  widget,
  tab = 0,
  busy = false
const defaults = () => ({ cat: -1, area: 0, cost: 0, days: 0, high: false })
let filters = defaults()
let featuredId
const areas = () => ['All neighborhoods', ...new Set(data.venues.map((v) => v.area).sort())]
const ranges = ['Next 14 days', 'Today', 'Tomorrow', 'This weekend', 'Next 7 days']
const venue = (e) => data.venues[e.venue]
const owner = (e) => e.host.id === me?.id
const other = (e) => (owner(e) ? e.guest : e.host)
const avatar = (p) => `<img class="avatar" alt="" src="${esc(p.photos[0])}">`
const person = (p, full = false) =>
  `<div class="person">${avatar(p)}<div>${esc(p.name)}, ${p.age}${icon('badge-check', 'verified')}${full ? `<div class="score">${icon('shield-check')} ${p.score} reliability</div>` : ''}</div></div>`
const cost = (e) =>
  `<span class="cost c${e.cost}">${icon(['gift', 'split', 'ticket'][e.cost])}${costs[e.cost]}</span>`
const meta = (e) =>
  `<div class="meta"><b>${icon(symbols[venue(e).category])}${categories[venue(e).category]}</b><i>·</i>${date(e.start)} <i>·</i> ${time(e.start)}</div>`
const locationLine = (e) =>
  `<p class="row venue">${icon('map-pin')}${esc(venue(e).name)} · ${esc(venue(e).area)}</p>`
function notify(t) {
  clearTimeout(noticeTimer)
  $('#notice').textContent = t
  noticeTimer = setTimeout(() => ($('#notice').textContent = ''), 3500)
}
let testId = sessionStorage.getItem('plusone-test')
async function api(a, b) {
  const headers = {}
  const runId = testId
  if (runId && !['options','finish','factor'].includes(a)) headers['X-PlusOne-Test'] = runId
  if (b) headers['Content-Type'] = 'application/json'
  const r = await fetch('/api/' + a, {
    method: b ? 'POST' : 'GET',
    headers,
    body: b ? JSON.stringify(b) : undefined,
  })
  const result = await r.json()
  if (runId !== testId) throw Error('')
  if (runId && (r.status === 410 || r.status === 401 || (a === 'state' && r.status === 403))) {
    sessionStorage.removeItem('plusone-test')
    location.reload()
    throw Error('')
  }
  if (r.status === 428) {
    verifyAgain(result.operator,a==='mfa')
    throw Error('')
  }
  if (!r.ok) throw Object.assign(Error(result.error), { status: r.status })
  if(result.denied)throw Error(result.denied)
  return result
}
function modal(title, content, cover = '') {
  if (widget != null) {
    window.turnstile?.remove(widget)
    widget = null
  }
  dialog.innerHTML = `${button('close', icon('x'), 'circle close')}<div class="panel">${cover}<h2 id="dialog-title">${title}</h2>${content}<p role="alert" class="error"></p></div>`
  if (!dialog.open) dialog.showModal()
  dialog.scrollTop = 0
  paint()
}
function go(to) {
  dialog.close()
  if (location.hash === '#' + to) render()
  else location.hash = to
}
function card(e) {
  const marker =
    page === 'plans'
      ? owner(e) && e.state === 'open'
        ? `${e.applicants.length} inquiries & pitches`
        : e.state === 'open'
          ? e.status
          : e.state
      : page === 'messages'
        ? `With ${esc(other(e).name)} · ${e.state}`
        : e.status || (e.boost ? 'Spotlight' : '')
  return `<article class="card">
    <div class="cover"><img src="/images/${venue(e).img}.webp" alt="">
      <div class="date"><small>${fmt(e.start, { month: 'short' })}</small>${fmt(e.start, { day: 'numeric' })}</div>
      <button class="circle ${e.saved ? 'marked' : ''}" aria-label="${e.saved ? 'Unsave' : 'Save'} ${esc(e.title)}" aria-pressed="${e.saved}" data-action="save" data-id="${e.id}">${icon('bookmark')}</button>
    </div>${marker ? `<div class="status">${marker}</div>` : ''}
    <div class="details">${meta(e)}
      ${button(page === 'messages' ? 'chat' : 'detail', esc(e.title), 'title', e.id)}
      ${locationLine(e)}<div class="foot">${person(e.host)}${cost(e)}</div>
    </div></article>`
}
function matches(e) {
  const f = filters,
    v = venue(e),
    t = Date.now()
  const days = [
    true,
    iso(e.start) === iso(t),
    iso(e.start) === iso(t + 24 * hour),
    ['Sat', 'Sun'].includes(fmt(e.start, { weekday: 'short' })) && e.start < t + 7 * 24 * hour,
    e.start < t + 7 * 24 * hour,
  ]
  return (
    e.state === 'open' &&
    !owner(e) &&
    days[f.days] &&
    (!f.area || v.area === areas()[f.area]) &&
    (!f.cost || e.cost === f.cost - 1) &&
    (f.cat < 0 || v.category === f.cat) &&
    (!f.high || e.host.score > 90)
  )
}
const eligiblePick = (e) => !e.status && e.start > Date.now()
function planTicket(pick) {
  const label = data.demo || data.preview ? 'Sample plan' : 'Featured plan'
  return button('detail',
    `<span class="stub">${fmt(pick.start, { month: 'short' })}<strong>${fmt(pick.start, { day: 'numeric' })}</strong></span>
     <span class="pick-info"><span>${label} · ${time(pick.start)} ET</span>
     <b>${esc(pick.title)}</b>${esc(venue(pick).area)}</span>${icon('arrow-right')}`, 'ticket-pick', pick.id)
}
function spotlight(items) {
  const picks = items.filter(eligiblePick)
  const pick = picks.find((e) => e.id === featuredId) || picks[0]
  featuredId = pick?.id
  if (!pick && data.events.length) return ''
  const place = pick && venue(pick)
  return `<section class="spotlight" aria-labelledby="spotlight-heading">
    <img class="spotlight-photo" src="/images/${place?.img ?? 18}.webp" alt="" fetchpriority="high">
    <div class="spotlight-copy">
      <div class="row">${icon('ticket')} PlusOne · New York City</div>
      <h1 id="spotlight-heading">Great plans.<br><em>Better together.</em></h1>
      <p>Have a spare ticket? Looking for a dinner companion? Meet someone who’s excited about the same plan.</p>
      <div class="spotlight-actions">
        ${picks.length > 1 ? button('shufflePlan', icon('shuffle') + 'Surprise me', 'primary') :
          pick ? button('detail', 'See the plan' + icon('arrow-right'), 'primary', pick.id) : ''}
        ${button('howItWorks', 'How it works' + icon('arrow-up-right'), 'learn')}
      </div>
    </div>
    ${pick ? `<div class="spotlight-pick" aria-live="polite" aria-atomic="true">${planTicket(pick)}</div>` : ''}
  </section>`
}
function render() {
  if (!data) return
  page = Object.hasOwn(pages, location.hash.slice(1)) ? location.hash.slice(1) : 'discover'
  $('nav').innerHTML = Object.entries(pages)
    .map(([k, [name, i]]) => `<a href="#${k}" class="${page === k ? 'active' : ''}">${icon(i)}${name}</a>`)
    .join('')
  $('#account').innerHTML =
    (me?.admin&&!data.demo?button('admin','Admin console','primary'):button('create', icon('plus') + 'Host an event', 'primary')) +
    (me
      ? button('profile', avatar(me) + icon('chevron-down') + '<span hidden>Profile</span>', 'tiny')
      : button('login', 'Sign in', ''))
  $('#account button:last-child').ariaLabel = me ? 'Profile' : 'Sign in'
  let controls = '',
    items = data.events,
    title = pages[page][0]
  if (page === 'discover') {
    title = 'Discover events'
    controls = `<div class="row">${button('area', icon('map-pin') + esc(filters.area ? areas()[filters.area] : 'New York City') + icon('chevron-down', 'tiny'), 'pill')}
      ${button('range', icon('calendar-days') + ranges[filters.days] + icon('chevron-down', 'tiny'), 'pill')}</div>`
    items = items.filter(matches)
  } else if (page === 'saved') items = items.filter((e) => e.saved)
  else if (page === 'plans') items = items.filter((e) => [owner(e), e.status && !owner(e), e.guest][tab])
  else
    items = items.filter(
      (e) =>
        e.guest &&
        ['confirmed', 'completed', 'matched'].includes(e.state) &&
        e.start + (72 + e.hours) * hour > Date.now(),
    )
  const pills =
    page === 'discover'
      ? ['All events', ...categories]
          .map((c, i) =>
            button(
              'category',
              icon(i ? symbols[i - 1] : 'layout-grid') + c,
              'pill ' + (filters.cat === i - 1 ? 'selected' : ''),
              i - 1,
            ),
          )
          .join('') +
        button(
          'filters',
          icon('sliders-horizontal') + 'Filters' + (filters.cost || filters.high || filters.area ? ' •' : ''),
          'pill',
        )
      : page === 'plans'
        ? ['Hosting', 'Q&A & pitches', 'Matches']
            .map((c, i) => button('tab', c, 'pill ' + (i === tab ? 'selected' : ''), i))
            .join('')
        : ''
  const feature = page === 'discover' && !data.viewing && !data.testing && (!me?.admin || data.demo)
    ? spotlight(items) : ''
  const heading = feature ? `<h2>${title}</h2>` : `<h1>${title}<span>.</span></h1>`
  const blank =
    !me && page !== 'discover'
      ? `<p>Sign in to see your ${page === 'plans' ? 'plans' : page === 'saved' ? 'saved events' : 'messages'}.</p>${button('login', 'Sign in', 'primary')}`
      : `<p>${page === 'discover' ? 'No events match these filters.' : page === 'messages' ? 'Chat opens when a host accepts a pitch.' : page === 'saved' ? 'Bookmark events to find them here.' : 'No plans here yet.'}</p>${button('reset', page === 'discover' ? 'Clear filters' : 'Discover events', 'primary')}`
  $('#main').innerHTML =
    (data.testing
      ? `<aside class="testing row between"><div><b>Testing as ${esc(me.name)}</b><br>Isolated · All actions audited · Ends ${time(data.testing.expires)} ET</div>${button('endTest', 'Return to admin', 'secondary')}</aside>`
      : '') +
    `${data.viewing ? `<div class="status row between">Read-only · Viewing as ${esc(me.name)} ${button('exitView', 'Return to admin', 'secondary')}</div>` : ''}${feature}<div class="toolbar"><div>${heading}${page === 'discover' && !feature ? '<p>Find a plan you love and be someone’s plus-one.</p>' : page === 'plans' && me ? `<p>${usage()}</p>` : ''}</div>${controls}</div>
    ${pills ? `<div class="filters">${pills}</div>` : ''}
    <section class="grid">${items.map(card).join('') || `<div class="empty">${blank}</div>`}</section>
    <footer>${data.demo ? 'Local demo · Sample accounts and events · No real charges' : data.preview ? 'Sample events · Operator setup required.' : 'PlusOne · New York City'} · ${button('privacy', 'Privacy & safety', '')}</footer>`
  paint()
}
function usage() {
  return me.pass
    ? 'Plus-One Pass · Unlimited pitches'
    : `${me.used} of ${me.limit} pitches used this rolling ${me.period} · ${me.pending} of 3 pending`
}
async function refresh() {
  data = await api('state')
  me = data.me
  render()
}
function pick(type) {
  const area = type === 'area'
  modal(
    area ? 'New York City' : 'When are you free?',
    (area ? areas() : ranges)
      .map((v, i) =>
        button(
          area ? 'setArea' : 'setRange',
          esc(v),
          'pill ' + (filters[area ? 'area' : 'days'] === i ? 'selected' : ''),
          i,
        ),
      )
      .join(''),
  )
}
function filterPanel() {
  modal(
    'Filters',
    form(
      'filter',
      select('area', 'Neighborhood', areas(), filters.area) +
        select('cost', 'Cost split', ['All costs', ...costs], filters.cost) +
        select('days', 'Date', ranges, filters.days) +
        (me?.pass
          ? select('high', 'Host reliability', ['Any score', 'Above 90'], Number(filters.high))
          : button('pass', icon('sparkles') + 'More with Plus-One Pass', '')),
      'Show events',
    ) + button('reset', 'Reset filters', ''),
  )
}
function create() {
  modal(
    'Host an event',
    form(
      'create',
      input('title', 'Event title', '', 'maxlength="65" placeholder="Dinner for two"') +
        select('cat', 'Category', categories) +
        `<label>Public venue<select required name="venue"></select></label>
    <div class="row">${input('date', 'Date', iso(Date.now() + 24 * hour), `type="date" min="${iso(Date.now())}" max="${iso(Date.now() + 336 * hour)}"`)}
    ${input('time', 'Start (New York)', '19:00', 'type="time"')}</div>` +
        input('hours', 'Duration in hours', 2, 'type="number" min="1" max="12"') +
        select('cost', 'Cost split', costs) +
        input(
          'prompt',
          'Question for your plus-one',
          '',
          'maxlength="160" placeholder="What’s your favorite dish?"',
        ) +
        '<small>Choose a time 6 hours to 14 days ahead. The street address is shared after both people confirm.</small>',
      'Publish event',
    ),
  )
  const cat = $('[name=cat]')
  $('dialog form button:not([type=button])').insertAdjacentHTML('beforebegin',`<label>Optional reservation screenshot<input name="proof" type="file" accept="image/png,image/jpeg,image/webp"></label><small>Scanned locally for venue, date and booking reference. The image and its text stay on this device. Not proof of ownership.</small>`)
  cat.onchange = () =>
    ($('[name=venue]').innerHTML = data.venues
      .map((v, i) =>
        v.category == cat.value ? `<option value="${i}">${esc(v.name)} · ${esc(v.area)}</option>` : '',
      )
      .join(''))
  cat.onchange()
}
const bio = (p) =>
  `<div class="photos">${p.photos.map((x) => `<img src="${esc(x)}" alt="${esc(p.name)}">`).join('')}</div>` +
  p.prompts.map((v, i) => `<div><b>${prompts[i]}</b><p>${esc(v)}</p></div>`).join('') +
  (p.fields || []).map((v) => `<div><b>${esc(v.label)}</b><p>${esc(v.value)}</p></div>`).join('')
function detail(e) {
  current = e.id
  let controls = ''
  if (owner(e) && e.state === 'open') {
    controls =
      `<h3>Inquiries & pitches (${e.applicants.length})</h3>` +
      e.applicants
        .map(
          (p) => `<div class="box stack">
      ${person(p.person, true)}${p.priority ? '<small>Plus-One Pass</small>' : ''}
      <p>${esc(p.pitch) || 'Private inquiry · No request yet'}</p><details><summary>View profile</summary>${bio(p.person)}</details>${questionButton(p.questions, p.uid, p.status)}
      <div class="row">${button('reject', 'Decline', 'secondary', p.uid)}${p.status === 'pending' ? button('accept', 'Accept', 'primary', p.uid) : ''}</div>
      ${button('report', 'Report', 'danger', p.uid)}${button('blockMember','Block member','danger',p.uid)}</div>`,
        )
        .join('') +
      (e.boost
        ? '<p>Spotlight active</p>'
        : button('boost', icon('sparkles') + 'Spotlight for 12 hours · $4.99')) +
      button('cancel', 'Cancel event', 'danger')
  } else if (e.guest) {
    controls =
      `<h3>${esc(e.state)} · ${esc(other(e).name)}</h3>` +
      (owner(e) ? person(e.guest, true) : '') +
      logistics(e) +
      (['matched', 'confirmed', 'completed'].includes(e.state)
        ? button('chat', icon('message-circle') + 'Open chat', 'primary', e.id)
        : '') +
      button('report', 'Report a safety concern', 'danger', other(e).id)
  } else if (e.status && e.status !== 'inquiry') {
    controls =
      `<p>Your pitch · ${e.status}${e.seen ? ' · Viewed' : ''}</p><p>${esc(e.pitch)}</p>` +
      (e.status === 'pending'
        ? questionButton(e.questions, me.id, e.status) + button('withdraw', 'Withdraw pitch')
        : '')
  } else if (e.state === 'open') {
    controls = !me
      ? button('login', 'Sign in to pitch', 'primary')
      : !me.pass && (me.used >= me.limit || me.pending >= 3)
        ? `<p>${usage()}</p>` + button('pass', 'Get unlimited pitches', 'primary')
        : form(
            'pitch',
            `<label>Your pitch<textarea name="pitch" maxlength="250" required placeholder="Answer ${esc(e.host.name)}’s question…"></textarea></label>
      <div class="row between"><small>${usage()}</small><small id="count">0 / 250</small></div>`,
            'Send pitch',
          )
    if (me)
      controls =
        (e.status === 'inquiry'
          ? questionButton(e.questions, me.id, e.status) + button('leave', 'End inquiry without applying', '')
          : button('questions', icon('messages-square') + 'Ask before applying', 'secondary', me.id)) +
        '<small>Private Q&A is optional and free. Submitting your pitch closes Q&A and counts as one request.</small>' +
        controls +
        button('report', 'Report listing', 'danger', e.host.id)
  } else controls = `<p>Event ${e.state}</p>`
  if(me&&!owner(e)&&(!me.admin||data.demo))controls+=button('blockMember','Block member','danger',e.host.id)
  if(owner(e)&&e.guest)controls+=button('blockMember','Block member','danger',e.guest.id)
  if(e.screened)controls='<small>Reservation screened locally · Not issuer verified</small>'+controls
  modal(
    esc(e.title),
    meta(e) +
      locationLine(e) +
      `<p>${e.hours} hr · New York time</p><div class="row between">${person(e.host, true)}${cost(e)}</div>
    <details><summary>About ${esc(e.host.name)}</summary>${bio(e.host)}</details>
    <div class="box"><b>${esc(e.host.name)} asks</b><p>${esc(e.prompt)}</p></div>${controls}`,
    `<div class="cover"><img alt="" src="/images/${venue(e).img}.webp"></div>`,
  )
  if ($('#count'))
    $('textarea').oninput = (ev) => ($('#count').textContent = `${ev.target.value.length} / 250`)
}
function logistics(e) {
  if (e.state === 'matched')
    return (
      `<p>Confirm by ${date(e.deadline)}, ${time(e.deadline)} ET.</p>` +
      (e.confirmed ? '<b>Waiting for your plus-one</b>' : button('confirm', 'Confirm logistics', 'dark')) +
      button('cancel', 'Cancel plan', 'danger')
    )
  if (e.state === 'confirmed')
    return (
      `<b>${esc(e.address)}, NYC</b><p>Check in within 100 m and 45 minutes of the start.</p>` +
      (e.checked ? '<b>Waiting for your plus-one</b>' : button('check', icon('map-pin') + 'Check in')) +
      (data.testing
        ? ''
        : owner(e)
          ? button('qr', icon('qr-code') + 'Show mutual check-in code')
          : '<small>Or scan your host’s QR code with your phone camera.</small>') +
      (data.testing ? '' : button('share', icon('share-2') + 'Share safety details')) +
      button('cancel', 'Cancel plan', 'danger')
    )
  if (e.state === 'completed' && !e.rated)
    return form(
      'feedback',
      ['Identity accuracy', 'Punctuality', 'Conduct']
        .map((x, i) => select('r' + i, x, [1, 2, 3, 4, 5], 4))
        .join(''),
      'Send private feedback',
    )
  return ''
}
function thread(e) {
  return (
    e.messages
      .map(
        (m) =>
          `<div class="bubble ${m.uid === me.id ? 'mine' : ''}">${esc(m.body)}<br><small>${time(m.at)}${m.uid === me.id && m.seen ? ' · Read' : ''}</small></div>`,
      )
      .join('') || '<p class="muted">Say hello and coordinate your arrival.</p>'
  )
}
function chat(e) {
  current = e.id
  modal(
    esc(e.title),
    person(other(e), true) +
      logistics(e) +
      `<div class="thread stack">${thread(e)}</div>` +
      form('message', input('message', 'Message', '', 'maxlength="1000" autocomplete="off"'), 'Send') +
      button('report', 'Report a safety concern', 'danger', other(e).id),
  )
  $('.thread').scrollTop = $('.thread').scrollHeight
  $('[name=message]').focus()
}
function customFields(profile) {
  return data.fields
    .map(
      (f) => `<label>${esc(f.label)} · optional, public<small>${esc(f.description)}</small>
    <input maxlength="160" name="field-${f.id}" value="${esc(profile?.fields.find((v) => v.fid === f.id)?.value)}"></label>`,
    )
    .join('')
}
function fields() {
  return (
    input('name', 'First name', me?.name, 'maxlength="30"') +
    (!me
      ? `<label>Sex<select name="sex"><option>Female</option><option>Male</option><option>Intersex</option></select></label>`
      : '') +
    input('preference', 'Interested in', me?.preference, 'maxlength="80"') +
    prompts.map((p, i) => input('p' + i, p, me?.prompts[i], 'maxlength="160"')).join('') +
    customFields(me)
  )
}
function profile() {
  if(me.admin&&!data.demo)return modal('Operator',button('admin','Admin console','primary')+button('devices','Security & sessions')+button('logout','Sign out'))
  modal(
    'Your profile',
    person(me, true) +
      `<p>${usage()}</p>` +
      (!data.testing?button('devices',icon('shield-check')+'Security & sessions'):'')+
      button('blocks','Blocked members')+
      button('edit', 'Edit profile') +
      button('pass', icon('sparkles') + 'Plus-One Pass') +
      (data.testing ? '' : button('export', 'Export my data')) +
      button('privacy', 'Privacy & safety') +
      (me.admin ? button('admin', icon('shield-check') + 'Admin console') : '') +
      (data.testing
        ? button('endTest', 'Return to admin')
        : data.demo
          ? `<h3>Local demo</h3><p>Sample accounts only. Switch profiles to try both sides of a match.</p>` +
            data.accounts
              .map((a) =>
                button('switch', esc(a.name) + (a.id === me.id ? ' · current' : ''), 'secondary', a.id),
              )
              .join('')
          : button('logout', 'Sign out') + button('erase', 'Delete account', 'danger')),
  )
}
function mountTurnstile() {
  if(!data.site)return
  const mount = () => {
    if ($('#human')) widget = turnstile.render('#human', { sitekey: data.site, action:'register', size: 'flexible' })
  }
  if (window.turnstile) mount()
  else {
    const script = document.createElement('script')
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    script.onload = mount
    script.onerror = () => ($('.error').textContent = 'Human verification could not load. Please retry.')
    document.head.append(script)
  }
}
async function gps() {
  const { coords } = await new Promise((ok, fail) =>
    navigator.geolocation.getCurrentPosition(ok, fail, { enableHighAccuracy: true, timeout: 15000 }),
  )
  return { lat: coords.latitude, lng: coords.longitude }
}
function download(result) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'plusone.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
async function send(a, b = {}, next = '', msg = '') {
  await api(a, { id: current, ...b })
  await refresh()
  const e = data.events.find((v) => v.id === current)
  if (next === 'chat') chat(e)
  else if (next === 'detail') detail(e)
  else if (next) go(next)
  else dialog.close()
  if (msg) notify(msg)
}
function questionButton(q, id, status) {
  if (status === 'pending') return q.length ? button('questions', 'Review Q&A', 'secondary', id) : ''
  const count = q.filter((x) => x.author !== me.id && !x.answer).length
  return button(
    'questions',
    icon('messages-square') + 'Private Q&A' + (count ? ` · ${count} to answer` : ' · 3 each'),
    'secondary',
    id,
  )
}
function questions(e, id) {
  target = id
  const p = owner(e) ? e.applicants.find((x) => x.uid === id) : null
  const list = (p ? p.questions : e.questions) || []
  const status = p ? p.status : e.status
  const closed = status === 'pending'
  const name = esc((p ? p.person : e.host).name)
  const left = 3 - list.filter((x) => x.author === me.id).length
  modal(
    `Q&A with ${name}`,
    closed
      ? `<p>Request submitted. Q&A is closed.</p>` +
          list
            .map(
              (q) =>
                `<div class="box"><b>${q.author === me.id ? 'You' : name} asked</b><p>${esc(q.question)}</p><p>${esc(q.answer || 'No reply')}</p></div>`,
            )
            .join('') +
          button('detail', 'Back to request', 'secondary', e.id)
      : `<p>Each of you can ask up to 3 questions before applying. Replies don’t count. No request has been submitted.</p>` +
          list
            .map(
              (q) =>
                `<div class="box"><b>${q.author === me.id ? 'You' : name} asked</b><p>${esc(q.question)}</p>` +
                (q.answer
                  ? `<p><b>${q.author === me.id ? name : 'You'}:</b> ${esc(q.answer)}</p>`
                  : q.author === me.id
                    ? '<small>Waiting for a reply</small>'
                    : form(
                        'answer',
                        `<input type="hidden" name="question" value="${q.id}">${input('text', 'Your answer', '', 'maxlength="250"')}`,
                        'Reply',
                      )) +
                '</div>',
            )
            .join('') +
          (left
            ? form(
                status ? 'ask' : 'inquire',
                input('text', `Your question · ${left} left`, '', 'maxlength="250"'),
                'Ask question',
              )
            : '<p>You’ve asked all 3 questions.</p>') +
          button('detail', p ? 'Back to event' : 'Review event & apply', 'secondary', e.id) +
          (p
            ? button('reject', 'Decline inquiry', 'danger', id)
            : status
              ? button('leave', 'End without applying', 'danger')
              : ''),
  )
}
const selected = () => data.events.find((e) => e.id === current)
async function testLog(before, polls = false) {
  const entries = await api('testLog', { before: Number(before) || undefined, polls })
  modal(
    'Impersonation audit',
    `<p>Newest first · UTC · ${polls ? 'Includes automatic refreshes' : 'Automatic refreshes hidden'}</p>` +
      button(polls ? 'testLog' : 'withPolls', polls ? 'Hide refreshes' : 'Include refreshes') +
      (entries
        .slice(0, 50)
        .map(
          (
            x,
          ) => `<details class="box"><summary><b>${esc(x.action)}</b> · ${x.status === 200 ? 'OK' : 'Failed ' + x.status}
      <br><small>${new Date(x.at).toISOString()} · ${esc(x.actor?.slice(0, 8))} → ${esc(x.target?.slice(0, 8))}</small></summary>
      <p>Admin: ${esc(x.actor)}<br>Profile: ${esc(x.target)}<br>Run: ${esc(x.run)}<br>Resource: ${esc(x.resource || '—')}<br>Participant: ${esc(x.participant || '—')}</p></details>`,
        )
        .join('') || '<p>No testing activity yet.</p>') +
      (entries.length > 50
        ? button(polls ? 'withPolls' : 'testLog', 'Older actions', 'secondary', entries[49].seq)
        : '') +
      button('admin', 'Back to admin'),
  )
}
async function adminPanel(search = '') {
  const r = await api('admin', { search })
  modal(
    'Admin console',
    `${!data.demo?`<h3>Identity review (${r.pending.length})</h3>${r.pending.map(p=>button('review','Review '+p.uid.slice(0,8)+' · '+date(p.submitted),'secondary',p.uid)).join('')}`:''}
    <details><summary>Security alerts (${r.alerts.length})</summary>${r.alerts.map(x=>`<p>#${x.id} · ${esc(x.kind)} · ${esc(x.uid?.slice(0,8))} · ${date(x.at)} ${time(x.at)}</p>`).join('')}</details>
    <div class="row">${button('testProfile', 'Add test account')}${button('addField', 'Add profile field')}</div>
    ${button('testLog', icon('history') + 'Impersonation audit')}
    <small>View as is read-only. Test as opens an isolated copy for 30 minutes. Test profiles share a separate marketplace. All test actions are logged.</small>
    <details><summary>Profile fields (${data.fields.length})</summary>${data.fields.map((f) => `<p><b>${esc(f.label)}</b> · ${esc(f.description)}</p>`).join('')}</details>
    <details><summary>Reports (${r.reports.length})</summary>${r.reports.map((p) => `<div class="box"><p>${esc(p.reason)}</p>${button('findUser', 'Review ' + esc(p.target.slice(0, 8)), 'secondary', p.target)}</div>`).join('')}</details>
    <details><summary>Activity · last 7 days</summary>${r.activity.map((p) => `<p>${esc(p.uid.slice(0, 8))} · ${esc(p.action)} × ${p.count} · ${date(p.latest)} ${time(p.latest)}</p>`).join('')}</details>
    <details><summary>Admin audit log</summary>${r.log.map((p) => `<p>${esc(p.actor.slice(0, 8))} · ${esc(p.action)} · ${esc(p.target.slice(0, 8))} · ${date(p.at)} ${time(p.at)}</p>`).join('')}</details>
    ${form('search', '<input name="search" placeholder="Name, ID or email" aria-label="Account search" value="' + esc(search) + '">', 'Search accounts')}
    ${
      r.users
        .map(
          (
            p,
          ) => `<div class="box stack"><b>${esc(p.name)}, ${p.age} ${p.test ? '· Test' : ''} ${p.blocked ? '· Blocked' : ''}</b>
      <small>${esc(p.email || '')} · ${esc(p.id.slice(0, 8))}</small>${
        p.id === me.id
          ? 'Your account'
          : `<div class="row">
      ${p.blocked ? '' : button('startTest', 'Test as', 'primary', p.id)}${button('viewAs', 'View as', 'secondary', p.id)}${button(p.blocked ? 'release' : 'block', p.blocked ? 'Unblock' : 'Block', 'secondary', p.id)}
      ${button('terminate', 'Terminate', 'danger', p.id)}</div>`
      }</div>`,
        )
        .join('') || '<p>No accounts found.</p>'
    }`,
  )
}
async function click(a, id) {
  if (a === 'endTest') {
    await api('endTest', {})
    testId = null
    sessionStorage.removeItem('plusone-test')
    dialog.close()
    data = me = current = target = null
    filters = defaults()
    tab = 0
    history.replaceState(null, '', '/#discover')
    $('#account').replaceChildren()
    $('#main').textContent = 'Returning to admin…'
    await refresh()
    return adminPanel()
  }
  if (data?.testing && a !== 'close') await api('ui', { control: a, id })
  if (a === 'close') return dialog.close()
  if (data.viewing) {
    if (a === 'exitView') {
      await refresh()
      go('discover')
      return adminPanel()
    }
    if (a === 'profile') return modal(esc(me.name), person(me, true) + `<p>${usage()}</p>` + bio(me))
    if (a === 'detail' || a === 'chat') {
      const e = data.events.find((x) => x.id === id)
      return modal(
        esc(e.title),
        meta(e) +
          locationLine(e) +
          person(e.host, true) +
          '<p>Read-only preview. Private messages and applications are hidden.</p>',
      )
    }
    if (!['category', 'tab', 'reset', 'area', 'range', 'setArea', 'setRange', 'filters'].includes(a))
      throw Error('Read-only preview. Return to admin to make changes.')
  }
  if (a === 'login') return login()
  if(a.startsWith('security')&&!data.demo&&!data.testing)return securityClick(a,id)
  if(a==='join')return join()
  if(a==='devices'||a==='revoke')return devices(id)
  if(a==='review')return reviewIdentity(id)
  if(a==='rejectIdentity'){await api('decision',{uid:id,result:'reject'});return adminPanel()}
  if(a==='blocks')return modal('Blocked members',(me.blocks||[]).map(x=>button('unblockMember','Unblock '+esc(x.name),'secondary',x.id)).join('')||'<p>No blocked members.</p>')
  if(a==='blockMember')return modal('Block this member?','<p>This hides both profiles from each other, ends active plans together without a penalty and stops contact. Unblocking won’t restore cancelled plans.</p>'+button('doBlock','Block and end contact','primary',id))
  if(a==='doBlock'||a==='unblockMember')return send(a==='doBlock'?'blockMember':a,{uid:id},'discover',a==='doBlock'?'Member blocked':'Member unblocked')
  if (a === 'privacy')
    return modal(
      'Privacy & safety',
      `<p>Only meet at public venues. Never send money or ticket codes. Report safety concerns from the event.</p>
    <p>When configured, Cloudflare screens signup for automation. A local operator reviews your private ID and selfie. Only your separate profile photos, first name, age, prompts and reliability are shown to members.</p>
    <p>For abuse prevention, we retain action times, pseudonymous network identifiers and duplicate pitch signals for seven days. Unusual activity may require another check. GPS is requested only when you check in or share your location.</p>
    <p>Chats and Q&A are removed 72 hours after the event ends. Export or erase your data from your profile.</p>`,
    )
  if (a === 'shufflePlan') {
    const alternatives = data.events.filter((e) => matches(e) && eligiblePick(e) && e.id !== featuredId)
    if (!alternatives.length) return render()
    const next = alternatives[Math.floor(Math.random() * alternatives.length)]
    featuredId = next.id
    $('.spotlight-photo').src = `/images/${venue(next).img}.webp`
    $('.spotlight-pick').innerHTML = planTicket(next)
    return paint()
  }
  if (a === 'howItWorks') {
    return modal('How PlusOne works',
      `<div class="box"><b>1. Start with a plan</b><p>Browse by date, neighborhood or budget. Have an extra seat? Host an event and tell people who’s paying.</p></div>
       <div class="box"><b>2. Break the ice</b><p>Ask each other up to three questions before applying. You can walk away without using a request.</p></div>
       <div class="box"><b>3. Make it a date</b><p>Send a pitch if it feels right. If the host accepts, chat privately, confirm the details and meet in public.</p></div>
       ${data.demo || data.preview ? '<p>These are sample events, not live invitations.</p>' : ''}
       ${button('browsePlans', 'Explore events' + icon('arrow-down'), 'dark')}`)
  }
  if (a === 'browsePlans') {
    dialog.close()
    $('.toolbar').scrollIntoView({ block: 'start' })
    return $('.toolbar button').focus({ preventScroll: true })
  }
  if (a === 'category') {
    filters.cat = +id
    return render()
  }
  if (a === 'tab') {
    tab = +id
    return render()
  }
  if (a === 'reset') {
    filters = defaults()
    return go('discover')
  }
  if (a === 'area' || a === 'range') return pick(a)
  if (a === 'setArea' || a === 'setRange') {
    filters[a === 'setArea' ? 'area' : 'days'] = +id
    return go('discover')
  }
  if (a === 'filters') return filterPanel()
  if (a === 'detail') {
    current = id
    if (me)
      await api(
        owner(selected()) && selected().applicants.length && selected().state === 'open'
          ? 'view'
          : 'openEvent',
        { id },
      )
    return detail(selected())
  }
  if (!me) return login()
  if (a === 'profile') return profile()
  if (a === 'create') return create()
  if (a === 'save') {
    const e = data.events.find((x) => x.id === id)
    return send('save', { id, saved: !e.saved }, '', e.saved ? 'Removed from saved' : 'Event saved')
  }
  if (a === 'switch') {
    tab = 0
    filters = defaults()
    return send(a, { uid: id }, 'discover', 'Demo profile switched')
  }
  if (a === 'chat') {
    current = id
    await api('read', { id })
    return chat(selected())
  }
  if (a === 'questions') return questions(selected(), id)
  if (a === 'leave')
    return modal(
      'End this inquiry?',
      '<p>No request will be used. You won’t be able to apply to this event later.</p>' +
        button('proceed', 'End inquiry', 'primary', 'withdraw') +
        button('close', 'Keep open', ''),
    )
  if (a === 'edit') return modal('Edit profile', form('edit', fields(), 'Save profile'))
  if (a === 'export') return download(await api('export', {}))
  if (a === 'logout') return send(a, {}, 'discover')
  if (a === 'erase')
    return modal(
      'Delete account',
      form(
        'erase',
        input('confirm', 'Type DELETE to permanently erase your account and plans'),
        'Delete permanently',
      ),
    )
  if (a === 'confirm') return send(a, {}, 'detail')
  if (a === 'accept') {
    tab = 2
    return send(a, { uid: id }, 'chat')
  }
  if (a === 'reject') return send(a, { uid: id }, 'detail')
  if (a === 'withdraw' || a === 'cancel')
    return modal(
      a === 'cancel' ? 'Cancel this plan?' : 'Withdraw pitch?',
      `<p>${a === 'cancel' ? 'Cancelling a match less than 12 hours before the start costs 15 reliability points.' : 'This request will still count toward your allowance.'}</p>` +
        button('proceed', 'Yes, continue', 'primary', a) +
        button('close', 'Go back'),
    )
  if (a === 'proceed') return send(id, {}, 'plans')
  if (a === 'report') {
    target = id
    return modal(
      'Report a safety concern',
      form(
        'report',
        '<label>Describe the incident<textarea name="reason" required maxlength="500"></textarea></label>',
        'Send private report',
      ),
    )
  }
  if (a === 'check') return send(a, await gps(), 'detail')
  if (a === 'qr') {
    const { image } = await api('qr', { id: current })
    return modal(
      'Check in together',
      `<p>Have your plus-one scan this code while you’re together. This checks both of you in. The code expires within two minutes.</p><img alt="Mutual check-in code" src="${image}">` +
        button('qr', 'Refresh code'),
    )
  }
  if (a === 'scan') return send('scan', { code: id }, 'detail')
  if (a === 'share') {
    const e = selected(),
      { lat, lng } = await gps()
    const text = `Meeting ${other(e).name}, ${other(e).age} for ${e.title} at ${venue(e).name}, ${e.address}, NYC, ${date(e.start)} ${time(e.start)} ET for ${e.hours}h. Current location: https://maps.google.com/?q=${lat},${lng}`
    if (navigator.share) return navigator.share({ text })
    await navigator.clipboard.writeText(text)
    return modal(
      'Safety details copied',
      'Paste into a message to a trusted contact. The location is a snapshot.',
    )
  }
  if(!data.demo&&['pass','boost','purchase'].includes(a))return modal('Billing disabled','No payment provider is connected.')
  if (a === 'pass')
    return modal(
      'Plus-One Pass',
      `<p>Unlimited pitches, priority placement, reliability filtering, pitch views and read receipts.</p><b>$19.99 per month</b>` +
        (button(
              'purchase',
              data.demo ? (me.pass ? 'Disable demo Pass' : 'Try demo Pass') : 'Subscribe',
              'primary',
              'pass',
            )),
    )
  if (a === 'boost')
    return modal(
      'Spotlight',
      'Pin your listing for 12 hours.' +
        button('purchase', data.demo ? 'Try demo boost' : 'Buy for $4.99', 'primary', 'boost'),
    )
  if (a === 'purchase') {
    if (data.demo) return send(id === 'pass' ? 'demoPass' : 'demoBoost', {}, '', 'Demo updated')
  }
  if (a === 'admin' || a === 'findUser') return adminPanel(id)
  if (a === 'testLog' || a === 'withPolls') return testLog(id, a === 'withPolls')
  if (a === 'startTest') {
    const result = await api(a, { uid: id })
    testId = result.testing.id
    sessionStorage.setItem('plusone-test', testId)
    data = result
    me = data.me
    current = target = null
    filters = defaults()
    tab = 0
    go('discover')
    render()
    scrollTo(0, 0)
    return
  }
  if (a === 'viewAs') {
    data = await api(a, { uid: id })
    me = data.me
    filters = defaults()
    tab = 0
    go('discover')
    render()
    scrollTo(0, 0)
    return
  }
  if (a === 'block' || a === 'release') {
    await api(a, { uid: id })
    await refresh()
    return adminPanel()
  }
  if (a === 'testProfile')
    return modal(
      'Add test account',
      '<p>Only admins can use this profile, in the isolated test marketplace. It cannot sign in.</p>' +
        form(
          a,
          input('name', 'Name', '', 'maxlength="30"') +
            input('age', 'Age', 28, 'type="number" min="18" max="120"') +
            customFields(null),
          'Create test profile',
        ),
    )
  if (a === 'addField')
    return modal(
      'Add profile field',
      form(
        a,
        input('label', 'Field name', '', 'maxlength="48"') +
          '<label>Description<textarea name="description" required maxlength="240"></textarea></label><small>Optional. Responses will appear on public profiles.</small>',
        'Add field',
      ),
    )
  if (a === 'terminate') {
    target = id
    return modal(
      'Terminate account',
      `<p>Account ${esc(id.slice(0, 8))} and its plans will be permanently removed. This cannot be undone.</p>` +
        form(a, input('confirm', 'Type TERMINATE to confirm'), 'Terminate permanently'),
    )
  }
}
async function submitted(f) {
  const a = f.dataset.form,
    b = Object.fromEntries(new FormData(f))
  if(a.startsWith('security')&&!data.demo&&!data.viewing&&(!data.testing||a==='securityFactor'))return securityForm(a,b,f)
  if(['login','linkedLogin','setup','verify','join','activate','email','decision'].includes(a))return localForm(a,b,f)
  if (data.viewing && a !== 'filter') return
  if (data.testing && a === 'filter') await api('ui', { control: 'filter' })
  if (a === 'search') return adminPanel(b.search)
  if (['testProfile', 'edit', 'register'].includes(a))
    b.fields = Object.fromEntries(data.fields.map((x) => [x.id, b['field-' + x.id]]))
  if (['terminate', 'testProfile', 'addField'].includes(a)) {
    await api(a, { ...b, age: +b.age, uid: target })
    await refresh()
    return adminPanel()
  }
  if (a === 'filter') {
    Object.assign(filters, { area: +b.area, cost: +b.cost, days: +b.days, high: b.high === '1' })
    return go('discover')
  }
  if (a === 'edit' || a === 'register') b.prompts = [b.p0, b.p1, b.p2]
  if (a === 'register') {
    return submitReview(f,b)
  }
  if (['ask', 'answer', 'inquire'].includes(a)) {
    await api(a, { ...b, id: current, uid: target })
    await refresh()
    return questions(selected(), target)
  }
  if (a === 'create') {
    b.proof=b.proof?.size?await screenTicket(b.proof,+b.venue,b.date):null
    tab = 0
    return send(a, { ...b, venue: +b.venue, cost: +b.cost, hours: +b.hours }, 'plans', 'Your event is live')
  }
  if (a === 'pitch') {
    tab = 1
    return send(a, b, 'plans', 'Request sent')
  }
  if (a === 'feedback')
    return send(a, { ratings: [b.r0, b.r1, b.r2].map((n) => Number(n) + 1) }, '', 'Feedback saved')
  if (a === 'message') return send(a, b, 'chat')
  if (a === 'report') return send(a, { ...b, uid: target }, '', 'Report submitted')
  await send(a, b, 'discover', 'Done')
}
async function run(fn) {
  if (busy) return
  busy = true
  const submitter = $('dialog form button:not([type=button])')
  if (submitter) submitter.disabled = true
  try {
    await fn()
  } catch (err) {
    if (!err.message) return
    if (dialog.open) {
      $('.error').textContent = err.message
      $('.error').scrollIntoView({ block: 'nearest' })
      if (widget != null) turnstile.reset(widget)
    } else notify(err.message)
  } finally {
    busy = false
    if (submitter) submitter.disabled = false
  }
}
document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-action]')
  if (el) run(() => click(el.dataset.action, el.dataset.id))
  if (ev.target === dialog) dialog.close()
})
document.addEventListener('submit', (ev) => {
  ev.preventDefault()
  run(() => submitted(ev.target))
})
dialog.addEventListener('close',()=>{
  if(!dialog.open&&dialog.querySelector('.backup-codes,.auth-qr,[data-form^=security]'))dialog.replaceChildren()
})
window.addEventListener('hashchange', () => {
  dialog.close()
  render()
  if (data?.testing) api('ui', { control: 'navigate', id: page }).catch((e) => notify(e.message))
  scrollTo(0, 0)
})
run(async () => {
  await refresh()
  const social=location.hash.match(/^#social-(failed|linked|continue)$/)
  if(social&&!data.demo&&!data.testing){
    history.replaceState(null,'','/')
    return resumeSocial(social[1])
  }
  const scan = location.hash.match(/^#check\/([a-f0-9]{64})\/([a-f0-9]{64})$/)
  if (scan) {
    current = scan[1]
    if (!me) return login()
    history.replaceState(null, '', '/')
    return modal(
      'Check in together',
      'Confirm you are with your host at the venue.' +
        button('scan', 'Check in both of us', 'primary', scan[2]),
    )
  }
})
setInterval(async () => {
  if (!me || data.viewing || busy || document.hidden || (dialog.open && $('[data-form=verify],[data-form=securityFactor]'))) return
  const prev = selected(),
    threadOpen = dialog.open && $('.thread')
  try {
    const next = await api('state')
    if (busy || data.viewing) return
    if (!next.me || next.me.id !== me.id) {
      dialog.close()
      data = next
      me = next.me
      return render()
    }
    if(next.me.notifications?.[0]?.at> (me.notifications?.[0]?.at||0))notify(next.me.notifications[0].kind)
    if(dialog.open&&current&&prev&&!next.events.some(e=>e.id===current))dialog.close()
    if (
      JSON.stringify(data.events) === JSON.stringify(next.events) &&
      JSON.stringify(data.me) === JSON.stringify(next.me) &&
      JSON.stringify(data.fields) === JSON.stringify(next.fields)
    )
      return
    data = next
    me = data.me
    render()
    if (threadOpen && selected()?.messages) {
      if (prev.state !== selected().state) return chat(selected())
      threadOpen.innerHTML = thread(selected())
      threadOpen.scrollTop = threadOpen.scrollHeight
      if (selected().messages.length > prev.messages.length) await api('read', { id: current })
    } else if (!dialog.open) notify('Your plans have been updated')
  } catch (err) {
    if (err.status === 403 || err.status === 401) {
      dialog.close()
      me = null
      data = null
      $('#main').textContent = err.message
      $('#account').replaceChildren()
    }
  }
}, 1800)
