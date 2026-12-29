import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium, webkit } from 'playwright'
import { startDemo } from '../local-demo.js'

async function mobileDemo(t, width = 360) {
  const dir = mkdtempSync(join(tmpdir(), 'foodhub-local-'))
  const demo = await startDemo(0, dir)
  t.after(async () => {
    await demo.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const browser = await (process.env.MOBILE_BROWSER === 'webkit' ? webkit : chromium).launch()
  t.after(() => browser.close())
  const context = await browser.newContext({
    viewport: { width, height: width === 320 ? 568 : 780 },
    hasTouch: true,
    isMobile: true,
  })
  const client = await context.newPage()
  const seller = await context.newPage()
  const errors = []
  for (const p of [client, seller]) p.on('pageerror', (e) => errors.push(e.message))
  t.after(() => assert.deepEqual(errors, []))
  context.setDefaultTimeout(5000)
  await client.goto(demo.origin)
  await client.getByText('Client demo').tap()
  await client.waitForSelector('article')
  await seller.goto(demo.origin + '/?demo=business')
  await seller.waitForSelector('dialog [data-do=queue]')
  return { client, seller, context, demo, dir }
}
async function fits(page) {
  const bounds = await page.evaluate(() => {
    const dialog = document.querySelector('dialog[open]')
    return {
      page: document.documentElement.scrollWidth - innerWidth,
      dialog: dialog ? dialog.scrollWidth - dialog.clientWidth : 0,
    }
  })
  assert.deepEqual(bounds, { page: 0, dialog: 0 })
}
const action = (page, name) => page.locator(`dialog [data-do="${name}"]`).first().tap()
const status = (page, text) =>
  page.locator('#orders .box').first().getByText(text, { exact: true }).waitFor()
const confirmNext = (page) => page.once('dialog', (d) => d.accept())
test('loopback demo supports three synthetic profiles without an identity service', async (t) => {
  const { client, seller, context, demo, dir } = await mobileDemo(t)
  await client.locator('article .card').tap()
  await client.locator('[data-do=plus]').first().tap()
  await client.locator('dialog [data-do=basket]').tap()
  await client.locator('[data-do=checkout]').tap()
  assert.equal(await client.locator('#order option').count(), 1)
  await client.locator('#order .primary').tap()
  await client.getByText('În așteptare', { exact: true }).waitFor()
  await seller.locator('[data-do=queue]').tap()
  await seller.getByText('Acceptă comanda').tap()
  await seller.getByText('În preparare', { exact: true }).waitFor()
  await client.locator('dialog [data-do=history]').tap()
  await client.getByText('În preparare', { exact: true }).waitFor()
  await client.locator('[data-do=close]').tap()
  await client.locator('#demo [data-do=roles]').tap()
  await client.getByText('Administrator demo', { exact: true }).tap()
  await client.getByText('Indicatori demo').tap()
  await client.getByText('Comenzi refuzate: 0 din 1').waitFor()
  assert.deepEqual(await context.cookies(), [])
  const post = (role, action, origin = demo.origin) =>
    context.request.post(demo.origin + '/api/' + action, {
      headers: { origin, 'X-FoodHub-Demo': role },
      data: {},
    })

  for (const [role, action] of [
    ['admin', 'admin'],
    ['admin', 'decision'],
    ['business', 'order'],
    ['customer', 'restaurant'],
    ['customer', 'payment'],
    ['operator', 'state'],
  ]) {
    assert.equal((await post(role, action)).status(), 403)
  }
  assert.equal((await post('customer', 'state', 'http://localhost:3010')).status(), 403)
  assert.ok(readdirSync(dir).every((name) => name.startsWith('demo-')))
})

test('touch: menu publication, offer filters, price edits, availability and retirement across tabs', async (t) => {
  const { client, seller } = await mobileDemo(t, 320)
  const picker = client.locator('#offerCategory')
  const offers = client.locator('.deal:visible')
  await fits(client)
  await client.locator('[data-do=nextOffer]').tap()
  await client.waitForFunction(() => document.querySelector('#offers').scrollLeft > 50)
  await picker.selectOption('section:Deserturi')
  assert.equal(await offers.count(), 1)
  assert.match(await offers.innerText(), /Gogoașă/)
  await offers.tap()
  await client.locator('.featured').getByText('Gogoașă').waitFor()
  await fits(client)
  await action(client, 'close')
  await picker.selectOption('cuisine:Burgeri')
  assert.equal(await offers.count(), 3)
  await picker.selectOption('')
  await action(seller, 'shop')
  await seller.fill('[name=promotion]', 'Ofertă de vară')
  await seller.locator('#restaurant .primary').tap()
  await client.locator('#offers').getByText('Ofertă de vară').waitFor()
  await action(seller, 'dish')
  await seller.fill('[name=name]', 'Limonadă')
  await seller.fill('[name=section]', 'Băuturi')
  await seller.fill('[name=description]', 'Lămâie și mentă, 330 ml')
  await seller.fill('[name=price]', '12.50')
  await seller.fill('[name=discount]', '20')
  await seller.locator('[name=recommended]').check()
  await seller.locator('[name=photo]').setInputFiles(join('public', 'img', 'salad.jpg'))
  await fits(seller)
  await seller.locator('#dish .primary').tap()
  await picker.selectOption('section:Băuturi')
  assert.equal(await offers.count(), 1)
  assert.match(await offers.innerText(), /10 lei/)
  await offers.tap()
  await client.locator('.featured .pick').waitFor()
  await client.locator('.featured [data-do=plus]').tap()
  await action(client, 'close')
  const edit = () => seller.locator('.line').filter({ hasText: 'Limonadă' }).getByText('Editează').tap()
  await edit()
  await seller.fill('[name=discount]', '40')
  await seller.locator('#dish .primary').tap()
  await offers.getByText('7,50 lei', { exact: true }).waitFor()
  assert.equal(await picker.inputValue(), 'section:Băuturi')
  await client.locator('#basket').tap()
  await action(client, 'checkout')
  await client.fill('#order [name=note]', 'Fără gheață')
  await edit()
  await seller.fill('[name=discount]', '0')
  await seller.locator('#dish .primary').tap()
  await seller.locator('dialog [data-do=queue]').waitFor()
  assert.match(await client.locator('#order .primary').innerText(), /12,50 lei/)
  await client.locator('#order .primary').tap()
  await client.getByText('Meniul s-a schimbat.', { exact: false }).waitFor()
  await action(client, 'checkout')
  assert.match(await client.locator('#order .primary').innerText(), /17,50 lei/)
  assert.equal(await client.inputValue('#order [name=note]'), 'Fără gheață')
  await action(client, 'close')
  await client.locator('#emptyOffers').waitFor()
  assert.equal(await picker.inputValue(), 'section:Băuturi')
  assert.equal(await offers.count(), 0)
  await client.locator('[data-do=allOffers]').tap()
  assert.equal(await offers.count(), 3)
  await edit()
  await seller.locator('#dish [name=open]').uncheck()
  await seller.locator('#dish .primary').tap()
  await seller.locator('dialog [data-do=queue]').waitFor()
  await client.locator('#basket').tap()
  await client.getByText('Indisponibil', { exact: true }).waitFor()
  assert.equal(await client.locator('[data-do=checkout]').count(), 0)
  await action(client, 'close')
  await edit()
  confirmNext(seller)
  await action(seller, 'retire')
  await seller.locator('dialog [data-do=queue]').waitFor()
  await client.locator('#basket').tap()
  await action(client, 'remove')
  await client.getByText('Coșul este gol.', { exact: false }).waitFor()
})

test('touch: edit, accept, revise ETA, dispatch, collect cash, cancel and refuse', async (t) => {
  const { client, seller } = await mobileDemo(t, 390)
  async function place() {
    await client.selectOption('#offerCategory', 'section:Feluri principale')
    await client.locator('.deal:visible').tap()
    await client.locator('.featured [data-do=plus]').tap()
    await action(client, 'basket')
    await client.getByText('Ai economisit 5,80 lei').waitFor()
    await action(client, 'checkout')
    await fits(client)
    await client.locator('#order .primary').tap()
    await status(client, 'În așteptare')
  }
  await action(seller, 'queue')
  await place()
  await action(client, 'edit')
  await client.fill('#order [name=address]', 'Strada Exemplu 20')
  await client.fill('#order [name=note]', 'Lasă la recepție')
  await client
    .locator('[data-dish]')
    .filter({ hasText: 'Burger clasic' })
    .locator('[data-do=plus]')
    .tap()
  assert.equal(await client.inputValue('#order [name=note]'), 'Lasă la recepție')
  await client.locator('#order .primary').tap()
  await client.locator('#orders').getByText('51,40 lei').waitFor()
  await seller.locator('#orders').getByText('Lasă la recepție').waitFor()
  await fits(seller)
  await seller.getByText('Acceptă comanda').tap()
  await status(client, 'În preparare')
  assert.equal(await client.locator('dialog [data-do=edit],dialog [data-do=cancel]').count(), 0)
  const eta = client.locator('#orders p').first()
  const old = await eta.innerText()
  await seller.fill('[name=minutes]', '12')
  await action(seller, 'eta')
  await client.waitForFunction((old) => document.querySelector('#orders p')?.innerText !== old, old)
  assert.match(await eta.innerText(), /Sosire estimată/)
  await seller.getByText('Trimite la livrare').tap()
  await status(client, 'Pe drum')
  await seller.getByText('Confirmă livrarea și încasarea').tap()
  await status(client, 'Livrată')
  await client.getByText('Numerar încasat', { exact: true }).waitFor()
  await fits(client)
  await action(client, 'close')
  await place()
  confirmNext(client)
  await action(client, 'cancel')
  await status(seller, 'Anulată')
  await action(client, 'close')
  await place()
  confirmNext(seller)
  await action(seller, 'rejectOrder')
  await status(client, 'Refuzată')
  await client.reload()
  await client.locator('#account').tap()
  await action(client, 'history')
  assert.deepEqual(await client.locator('#orders h3').allTextContents(), [
    'Refuzată',
    'Anulată',
    'Livrată',
  ])
})
