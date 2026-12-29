const $ = selector => document.querySelector(selector);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const icons = {
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
  back: '<path d="M19 12H5m5-5-5 5 5 5"/>',
  heart: '<path d="M20.5 5.5a5.5 5.5 0 0 0-8.5 1 5.5 5.5 0 0 0-8.5-1c-3 3 0 7 8.5 13.5 8.5-6.5 11.5-10.5 8.5-13.5Z"/>',
  pin: '<path d="M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 1 1 14 0Z"/><circle cx="12" cy="10" r="2.5"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6Z"/><path d="m8 12 3 3 5-6"/>',
  book: '<path d="M12 6c-3-2-7-2-9-1v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1Z"/><path d="M12 6v14"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  video: '<rect x="3" y="6" width="12" height="12" rx="2"/><path d="m15 10 6-3v10l-6-3"/>',
  star: '<path d="m12 3 3 6 6 .8-4.5 4.5 1 6.2-5.5-3-5.5 3 1-6.2L3 9.8 6 9Z"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  math: '<path d="M5 7h6M8 4v6m7 7h6m-6 3h6M5 16l5 5m0-5-5 5m11-17 4 4m0-4-4 4"/>',
  science: '<path d="M9 3h6m-5 0v6l-6 10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2L14 9V3M7 15h10"/>',
  code: '<path d="m8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-12 9a3 3 0 0 0 6 0"/>'
};
const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${icons[name] || icons.book}</svg>`;
const logo = `<a class="logo" href="#find" aria-label="Tutorly home"><span class="logo-mark">t</span>tutorly<span class="dot"></span></a>`;
const state = { user: null, csrf: '', config: { subjects: [], levels: [], modes: [] }, favorites: [], results: null, generation: 0, returnTo: null, adminCode: '' };
const money = cents => new Intl.NumberFormat('en-RO', { style: 'currency', currency: 'RON', maximumFractionDigits: 2 }).format(cents / 100);
const date = value => new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: state.user?.timezone || 'Europe/Bucharest' }).format(new Date(value));
const zone = () => state.user?.timezone || 'Europe/Bucharest';
const initials = name => name.split(' ').map(s => s[0]).slice(0, 2).join('');
const avatar = (name, id) => `<div class="avatar tone-${id % 6}" aria-hidden="true">${escape(initials(name))}</div>`;
const tag = (name, kind = '') => `<span class="tag ${kind}">${escape(name.replaceAll('_', ' '))}</span>`;
const options = (values, selected, first) => `${first !== undefined ? `<option value="">${escape(first)}</option>` : ''}${values.map(v => `<option value="${escape(v)}"${String(selected) === String(v) ? ' selected' : ''}>${escape(v)}</option>`).join('')}`;
const field = (label, name, value = '', type = 'text', extra = '') => `<div class="field"><label for="${name}">${label}</label><input id="${name}" name="${name}" type="${type}" value="${escape(value)}" ${extra}></div>`;
const select = (label, name, values, value, first) => `<div class="field"><label for="${name}">${label}</label><select id="${name}" name="${name}">${options(values, value, first)}</select></div>`;
const textarea = (label, name, value = '', extra = '') => `<div class="field"><label for="${name}">${label}</label><textarea id="${name}" name="${name}" ${extra}>${escape(value)}</textarea></div>`;
const errorBox = '<div class="form-error" role="alert"></div>';
const empty = (title, body, action = '') => `<div class="empty">${icon('book')}<h3>${title}</h3><p>${body}</p>${action}</div>`;

async function api(path, method = 'GET', body, extra = {}) {
  const headers = { ...extra };
  if (method !== 'GET') {
    headers['X-CSRF-Token'] = state.csrf;
    if (path.startsWith('/api/admin')) headers['X-Admin-Code'] = state.adminCode;
    if (!(body instanceof File)) headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : body instanceof File ? body : JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed.');
  return data;
}
let toastTimer;
function toast(message, error = false) {
  $('#toast').textContent = message;
  $('#toast').className = `visible${error ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('#toast').className = ''; }, 6500);
}
function chrome() {
  $('#header').innerHTML = `<div class="wrap nav">${logo}<nav class="nav-links" aria-label="Main navigation"><a href="#find" class="active">Find a tutor</a><a href="#how">How it works</a><a href="#teach">For tutors</a></nav><div class="nav-right">${state.user ? `<a href="#dashboard" class="btn secondary small">${icon('book')}My workspace</a><button class="text-btn" data-action="logout">Sign out</button>` : `<a class="become" href="#teach">Become a tutor</a><button class="text-btn" data-action="auth" data-mode="login">Log in</button><button class="btn" data-action="auth" data-mode="register">Get started ${icon('arrow')}</button>`}</div></div>`;
  $('#footer').innerHTML = `<div class="wrap"><div class="footer-top"><div>${logo}<p>A little guidance. A lot of possibility.</p></div><nav class="footer-links" aria-label="Footer"><a href="#how">How it works</a><a href="#teach">Become a tutor</a><a href="#trust">Trust & qualifications</a><a href="#support">Help & support</a></nav></div><div class="footer-bottom"><span>&copy; ${new Date().getFullYear()} Tutorly. Learning, at your pace. &middot; Romania / RON</span><span><a href="#terms">Terms</a> &nbsp;&nbsp; <a href="#privacy">Privacy</a> &nbsp;&nbsp; <a href="#policy">Lesson policy</a></span></div></div>`;
}
function routeParts() {
  const [path, query = ''] = location.hash.slice(1).split('?');
  return { path: path || 'find', params: new URLSearchParams(query) };
}
function navigate(path, params) {
  const next = `#${path}${params && params.toString() ? `?${params}` : ''}`;
  if (location.hash === next) render(); else location.hash = next;
}
function tutorCard(t) {
  const o = t.matching;
  return `<article class="tutor-card"><div class="card-top">${avatar(t.name, t.id)}<div class="card-name"><h3><a href="#tutor/${t.id}">${escape(t.name)}</a></h3><span>${t.review_count ? `${icon('star')} ${Number(t.rating).toFixed(1)} (${t.review_count} reviews)` : 'New tutor'}</span></div><button class="icon-btn ${state.favorites.includes(t.id) ? 'saved' : ''}" data-action="favorite" data-id="${t.id}" aria-label="${state.favorites.includes(t.id) ? 'Remove saved tutor' : 'Save tutor'}">${icon('heart')}</button></div><div class="card-body">${tag(o.subject)}${t.demo ? tag('Sample profile', 'neutral') : t.credentials_verified ? `<span class="tag">${icon('shield')}Evidence reviewed</span>` : tag('Self-reported qualifications', 'neutral')}<p class="headline">${escape(t.headline)}</p><p class="card-specialty">${escape(o.specialty)}${o.exam ? ` &middot; ${escape(o.exam)}` : ''}</p><div class="card-meta">${icon('book')}${escape(o.level)} &middot; ${escape(o.class_name)}</div><div class="card-meta">${icon('pin')}${escape(t.city)} &middot; ${escape(o.mode)}</div></div><div class="card-bottom"><div class="price">${money(o.price_cents)} <small>/ hour</small></div><a class="btn secondary small" href="#tutor/${t.id}">View tutor ${icon('arrow')}</a></div></article>`;
}
async function discovery(params) {
  const response = await api(`/api/tutors?${params}`);
  state.results = response;
  const active = [...params.entries()].filter(([k, v]) => v && !['sort', 'page'].includes(k));
  return `<section class="wrap hero"><div><span class="eyebrow"><span class="dot"></span>Learning is better, together</span><h1>A little guidance.<br>A lot of <em>possibility.</em></h1><p>Find a tutor who gets you. Explore subjects, build confidence, and take your next step &mdash; at your pace.</p><form class="searchbar" data-form="search">${icon('search')}<label class="sr-only" for="hero-search">Subject, exam or tutor</label><input id="hero-search" name="q" value="${escape(params.get('q') || '')}" placeholder="What would you like to learn?" maxlength="150"><button class="btn" type="submit">Find a tutor ${icon('arrow')}</button></form><div class="hero-foot"><span>${icon('check')}Your goals, your pace</span><span>${icon('check')}Clear hourly rates</span><span>${icon('check')}Online or in person</span></div></div><div class="hero-art" aria-hidden="true"><div class="art-circle"></div><div class="art-lines"></div><div class="little-star">&#10035;</div><div class="art-card"><span class="eyebrow">${icon('book')}Your next chapter</span><div class="serif">Small steps.<br>Real breakthroughs.</div><span class="art-label">A space to ask. A chance to grow.</span><div class="art-progress"><span></span><span></span><span></span><span></span><span></span></div></div><div class="floating">${icon('shield')}<div><strong>Find your kind of tutor</strong>Make room for your potential.</div></div></div></section><div class="wrap subject-strip"><span>A subject for every curious mind</span>${['Mathematics', 'Romanian', 'English', 'Chemistry', 'Computer science'].map(s => `<button class="chip ${params.get('subject') === s ? 'active' : ''}" data-action="subject" data-subject="${s}">${icon(s === 'Mathematics' ? 'math' : s === 'Chemistry' ? 'science' : s === 'Computer science' ? 'code' : 'book')}${s}</button>`).join('')}</div><section class="wrap discovery"><div class="section-heading"><div><span class="eyebrow">The right fit makes all the difference</span><h2>Meet your next tutor.</h2><p>Good people. Different expertise. One shared love of learning.</p></div><span class="note">Romania &middot; Rates in RON</span></div><div class="results-layout"><aside class="filter-panel" aria-label="Tutor filters"><div class="filter-title">Find your fit<button class="text-btn" data-action="clear-filters">Reset</button></div><form data-form="filters">${select('Subject', 'subject', state.config.subjects, params.get('subject'), 'All subjects')}${select('Learning level', 'level', state.config.levels, params.get('level'), 'All levels')}${select('Lesson format', 'mode', ['Online', 'In person'], params.get('mode'), 'Any format')}${field('City', 'city', params.get('city'), 'text', 'placeholder="e.g. Bucharest" maxlength="100"')}<div class="filter-group full"><span class="note">Hourly budget (RON)</span><div class="field-row">${field('From', 'min', params.get('min'), 'number', 'min="0" max="2000" placeholder="0"')}${field('To', 'max', params.get('max'), 'number', 'min="0" max="2000" placeholder="2000"')}</div></div>${field('Exam', 'exam', params.get('exam'), 'text', 'placeholder="e.g. Bacalaureat" maxlength="100"')}${field('Curriculum', 'curriculum', params.get('curriculum'), 'text', 'placeholder="Any curriculum" maxlength="100"')}${field('Class / grade', 'class', params.get('class'), 'text', 'placeholder="e.g. Grade 12" maxlength="100"')}<label class="check full"><input type="checkbox" name="verified" value="1" ${params.get('verified') === '1' ? 'checked' : ''}>Evidence-reviewed qualifications only</label><details class="full filter-group"><summary class="note">Available within a time window</summary><p class="note">Select both dates, up to 14 days apart. Your device time zone is used for this filter.</p>${field('From date and time', 'after', localInput(params.get('after')), 'datetime-local')}${field('To date and time', 'before', localInput(params.get('before')), 'datetime-local')}</details><button class="btn full" type="submit">Apply filters</button>${errorBox}</form></aside><div><div class="results-toolbar"><span><strong>${response.total}</strong> ${response.total === 1 ? 'tutor' : 'tutors'} to explore</span><label>Sort by <select class="control" data-change="sort">${options(['relevance', 'price_asc', 'price_desc', 'rating'], params.get('sort') || 'relevance')}</select></label></div><div class="active-filters">${active.map(([k, v]) => tag(`${k}: ${k === 'verified' ? 'evidence reviewed' : v}`, 'neutral')).join('')}</div><div class="cards">${response.tutors.length ? response.tutors.map(tutorCard).join('') : empty('A little more room to explore.', 'No tutors match all these filters. Try a broader budget, another format, or removing an exam filter.', '<button class="btn secondary" data-action="clear-filters">Reset filters</button>')}</div>${response.pages > 1 ? `<div class="pagination"><button class="btn secondary small" data-action="page" data-page="${response.page - 1}" ${response.page <= 1 ? 'disabled' : ''}>Previous</button>Page ${response.page} of ${response.pages}<button class="btn secondary small" data-action="page" data-page="${response.page + 1}" ${response.page >= response.pages ? 'disabled' : ''}>Next</button></div>` : ''}<p class="note">Sample profiles demonstrate search. They cannot receive real lesson requests. Qualifications are self-reported unless explicitly marked evidence reviewed.</p></div></div><div class="banner"><div><h2>Have something wonderful to teach?</h2><p>Bring your expertise. Help someone find their confidence.</p></div><a href="#teach" class="btn lime">Become a tutor ${icon('arrow')}</a></div></section>`;
}
function localInput(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return '';
  const d = new Date(value);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
async function tutorPage(id) {
  const t = await api(`/api/tutors/${id}`);
  return `<section class="wrap page"><a class="back" href="${escape(state.searchHash || '#find')}">${icon('back')}Back to tutors</a><div class="profile-layout"><div><div class="panel"><div class="profile-intro">${avatar(t.name, t.id)}<div><h1>${escape(t.name)}</h1><p>${escape(t.headline)}</p><span class="note">${icon('pin')}${escape(t.city)} &middot; ${t.experience} years of experience</span></div></div>${t.demo ? tag('Sample profile', 'warn') : ''}${t.credentials_verified ? `<span class="tag">${icon('shield')}Qualification evidence reviewed</span>` : tag('Self-reported qualifications', 'neutral')}<h2>Hi, I'm ${escape(t.name.split(' ')[0])}.</h2><p class="prose">${escape(t.bio)}</p><h3>Qualifications</h3><p class="prose">${escape(t.credentials)}</p><a class="note" href="#trust">What qualification verification means ${icon('arrow')}</a></div><div class="panel"><h2>What we can work on</h2>${t.offers.map(o => `<div class="offer-item"><div><h3>${escape(o.subject)} &middot; ${escape(o.specialty)}</h3>${tag(o.level)}${tag(o.mode, 'neutral')}<p>${[o.exam, o.curriculum, o.class_name].filter(Boolean).map(escape).join(' &middot; ')}</p><p>${o.duration} min lesson &middot; ${money(Math.round(o.price_cents * o.duration / 60))} total</p></div><div><div class="price">${money(o.price_cents)} <small>/ hour</small></div><button class="btn secondary small" data-action="choose-offer" data-id="${o.id}">Choose offer</button></div></div>`).join('')}</div><div class="panel"><h2>${t.review_count ? `Learner reviews (${t.review_count})` : 'A fresh start'}</h2>${t.reviews.length ? t.reviews.map(r => `<div class="review"><strong>${escape(r.name)}</strong> <span class="stars">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</span><p>${escape(r.body)}</p><small>${escape(r.created_at)}</small><button class="text-btn" data-action="report" data-type="review" data-id="${r.id}">Report</button></div>`).join('') : '<p class="note">No completed-lesson reviews yet. Every tutor starts somewhere.</p>'}</div></div><aside><div class="panel"><h2>Your next step</h2><p class="note">Choose an offer and a time. Your tutor confirms the request.</p>${t.demo ? '<div class="notice warning">This is a sample tutor. You can explore the profile and available times, but cannot book a lesson.</div>' : ''}<form data-form="book"><div class="field"><label for="offerId">Teaching offer</label><select id="offerId" name="offerId" data-change="offer" data-tutor="${t.id}">${t.offers.map(o => `<option value="${o.id}" data-mode="${o.mode}" data-total="${Math.round(o.price_cents * o.duration / 60)}" data-duration="${o.duration}">${escape(o.subject)}: ${escape(o.specialty)} (${o.duration} min)</option>`).join('')}</select></div><div id="slot-fields" data-tutor="${t.id}"><p class="note">Loading available times...</p></div>${textarea('What would you like to work on?', 'message', '', 'required maxlength="1500" placeholder="Your goals, topics or upcoming exam..."')}<div id="lesson-total" class="notice"></div><div class="notice warning">No platform payment. Tutorly does not collect lesson fees. Your request is not confirmed until accepted.</div><button class="btn full" ${t.demo ? 'disabled' : ''}>Request a lesson ${icon('arrow')}</button>${errorBox}</form><button class="btn secondary full" data-action="favorite" data-id="${t.id}">${icon('heart')}${state.favorites.includes(t.id) ? 'Remove saved tutor' : 'Save this tutor'}</button><button class="text-btn" data-action="report" data-type="profile" data-id="${t.id}">Report this profile</button></div></aside></div></section>`;
}
async function loadSlots(tutor, offer) {
  const target = $('#slot-fields');
  if (!target) return;
  const response = await api(`/api/tutors/${tutor}/slots?offer=${offer}`);
  if (!$('#slot-fields') || $('#offerId')?.value !== String(offer)) return;
  target.innerHTML = `<div class="field"><label for="startsAt">Available time (${escape(zone())})</label><select id="startsAt" name="startsAt" required>${response.slots.length ? '<option value="">Choose a time</option>' + response.slots.map(s => `<option value="${s}">${escape(date(s))}</option>`).join('') : '<option value="">No times in the next 14 days</option>'}</select><small>Tutor time zone: ${escape(response.timezone)}. Times identify exact instants, including daylight-saving changes.</small></div>`;
  const o = $('#offerId').selectedOptions[0];
  target.insertAdjacentHTML('beforeend', select('Lesson format', 'mode', o.dataset.mode === 'Both' ? ['Online', 'In person'] : [o.dataset.mode]));
  $('#lesson-total').textContent = `${o.dataset.duration} minutes · ${money(Number(o.dataset.total))} total · RON`;
}
function tabs(active) {
  const items = [['dashboard', 'Overview'], ['lessons', 'My lessons'], ...(state.user.role === 'student' ? [['saved', 'Saved tutors']] : state.user.role === 'tutor' ? [['profile', 'Profile & offers'], ['availability', 'Availability']] : [['admin', 'Administration']]), ['notifications', 'Notifications'], ['account', 'Account']];
  return `<nav class="tabs" aria-label="Workspace">${items.map(([path, label]) => `<a href="#${path}" class="${active === path ? 'active' : ''}">${label}</a>`).join('')}</nav>`;
}
function workspace(title, subtitle, active, content) {
  return `<section class="wrap page"><div class="page-head"><div><span class="eyebrow">Your learning space</span><h1>${title}</h1><p>${subtitle}</p></div><span class="tag neutral">${escape(state.user.role === 'student' ? 'Learner' : state.user.role)} &middot; ${escape(state.user.name)}</span></div>${tabs(active)}${content}</section>`;
}
function lessonRow(b) {
  return `<div class="lesson"><div>${tag(b.status, b.status === 'pending' || b.status === 'disputed' ? 'warn' : '')}<h3>${escape(b.subject)}</h3><p>With ${escape(state.user.id === b.tutor_id ? b.student_name : b.tutor_name)}</p><p>${escape(date(b.starts_at))} &middot; ${b.duration} minutes &middot; ${escape(b.mode)}</p><p>${money(b.price_cents)} total &middot; ${escape(zone())}</p></div><div><a class="btn secondary small" href="#booking/${b.id}">View lesson ${icon('arrow')}</a></div></div>`;
}
async function dashboard() {
  const bookings = await api('/api/bookings');
  const pending = bookings.filter(b => b.status === 'pending');
  const upcoming = bookings.filter(b => b.status === 'accepted' && Date.parse(b.ends_at) > Date.now());
  const completed = bookings.filter(b => b.status === 'completed');
  let profileNotice = '';
  if (state.user.role === 'tutor') {
    const { profile } = await api('/api/tutor/profile');
    profileNotice = `<div class="notice">${profile ? `Profile: ${escape(profile.status.replaceAll('_', ' '))}${profile.paused ? ' · New requests paused' : ''}. ${escape(profile.review_note)}` : 'Welcome! Create your profile, offers, and availability, then submit your application.'} <a href="#profile">Manage profile ${icon('arrow')}</a></div>`;
  }
  return workspace(`Welcome back, ${escape(state.user.name.split(' ')[0])}.`, 'Small steps today. Real progress tomorrow.', 'dashboard', `${profileNotice}<div class="stats"><div class="stat"><strong>${pending.length}</strong><span>Pending requests</span></div><div class="stat"><strong>${upcoming.length}</strong><span>Upcoming lessons</span></div><div class="stat"><strong>${completed.length}</strong><span>Completed lessons</span></div></div><div class="dashboard-grid"><div class="panel"><h2>Up next</h2>${upcoming.length ? upcoming.slice().sort((a, b) => a.starts_at.localeCompare(b.starts_at)).slice(0, 5).map(lessonRow).join('') : empty('Room for your next step.', state.user.role === 'student' ? 'Find a tutor and start a conversation about your goals.' : 'Your accepted lessons will appear here.', state.user.role === 'student' ? '<a class="btn" href="#find">Find a tutor</a>' : '')}</div><div class="panel"><h2>Waiting for a response</h2>${pending.length ? pending.slice(0, 5).map(lessonRow).join('') : '<p class="note">You are all caught up. No pending requests.</p>'}<div class="notice">Times are shown in ${escape(zone())}. <a href="#account">Change time zone</a>.</div><p class="note">Tutorly does not collect payment. Arrange lesson delivery and payment expectations privately before your lesson.</p></div></div>`);
}
async function lessons() {
  const bookings = await api('/api/bookings');
  return workspace('Your learning journey.', 'Every request, every lesson, every next step.', 'lessons', `<div class="panel">${bookings.length ? bookings.map(lessonRow).join('') : empty('Your story starts here.', 'No lesson requests yet.', state.user.role === 'student' ? '<a class="btn" href="#find">Explore tutors</a>' : '')}</div>`);
}
async function bookingPage(id) {
  const { booking: b, events, messages, proposals, review } = await api(`/api/bookings/${id}`);
  state.bookingSnapshot = JSON.parse(b.offer_snapshot || '{}');
  state.onlineLesson = b.status === 'accepted' && b.mode === 'Online' && state.user.role !== 'admin' ? b.id : null;
  const isTutor = state.user.id === b.tutor_id;
  const actions = [];
  if (b.status === 'pending') actions.push(...(isTutor ? [['accept', 'Accept request'], ['decline', 'Decline']] : [['withdraw', 'Withdraw request']]));
  if (b.status === 'accepted') actions.push(['cancel', 'Cancel lesson'], ...(isTutor && Date.parse(b.ends_at) <= Date.now() ? [['complete', 'Mark completed']] : []));
  if (b.status === 'completed' && !isTutor && Date.now() < Date.parse(b.ends_at) + 7 * 86400000) actions.push(['dispute', 'Report non-delivery']);
  const proposed = proposals.find(p => p.status === 'proposed');
  return workspace(`Lesson #${b.id}`, `With ${escape(isTutor ? b.student_name : b.tutor_name)} · ${escape(b.subject)}`, 'lessons', `<div class="dashboard-grid"><div><div class="panel">${tag(b.status)}<h2>Your lesson details</h2><div class="booking-summary"><div><span>Starts (${escape(zone())})</span>${escape(date(b.starts_at))}</div><div><span>Ends</span>${escape(date(b.ends_at))}</div><div><span>Lesson format</span>${escape(b.mode)}</div><div><span>Agreed price</span>${money(b.price_cents)} / ${b.duration} minutes</div></div><h3>Learning goals</h3><p class="prose">${escape(b.message)}</p>${b.reason ? `<div class="notice">${escape(b.reason)}</div>` : ''}<div class="actions">${actions.map(([action, label]) => `<button class="btn ${['accept', 'complete'].includes(action) ? '' : 'secondary'} small" data-action="lesson-action" data-id="${b.id}" data-kind="${action}">${label}</button>`).join('')}</div><div class="notice warning">No platform payment is collected. Use your private conversation to agree on delivery arrangements.</div>${b.status === 'pending' ? `<p class="note">Response deadline: ${escape(date(b.response_by))}</p>` : ''}</div>${b.status === 'accepted' ? `<div class="panel"><h2>Need a different time?</h2>${proposed ? `<p class="note">Proposed: ${escape(date(proposed.starts_at))}. Original time stays confirmed.</p><div class="actions">${(proposed.proposer_id === state.user.id ? [['withdraw', 'Withdraw proposal']] : [['accept', 'Accept new time'], ['decline', 'Keep original time']]).map(([action, label]) => `<button class="btn secondary small" data-action="proposal-action" data-id="${b.id}" data-proposal="${proposed.id}" data-kind="${action}">${label}</button>`).join('')}</div>` : `<form data-form="reschedule" data-id="${b.id}">${field('Proposed date/time (device time zone)', 'startsAt', '', 'datetime-local', 'required')}<p class="note">Choose within the tutor availability. Both participants must agree. The price stays unchanged.</p><button class="btn secondary">Propose a new time</button>${errorBox}</form>`}</div>` : ''}${b.status === 'completed' && !isTutor ? `<div class="panel"><h2>${review ? 'Your review' : 'How did it go?'}</h2><form data-form="review" data-id="${b.id}">${select('Rating', 'rating', [5, 4, 3, 2, 1], review?.rating || 5)}${textarea('Your experience', 'body', review?.body || '', 'maxlength="1500"')}<button class="btn">Save review</button>${errorBox}</form><p class="note">One review per completed lesson. Edit within 7 days. Report non-delivery within 7 days after the lesson.</p></div>` : ''}<div class="panel"><h2>Lesson timeline</h2><div class="timeline">${events.map(e => `<p><strong>${escape(e.action)}</strong>${e.detail ? `<br>${escape(e.detail)}` : ''}<small>${escape(e.created_at)} UTC</small></p>`).join('')}</div></div></div><div class="panel"><h2>Your private conversation</h2><p class="note">Only you, your tutor/learner, and authorized support can access this conversation.</p>${messages.length ? messages.map(m => `<div class="message ${m.sender_id === state.user.id ? 'mine' : ''}"><strong>${escape(m.name)}</strong><p>${escape(m.body)}</p><small>${escape(m.created_at)} UTC</small> <button class="text-btn" data-action="report" data-type="message" data-id="${m.id}">Report abuse</button></div>`).join('') : '<p class="note">No messages yet. Say hello and clarify your goals.</p>'}${['pending', 'accepted', 'completed', 'disputed'].includes(b.status) ? `<form data-form="message" data-id="${b.id}">${textarea('Message', 'body', '', 'required maxlength="2000" placeholder="Write your message..."')}<button class="btn">Send message ${icon('arrow')}</button>${errorBox}</form>` : '<div class="notice">Messaging is closed for this lesson.</div>'}<button class="text-btn" data-action="report" data-type="booking" data-id="${b.id}">Contact support about this lesson</button></div></div>`);
}
function offerForm(o = {}) {
  return `<form data-form="offer" data-id="${o.id || ''}">${select('Subject', 'subject', state.config.subjects, o.subject)}${field('Specialty', 'specialty', o.specialty, 'text', 'required maxlength="150" placeholder="e.g. Algebra and calculus"')}<div class="field-row">${field('Exam', 'exam', o.exam, 'text', 'maxlength="100" placeholder="e.g. Bacalaureat"')}${field('Curriculum', 'curriculum', o.curriculum, 'text', 'maxlength="100"')}</div>${field('Class / grade', 'class_name', o.class_name, 'text', 'maxlength="100"')}<div class="field-row">${select('Level', 'level', state.config.levels, o.level)}${select('Format', 'mode', state.config.modes, o.mode)}</div><div class="field-row">${field('Hourly rate (RON)', 'price', (o.price_cents || 10000) / 100, 'number', 'required min="10" max="2000" step="0.01"')}${select('Duration (minutes)', 'duration', [30, 45, 60, 90, 120], o.duration || 60)}</div><button class="btn">${o.id ? 'Save offer' : 'Add offer'}</button>${errorBox}</form>`;
}
async function profilePage() {
  const { profile: p, offers, credential: c } = await api('/api/tutor/profile');
  return workspace('Bring your expertise.', 'A clear profile helps the right learners find you.', 'profile', `<div class="notice">${p ? `Profile status: ${escape(p.status)}. ${escape(p.review_note)}` : 'Start with a complete profile, then add an offer and your availability.'} Profile changes return it to draft for review.</div><div class="dashboard-grid"><div><div class="panel"><h2>Your introduction</h2><form data-form="profile">${field('Headline', 'headline', p?.headline, 'text', 'required maxlength="120"')}${textarea('Biography', 'bio', p?.bio, 'required maxlength="3000"')}${field('City in Romania', 'city', p?.city, 'text', 'required maxlength="100"')}${field('Years of experience', 'experience', p?.experience || 0, 'number', 'required min="0" max="60"')}${textarea('Qualification claim', 'credentials', p?.credentials, 'required maxlength="1000"')}<button class="btn">Save draft</button>${errorBox}</form></div>${p ? `<div class="panel"><h2>Ready for learners?</h2><p class="note">You need at least one active offer and weekly availability. An administrator reviews your application.</p><div class="actions"><button class="btn" data-action="submit-profile">Submit application</button><button class="btn secondary" data-action="pause-profile" data-paused="${!p.paused}">${p.paused ? 'Resume new requests' : 'Pause new requests'}</button><a class="btn secondary" href="#availability">Set availability</a></div></div><div class="panel"><h2>Qualification evidence</h2>${tag(c?.state || 'self_reported', 'neutral')}<p class="note">${escape(c?.note || 'Self-reported until an administrator reviews supporting evidence. Evidence stays private.')}</p><form data-form="evidence"><div class="field"><label for="evidence">Evidence PDF (up to 2 MB)</label><input id="evidence" name="evidence" type="file" accept="application/pdf" required><small>Submit only the evidence needed for your claim. Remove unrelated sensitive details. Uploaded PDFs are downloaded, never embedded as public content.</small></div><button class="btn secondary">Submit private evidence</button>${errorBox}</form>${c?.has_evidence ? `<a class="text-btn" href="/api/credentials/${state.user.id}/evidence">Download my evidence</a>` : ''}</div>` : ''}</div><div><div class="panel"><h2>Teaching offers</h2>${offers.filter(o => o.active).length ? offers.filter(o => o.active).map(o => `<div class="list-record"><h3>${escape(o.subject)}: ${escape(o.specialty)}</h3>${tag(o.level)}${tag(o.mode, 'neutral')}<p>${[o.exam, o.curriculum, o.class_name].filter(Boolean).map(escape).join(' &middot; ')}</p><p>${money(o.price_cents)}/hour &middot; ${o.duration} minutes &middot; ${money(Math.round(o.price_cents * o.duration / 60))} total</p><div class="actions"><button class="btn secondary small" data-action="edit-offer" data-id="${o.id}">Edit</button><button class="text-btn" data-action="archive-offer" data-id="${o.id}">Archive</button></div></div>`).join('') : '<p class="note">No active offers yet.</p>'}</div>${p ? `<div class="panel"><h2>Add something you teach</h2>${offerForm()}</div>` : '<div class="notice">Save your profile before creating teaching offers.</div>'}</div></div>`);
}
async function availabilityPage() {
  const { profile: p } = await api('/api/tutor/profile');
  if (!p) return workspace('Make time for learning.', 'Availability', 'availability', empty('Start with your profile.', 'Create a tutor profile before setting availability.', '<a class="btn" href="#profile">Create profile</a>'));
  const windows = JSON.parse(p.availability);
  const exceptions = JSON.parse(p.exceptions);
  return workspace('Make time for learning.', 'Weekly windows and date exceptions. Accepted lessons are always preserved.', 'availability', `<div class="narrow panel"><form data-form="availability">${field('Time zone', 'timezone', p.timezone, 'text', 'required placeholder="Europe/Bucharest"')}<h2>Your weekly schedule</h2>${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((day, index) => {
    const w = windows.find(w => w.day === index);
    return `<div class="availability-row"><label><input type="checkbox" name="day-${index}" ${w ? 'checked' : ''}> ${day}</label><input type="time" name="start-${index}" value="${w?.start || '09:00'}" aria-label="${day} start"><input type="time" name="end-${index}" value="${w?.end || '18:00'}" aria-label="${day} end"></div>`;
  }).join('')}<div class="notice">Times are in your named time zone. Overnight windows must be split across days. Each available half-hour start represents an exact instant.</div><h3>Date-specific exception</h3><p class="note">Add a day off or replacement window. Existing exceptions are preserved unless removed.</p>${field('Date', 'exception-date', '', 'date')}<label class="check"><input type="checkbox" name="exception-off" checked>Day off (uncheck for replacement hours)</label><div class="field-row">${field('Exception start', 'exception-start', '09:00', 'time')}${field('Exception end', 'exception-end', '18:00', 'time')}</div>${exceptions.map(e => `<div class="list-record"><span class="note">${e.date}: ${e.windows.length ? e.windows.map(w => `${w.start}-${w.end}`).join(', ') : 'Day off'}</span><label class="check"><input type="checkbox" name="remove-exception" value="${e.date}">Remove this exception</label></div>`).join('')}<button class="btn">Save availability</button>${errorBox}</form></div>`);
}
async function savedPage() {
  const tutors = await Promise.all(state.favorites.map(async id => {
    try { const t = await api(`/api/tutors/${id}`); return { ...t, matching: t.offers[0] }; } catch { return null; }
  }));
  return workspace('Your shortlist.', 'Keep your kind of people close.', 'saved', `<div class="cards">${tutors.filter(Boolean).length ? tutors.filter(Boolean).map(tutorCard).join('') : empty('Nothing saved yet.', 'Tap the heart on a tutor to save them here.', '<a class="btn" href="#find">Explore tutors</a>')}</div>${state.favorites.length !== tutors.filter(Boolean).length ? '<p class="note">Some saved tutors are currently unavailable and hidden from this list.</p>' : ''}`);
}
async function notificationsPage() {
  const notices = await api('/api/notifications');
  return workspace('In the loop.', 'Your account and lesson updates, all in one place.', 'notifications', `<div class="panel"><button class="btn secondary small" data-action="read-notifications">Mark all as read</button>${notices.length ? notices.map(n => `<div class="list-record">${n.seen ? '' : tag('New')}<h3>${escape(n.title)}</h3><p>${escape(n.body)}</p><small class="note">${escape(n.created_at)} UTC</small>${/^(booking|reminder):\d+$/.test(n.reference) ? `<a class="text-btn" href="#booking/${n.reference.split(':')[1]}">View lesson</a>` : ''}</div>`).join('') : '<p class="note">No notifications yet.</p>'}</div>`);
}
async function accountPage() {
  const sessions = await api('/api/account/devices');
  state.devices = sessions;
  return workspace('Your account, your control.', 'Keep your details current and your account secure.', 'account', `<div class="dashboard-grid"><div><div class="panel"><h2>Your details</h2><form data-form="account">${field('Name', 'name', state.user.name, 'text', 'required maxlength="80"')}${field('Display time zone', 'timezone', state.user.timezone, 'text', 'required')}<p class="note">Current email: ${escape(state.user.email)}</p><button class="btn">Save details</button>${errorBox}</form></div><div class="panel"><h2>Change your password</h2><form data-form="password">${field('Current password', 'password', '', 'password', 'required autocomplete="current-password"')}${field('New password', 'newPassword', '', 'password', 'required minlength="12" maxlength="128" autocomplete="new-password"')}${state.user.role === 'admin' ? field('Authenticator code', 'code', '', 'text', 'required pattern="[0-9]{6}" inputmode="numeric" autocomplete="one-time-code"') : ''}<p class="note">12-128 characters. Long, unique passphrases work well. All devices are signed out after a change.</p><button class="btn secondary">Change password</button>${errorBox}</form></div><div class="panel"><h2>Change your email</h2><form data-form="email">${field('New email', 'email', '', 'email', 'required autocomplete="email"')}${field('Current password', 'password', '', 'password', 'required autocomplete="current-password"')}${state.user.role === 'admin' ? field('Authenticator code', 'code', '', 'text', 'required pattern="[0-9]{6}" inputmode="numeric"') : ''}<p class="note">Your old email remains active until you verify the new address. Verification signs out existing sessions.</p><button class="btn secondary">Request email change</button>${errorBox}</form></div></div><div><div class="panel"><h2>Signed-in sessions</h2>${sessions.map(s => `<div class="list-record">${tag(s.current ? 'This device' : 'Other device', 'neutral')}<p>Started: ${date(s.created)}</p><p>Expires: ${date(s.expires)}</p></div>`).join('')}<button class="btn secondary" data-action="logout-all">Sign out all devices</button></div><div class="panel"><h2>Your data</h2><p class="note">Download your account information and your own lesson records.</p><a class="btn secondary" href="/api/account/export">Download account export</a><p class="note"><a href="#privacy">Privacy and retention details</a></p></div><div class="panel"><h2>Leave or take a break</h2><p class="note">Resolve open lessons first. Deactivation hides your account; support can restore it. Deletion anonymizes personal fields while retaining necessary lesson and audit history.</p><button class="btn secondary" data-action="deactivate" data-delete="false">Deactivate account</button><button class="text-btn" data-action="deactivate" data-delete="true">Delete account personal data</button></div></div></div>`);
}
async function adminPage(params) {
  const data = await api(`/api/admin?q=${encodeURIComponent(params.get('q') || '')}`);
  state.adminSettings = data.settings;
  return workspace('Keep the marketplace thriving.', 'Review carefully. Act transparently. Every sensitive change is audited.', 'admin', `<div class="notice warning">Enter a fresh authenticator code for each administrative action. Codes cannot be reused for sensitive changes.</div><div class="field admin-code"><label for="admin-code">Authenticator code for next action</label><input id="admin-code" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="6-digit code"></div><div class="stats"><div class="stat"><strong>${data.metrics.tutors}</strong><span>Real tutor accounts</span></div><div class="stat"><strong>${data.metrics.learners}</strong><span>Learner accounts</span></div><div class="stat"><strong>${data.metrics.pendingMail}</strong><span>Queued emails</span></div></div><div class="actions"><a class="btn secondary small" href="/api/admin/metrics">Export marketplace metrics</a><a class="btn secondary small" href="#notifications">My notifications</a></div><div class="dashboard-grid"><div><div class="panel"><h2>Tutor application queue</h2>${data.profiles.length ? data.profiles.map(p => `<div class="list-record">${tag(p.status)}${p.suspended ? tag('Suspended', 'bad') : ''}<h3>${escape(p.name)} &middot; ${escape(p.city)}</h3><p>${escape(p.headline)}</p><p class="prose">${escape(p.bio)}</p><p>Qualifications: ${escape(p.credentials)}</p><p>${escape(p.review_note)}</p><div class="actions">${[['approved', 'Approve'], ['changes_requested', 'Request changes'], ['rejected', 'Reject']].map(([status, label]) => `<button class="btn secondary small" data-action="admin-profile" data-id="${p.user_id}" data-status="${status}">${label}</button>`).join('')}</div></div>`).join('') : '<p class="note">No tutor applications yet.</p>'}</div><div class="panel"><h2>Qualification evidence</h2>${data.credentials.map(c => `<div class="list-record">${tag(c.state)}<h3>${escape(c.name)}</h3><p>${escape(c.claim)}</p><p>${escape(c.note)}</p>${c.has_evidence ? `<a class="text-btn" href="/api/credentials/${c.tutor_id}/evidence">Download private evidence</a>` : '<p class="note">No supporting evidence submitted.</p>'}<div class="actions">${[['verified', 'Verify claim'], ['clarification', 'Request clarification'], ['rejected', 'Reject claim']].map(([status, label]) => `<button class="btn secondary small" data-action="admin-credential" data-id="${c.tutor_id}" data-status="${status}">${label}</button>`).join('')}</div></div>`).join('') || '<p class="note">No qualification claims.</p>'}</div><div class="panel"><h2>Reports and support</h2>${data.reports.map(r => `<div class="list-record">${tag(r.state, r.state === 'open' ? 'warn' : 'neutral')}<h3>${escape(r.target_type)} #${r.target_id}</h3><p>From ${escape(r.reporter)}</p><p class="prose">${escape(r.reason)}</p><p>${escape(r.resolution)}</p>${r.target_type === 'booking' ? `<a class="text-btn" href="#booking/${r.target_id}">Inspect lesson</a>` : ''}${r.target_type === 'review' ? `<button class="text-btn" data-action="admin-review" data-id="${r.target_id}">Hide review with reason</button>` : ''}${r.state === 'open' ? `<button class="btn secondary small" data-action="admin-report" data-id="${r.id}">Resolve report</button>` : ''}</div>`).join('') || '<p class="note">No reports.</p>'}</div></div><div><div class="panel"><h2>Accounts and lessons</h2><form class="searchbar" data-form="admin-search"><label class="sr-only" for="admin-search">Name, email or booking ID</label><input id="admin-search" name="q" value="${escape(params.get('q') || '')}" placeholder="Name, email, or booking ID"><button class="btn small">Search</button></form>${data.users.map(u => `<div class="list-record"><h3>${escape(u.name)}</h3><p>${escape(u.email)} &middot; ${escape(u.role)} &middot; ${u.verified ? 'Email verified' : 'Unverified'}</p>${u.suspended ? tag('Suspended', 'bad') : ''}<button class="btn secondary small" data-action="admin-user" data-id="${u.id}" data-suspended="${!u.suspended}">${u.suspended ? 'Restore account' : 'Suspend account'}</button></div>`).join('')}<h3>Recent / matching lessons</h3>${data.bookings.map(b => `<div class="list-record">${tag(b.status)}<p>#${b.id} ${escape(b.student_name)} &harr; ${escape(b.tutor_name)}</p><p>${escape(date(b.starts_at))}</p><div class="actions"><a class="text-btn" href="#booking/${b.id}">Inspect</a>${['pending', 'accepted', 'disputed'].includes(b.status) ? `<button class="btn secondary small" data-action="admin-booking" data-id="${b.id}" data-status="cancelled">Cancel with reason</button>` : ''}${b.status === 'disputed' ? `<button class="btn secondary small" data-action="admin-booking" data-id="${b.id}" data-status="completed">Resolve as completed</button><button class="btn secondary small" data-action="admin-booking" data-id="${b.id}" data-status="non_delivery">Resolve non-delivery</button>` : ''}</div></div>`).join('')}</div><div class="panel"><h2>Subject catalog</h2><p class="note">${data.categories.map(escape).join(' &middot; ')}</p><form data-form="category">${field('New subject', 'name', '', 'text', 'required maxlength="80"')}<button class="btn secondary">Add subject</button>${errorBox}</form></div><div class="panel"><h2>Recent audit events</h2><div class="table-wrap"><table><thead><tr><th>Actor</th><th>Action / target</th><th>Reason</th><th>Time (UTC)</th></tr></thead><tbody>${data.audit.map(a => `<tr><td>${escape(a.actor || 'System')}</td><td>${escape(a.action)} #${a.target_id}</td><td>${escape(a.reason)}</td><td>${escape(a.created_at)}</td></tr>`).join('')}</tbody></table></div></div></div></div>`);
}
const policies = {
  terms: ['Terms of use', `<p>Tutorly is a tutoring discovery and lesson-coordination platform for adult account holders in Romania. You must be at least 18, provide accurate account information, and use the platform respectfully. Adults may coordinate tutoring for dependents; dependent accounts are not supported.</p><h2>Your responsibilities</h2><p>Tutors must accurately describe their services, rates and qualifications. Learners and tutors must confirm lesson arrangements privately, protect each other's information, and comply with applicable law. No platform payment, escrow, refund service or guaranteed learning outcome is offered in this release.</p><h2>Profiles and moderation</h2><p>Human profile approval is distinct from qualification verification, identity verification and background screening. Administrators may restrict violating accounts or content with a recorded reason. You may appeal through support.</p><div class="notice warning">Launch policy draft: the operator's legal identity, contact details, final consumer terms and jurisdiction-specific review must be supplied before opening this site to the public.</div>`],
  privacy: ['Privacy & account control', `<p>Public tutor data includes name, introduction, general city, experience, qualification claims, active offers and eligible reviews. Account emails, credential evidence and booking messages are not public.</p><h2>How data is used</h2><p>We use account data to authenticate you, coordinate lessons, deliver essential notifications, review tutor qualifications and respond to reports. Authorized administrators may inspect necessary records for support; sensitive actions are audited.</p><h2>Your choices</h2><p>Use Account to export your information, sign out devices, deactivate your account or anonymize personal data after resolving open lessons. Evidence is removed upon account deletion. Necessary lesson and audit records retain references with anonymized personal fields.</p><h2>Proposed retention</h2><p>Sessions expire after 7 days; reset links after 1 hour; verification links after 24 hours. Sent email queue entries are removed. Business and audit retention must be configured and approved by the operator before public launch. Avoid posting dependent names or unnecessary sensitive information.</p><div class="notice warning">Launch policy draft: controller identity, processor list, legal bases, business retention periods, rights contact and applicable Romanian/EU privacy disclosures require operator approval before public launch.</div>`],
  policy: ['Lesson coordination policy', `<p>A request is not a confirmed lesson. A tutor must accept it before the response deadline. Unanswered requests expire. Pending requests do not reserve a time.</p><h2>Prices and payment</h2><p>All listed rates are in RON. The request shows the total for its duration, and its agreed price stays fixed when an offer changes. Tutorly does not collect payment or verify external payment. Agree on any external payment arrangements before the lesson.</p><h2>Changes and cancellation</h2><p>Either participant may cancel an accepted lesson with a reason. A proposed reschedule does not replace the original time until accepted. No platform cancellation charge or refund is created.</p><h2>Completion and reviews</h2><p>Tutors may mark lessons completed only after their scheduled end. Learners may report non-delivery within 7 days, and support reviews the dispute. Reviews are restricted to completed lessons, one per booking; edits are available for 7 days unless moderated.</p>`],
  trust: ['Trust is built, not assumed.', `<p>Profile approval checks an application for completeness and suitability. It is not a guarantee of teaching quality, identity, background checks or learning outcomes.</p><h2>Qualification labels</h2><p><strong>Self-reported:</strong> a tutor supplied this claim; supporting evidence has not been approved. <strong>Evidence reviewed:</strong> an administrator reviewed evidence supporting the displayed qualification. Changed claims lose verification until reviewed again.</p><h2>Real experience, real reviews</h2><p>Only learners with completed bookings may review lessons. New tutors show no invented ratings. Sample profiles are labeled and cannot receive requests.</p><h2>Speak up</h2><p>Report a profile, message, lesson or review through its report action. Administrators record decisions and you can appeal through support. Keep exact addresses and dependent information out of public profiles.</p>`]
};
function infoPage(path) {
  if (policies[path]) {
    const [title, body] = policies[path];
    return `<section class="wrap page"><div class="narrow panel policy"><h1>${title}</h1>${body}<a class="btn secondary" href="#support">Contact support</a></div></section>`;
  }
  if (path === 'support') return `<section class="wrap page"><div class="narrow panel"><h1>We're here to help.</h1><p class="note">For a lesson issue, open the lesson and use its support action. Report profiles and reviews from their pages. For account questions or appeals, use this form.</p>${state.user ? `<form data-form="support">${textarea('How can we help?', 'reason', '', 'required maxlength="2000"')}<button class="btn">Send to support</button>${errorBox}</form>` : '<p class="notice">Sign in to submit a private support request. If you cannot access your account, try password reset or verification resend below.</p><div class="actions"><button class="btn" data-action="auth" data-mode="forgot">Reset password</button><button class="btn secondary" data-action="auth" data-mode="resend">Resend verification</button></div>'}<div class="notice warning">The operator must publish an external support contact before public launch so suspended users can appeal without signing in.</div></div></section>`;
  if (path === 'teach') return `<section class="wrap page"><div class="narrow"><span class="eyebrow">Give your expertise a purpose</span><h1>Someone is waiting for<br>your way of explaining it.</h1><p class="prose">Teach the subjects you love, at the levels you know best. Set your own rates and availability. We help the right learners find you.</p><div class="panel policy"><h2>Your path to teaching</h2><ol><li>Create a tutor account and verify your email.</li><li>Write your introduction, qualifications, and teaching offers.</li><li>Set availability in your time zone. Submit supporting evidence privately.</li><li>Submit your application for human review.</li><li>Receive relevant requests, agree on lessons, and help learners move forward.</li></ol><div class="notice">Free enrollment. No paid tutor subscriptions or platform payment processing in this release. An evidence-reviewed badge is never purchased.</div><button class="btn" data-action="auth" data-mode="register" data-role="tutor">Become a tutor ${icon('arrow')}</button></div></div></section>`;
  return `<section class="wrap page"><div class="narrow"><span class="eyebrow">A better way to find your next step</span><h1>Learning starts<br>with the right connection.</h1><div class="panel policy"><h2>1. Find your fit</h2><p>Search by subject, exam, curriculum, level, format and budget. Compare honest qualification labels, rates and genuine reviews.</p><h2>2. Make a plan</h2><p>Choose an offer and available time, share your goals, and send a request. Your tutor confirms. A private conversation keeps your arrangements together.</p><h2>3. Learn, reflect, repeat</h2><p>Meet your tutor, ask questions, and make progress. Review your completed lesson or request another session. Rescheduling and cancellation are clear and traceable.</p><a class="btn" href="#find">Find your next tutor ${icon('arrow')}</a></div></div></section>`;
}
function openDialog(title, body) {
  $('#dialog').innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${title}</h2><button class="icon-btn" data-action="close-dialog" aria-label="Close dialog">${icon('close')}</button></div>${body}`;
  if (!$('#dialog').open) $('#dialog').showModal();
}
function notificationPreferences() {
  return `<div class="panel"><h2>Email preferences</h2><form data-form="notification-preferences"><label class="check"><input type="checkbox" name="reminders_email" ${state.user.reminders_email ? 'checked' : ''}>Email upcoming-lesson reminders</label><label class="check"><input type="checkbox" name="messages_email" ${state.user.messages_email ? 'checked' : ''}>Email notifications for new private messages</label><p class="note">In-app notices and essential account/booking emails stay enabled.</p><button class="btn secondary">Save email preferences</button>${errorBox}</form></div>`;
}
function schedulingSettings() {
  return `<div class="panel"><h2>Marketplace scheduling defaults</h2><form data-form="scheduling-settings"><div class="field-row">${field('Request lead time (hours)', 'leadHours', state.adminSettings.leadHours, 'number', 'required min="0" max="168"')}${field('Response deadline (hours)', 'responseHours', state.adminSettings.responseHours, 'number', 'required min="1" max="72"')}</div><p class="note">Enter a fresh authenticator code above. Changes apply to future requests, not existing deadlines.</p><button class="btn secondary">Update scheduling rules</button>${errorBox}</form></div>`;
}
function authDialog(mode = 'login', role = 'student') {
  if (state.user && mode === 'register') { navigate(state.user.role === 'tutor' ? 'profile' : 'dashboard'); return; }
  const titles = { login: 'Welcome back.', register: 'Your next chapter.', forgot: 'A fresh start.', resend: 'Verify your email.' };
  let body = `<form data-form="auth" data-mode="${mode}">`;
  if (mode === 'register') body += `<div class="radio-options"><label><input type="radio" name="role" value="student" ${role === 'student' ? 'checked' : ''}> I'm learning</label><label><input type="radio" name="role" value="tutor" ${role === 'tutor' ? 'checked' : ''}> I'm teaching</label></div>${field('Your name', 'name', '', 'text', 'required maxlength="80" autocomplete="name"')}`;
  body += field('Email', 'email', '', 'email', 'required maxlength="254" autocomplete="email"');
  if (['login', 'register'].includes(mode)) body += field('Password', 'password', '', 'password', `required ${mode === 'register' ? 'minlength="12"' : ''} maxlength="128" autocomplete="${mode === 'register' ? 'new-password' : 'current-password'}"`);
  if (mode === 'register') body += `<p class="dialog-help">Use a unique passphrase, 12-128 characters. Password managers welcome.</p><label class="check"><input type="checkbox" name="adult" required>I confirm I am 18 or older. No child accounts.</label><label class="check"><input type="checkbox" name="consent" required>I accept the <a href="#terms" data-action="policy-link">Terms</a> and acknowledge the <a href="#privacy" data-action="policy-link">Privacy policy</a>.</label>`;
  if (mode === 'login') body += `${field('Authenticator code (administrators only)', 'code', '', 'text', 'inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code"')}<p class="dialog-help">Your email must be verified. Administrators also need an authenticator code.</p>`;
  body += `<button class="btn full">${{ login: 'Sign in', register: 'Create account', forgot: 'Send reset link', resend: 'Resend verification' }[mode]} ${icon('arrow')}</button>${errorBox}</form><div class="auth-links">${mode === 'login' ? '<button class="text-btn" data-action="auth" data-mode="forgot">Forgot password?</button><button class="text-btn" data-action="auth" data-mode="register">Create account</button>' : '<button class="text-btn" data-action="auth" data-mode="login">Back to sign in</button>'}</div>${mode === 'login' ? '<button class="text-btn" data-action="auth" data-mode="resend">Resend verification email</button>' : ''}`;
  openDialog(titles[mode], body);
}
async function showClassroom(id) {
  const path = `/api/bookings/${id}/classroom`;
  const summary = $('.booking-summary');
  const info = await api(path);
  if (!summary?.isConnected || info.provider === 'off') return;
  const panel = document.createElement('div');
  panel.className = 'notice';
  panel.innerHTML = `<strong>Video classroom · ${info.provider === 'daily' ? 'Daily' : 'Jitsi'}</strong>
    <p class="note">Join from ${escape(date(info.opensAt))} until ${escape(date(info.closesAt))}. The meeting service receives your name, account ID and call media. Camera and microphone start off. Tutorly does not record lessons.</p>
    <button class="btn small">Join classroom</button>`;
  summary.after(panel);
  const button = panel.querySelector('button');
  function updateWindow() {
    const now = Date.now();
    button.disabled = now < info.opensAt || now >= info.closesAt;
    const next = now < info.opensAt ? info.opensAt : info.closesAt;
    if (next > now) state.joinTimer = setTimeout(updateWindow, Math.min(2147483647, next - now));
  }
  updateWindow();
  button.onclick = async () => {
    button.disabled = true;
    const dialog = document.createElement('dialog');
    dialog.className = 'classroom';
    dialog.setAttribute('aria-label', 'Video classroom');
    dialog.innerHTML = '<button class="btn secondary small">Leave classroom</button><div></div>';
    let leave, poll;
    dialog.onclose = () => {
      clearInterval(poll);
      dialog.remove();
      leave?.();
      button.disabled = Date.now() >= info.closesAt;
    };
    dialog.querySelector('button').onclick = () => dialog.close();
    try {
      const { mount } = await import('/classroom.js');
      const access = await api(path, 'POST', {});
      if (!button.isConnected) return;
      document.body.append(dialog);
      dialog.showModal();
      poll = setInterval(async () => {
        const check = await api(path).catch(() => null);
        if (!check?.available || check.closesAt !== access.closesAt || check.provider !== access.provider) dialog.close();
      }, 30000);
      leave = await mount(dialog.querySelector('div'), access, { onLeave: () => dialog.close() });
      if (!dialog.open) leave();
    } catch (error) {
      if (dialog.open) dialog.close();
      button.disabled = false;
      toast(dialog.isConnected ? 'Unable to connect. Retry or use private messages.' : error.message, true);
    }
  };
}
async function render() {
  clearTimeout(state.joinTimer);
  $('.classroom')?.close();
  const generation = ++state.generation;
  const { path, params } = routeParts();
  $('#main').innerHTML = '<div class="loading" role="status">Loading your space...</div>';
  chrome();
  try {
    const privatePaths = ['dashboard', 'lessons', 'profile', 'availability', 'saved', 'notifications', 'account', 'admin'];
    if ((privatePaths.includes(path) || path.startsWith('booking/')) && !state.user) {
      state.returnTo = location.hash;
      $('#main').innerHTML = `<section class="wrap page">${empty('Your space is waiting.', 'Sign in with a verified account to continue.', '<button class="btn" data-action="auth" data-mode="login">Sign in</button>')}</section>`;
      authDialog();
      return;
    }
    if (['profile', 'availability'].includes(path) && state.user?.role !== 'tutor' || path === 'saved' && state.user?.role !== 'student' || path === 'admin' && state.user?.role !== 'admin') throw new Error('This workspace is not available for your role.');
    let html;
    if (path === 'find') { state.searchHash = location.hash || '#find'; html = await discovery(params); }
    else if (path.startsWith('tutor/')) html = await tutorPage(path.split('/')[1]);
    else if (path === 'dashboard') html = await dashboard();
    else if (path === 'lessons') html = await lessons();
    else if (path.startsWith('booking/')) html = await bookingPage(path.split('/')[1]);
    else if (path === 'profile') html = await profilePage();
    else if (path === 'availability') html = await availabilityPage();
    else if (path === 'saved') html = await savedPage();
    else if (path === 'notifications') html = await notificationsPage();
    else if (path === 'account') html = await accountPage();
    else if (path === 'admin') html = await adminPage(params);
    else if (path === 'verify') html = `<section class="wrap page"><div class="auth-page panel"><h1>Verify your email.</h1><p class="note">Confirm to consume your one-time verification link.</p><form data-form="verify"><input type="hidden" name="token" value="${escape(params.get('token'))}"><button class="btn full">Verify email</button>${errorBox}</form><button class="text-btn" data-action="auth" data-mode="resend">Need a new link?</button></div></section>`;
    else if (path === 'reset') html = `<section class="wrap page"><div class="auth-page panel"><h1>A fresh start.</h1><form data-form="reset"><input type="hidden" name="token" value="${escape(params.get('token'))}">${field('New password', 'password', '', 'password', 'required minlength="12" maxlength="128" autocomplete="new-password"')}<button class="btn full">Reset password</button>${errorBox}</form></div></section>`;
    else html = infoPage(path);
    if (generation !== state.generation) return;
    $('#main').innerHTML = html;
    if (path.startsWith('booking/') && state.onlineLesson) showClassroom(state.onlineLesson).catch(() => toast('Video unavailable. Use private messages.', true));
    if (path === 'support' && state.config.supportEmail) {
      $('#main .panel').insertAdjacentHTML('afterbegin', `<div class="notice">Contact ${escape(state.config.operatorName || 'Tutorly support')}: <a href="mailto:${escape(state.config.supportEmail)}">${escape(state.config.supportEmail)}</a>. This external route is available for account recovery and appeals even when you cannot sign in.</div>`);
    }
    if (path === 'account') {
      $('#main .dashboard-grid').insertAdjacentHTML('beforebegin', notificationPreferences());
      const devices = $('[data-action="logout-all"]').closest('.panel');
      devices.querySelectorAll('.list-record').forEach((record, index) => {
        const device = state.devices[index];
        record.querySelector('.tag').textContent += ` · ${device.device}`;
        if (!device.current) record.insertAdjacentHTML('beforeend',
          `<button class="btn secondary small" data-action="revoke-device" data-ref="${escape(device.ref)}">Sign out this device</button>`);
      });
    }
    if (path === 'admin') $('#main .stats').insertAdjacentHTML('afterend', schedulingSettings());
    if (path.startsWith('booking/')) {
      const details = [state.bookingSnapshot.exam, state.bookingSnapshot.curriculum, state.bookingSnapshot.class_name, state.bookingSnapshot.level].filter(Boolean).map(escape).join(' &middot; ');
      if (details) $('#main .booking-summary').insertAdjacentHTML('afterend', `<p class="notice">Agreed offer details: ${details}</p>`);
    }
    document.title = `Tutorly | ${path === 'find' ? 'Find your kind of tutor' : path.replaceAll('/', ' · ')}`;
    if (path.startsWith('tutor/') && $('#offerId')) await loadSlots(path.split('/')[1], $('#offerId').value);
  } catch (error) {
    if (generation === state.generation) $('#main').innerHTML = `<section class="wrap page">${empty('Let\'s try that again.', escape(error.message), '<button class="btn secondary" data-action="retry">Retry</button> <a href="#find" class="text-btn">Find tutors</a>')}</section>`;
  }
}
async function refreshUser() {
  state.user = (await api('/api/me')).user;
  state.favorites = state.user?.role === 'student' ? await api('/api/favorites') : [];
  chrome();
}
function reasonDialog(title, form, attributes = '', requireReason = true) {
  openDialog(title, `<form data-form="${form}" ${attributes}>${textarea('Reason / details', 'reason', '', `${requireReason ? 'required' : ''} maxlength="1500"`)}<button class="btn">Confirm</button>${errorBox}</form>`);
}
document.addEventListener('click', async e => {
  const button = e.target.closest('[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  if (button.tagName === 'BUTTON') e.preventDefault();
  try {
    if (action === 'auth') return authDialog(button.dataset.mode, button.dataset.role);
    if (action === 'close-dialog' || action === 'policy-link') return $('#dialog').close();
    if (action === 'retry') return render();
    if (action === 'revoke-device') {
      const response = await api(`/api/account/devices/${button.dataset.ref}`, 'DELETE');
      toast(response.message);
      return render();
    }
    if (action === 'logout' || action === 'logout-all') {
      const response = await api(action === 'logout' ? '/api/auth/logout' : '/api/account/logout-all', 'POST', {});
      await refreshUser(); navigate('find'); toast(response.message); return;
    }
    if (action === 'subject') { const { params } = routeParts(); params.set('subject', button.dataset.subject); params.delete('page'); navigate('find', params); return; }
    if (action === 'clear-filters') return navigate('find');
    if (action === 'page') { const { params } = routeParts(); params.set('page', button.dataset.page); return navigate('find', params); }
    if (action === 'choose-offer') { $('#offerId').value = button.dataset.id; await loadSlots($('#slot-fields').dataset.tutor, button.dataset.id); $('#offerId').focus(); return; }
    if (action === 'favorite') {
      if (state.user?.role !== 'student') { state.returnTo = location.hash; authDialog('login'); toast('Sign in as a learner to save tutors.'); return; }
      const id = Number(button.dataset.id);
      const response = await api(`/api/favorites/${id}`, state.favorites.includes(id) ? 'DELETE' : 'PUT', {});
      state.favorites = await api('/api/favorites');
      toast(response.message); await render(); return;
    }
    if (action === 'report') {
      if (!state.user) return authDialog('login');
      return reasonDialog('Tell us what happened.', 'report', `data-type="${button.dataset.type}" data-id="${button.dataset.id}"`);
    }
    if (action === 'lesson-action') {
      if (['decline', 'cancel', 'dispute'].includes(button.dataset.kind)) return reasonDialog('Confirm lesson change.', 'lesson-action', `data-id="${button.dataset.id}" data-kind="${button.dataset.kind}"`);
      const response = await api(`/api/bookings/${button.dataset.id}/action`, 'POST', { action: button.dataset.kind, reason: '' });
      toast(response.message); await render(); return;
    }
    if (action === 'proposal-action') {
      const response = await api(`/api/bookings/${button.dataset.id}/reschedule/${button.dataset.proposal}`, 'POST', { action: button.dataset.kind });
      toast(response.message); await render(); return;
    }
    if (action === 'submit-profile' || action === 'pause-profile') {
      const response = await api(action === 'submit-profile' ? '/api/tutor/submit' : '/api/tutor/pause', action === 'submit-profile' ? 'POST' : 'PATCH', action === 'submit-profile' ? {} : { paused: button.dataset.paused === 'true' });
      toast(response.message); await render(); return;
    }
    if (action === 'edit-offer') {
      const { offers } = await api('/api/tutor/profile');
      return openDialog('Edit your offer.', offerForm(offers.find(o => o.id === Number(button.dataset.id))));
    }
    if (action === 'archive-offer') {
      const response = await api(`/api/tutor/offers/${button.dataset.id}`, 'DELETE', {});
      toast(response.message); await render(); return;
    }
    if (action === 'read-notifications') { await api('/api/notifications/read', 'POST', {}); return render(); }
    if (action === 'deactivate') return openDialog(button.dataset.delete === 'true' ? 'Delete personal account data?' : 'Deactivate your account?', `<form data-form="deactivate" data-delete="${button.dataset.delete}"><p class="dialog-help">Resolve all open lessons first. This signs out all devices.${button.dataset.delete === 'true' ? ' Personal account fields will be anonymized. Necessary lesson and audit records remain.' : ' Support is needed for restoration.'}</p>${field('Current password', 'password', '', 'password', 'required autocomplete="current-password"')}${state.user.role === 'admin' ? field('Authenticator code', 'code', '', 'text', 'required pattern="[0-9]{6}" inputmode="numeric"') : ''}<button class="btn danger">Confirm</button>${errorBox}</form>`);
    if (action.startsWith('admin-')) {
      state.adminCode = $('#admin-code')?.value || '';
      if (!/^\d{6}$/.test(state.adminCode)) { $('#admin-code')?.focus(); throw new Error('Enter a fresh 6-digit authenticator code for this action.'); }
      return reasonDialog('Record an administrative decision.', action, `data-id="${button.dataset.id}" data-status="${button.dataset.status || ''}" data-suspended="${button.dataset.suspended || ''}"`);
    }
  } catch (error) { toast(error.message, true); }
});
document.addEventListener('change', async e => {
  try {
    if (e.target.dataset.change === 'sort') { const { params } = routeParts(); params.set('sort', e.target.value); params.delete('page'); navigate('find', params); }
    if (e.target.dataset.change === 'offer') await loadSlots(e.target.dataset.tutor, e.target.value);
  } catch (error) { toast(error.message, true); }
});
document.addEventListener('submit', async e => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  const values = Object.fromEntries(new FormData(form));
  const kind = form.dataset.form;
  const button = form.querySelector('button[type=submit],button:not([type])');
  if (button) button.disabled = true;
  const error = form.querySelector('.form-error');
  if (error) error.textContent = '';
  try {
    let response;
    if (kind === 'search' || kind === 'filters') {
      const { params } = routeParts();
      if (kind === 'search') { if (values.q) params.set('q', values.q); else params.delete('q'); }
      else {
        for (const key of ['subject', 'level', 'mode', 'city', 'min', 'max', 'exam', 'curriculum', 'class', 'verified', 'after', 'before']) {
          if (values[key]) params.set(key, ['after', 'before'].includes(key) ? new Date(values[key]).toISOString() : values[key]); else params.delete(key);
        }
      }
      params.delete('page'); navigate('find', params); return;
    }
    if (kind === 'auth') {
      const mode = form.dataset.mode;
      response = await api(`/api/auth/${mode}`, 'POST', { ...values, adult: values.adult === 'on', consent: values.consent === 'on' });
      if (mode === 'login') { await refreshUser(); $('#dialog').close(); const target = state.returnTo || '#dashboard'; state.returnTo = null; location.hash = target; await render(); }
      else { $('#dialog').close(); authDialog('login'); }
    } else if (kind === 'verify' || kind === 'reset') {
      response = await api(`/api/auth/${kind}`, 'POST', values);
      history.replaceState(null, '', `${location.pathname}#find`);
      await refreshUser(); await render(); authDialog('login');
    } else if (kind === 'book') {
      if (state.user?.role !== 'student') { state.returnTo = location.hash; authDialog('login'); throw new Error('Sign in as a verified learner to request a lesson.'); }
      form.dataset.requestKey ||= crypto.randomUUID();
      response = await api('/api/bookings', 'POST', { ...values, offerId: Number(values.offerId), requestKey: form.dataset.requestKey });
      navigate(`booking/${response.id}`);
    } else if (kind === 'profile') {
      response = await api('/api/tutor/profile', 'PUT', { ...values, experience: Number(values.experience) }); await render();
    } else if (kind === 'offer') {
      response = await api(`/api/tutor/offers${form.dataset.id ? `/${form.dataset.id}` : ''}`, form.dataset.id ? 'PUT' : 'POST', { ...values, price: Number(values.price), duration: Number(values.duration) });
      if ($('#dialog').open) $('#dialog').close(); await render();
    } else if (kind === 'availability') {
      const { profile } = await api('/api/tutor/profile');
      const existing = JSON.parse(profile.exceptions).filter(ex => !new FormData(form).getAll('remove-exception').includes(ex.date) && ex.date !== values['exception-date']);
      if (values['exception-date']) existing.push({ date: values['exception-date'], windows: values['exception-off'] ? [] : [{ start: values['exception-start'], end: values['exception-end'] }] });
      response = await api('/api/tutor/availability', 'PUT', {
        timezone: values.timezone,
        windows: Array.from({ length: 7 }, (_, day) => day).filter(day => values[`day-${day}`]).map(day => ({ day, start: values[`start-${day}`], end: values[`end-${day}`] })),
        exceptions: existing
      }); await render();
    } else if (kind === 'evidence') {
      const file = form.querySelector('input[type=file]').files[0];
      if (!file || file.size > 2 * 1024 * 1024) throw new Error('Choose a PDF no larger than 2 MB.');
      response = await api('/api/tutor/evidence', 'PUT', file, { 'Content-Type': 'application/pdf' }); await render();
    } else if (kind === 'message') { response = await api(`/api/bookings/${form.dataset.id}/messages`, 'POST', values); await render(); }
    else if (kind === 'reschedule') { response = await api(`/api/bookings/${form.dataset.id}/reschedule`, 'POST', { startsAt: new Date(values.startsAt).toISOString() }); await render(); }
    else if (kind === 'review') { response = await api(`/api/bookings/${form.dataset.id}/review`, 'PUT', { ...values, rating: Number(values.rating) }); await render(); }
    else if (kind === 'lesson-action') { response = await api(`/api/bookings/${form.dataset.id}/action`, 'POST', { action: form.dataset.kind, reason: values.reason }); $('#dialog').close(); await render(); }
    else if (kind === 'report' || kind === 'support') { response = await api('/api/reports', 'POST', { type: kind === 'support' ? 'support' : form.dataset.type, targetId: Number(form.dataset.id || state.user.id), reason: values.reason }); if ($('#dialog').open) $('#dialog').close(); else form.reset(); }
    else if (kind === 'account') { response = await api('/api/account', 'PATCH', values); await refreshUser(); await render(); }
    else if (kind === 'notification-preferences') { response = await api('/api/account/notifications', 'PATCH', { reminders_email: values.reminders_email === 'on', messages_email: values.messages_email === 'on' }); await refreshUser(); await render(); }
    else if (kind === 'password') { response = await api('/api/account/password', 'POST', values); await refreshUser(); navigate('find'); authDialog('login'); }
    else if (kind === 'email') { response = await api('/api/account/email', 'POST', values); form.reset(); }
    else if (kind === 'deactivate') { response = await api('/api/account/deactivate', 'POST', { ...values, delete: form.dataset.delete === 'true' }); $('#dialog').close(); await refreshUser(); navigate('find'); }
    else if (kind === 'admin-search') { navigate('admin', new URLSearchParams(values)); return; }
    else if (kind === 'category') {
      state.adminCode = $('#admin-code')?.value || '';
      response = await api('/api/admin/categories', 'POST', values); state.config = await api('/api/config'); await render();
    } else if (kind === 'scheduling-settings') {
      state.adminCode = $('#admin-code')?.value || '';
      response = await api('/api/admin/settings', 'POST', { leadHours: Number(values.leadHours), responseHours: Number(values.responseHours) });
      state.config = await api('/api/config'); state.adminCode = ''; await render();
    } else if (kind.startsWith('admin-')) {
      const paths = { 'admin-profile': 'profiles', 'admin-credential': 'credentials', 'admin-user': 'users', 'admin-booking': 'bookings', 'admin-report': 'reports', 'admin-review': 'reviews' };
      response = await api(`/api/admin/${paths[kind]}/${form.dataset.id}`, 'POST', { reason: values.reason, status: form.dataset.status, state: form.dataset.status, suspended: form.dataset.suspended === 'true', hidden: true });
      state.adminCode = ''; $('#dialog').close(); await render();
    }
    if (response?.message) toast(response.message);
  } catch (err) { if (error) error.textContent = err.message; else toast(err.message, true); }
  finally { if (button) button.disabled = false; }
});
window.addEventListener('hashchange', () => { if ($('#dialog').open) $('#dialog').close(); render(); });
async function start() {
  try {
    state.csrf = (await api('/api/csrf')).token;
    state.config = await api('/api/config');
    await refreshUser();
    await render();
  } catch (error) {
    $('#main').innerHTML = `<section class="wrap page">${empty('We could not load Tutorly.', escape(error.message), '<button class="btn" data-action="retry">Try again</button>')}</section>`;
  }
}
start();
