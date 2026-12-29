import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { catalog } from '../catalog.js'
import { orders } from '../orders.js'

async function fixture(t, stripe) {
  const c = await catalog(':memory:', false)
  async function user(uid) {
    return { uid, ...(await c.profile(uid, uid)) }
  }
  const seller = await user('Seller'),
    buyer = await user('Buyer'),
    other = await user('Other')
  const shop = orders(':memory:', c, stripe, 'http://localhost')
  t.after(async () => {
    shop.close()
    await c.site.close()
  })
  const { id: restaurant } = await c.save(seller, 'restaurant', {
    name: 'Kitchen',
    category: 'Pizza',
    minutes: 25,
    fee: 500,
    open: true,
  })
  const dish = { name: 'Margherita', description: 'Mozzarella', price: 2500, open: true }
  const { id } = await c.save(seller, 'dish', dish)
  const b = {
    restaurant,
    phone: '0700000000',
    address: 'Strada 1',
    sector: 1,
    items: [{ id, price: 2500, qty: 1 }],
    total: 3000,
    request: randomUUID(),
    method: 'cash',
  }
  return { b, shop, c, seller, buyer, other, dish: { ...dish, id } }
}
test('quote and owner checks; immutable receipts and duplicate cash submissions', async (t) => {
  const { b, shop, c, seller, buyer, other, dish } = await fixture(t)
  await assert.rejects(shop.submit(buyer, { ...b, total: 1 }), { status: 409 })
  const { id } = await shop.submit(buyer, b)
  assert.deepEqual(await shop.submit(buyer, b), { id })
  assert.equal(shop.visible(buyer).length, 1)
  assert.equal(shop.visible(other).length, 0)
  await assert.rejects(shop.change(other, { id, version: 1, status: 'rejected' }), { status: 403 })
  await assert.rejects(c.save(other, 'retire', { id: dish.id }))
  await c.save(seller, 'dish', { ...dish, price: 4500 })
  await assert.rejects(shop.submit(buyer, { ...b, request: randomUUID() }), { status: 409 })
  assert.equal(shop.visible(seller)[0].total, 3000)
  await shop.change(buyer, { id, version: 1, status: 'cancelled' })
  await assert.rejects(shop.change(seller, { id, version: 1, status: 'preparing', minutes: 20 }), {
    status: 409,
  })
  assert.equal(shop.visible(seller)[0].status, 'cancelled')
})
test('acceptance prevents late edits; sold-out dishes cannot be ordered', async (t) => {
  const { b, shop, c, seller, buyer, dish } = await fixture(t)
  const { id } = await shop.submit(buyer, b)
  await shop.change(seller, { id, version: 1, status: 'preparing', minutes: 15 })
  await assert.rejects(shop.submit(buyer, { ...b, id, version: 2 }), { status: 409 })
  await c.save(seller, 'dish', { ...dish, open: false })
  await assert.rejects(shop.submit(buyer, { ...b, request: randomUUID() }), { status: 409 })
})
test('only the owner can retire a dish; withdrawn dishes cannot be ordered', async (t) => {
  const { b, shop, c, buyer, seller, other, dish } = await fixture(t)
  await c.save(other, 'restaurant', {
    name: 'Other shop',
    category: 'Pizza',
    minutes: 15,
    fee: 0,
    open: true,
  })
  await assert.rejects(c.save(other, 'retire', { id: dish.id }))
  await assert.rejects(c.save(other, 'dish', { ...dish, price: 100 }))
  await c.save(seller, 'retire', { id: dish.id })
  await assert.rejects(shop.submit(buyer, b), { status: 409 })
})
test('changed ETA, ingredients or discounts require reconfirmation; prior receipts keep their discount', async (t) => {
  const { b, shop, c, seller, buyer, dish } = await fixture(t)
  await assert.rejects(shop.submit(buyer, { ...b, minutes: 10 }), { status: 409 })
  await assert.rejects(shop.submit(buyer, { ...b, items: [{ ...b.items[0], description: 'old' }] }), {
    status: 409,
  })
  await assert.rejects(c.save(seller, 'dish', { ...dish, discount: 101 }))
  await c.save(seller, 'dish', {
    ...dish,
    discount: 25,
    price: 2502,
    section: 'Aperitive',
    recommended: true,
  })
  await assert.rejects(shop.submit(buyer, b), { status: 409 })
  const offer = (await c.list())[0].dishes[0]
  assert.equal(offer.price, 1877)
  assert.equal(offer.listPrice, 2502)
  await shop.submit(buyer, { ...b, items: [{ ...b.items[0], price: 1877, qty: 2 }], total: 4254 })
  await c.save(seller, 'dish', { ...dish, discount: 0 })
  const [receipt] = shop.visible(buyer)
  assert.equal(receipt.total, 4254)
  assert.equal(receipt.items[0].discount, 25)
})
test('metrics distinguish abandoned carts, rejected orders and completed deliveries', async (t) => {
  const { b, shop, buyer, seller } = await fixture(t)
  shop.startCart(b.request)
  shop.startCart(b.request)
  shop.startCart(randomUUID())
  const { id } = await shop.submit(buyer, b)
  await shop.change(seller, { id, status: 'preparing', minutes: 12, version: 1 })
  await shop.change(seller, { id, status: 'driving', minutes: 5, version: 2 })
  await shop.change(seller, { id, status: 'delivered', version: 3 })
  const request = randomUUID()
  shop.startCart(request)
  const rejected = await shop.submit(buyer, { ...b, request })
  await shop.change(seller, { id: rejected.id, status: 'rejected', version: 1 })
  assert.deepEqual(
    { ...shop.metrics() },
    { carts: 3, converted: 2, placed: 2, rejected: 1, acceptance: 0, deviation: 5 },
  )
})
test('card stays private until a matching payment; rejection refunds once', async (t) => {
  let session,
    refunds = 0
  const stripe = {
    checkout: {
      sessions: {
        create: async (params) => {
          assert.equal(params.line_items[0].price_data.unit_amount, 3000)
          session = {
            client_reference_id: params.client_reference_id,
            amount_total: 100,
            currency: 'ron',
            payment_status: 'paid',
            payment_intent: 'pi_test',
          }
          return { id: 'cs_test', url: 'https://example.test' }
        },
        retrieve: async (id) => {
          assert.equal(id, 'cs_test')
          return session
        },
      },
    },
    refunds: {
      create: async ({ payment_intent }) => {
        assert.equal(payment_intent, 'pi_test')
        refunds++
        return { status: 'succeeded' }
      },
    },
  }
  const { b, shop, seller, buyer } = await fixture(t, stripe)
  const { id } = await shop.submit(buyer, { ...b, method: 'card' })
  assert.deepEqual(shop.visible(seller), [])
  await assert.rejects(shop.reconcile(id), { status: 409 })
  assert.deepEqual(shop.visible(seller), [])
  session.amount_total = 3000
  await shop.payment(buyer, id)
  await shop.reconcile(id)
  const [order] = shop.visible(seller)
  assert.equal(order.status, 'new')
  assert.equal(order.intent, undefined)
  const change = { id, status: 'rejected', version: order.version }
  await shop.change(seller, change)
  await assert.rejects(shop.change(seller, change), { status: 409 })
  assert.equal(refunds, 1)
  assert.equal(shop.visible(buyer)[0].refund, 'succeeded')
})
