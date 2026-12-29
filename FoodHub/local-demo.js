import express from 'express'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { demoWorkspace } from './demo.js'

const loopback = '127.0.0.1'
export async function startDemo(port = 3011, dir = resolve('data', 'local-demo')) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const workspace = await demoWorkspace((name) => join(dir, name), `http://${loopback}:${port}`)
  const app = express()
  app.disable('x-powered-by')
  app.use((req, res, next) => {
    const host = `${loopback}:${req.socket.localPort}`
    if (req.headers.host !== host || (req.method === 'POST' && req.headers.origin !== `http://${host}`))
      return res.status(403).json({ error: 'Doar acces local.' })
    res.set('Cache-Control', 'no-store')
    res.set('X-Content-Type-Options', 'nosniff')
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    )
    next()
  })
  app.get(['/', '/index.html'], (req, res) => {
    if (['admin', 'business', 'customer'].includes(req.query.demo))
      return res.sendFile(resolve('public', 'index.html'))
    res.type('html').send(`<!doctype html><html lang="ro">
      <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>FoodHub · Demo local</title><link rel="stylesheet" href="/style.css">
      <main class="wrap" style="max-width:500px;padding:10vh 16px">
        <div class="stack"><div class="logo">Food<span>Hub</span></div>
        <h2>Demo local</h2>
        <p>Alege un profil de test. Datele sunt fictive, fără plăți sau livrări reale.</p>
        <a class="primary" href="/?demo=customer">Client demo</a>
        <a class="primary" href="/?demo=business">Restaurant demo</a>
        <a class="outline" href="/?demo=admin">Administrator demo</a>
        <small>Deschide clientul și restaurantul în file separate pentru a testa o comandă.</small>
        </div></main></html>`)
  })
  app.use(express.static('public', { index: false }))
  app.use('/fonts', express.static('node_modules/@fontsource-variable/outfit/files'))
  app.get('/icons.js', (_, res) => res.sendFile(resolve('node_modules/lucide/dist/umd/lucide.min.js')))
  app.get('/demo-photo/:id', async (req, res) => {
    const photo = await workspace.photo(Number(req.params.id))
    if (!photo) return res.sendStatus(404)
    res.type('jpg').send(photo)
  })
  app.post('/api/:action', express.json({ limit: '16mb' }), async (req, res) => {
    if (!req.is('application/json')) return res.sendStatus(415)
    const result = await workspace.run(req.get('X-FoodHub-Demo'), req.params.action, req.body)
    res.json(result || {})
  })
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Demo indisponibil.' })
  })
  const server = app.listen(port, loopback)
  await once(server, 'listening')
  return {
    origin: `http://${loopback}:${server.address().port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve))
      await workspace.close()
    },
  }
}

if (import.meta.main) {
  const demo = await startDemo()
  console.log(`FoodHub demo: ${demo.origin}`)
}
