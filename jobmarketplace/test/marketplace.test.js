import test from 'node:test'
import assert from 'node:assert/strict'
import {fields, fixture, instance, subject, openMemory} from './helpers.js'
import {schema} from '../vendor/content/fields.js'
import {validateJob} from '../content-config.js'
import {mkdtemp, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

test('all job types, search, ownership, editing, pay validation and pagination', async t => {
  const {request, content} = await fixture(t)
  const types = Object.keys(content.schema().postings)
  const serviceFields = fields({title: 'Garden design and lawn care', company: 'Green Thumb Ltd', providerType: 'Small business', category: 'Garden & landscaping', workplace: "At customer's location", payPeriod: 'Hourly', payMin: 30, payMax: 45})
  for (const type of types) {
    const response = await request('/api/jobs', {actor: 'poster', body: {type, fields: type === 'service' ? serviceFields : fields()}})
    assert.equal(response.status, 201)
  }
  const search = await request('/api/jobs?q=accessible&workplace=Remote&type=task&location=BUCH')
  assert.equal(search.data.total, 1)
  const posting = search.data.jobs[0].id
  assert.equal((await request('/api/jobs', {body: {type: 'task', fields: fields()}})).status, 401)
  assert.equal((await request('/api/jobs', {actor: 'worker', body: {id: posting, type: 'task', fields: fields()}})).status, 400)
  assert.equal((await request('/api/jobs', {actor: 'poster', body: {id: posting, type: 'task', fields: fields({description: 'a'.repeat(4000)})}})).status, 200)
  assert.equal((await request('/api/jobs', {actor: 'poster', body: {type: 'task', fields: fields({payMin: -1})}})).status, 400)
  assert.equal((await request('/api/jobs', {actor: 'poster', body: {type: 'task', fields: fields({payMax: 50})}})).status, 400)
  for (let index = 0; index < 55; index++) await content.publish(subject('poster'), 'task', {fields: fields()})
  const highPay = await content.publish(subject('poster'), 'task', {fields: fields({payMax: 99999})})
  assert.equal((await request('/api/jobs?sort=pay')).data.jobs[0].id, highPay.id)
  assert.equal((await request('/api/jobs')).data.jobs.length, 60)
  assert.equal((await request('/api/jobs?offset=60')).data.jobs.length, 5)
  const services = (await request('/api/jobs?kind=service&q=garden')).data
  assert.deepEqual([services.total, services.jobs[0].type], [1, 'service'])
  assert.equal((await request('/api/jobs?kind=work&q=garden')).data.total, 0)
  assert.equal((await request('/api/jobs', {actor: 'poster', body: {type: 'service', fields: fields({category: 'Technology'})}})).status, 400)
  assert.equal((await request('/api/jobs?offset=-1')).status, 400)
  assert.equal((await request('/api/mine', {actor: 'worker'})).data.length, 0)
})

test('private messaging, unread counts, participant access and closing a job', async t => {
  const {request} = await fixture(t)
  const posting = (await request('/api/jobs', {actor: 'poster', body: {type: 'full_time', fields: fields()}})).data.id
  const thread = (await request('/api/messages', {actor: 'worker', body: {posting, text: 'Can we discuss the role?'}})).data.thread
  assert.equal((await request('/api/threads', {actor: 'poster'})).data[0].unread, 1)
  assert.equal((await request(`/api/threads/${thread}`, {actor: 'stranger'})).status, 400)
  assert.equal((await request('/api/messages', {actor: 'stranger', body: {thread, text: 'Intrusion'}})).status, 400)
  assert.equal((await request('/api/messages', {actor: 'poster', body: {thread, text: 'Absolutely.'}})).status, 201)
  assert.equal((await request(`/api/threads/${thread}/read`, {actor: 'worker', body: {}})).data.messages.length, 2)
  assert.equal((await request('/api/threads', {actor: 'worker'})).data[0].unread, 0)
  assert.equal((await request(`/api/jobs/${posting}/retire`, {actor: 'worker', body: {type: 'full_time'}})).status, 400)
  assert.equal((await request(`/api/jobs/${posting}/retire`, {actor: 'poster', body: {type: 'full_time'}})).status, 200)
  assert.equal((await request(`/api/jobs/${posting}`)).status, 404)
  assert.equal((await request(`/api/threads/${thread}`, {actor: 'worker'})).data.closed, true)
  assert.equal((await request('/api/messages', {actor: 'worker', body: {thread, text: 'Too late'}})).status, 400)
})

test('identity events atomically provision, block, release, erase and preserve cursor', async t => {
  const {content, identity, events} = await fixture(t)
  assert.equal((await content.getProfile(subject('poster'))).fields.skills, 'JavaScript')
  const {id} = await content.publish(subject('poster'), 'task', {fields: fields()})
  const {thread} = await content.messages.send(subject('worker'), {posting: id, text: 'Hello'})
  events.push({seq: 5, kind: 'block', uid: 'poster'})
  await identity.sync()
  assert.deepEqual(await content.postings('task'), [])
  assert.deepEqual(await content.messages.inbox(subject('worker')), [])
  await assert.rejects(content.messages.conversation(subject('worker'), thread))
  events.push({seq: 6, kind: 'release', uid: 'poster'})
  await identity.sync()
  assert.equal((await content.postings('task')).length, 1)
  await assert.rejects(content.applyIdentity(instance, {seq: 7, kind: 'unknown', uid: 'poster'}))
  assert.equal(await content.identityCursor(), 6)
  events.push({seq: 7, kind: 'erase', uid: 'poster'})
  await identity.sync()
  await content.applyIdentity(instance, events.at(-1))
  assert.equal(await content.identityCursor(), 7)
  assert.deepEqual(await content.messages.inbox(subject('worker')), [])
  await assert.rejects(content.getProfile(subject('poster')))
  await assert.rejects(content.bindIdentity('b'.repeat(64)), /matching/)
})

test('request boundaries, private fields, outages and server-selected identity actions', async t => {
  const {request, actions, offline} = await fixture(t)
  assert.equal((await request('/api/jobs', {host: 'attacker.test'})).status, 421)
  assert.equal((await request('/api/profile', {actor: 'poster', origin: 'https://attacker.test', body: {}})).status, 403)
  await request('/api/jobs', {actor: 'poster', body: {type: 'task', op: 'account', action: 'admin', uid: 'worker', fields: fields({email: 'private@example.test'})}})
  assert.equal(actions.at(-1).op, 'check')
  assert.equal(actions.at(-1).action, 'publish')
  assert.ok(!Object.hasOwn((await request('/api/jobs')).data.jobs[0].fields, 'email'))
  assert.equal((await request('/api/account/unknown', {actor: 'poster', body: {}})).status, 400)
  offline(true)
  assert.equal((await request('/api/jobs')).status, 200)
  assert.equal((await request('/api/jobs', {actor: 'poster', body: {type: 'task', fields: fields()}})).status, 503)
})

test('configurable text lengths retain default validation and date/pay edges', () => {
  const defaultSchema = schema([{key: 'title'}])
  assert.throws(() => defaultSchema.validate({title: 'a'.repeat(251)}))
  const custom = schema([{key: 'description', maxLength: 4000}])
  assert.equal(custom.validate({description: 'a'.repeat(4000)}).description.length, 4000)
  assert.throws(() => custom.validate({description: 'a'.repeat(4001)}))
  assert.throws(() => schema([{key: 'bad', maxLength: 10001}]))
  const active = [{key: 'deadline'}, {key: 'payMin'}, {key: 'payMax'}]
  assert.throws(() => validateJob({deadline: '2027-02-30'}, active))
  assert.doesNotThrow(() => validateJob({deadline: '2028-02-29', payMin: 0, payMax: 0}, active))
})

test('identity pin cannot attach to an already populated unbound store', async t => {
  const content = await openMemory()
  t.after(() => content.close())
  await content.createProfile('unmanaged', {name: 'Existing'})
  await assert.rejects(content.bindIdentity(instance), /empty/)
})

test('identity binding, profile, posting and cursor survive a database reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'worklane-persistence-'))
  let content
  try {
    const file = join(dir, 'content.sqlite')
    content = await openMemory(file)
    await content.bindIdentity(instance)
    await content.applyIdentity(instance, {seq: 1, kind: 'operator', uid: 'operator'})
    await content.applyIdentity(instance, {seq: 2, kind: 'approved', uid: 'poster', payload: {name: 'Persistent poster'}})
    await content.publish(subject('poster'), 'task', {fields: fields()})
    await content.close()
    content = undefined
    content = await openMemory(file)
    await content.bindIdentity(instance)
    assert.equal(await content.identityCursor(), 2)
    assert.equal(await content.identityReady(), true)
    assert.equal((await content.getProfile(subject('poster'))).name, 'Persistent poster')
    assert.equal((await content.postings('task')).length, 1)
  } finally {
    await content?.close()
    await rm(dir, {recursive: true})
  }
})

