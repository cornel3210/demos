import {mkdir, readFile} from 'node:fs/promises'
import {openSite} from '@site-kit/content'
import {expandContentConfig} from './content-config.js'
import {connectIdentity} from './identity.js'
import {createApp} from './app.js'

const origin = process.env.PUBLIC_ORIGIN || 'http://localhost:3000'
const config = expandContentConfig(JSON.parse(await readFile(process.env.CONTENT_CONFIG || 'content.json', 'utf8')))
await mkdir('data', {recursive: true})
const content = await openSite(config, {photoUrl: id => `/api/photos/${id}`})
let identity
try {
  identity = await connectIdentity(content, {origin, siteId: process.env.SITE_ID || 'worklane'})
} catch (error) {
  await content.close()
  throw error
}
const server = createApp({content, identity, origin})
server.requestTimeout = 30000
server.headersTimeout = 15000
server.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => console.log(`Worklane ready at ${origin}`))
const timer = setInterval(() => identity.sync().catch(error => console.error('Identity sync failed:', error.message)), 15000)
timer.unref()
let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  clearInterval(timer)
  server.closeIdleConnections()
  await new Promise(resolve => server.close(resolve))
  await content.close()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
