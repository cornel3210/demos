import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { requireThat as check } from './identityhub/security.js'
import { int, str } from './catalog.js'

export function orders(file, catalog, stripe, origin) {
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE IF NOT EXISTS orders(
 id TEXT PRIMARY KEY, buyer INTEGER, seller INTEGER, request TEXT, body TEXT,
 UNIQUE(buyer,request));
 CREATE INDEX IF NOT EXISTS seller_orders ON orders(seller);
 CREATE TABLE IF NOT EXISTS carts (id TEXT PRIMARY KEY, started INTEGER);`)
  function startCart(id) {
    check(typeof id === 'string' && /^[\da-f-]{36}$/.test(id), 'Coș invalid.')
    db.prepare('INSERT OR IGNORE INTO carts VALUES(?,?)').run(id, Date.now())
    db.prepare('DELETE FROM carts WHERE started<?').run(Date.now() - 30 * 86400000)
  }
  function metrics() {
    const since = Date.now() - 30 * 86400000
    return db
      .prepare(
        `WITH placed AS (
      SELECT request,body,body->>'status' AS status FROM orders
      WHERE body->>'created'>=? AND body->>'status' NOT IN ('unpaid','expired')
    )
    SELECT (SELECT count(*) FROM carts WHERE started>=?) AS carts,
      count(DISTINCT carts.id) AS converted,
      count(*) AS placed, count(*) FILTER (WHERE status='rejected') AS rejected,
      round(avg((body->>'accepted')-coalesce(body->>'submitted',body->>'created'))/60000,1) AS acceptance,
      round(avg(abs((body->>'delivered')-(body->>'eta')))/60000,1) AS deviation
    FROM placed LEFT JOIN carts ON carts.id=placed.request AND carts.started>=?`,
      )
      .get(since, since, since)
  }
  const read = (id) =>
    JSON.parse(db.prepare('SELECT body FROM orders WHERE id=?').get(id)?.body ?? 'null')
  function save(o) {
    o.version++
    db.prepare(
      `INSERT INTO orders VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`,
    ).run(o.id, o.buyer, o.seller, o.request, JSON.stringify(o))
    return o
  }
  function visible(user) {
    return db
      .prepare('SELECT body FROM orders WHERE buyer=? OR seller=? ORDER BY rowid DESC')
      .all(user.id, user.id)
      .map((row) => JSON.parse(row.body))
      .filter((o) => o.buyer === user.id || !['unpaid', 'expired'].includes(o.status))
      .map(({ session, intent, request, url, ...o }) => ({
        ...o,
        url: o.status === 'unpaid' ? url : undefined,
      }))
  }
  async function submit(user, b) {
    const old = b.id ? read(b.id) : null
    if (b.id) {
      check(
        old?.buyer === user.id &&
          old.status === 'new' &&
          old.method === 'cash' &&
          old.version === b.version,
        'Comanda nu mai poate fi modificată.',
        409,
      )
    } else {
      check(typeof b.request === 'string' && /^[\da-f-]{36}$/.test(b.request))
      const existing = db
        .prepare('SELECT id FROM orders WHERE buyer=? AND request=?')
        .get(user.id, b.request)
      if (existing) return checkout(read(existing.id))
    }
    const r = (await catalog.list()).find((r) => r.id === b.restaurant)
    check(
      r?.open && (!r.rating || catalog.demo) && (!old || old.restaurant === r.id),
      'Restaurant indisponibil.',
      409,
    )
    check(r.owner !== user.id, 'Nu poți comanda de la propriul restaurant.')
    check(
      (b.minutes === undefined || b.minutes === r.minutes) &&
        (b.shop === undefined || b.shop === r.name),
      'Oferta restaurantului s-a schimbat. Verifică din nou detaliile.',
      409,
    )
    check(Array.isArray(b.items) && b.items.length > 0 && b.items.length <= 50, 'Coș invalid.')
    const items = b.items.map((line) => {
      const dish = r.dishes.find((d) => d.id === line.id)
      check(
        dish?.open &&
          dish.price === line.price &&
          (line.name === undefined || line.name === dish.name) &&
          (line.description === undefined || line.description === (dish.description ?? '')),
        'Meniul s-a schimbat. Verifică din nou coșul.',
        409,
      )
      return {
        id: dish.id,
        name: dish.name,
        price: dish.price,
        listPrice: dish.listPrice,
        discount: dish.discount,
        qty: int(line.qty, 1, 30),
      }
    })
    check(new Set(items.map((i) => i.id)).size === items.length, 'Produse duplicate.')
    const total = items.reduce((s, i) => s + i.price * i.qty, r.fee)
    check(total === b.total, 'Totalul s-a schimbat. Verifică din nou coșul.', 409)
    check(
      b.method === 'cash' || (!old && stripe && b.method === 'card' && !r.rating),
      'Metodă de plată indisponibilă.',
    )
    const address = str(b.address, 180, 5),
      phone = str(b.phone, 16),
      sector = String(int(b.sector, 1, 6))
    check(/^(07\d{8}|\+407\d{8})$/.test(phone), 'Introdu un număr mobil românesc.')
    const note = str(b.note ?? '', 220, 0)
    const o = {
      id: randomUUID(),
      request: b.request,
      buyer: user.id,
      seller: r.owner,
      restaurant: r.id,
      created: Date.now(),
      version: 0,
      ...old,
      minutes: r.minutes,
      shop: r.name,
      address,
      phone,
      sector,
      note,
      items,
      fee: r.fee,
      total,
      method: b.method,
      status: b.method === 'cash' ? 'new' : 'unpaid',
      eta: Date.now() + r.minutes * 60000,
    }
    await catalog.site.updateProfile(user.uid, { name: user.name, fields: { address, phone, sector } })
    save(o)
    return checkout(o)
  }
  async function checkout(o) {
    if (o.status !== 'unpaid') return { id: o.id }
    if (!o.session) {
      check(Date.now() - o.created < 23 * 3600000, 'Sesiune expirată. Refă comanda.', 409)
      const session = await stripe.checkout.sessions.create(
        {
          mode: 'payment',
          payment_method_types: ['card'],
          client_reference_id: o.id,
          success_url: origin + '/?orders=1',
          cancel_url: origin + '/?orders=1',
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: 'ron',
                unit_amount: o.total,
                product_data: { name: o.shop + ' • FoodHub' },
              },
            },
          ],
        },
        { idempotencyKey: o.id },
      )
      o.session = session.id
      o.url = session.url
      save(o)
    }
    return { id: o.id, url: o.url }
  }
  async function reconcile(id) {
    const o = read(id)
    if (o?.status !== 'unpaid' || !o.session) return
    const s = await stripe.checkout.sessions.retrieve(o.session)
    check(
      s.client_reference_id === o.id && s.currency === 'ron' && s.amount_total === o.total,
      'Plată neconfirmată.',
      409,
    )
    if (s.payment_status === 'paid' && s.payment_intent) {
      o.intent = s.payment_intent
      o.submitted = Date.now()
      o.status = 'new'
      o.eta = Date.now() + o.minutes * 60000
      save(o)
    } else if (s.status === 'expired') {
      o.status = 'expired'
      save(o)
    }
  }
  async function payment(user, id) {
    const o = read(id)
    check(o?.buyer === user.id && o.method === 'card', 'Comandă indisponibilă.', 404)
    await reconcile(id)
    return checkout(read(id))
  }
  async function change(user, { id, status, version, minutes }) {
    const o = read(id)
    check(o && o.version === version, 'Reîncarcă această comandă.', 409)
    if (o.buyer === user.id) {
      check(
        status === 'cancelled' && o.status === 'new' && o.method === 'cash',
        'Comanda nu mai poate fi anulată.',
        409,
      )
    } else {
      check(o.seller === user.id, 'Acces interzis.', 403)
      const next = {
        new: ['preparing', 'rejected'],
        preparing: ['preparing', 'driving'],
        driving: ['driving', 'delivered'],
      }
      check(next[o.status]?.includes(status), 'Tranziție indisponibilă.', 409)
      if (status === 'rejected' && o.intent) {
        const refund = await stripe.refunds.create(
          { payment_intent: o.intent },
          { idempotencyKey: 'refund-' + id },
        )
        check(['succeeded', 'pending'].includes(refund.status), 'Rambursarea trebuie verificată.', 409)
        o.refund = refund.status
      }
      if (['preparing', 'driving'].includes(status)) o.eta = Date.now() + int(minutes, 1, 240) * 60000
      if (status === 'preparing' && o.status === 'new') o.accepted = Date.now()
      if (status === 'delivered') o.delivered = Date.now()
    }
    o.status = status
    save(o)
    return { id }
  }
  return { submit, change, visible, reconcile, payment, startCart, metrics, close: () => db.close() }
}
