import {hubClient} from './identityhub/client.js'
import {schema, field, check} from './vendor/content/fields.js'

export async function connectIdentity(content, {origin, siteId, call = hubClient({
  socketPath: process.env.IDENTITY_SOCKET || '/run/identityhub/api.sock', origin, siteId
})}) {
  const info = await call({op: 'info'})
  const {instance} = info
  await content.bindIdentity(instance)
  async function drain() {
    for (;;) {
      const {event} = await call({op: 'sync', instance, ack: await content.identityCursor()})
      if (!event) return
      await content.applyIdentity(instance, event)
    }
  }
  let tail = Promise.resolve()
  function sync() {
    tail = tail.catch(() => {}).then(drain)
    return tail
  }
  await sync()
  if (!info.setup && !await content.identityReady()) throw new Error('Restore the matching content database: operator mapping missing.')
  const profile = schema(content.schema().profile)
  async function dispatch(req, res, op, action, body = {}) {
    const response = await call({
      instance, op, action, body, cookie: req.headers.cookie,
      agent: req.headers['user-agent'] || '', ip: req.socket.remoteAddress
    })
    if (response.setCookie) res.setHeader('Set-Cookie', response.setCookie)
    if (response.changed) await sync()
    return response
  }
  async function authenticate(req, res, action, body = {}) {
    const {session} = await dispatch(req, res, 'check', action, {text: body.text})
    if (!session) return null
    const subject = `identityhub:${session.uid}`
    const local = await content.identityProfile(subject, session.operator)
    return {subject, ...local, operator: session.operator}
  }
  const actions = new Set([
    'email', 'options', 'finish', 'register', 'factor', 'logout', 'devices', 'revoke',
    'mfa', 'recovery', 'export', 'erase', 'admin', 'review', 'decision', 'block', 'release', 'terminate'
  ])
  async function account(req, res, action, input) {
    check(actions.has(action), 'Unknown account action.')
    let body = input
    if (action === 'register') {
      check(input.consent === true && Array.isArray(input.photos) && input.photos.length <= 6, 'Confirm the review terms.')
      body = {
        name: field(input.name, 60), consent: true, document: input.document, selfie: input.selfie,
        photos: input.photos, profile: {fields: profile.validate(input.fields || {})}
      }
    }
    return (await dispatch(req, res, 'account', action, body)).data
  }
  async function publicInfo() {
    const current = await call({op: 'info'})
    if (current.instance !== instance) throw Object.assign(new Error('Identity instance mismatch.'), {status: 503})
    return {setup: current.setup, signup: !current.setup && current.mailEnabled, mfaPolicy: current.mfaPolicy}
  }
  return {authenticate, account, sync, publicInfo}
}
