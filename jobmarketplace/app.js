import http from 'node:http'
import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {jobTypes, serviceTypes, validateJob} from './content-config.js'

const failure = (status, message) => Object.assign(new Error(message), {status})
const id = value => {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw failure(400, 'Invalid ID.')
  return Number(value)
}

export function createApp({content, identity, origin, publicDir = new URL('./public/', import.meta.url), impersonationSecret = randomBytes(32)}) {
  const host = new URL(origin).host
  const schema = content.schema()
  const types = Object.keys(schema.postings)
  const files = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
    ['/app.bundle.js', ['app.bundle.js', 'text/javascript; charset=utf-8']],
    ['/favicon.svg', ['favicon.svg', 'image/svg+xml']]
  ])
  const json = (res, data, status = 200) => {
    res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'})
    res.end(JSON.stringify(data))
  }
  async function allJobs() {
    return (await Promise.all(types.map(type => content.postings(type)))).flat().sort((a, b) => b.id - a.id)
  }
  async function body(req) {
    if (req.headers.origin !== origin) throw failure(403, 'Request origin rejected.')
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw failure(415, 'Use JSON.')
    let size = 0
    const chunks = []
    for await (const chunk of req) {
      size += chunk.length
      if (size > 16_000_000) throw failure(413, 'Upload too large.')
      chunks.push(chunk)
    }
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString())
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
      return value
    } catch { throw failure(400, 'Invalid JSON object.') }
  }
  const cookieName = 'wl_as'
  const sign = (admin, target) => createHmac('sha256', impersonationSecret).update(JSON.stringify([admin, target])).digest('base64url')
  const clearCookie = 'wl_as=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict'
  const asCookie = req => req.headers.cookie?.match(/(?:^|; )wl_as=([^;]+)/)?.[1]
  function appendCookie(res, value) {
    const current = res.getHeader('Set-Cookie')
    res.setHeader('Set-Cookie', current ? [...[].concat(current), value] : value)
  }
  // Operators may act as a member. The cookie is HMAC-bound to the operator and target, and only honoured for operator sessions.
  async function resolve(req, res, action, input) {
    const real = await identity.authenticate(req, res, action, input)
    const cookie = asCookie(req)
    if (!cookie) return real
    const [target, mac] = decodeURIComponent(cookie).split('|')
    const expected = real?.operator ? sign(real.subject, target) : ''
    if (!real?.operator || !mac || mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) {
      appendCookie(res, clearCookie)
      return real
    }
    let profile
    try { profile = await content.getProfile(target) } catch { appendCookie(res, clearCookie); return real }
    if (req.method !== 'GET') console.log(JSON.stringify({event: 'impersonated-request', admin: real.subject, as: target, method: req.method, path: req.url}))
    return {subject: target, ...profile, operator: false, impersonating: {by: real.name, as: profile.name}}
  }
  async function member(req, res, action, input) {
    const user = await resolve(req, res, action, input)
    if (!user) throw failure(401, 'Sign in to continue.')
    return user
  }
  async function operator(req, res) {
    const user = await identity.authenticate(req, res, 'state')
    if (!user?.operator) throw failure(403, 'Administrator access required.')
    return user
  }
  return http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
    try {
      if (req.headers.host !== host) throw failure(421, 'Unrecognized host.')
      const url = new URL(req.url, origin)
      const path = url.pathname
      if (req.method === 'GET' && path === '/health') {
        await identity.publicInfo()
        return json(res, {ok: true})
      }
      if (req.method === 'GET' && files.has(path)) {
        const [name, type] = files.get(path)
        const bytes = await readFile(fileURLToPath(new URL(name, publicDir)))
        res.writeHead(200, {'Content-Type': type})
        return res.end(bytes)
      }
      if (req.method === 'GET' && path === '/api/schema') return json(res, {...schema, labels: jobTypes, serviceTypes})
      if (req.method === 'GET' && path === '/api/account/info') return json(res, await identity.publicInfo())
      if (req.method === 'GET' && path === '/api/jobs') {
        let jobs = await allJobs()
        const query = (url.searchParams.get('q') || '').trim().toLowerCase()
        const location = (url.searchParams.get('location') || '').trim().toLowerCase()
        const kind = url.searchParams.get('kind')
        if (kind) jobs = jobs.filter(job => serviceTypes.includes(job.type) === (kind === 'service'))
        for (const key of ['type', 'category', 'workplace']) {
          const value = url.searchParams.get(key)
          if (value) jobs = jobs.filter(job => (key === 'type' ? job.type : job.fields[key]) === value)
        }
        if (query) jobs = jobs.filter(job => Object.values(job.fields).some(value => String(value).toLowerCase().includes(query)))
        if (location) jobs = jobs.filter(job => String(job.fields.location || '').toLowerCase().includes(location))
        if (url.searchParams.get('sort') === 'pay') jobs.sort((a, b) =>
          Number(b.fields.payMax ?? b.fields.payMin ?? -1) - Number(a.fields.payMax ?? a.fields.payMin ?? -1))
        const offset = Number(url.searchParams.get('offset') || 0)
        if (!Number.isSafeInteger(offset) || offset < 0) throw failure(400, 'Invalid offset.')
        return json(res, {total: jobs.length, jobs: jobs.slice(offset, offset + 60)})
      }
      if (req.method === 'GET' && /^\/api\/jobs\/\d+$/.test(path)) {
        const job = (await allJobs()).find(job => job.id === id(path.split('/').at(-1)))
        if (!job) throw failure(404, 'Job no longer available.')
        return json(res, job)
      }
      if (req.method === 'GET' && path === '/api/me') {
        return json(res, await resolve(req, res, 'state'))
      }
      if (req.method === 'GET' && path === '/api/admin/members') {
        await operator(req, res)
        return json(res, await content.members())
      }
      if (req.method === 'GET' && path === '/api/mine') {
        const user = await member(req, res, 'state')
        return json(res, (await allJobs()).filter(job => job.owner === user.id))
      }
      if (req.method === 'GET' && path === '/api/threads') {
        const user = await member(req, res, 'state')
        return json(res, await content.messages.inbox(user.subject))
      }
      if (req.method === 'GET' && /^\/api\/threads\/\d+$/.test(path)) {
        const user = await member(req, res, 'state')
        return json(res, await content.messages.conversation(user.subject, id(path.split('/').at(-1))))
      }
      if (req.method === 'GET' && /^\/api\/photos\/\d+$/.test(path)) {
        const bytes = await content.photo(id(path.split('/').at(-1)))
        if (!bytes) throw failure(404, 'Image not available.')
        res.writeHead(200, {'Content-Type': 'image/jpeg'})
        return res.end(bytes)
      }
      if (req.method !== 'POST' || !path.startsWith('/api/')) throw failure(404, 'Not found.')
      const input = await body(req)
      if (path === '/api/admin/impersonate') {
        const admin = await operator(req, res)
        const members = await content.members()
        if (!members.some(item => item.subject === input.subject)) throw failure(400, 'Choose a member to view as.')
        appendCookie(res, `${cookieName}=${encodeURIComponent(`${input.subject}|${sign(admin.subject, input.subject)}`)}; Path=/; Max-Age=3600; HttpOnly; SameSite=Strict`)
        console.log(JSON.stringify({event: 'impersonation-start', admin: admin.subject, as: input.subject}))
        return json(res, {ok: true})
      }
      if (path === '/api/admin/stop') {
        appendCookie(res, clearCookie)
        return json(res, {ok: true})
      }
      if (/^\/api\/account\/[a-z]+$/.test(path)) {
        const action = path.split('/').at(-1)
        if (action !== 'logout' && asCookie(req) && (await resolve(req, res, 'state'))?.impersonating) throw failure(403, 'Stop viewing as a member before changing account security.')
        const result = await identity.account(req, res, action, input)
        if (action === 'logout') appendCookie(res, clearCookie)
        return json(res, result)
      }
      if (path === '/api/profile') {
        const user = await member(req, res, 'update', input)
        await content.updateProfile(user.subject, {name: input.name, fields: input.fields})
        return json(res, {ok: true})
      }
      if (path === '/api/jobs') {
        const user = await member(req, res, input.id == null ? 'publish' : 'update', input)
        if (!types.includes(input.type)) throw failure(400, 'Choose a job type.')
        validateJob(input.fields, schema.postings[input.type])
        return json(res, await content.publish(user.subject, input.type, {
          fields: input.fields, id: input.id, photo: input.photo
        }), input.id == null ? 201 : 200)
      }
      if (/^\/api\/jobs\/\d+\/retire$/.test(path)) {
        const user = await member(req, res, 'update', input)
        await content.retire(user.subject, input.type, id(path.split('/')[3]), input.remove ?? false)
        return json(res, {ok: true})
      }
      if (path === '/api/messages') {
        const user = await member(req, res, 'message', input)
        return json(res, await content.messages.send(user.subject, {
          posting: input.posting, thread: input.thread, text: input.text
        }), 201)
      }
      if (/^\/api\/threads\/\d+\/read$/.test(path)) {
        const user = await member(req, res, 'state', input)
        return json(res, await content.messages.conversation(user.subject, id(path.split('/')[3]), true))
      }
      throw failure(404, 'Not found.')
    } catch (error) {
      const status = error.status || 500
      if (status >= 500) console.error('Request failed:', error.message)
      json(res, {error: status >= 500 ? 'Service unavailable. Please try again.' : error.message, operator: error.operator}, status)
    }
  })
}
