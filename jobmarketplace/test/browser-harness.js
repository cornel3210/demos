import http from 'node:http'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {openSite} from '@site-kit/content'
import {createHub} from '../identityhub/hub.js'
import {connectIdentity} from '../identity.js'
import {createApp} from '../app.js'
import {expandContentConfig} from '../content-config.js'

if (process.env.WORKLANE_BROWSER_TEST !== '1') throw new Error('Set WORKLANE_BROWSER_TEST=1 to run this disposable test-only server.')
const port = Number(process.env.BROWSER_TEST_PORT || 3018)
const origin = `http://localhost:${port}`
const dir = await mkdtemp(join(tmpdir(), 'worklane-browser-'))
const bootstrap = randomBytes(32).toString('hex')
const password = randomBytes(24).toString('hex')
const mail = []
const hub = createHub(join(dir, 'identity.sqlite'), {
  origin, siteId: 'worklane-browser-test', brand: 'Worklane browser test',
  secret: randomBytes(32).toString('hex'), setupCode: () => bootstrap,
  env: {MAIL_FROM: 'worklane@example.test'}, hourly: {publish: 100, message: 100}, repeated: []
}, {sendMail: async message => { mail.push(message) }})
const config = expandContentConfig(JSON.parse(await readFile(new URL('../content.json', import.meta.url), 'utf8')))
config.storage.file = ':memory:'
const content = await openSite(config, {env: {}})
const identity = await connectIdentity(content, {origin, siteId: 'worklane-browser-test',
  call: input => hub.dispatch({...input, siteId: 'worklane-browser-test', origin})})
const app = createApp({content, identity, origin})
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.headers.host === `localhost:${port}` && req.url.startsWith('/test/')) {
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    if (req.url === '/test/setup') return res.end(JSON.stringify({bootstrap, password}))
    if (req.url === '/test/mail') return res.end(JSON.stringify(mail))
    res.writeHead(404)
    return res.end('{}')
  }
  app.emit('request', req, res)
})
server.listen(port, process.env.BROWSER_TEST_BIND || '127.0.0.1', () => console.log(`Disposable browser fixture ready at ${origin}`))
async function close() {
  server.closeIdleConnections()
  await new Promise(resolve => server.close(resolve))
  await content.close()
  hub.store.db.close()
  await rm(dir, {recursive: true})
  process.exit(0)
}
process.on('SIGINT', close)
process.on('SIGTERM', close)
