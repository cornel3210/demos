import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'

test('IdentityHub approval, merchant publication, customer edits and delivery', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'foodhub-test-'))
  const port = 32000 + Math.floor(Math.random() * 10000)
  Object.assign(process.env, {
    FOODHUB_DATA: dir,
    PORT: String(port),
    PUBLIC_ORIGIN: `http://localhost:${port}`,
    LOCAL_MAIL: '1',
    DEMO: '1',
    MFA_POLICY: 'optional',
    STRIPE_SECRET_KEY: '',
  })
  const { close } = await import('../server.js')
  t.after(async () => {
    await close()
    rmSync(dir, { recursive: true, force: true })
  })
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const errors = []
  async function client() {
    const p = await browser.newPage({
      isMobile: true,
      hasTouch: true,
      viewport: { width: 360, height: 740 },
    })
    p.setDefaultTimeout(4500)
    p.on('pageerror', (e) => errors.push(e.message))
    const c = await p.context().newCDPSession(p)
    await c.send('WebAuthn.enable')
    await c.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    })
    await p.goto(process.env.PUBLIC_ORIGIN)
    await p.waitForSelector('article')
    return p
  }
  const act = (p, name) => p.locator(`[data-do="${name}"]:visible`).first().click()
  const fill = async (p, fields) => {
    for (const [name, value] of Object.entries(fields))
      await p.locator(`dialog [name="${name}"]`).first().fill(value)
  }
  const send = (p) => p.locator('dialog form button:not([type="button"])').first().click()
  const wait = (p, text) => p.locator('dialog').getByText(text, { exact: false }).first().waitFor()
  const fits = async (p) => {
    assert.deepEqual(
      await p.evaluate(() => {
        const d = document.querySelector('dialog')
        return [document.documentElement.scrollWidth <= innerWidth, d.scrollWidth <= d.clientWidth]
      }),
      [true, true],
      await p.locator('#modalTitle').textContent(),
    )
  }
  const buyer = await client(),
    seller = await client()
  await buyer.setViewportSize({ width: 390, height: 844 })
  assert.equal(await buyer.evaluate(() => document.body.scrollWidth), 390)
  const offers = buyer.locator('#offers .deal:visible')
  assert.equal(await offers.count(), 4)
  await buyer.selectOption('#offerCategory', { label: 'Pizza' })
  assert.equal(await offers.count(), 1)
  assert.match(await offers.innerText(), /Napoli Centrale/)
  assert.equal(await buyer.locator('article').count(), 9)
  await offers.tap()
  await wait(buyer, 'Pizza Margherita')
  await act(buyer, 'close')
  await buyer.selectOption('#offerCategory', '')
  assert.equal(await offers.count(), 4)
  await buyer.locator('#search').fill('pizza')
  assert.equal(await buyer.locator('article').count(), 1)
  await act(buyer, 'heart')
  await buyer.reload()
  await act(buyer, 'favorites')
  assert.equal(await buyer.locator('article').count(), 1)
  await act(buyer, 'menu')
  await act(buyer, 'plus')
  await act(buyer, 'close')
  await act(buyer, 'basket')
  await act(buyer, 'clear')
  await act(buyer, 'close')
  await act(buyer, 'favorites')
  await act(buyer, 'location')
  await fill(buyer, { address: 'Strada de test 123' })
  await send(buyer)
  await act(buyer, 'menu')
  await act(buyer, 'plus')
  await buyer.locator('dialog [data-do=basket]').tap()
  await act(buyer, 'checkout')
  await act(buyer, 'operator')
  await fill(buyer, {
    bootstrap: readFileSync(join(dir, 'operator-setup'), 'utf8'),
    password: randomBytes(16).toString('hex'),
  })
  await send(buyer)
  await buyer.waitForSelector('#order')
  assert.equal(await buyer.inputValue('#order [name=address]'), 'Strada de test 123')
  await act(buyer, 'backToBasket')
  await act(buyer, 'clear')
  await act(buyer, 'close')
  await act(buyer, 'account')
  await wait(buyer, 'Verificări de identitate')
  await seller.reload()
  await act(seller, 'account')
  await act(seller, 'signup')
  const email = 'partner@example.test'
  await fill(seller, { email })
  await send(seller)
  for (const step of ['join', 'activate']) {
    await seller.waitForSelector('#' + step)
    await fill(seller, { code: readFileSync(join(dir, 'last-mail.txt'), 'utf8').match(/\d{8}/)[0] })
    await send(seller)
  }
  await fill(seller, { name: 'Partner' })
  await fits(seller)
  for (const [name, pic] of [
    ['document', 'pizza'],
    ['selfie', 'burger'],
  ])
    await seller.locator(`[name="${name}"]`).setInputFiles(join('public', 'img', pic + '.jpg'))
  await seller.locator('#register input[type=checkbox]').check()
  await send(seller)
  await wait(seller, 'Cerere trimisă')
  await act(buyer, 'admin')
  await act(buyer, 'review')
  await buyer.waitForSelector('#decision')
  await fits(buyer)
  await fill(buyer, { first: 'Test', last: 'Example', dob: '1990-01-01', number: 'TEST123' })
  await buyer.locator('#decision input[type=checkbox]').check()
  await send(buyer)
  await wait(buyer, 'Nu sunt cereri')
  await act(seller, 'close')
  await act(seller, 'business')
  await fill(seller, { handle: email })
  await send(seller)
  await fill(seller, { name: 'Kitchen Test', promotion: 'Specialitatea zilei' })
  await fits(seller)
  await send(seller)
  await act(seller, 'dish')
  await fits(seller)
  await fill(seller, {
    name: 'Burger Test',
    description: 'Pâine, vită, 200g, gluten',
    price: '25',
    section: 'Specialități',
    discount: '20',
  })
  await seller.locator('[name=recommended]').check()
  await seller.locator('#dish [name=photo]').setInputFiles(join('public', 'img', 'burger.jpg'))
  await send(seller)
  await seller.getByText('Editează', { exact: true }).click()
  await fill(seller, { price: '26' })
  await send(seller)
  await wait(seller, '26 lei')
  await buyer.reload()
  await buyer.selectOption('#offerCategory', { label: 'Specialități' })
  assert.equal(await offers.count(), 1)
  await offers.tap()
  await wait(buyer, 'Recomandarea casei')
  await wait(buyer, '20,80 lei')
  await act(buyer, 'plus')
  await act(buyer, 'close')
  await act(buyer, 'basket')
  await act(buyer, 'checkout')
  await fits(buyer)
  await fill(buyer, { address: 'Strada Exemplu 12', sector: '2', phone: '0700000000' })
  await send(buyer)
  await act(buyer, 'edit')
  await act(buyer, 'plus')
  await fill(buyer, { note: 'Sună la sosire' })
  await send(buyer)
  await wait(buyer, '41,60 lei')
  await act(seller, 'queue')
  await wait(seller, 'Sună la sosire')
  await fits(seller)
  await send(seller)
  await wait(seller, 'În preparare')
  await fill(seller, { minutes: '12' })
  await act(seller, 'eta')
  await seller.waitForFunction(
    () => document.querySelector('[data-form=advance] input')?.defaultValue === '12',
  )
  await send(seller)
  await wait(seller, 'Pe drum')
  await fits(seller)
  await send(seller)
  await wait(seller, 'Numerar încasat')
  await act(buyer, 'history')
  await wait(buyer, 'Livrată')
  await act(buyer, 'close')
  await buyer.setViewportSize({ width: 320, height: 650 })
  await act(buyer, 'account')
  await act(buyer, 'metrics')
  await wait(buyer, 'Comenzi refuzate: 0 din 1')
  await fits(buyer)
  await buyer.locator('dialog [data-do=account]').tap()
  await buyer.getByText('Testează profilurile demo').tap()
  await wait(buyer, 'Profiluri de test')
  await buyer.locator('dialog a[href="/?demo=customer"]').tap()
  await buyer.waitForSelector('article')
  assert.equal(await buyer.locator('article').count(), 1)
  await act(buyer, 'menu')
  await buyer.locator('dialog [data-do=plus]').first().tap()
  await fits(buyer)
  await buyer.locator('dialog [data-do=basket]').tap()
  await act(buyer, 'checkout')
  await fits(buyer)
  await send(buyer)
  await wait(buyer, 'În așteptare')
  await act(buyer, 'close')
  await act(buyer, 'roles')
  await buyer.locator('dialog a[href="/?demo=business"]').tap()
  await buyer.waitForSelector('dialog [data-do=queue]')
  await fits(buyer)
  await act(buyer, 'queue')
  await wait(buyer, 'Acceptă comanda')
  await fits(buyer)
  buyer.once('dialog', (d) => d.accept())
  await act(buyer, 'rejectOrder')
  await wait(buyer, 'Refuzată')
  await buyer.locator('dialog [data-do=business]').tap()
  await buyer.getByText('Editează', { exact: true }).first().tap()
  buyer.once('dialog', (d) => d.accept())
  await act(buyer, 'retire')
  await buyer.waitForSelector('dialog [data-do=queue]')
  assert.equal(await buyer.getByText('Editează', { exact: true }).count(), 3)
  await buyer.goto(process.env.PUBLIC_ORIGIN)
  await buyer.waitForSelector('article')
  assert.equal(await buyer.locator('article').count(), 10)
  await seller.setViewportSize({ width: 1280, height: 900 })
  await seller.reload()
  await seller.waitForSelector('article')
  await act(seller, 'business')
  await act(seller, 'shop')
  await seller.locator('#restaurant [name=open]').uncheck()
  await send(seller)
  await wait(seller, 'Închis')
  await act(seller, 'close')
  assert.doesNotMatch(await seller.locator('#offers').innerText(), /Kitchen Test/)
  await act(seller, 'business')
  await act(seller, 'shop')
  await seller.locator('#restaurant [name=open]').check()
  await send(seller)
  await wait(seller, 'Deschis')
  await seller.getByText('Editează', { exact: true }).click()
  await seller.locator('#dish [name=open]').uncheck()
  await send(seller)
  await wait(seller, 'Indisponibil')
  await act(seller, 'close')
  assert.doesNotMatch(await seller.locator('#offers').innerText(), /Kitchen Test/)
  await buyer.setViewportSize({ width: 1366, height: 768 })
  await buyer.locator('#grid .card').first().click()
  await act(buyer, 'plus')
  await buyer.locator('dialog [data-do=basket]').click()
  await act(buyer, 'checkout')
  await send(buyer)
  await wait(buyer, 'Meniul s-a schimbat')
  await act(buyer, 'minus')
  await wait(buyer, 'Coșul este gol')
  await act(buyer, 'close')
  await buyer.locator('#grid .card').nth(1).click()
  await act(buyer, 'plus')
  await buyer.locator('dialog [data-do=basket]').click()
  await act(buyer, 'checkout')
  await send(buyer)
  await wait(buyer, 'În așteptare')
  buyer.once('dialog', (d) => d.accept())
  await act(buyer, 'cancel')
  await wait(buyer, 'Anulată')
  const response = await seller.request.post(process.env.PUBLIC_ORIGIN + '/api/state', {
    data: {},
    headers: { origin: process.env.PUBLIC_ORIGIN, 'X-FoodHub-Demo': 'customer' },
  })
  assert.equal(response.status(), 403)
  assert.deepEqual(errors, [])
})
