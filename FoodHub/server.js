import express from 'express'
import { mkdirSync, existsSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import Stripe from 'stripe'
import { createHub } from './identityhub/hub.js'
import { token, requireThat as check } from './identityhub/security.js'
import { catalog, categories } from './catalog.js'
import { orders } from './orders.js'
import { demoWorkspace } from './demo.js'

const env = process.env
const port = Number(env.PORT || 3010)
const origin = env.PUBLIC_ORIGIN || `http://localhost:${port}`
const host = new URL(origin).host
const dir = resolve(env.FOODHUB_DATA || 'data')
mkdirSync(dir, { recursive: true, mode: 0o700 })
const path = (name) => join(dir, name)
function secret(name) {
  const file = path(name)
  if (!existsSync(file)) writeFileSync(file, token(), { flag: 'wx', mode: 0o600 })
  const key = readFileSync(file, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid key')
  return key
}
if (existsSync(path('accounts.sqlite')) && !existsSync(path('identity.key')))
  throw Error('Restore identity.key')
const local = origin === `http://localhost:${port}`
const demo = local && env.DEMO !== '0'
const binding = { origin, siteId: 'foodhub' }
const setup = () => rmSync(path('operator-setup'), { force: true })
const mail =
  local && env.LOCAL_MAIL === '1'
    ? {
        sendMail: async (msg) => {
          writeFileSync(path('last-mail.txt'), msg.text, { mode: 0o600 })
        },
      }
    : undefined
const hub = createHub(
  path('accounts.sqlite'),
  {
    ...binding,
    brand: 'FoodHub',
    secret: secret('identity.key'),
    setupCode: () => secret('operator-setup'),
    onSetup: setup,
  },
  mail,
)
if (hub.local.ready()) setup()
const { instance } = await hub.dispatch({ ...binding, op: 'info' })
const pin = path('instance')
if (!existsSync(pin)) writeFileSync(pin, instance, { flag: 'wx' })
check(readFileSync(pin, 'utf8') === instance, 'Identity store mismatch')
const catalogStore = await catalog(path('content.sqlite'), demo)
const stripe =
  env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET
    ? new Stripe(env.STRIPE_SECRET_KEY, { timeout: 8000 })
    : null
const shop = orders(path('orders.sqlite'), catalogStore, stripe, origin)
const workspace = demo ? await demoWorkspace(path, origin) : null
let queue = Promise.resolve()
function serial(fn) {
  const work = queue.then(fn)
  queue = work.catch(() => {})
  return work
}
async function sync() {
  const cursor = path('cursor')
  let ack = existsSync(cursor) ? Number(readFileSync(cursor, 'utf8')) : 0
  for (;;) {
    const { event } = await hub.dispatch({ ...binding, instance, op: 'sync', ack })
    if (!event) return
    if (['operator', 'approved'].includes(event.kind))
      await catalogStore.profile(event.uid, event.payload.name || 'Operator')
    ack = event.seq
    writeFileSync(cursor, String(ack))
  }
}
await sync()
const app = express()
app.disable('x-powered-by')
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store')
  res.set(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  )
  res.set('X-Content-Type-Options', 'nosniff')
  check(req.headers.host === host, 'Host invalid.', 403)
  next()
})
app.use(express.static('public'))
app.use('/fonts', express.static('node_modules/@fontsource-variable/outfit/files'))
app.get('/icons.js', (_, res) => res.sendFile(resolve('node_modules/lucide/dist/umd/lucide.min.js')))
app.get('/photo/:id', async (req, res) => {
  const photo = await catalogStore.site.photo(Number(req.params.id))
  check(photo, 'Fotografie indisponibilă.', 404)
  res.type('jpg').send(photo)
})
app.get('/demo-photo/:id', async (req, res) => {
  check(workspace, 'Indisponibil.', 404)
  const { session } = await hub.dispatch({
    ...binding,
    instance,
    op: 'check',
    action: 'state',
    ip: req.socket.remoteAddress,
    cookie: req.headers.cookie,
    agent: req.headers['user-agent'],
  })
  check(session?.operator, 'Acces restricționat.', 403)
  const photo = await workspace.photo(Number(req.params.id))
  check(photo, 'Fotografie indisponibilă.', 404)
  res.type('jpg').send(photo)
})
app.post('/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  check(stripe, 'Plată indisponibilă.', 404)
  let event
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      env.STRIPE_WEBHOOK_SECRET,
    )
  } catch {
    res.sendStatus(400)
    return
  }
  if (['checkout.session.completed', 'checkout.session.expired'].includes(event.type)) {
    const s = event.data.object
    if (s.client_reference_id) await serial(() => shop.reconcile(s.client_reference_id))
  }
  res.sendStatus(200)
})
const auth = [
  'options',
  'finish',
  'logout',
  'email',
  'register',
  'factor',
  'admin',
  'review',
  'decision',
]
const actions = [
  'state',
  'restaurant',
  'dish',
  'retire',
  'order',
  'change',
  'history',
  'payment',
  'cart',
  'metrics',
]
app.post(
  '/api/:action',
  (req, res, next) => {
    check(req.headers.origin === origin && req.is('application/json'), 'Cerere invalidă.', 403)
    next()
  },
  express.json({ limit: '16mb' }),
  async (req, res) => {
    const { action } = req.params,
      b = req.body
    check(actions.includes(action) || auth.includes(action), 'Operație invalidă.', 404)
    const account = auth.includes(action)
    const role = req.get('X-FoodHub-Demo')
    if (role !== undefined) check(workspace && !account && role, 'Mod demo indisponibil.', 403)
    if (action === 'register') {
      b.profile = {}
      b.photos = []
    }
    const result = await hub.dispatch({
      ...binding,
      instance,
      op: account ? 'account' : 'check',
      action: ['history', 'cart'].includes(action) ? 'state' : action,
      body: b,
      ip: req.socket.remoteAddress,
      cookie: req.headers.cookie,
      agent: req.headers['user-agent'],
    })
    if (result.setCookie) res.set('Set-Cookie', result.setCookie)
    if (result.changed) await serial(sync)
    if (account) return res.json(result.data)
    const s = result.session
    if (role) {
      check(s?.operator, 'Doar operatorul poate testa profilurile demo.', 403)
      return res.json((await workspace.run(role, action, b)) || {})
    }
    const user = s
      ? {
          uid: s.uid,
          ...(await catalogStore.site.getProfile(s.uid)),
          operator: s.operator,
          canTest: !!workspace && s.operator,
        }
      : null
    if (action === 'state') {
      const restaurants = (await catalogStore.list()).filter((r) => demo || !r.rating)
      const { setup, mailEnabled } = result.info
      return res.json({
        restaurants,
        categories,
        user: user && { ...user, uid: undefined },
        setup,
        mailEnabled,
        card: !!stripe,
      })
    }
    if (action === 'cart') {
      shop.startCart(b.id)
      return res.json({})
    }
    check(user, 'Autentifică-te.', 401)
    if (action === 'metrics') {
      check(s.operator, 'Acces restricționat.', 403)
      return res.json(shop.metrics())
    }
    if (action === 'history') return res.json(shop.visible(user))
    const data = await serial(async () => {
      if (action === 'order') return shop.submit(user, b)
      if (action === 'payment') return shop.payment(user, b.id)
      if (action === 'change') return shop.change(user, b)
      return catalogStore.save(user, action, b)
    })
    res.json(data || {})
  },
)
app.use((e, req, res, next) => {
  const status = e.status || 500
  if (status >= 500) console.error(e.name, e.code || status)
  res
    .status(status)
    .json({ error: status >= 500 && !e.status ? 'Serviciu indisponibil. Încearcă din nou.' : e.message })
})
export const server = app.listen(port, '127.0.0.1', () => console.log(`FoodHub: ${origin}`))
export async function close() {
  await new Promise((resolve) => server.close(resolve))
  await queue
  shop.close()
  await workspace?.close()
  await catalogStore.site.close()
  hub.store.db.close()
}
