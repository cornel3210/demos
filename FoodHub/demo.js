import { catalog, categories } from './catalog.js'
import { orders } from './orders.js'
import { readFileSync } from 'node:fs'
import { requireThat as check } from './identityhub/security.js'

const permitted = {
  admin: ['state', 'metrics'],
  business: ['state', 'dish', 'restaurant', 'retire', 'history', 'change'],
  customer: ['state', 'history', 'order', 'change', 'cart'],
}

// Fixed test profiles only. Never resolve a supplied user ID or change an IdentityHub session.
export async function demoWorkspace(path, origin) {
  const store = await catalog(path('demo-content.sqlite'), false, '/demo-photo/', {})
  const shop = orders(path('demo-orders.sqlite'), store, null, origin)
  const roles = new Map()
  for (const [role, name] of [
    ['admin', 'Administrator demo'],
    ['business', 'Restaurant demo'],
    ['customer', 'Client demo'],
  ]) {
    const uid = `demo:${role}`
    const profile = await store.profile(uid, name)
    roles.set(role, uid)
    if (role === 'customer' && !profile.fields.address)
      await store.site.updateProfile(uid, {
        name,
        fields: { address: 'Strada Exemplu 10', sector: '2', phone: '0700000000' },
      })
  }
  async function user(role) {
    const uid = roles.get(role)
    if (!uid) return null
    return { uid, ...(await store.site.getProfile(uid)), demoRole: role }
  }
  const owner = await user('business')
  if (!(await store.list()).some((r) => r.owner === owner.id)) {
    await store.save(owner, 'restaurant', {
      name: 'Bistro Demo',
      category: 'Burgeri',
      fee: 500,
      minutes: 25,
      open: true,
      promotion: 'Oferta săptămânii: burger clasic la preț redus!',
    })
    for (const [name, description, price, section, discount = 0, picture = 'burger'] of [
      ['Burger clasic', 'Vită, chiflă, salată, 250 g. Conține gluten.', 2900, 'Feluri principale', 20],
      [
        'Burger dublu',
        'Vită, cheddar, chiflă, 350 g. Conține lapte și gluten.',
        3900,
        'Feluri principale',
      ],
      ['Cartofi crocanți', 'Cartofi, sare, 150 g.', 1200, 'Garnituri', 0, 'fries'],
      ['Gogoașă', 'Cu glazură, 90 g. Conține gluten și lapte.', 950, 'Deserturi', 10, 'dessert'],
    ])
      await store.save(owner, 'dish', {
        name,
        description,
        price,
        section,
        discount,
        recommended: discount > 0,
        open: true,
        photo:
          'data:image/jpeg;base64,' +
          readFileSync(new URL(`./public/img/${picture}.jpg`, import.meta.url), 'base64'),
      })
  }
  async function execute(role, action, body) {
    check(roles.has(role), 'Profil demo necunoscut.', 403)
    check(permitted[role].includes(action), 'Acțiune indisponibilă pentru acest profil.', 403)
    const actor = await user(role)
    switch (action) {
      case 'state':
        return {
          restaurants: await store.list(),
          categories,
          user: { ...actor, uid: undefined },
          setup: false,
          mailEnabled: false,
          card: false,
        }
      case 'metrics':
        return shop.metrics()
      case 'cart':
        return shop.startCart(body.id)
      case 'history':
        return shop.visible(actor)
      case 'order':
        return shop.submit(actor, body)
      case 'change':
        return shop.change(actor, body)
      default:
        return store.save(actor, action, body)
    }
  }
  let queue = Promise.resolve()
  function run(role, action, body) {
    const task = queue.then(() => execute(role, action, body))
    queue = task.catch(() => {})
    return task
  }
  async function close() {
    await queue
    shop.close()
    await store.site.close()
  }
  return { run, photo: (id) => store.site.photo(id), close }
}