test('administrators can act as members; others cannot, and account security stays locked', async t => {
  const {request} = await fixture(t)
  assert.equal((await request('/api/admin/members', {actor: 'worker'})).status, 403)
  const members = (await request('/api/admin/members', {actor: 'operator'})).data
  assert.deepEqual(members.map(member => member.name).sort(), ['Poster', 'Stranger', 'Worker'])
  assert.equal((await request('/api/admin/impersonate', {actor: 'worker', body: {subject: 'identityhub:poster'}})).status, 403)
  assert.equal((await request('/api/admin/impersonate', {actor: 'operator', body: {subject: 'identityhub:operator'}})).status, 400)
  const start = await request('/api/admin/impersonate', {actor: 'operator', body: {subject: 'identityhub:poster'}})
  assert.equal(start.status, 200)
  const cookie = start.headers['set-cookie'][0].split(';')[0]
  const me = (await request('/api/me', {actor: 'operator', cookie})).data
  assert.deepEqual([me.name, me.operator, me.impersonating.as], ['Poster', false, 'Poster'])
  const posted = await request('/api/jobs', {actor: 'operator', cookie, body: {type: 'task', fields: fields()}})
  assert.equal(posted.status, 201)
  assert.equal((await request('/api/mine', {actor: 'poster'})).data.length, 1)
  assert.equal((await request('/api/mine', {actor: 'operator'})).data.length, 0)
  assert.equal((await request('/api/account/erase', {actor: 'operator', cookie, body: {}})).status, 403)
  const forged = await request('/api/me', {actor: 'worker', cookie})
  assert.equal(forged.data.name, 'Worker')
  assert.match(forged.headers['set-cookie'].join(), /wl_as=;/)
  assert.equal((await request('/api/me', {actor: 'operator', cookie: 'wl_as=identityhub%3Aposter%7Cbad'})).data.operator, true)
})
