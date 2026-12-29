import {readFile} from 'node:fs/promises'
import {openSite} from '@site-kit/content'
import {expandContentConfig} from '../content-config.js'
import {connectIdentity} from '../identity.js'
import {createApp} from '../app.js'
import http from 'node:http'

export const instance = 'a'.repeat(64)
export const subject = uid => `identityhub:${uid}`
export const fields = (extra = {}) => ({
  title: 'Build an accessible website', company: 'Acme', category: 'Technology',
  location: 'Bucharest', workplace: 'Remote', description: 'A useful project with clear deliverables.',
  currency: 'EUR', payPeriod: 'Fixed', payMin: 100, payMax: 500, ...extra
})
export async function openMemory(file = ':memory:') {
  const config = expandContentConfig(JSON.parse(await readFile(new URL('../content.json', import.meta.url), 'utf8')))
  config.storage.file = file
  return openSite(config, {env: {}})
}
export async function fixture(t) {
  const content = await openMemory()
  t.after(() => content.close())
  const events = [
    {seq: 1, kind: 'operator', uid: 'operator'},
    {seq: 2, kind: 'approved', uid: 'poster', payload: {name: 'Poster', profile: {fields: {skills: 'JavaScript'}}}},
    {seq: 3, kind: 'approved', uid: 'worker', payload: {name: 'Worker'}},
    {seq: 4, kind: 'approved', uid: 'stranger', payload: {name: 'Stranger'}}
  ]
  const actions = []
  let offline = false
  const call = async input => {
    if (offline) throw Object.assign(new Error('Offline'), {status: 503})
    if (input.op === 'info') return {instance, setup: true, mailEnabled: true}
    if (input.op === 'sync') return {event: events.find(event => event.seq > input.ack)}
    actions.push(input)
    const uid = input.cookie?.match(/actor=(\w+)/)?.[1]
    if (!uid && input.action !== 'state') throw Object.assign(new Error('Sign in'), {status: 401})
    return {session: uid ? {uid, operator: uid === 'operator'} : null, data: {}, changed: false}
  }
  const identity = await connectIdentity(content, {origin: 'http://localhost', siteId: 'worklane', call})
  const server = createApp({content, identity, origin: 'http://localhost'})
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeIdleConnections(); server.close(resolve) }))
  const request = async (path, {actor, body, origin = 'http://localhost', host = 'localhost', cookie = ''} = {}) => {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: server.address().port, path,
        method: body === undefined ? 'GET' : 'POST',
        headers: {Host: host, ...(actor ? {Cookie: `actor=${actor}${cookie ? `; ${cookie}` : ''}`} : {}),
          ...(body !== undefined ? {Origin: origin, 'Content-Type': 'application/json'} : {})}
      }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({status: res.statusCode, headers: res.headers, data: JSON.parse(Buffer.concat(chunks))}))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }
  return {content, identity, request, actions, events, offline: value => { offline = value }}
}
