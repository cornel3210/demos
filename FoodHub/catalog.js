import { openSite } from '@site-kit/content'
import { requireThat as check } from './identityhub/security.js'

export const categories = [
  'Burgeri',
  'Pizza',
  'Pui',
  'Shaorma',
  'Sushi',
  'Mexican',
  'Salate',
  'Paste',
  'Desert',
]
const demos = [
  ['Smash District', 'burger', 'Smash Cheeseburger', 'Cartofi crocanți', 'fries', 3900, 0, 20, '4,9'],
  ['Napoli Centrale', 'pizza', 'Pizza Margherita', 'Pizza Diavola', 'pepperoni', 4200, 699, 25, '4,8'],
  ['Crispy Club', 'chicken', 'Crispy strips', 'Aripioare picante', 'wings', 3400, 499, 15, '4,7'],
  ['Dristor Grill', 'kebab', 'Shaorma de pui', 'Cartofi prăjiți', 'fries', 3200, 599, 20, '4,8'],
  ['Nori Sushi', 'sushi', 'Somon maki', 'Salată de sezon', 'salad', 4800, 899, 35, '4,9'],
  ['Casa Taco', 'tacos', 'Tacos de vită', 'Cartofi prăjiți', 'fries', 3600, 0, 25, '4,7'],
  ['Green Bowl', 'salad', 'Salată de grădină', 'Pui crocant', 'chicken', 3100, 599, 20, '4,8'],
  ['Pasta Fresca', 'pasta', 'Tagliatelle', 'Salată verde', 'salad', 4500, 699, 30, '4,9'],
  ['Glazura', 'dessert', 'Gogoși glazurate', 'Cutie cu 6 gogoși', 'dessert', 1400, 499, 25, '4,6'],
]
const fields = (names, numbers = []) => [
  ...names.map((key) => ({ key })),
  ...numbers.map((key) => ({ key, type: 'number' })),
]

export function str(value, max = 100, min = 1) {
  check(
    typeof value === 'string' && value.trim().length >= min && value.trim().length <= max,
    'Verifică datele introduse.',
  )
  return value.trim()
}
export function int(value, min, max) {
  check(
    Number.isSafeInteger(value) && value >= min && value <= max,
    'Valoare în afara intervalului permis.',
  )
  return value
}
export async function catalog(file, demo, photoPath = '/photo/', env = process.env) {
  const site = await openSite(
    {
      site: 'foodhub',
      storage: { provider: 'local', file },
      profile: fields(['address', 'phone', 'sector']),
      postings: {
        restaurant: fields(
          ['name', 'category', 'image', 'rating', 'open', 'promotion'],
          ['fee', 'minutes'],
        ),
        dish: fields(
          ['name', 'description', 'image', 'open', 'section', 'recommended'],
          ['price', 'discount'],
        ),
      },
    },
    { photoUrl: (id) => `${photoPath}${id}`, env },
  )
  async function profile(uid, name) {
    try {
      return await site.getProfile(uid)
    } catch (e) {
      if (e.message !== 'Unknown account.') throw e
      await site.createProfile(uid, { name: name.slice(0, 60) })
      return site.getProfile(uid)
    }
  }
  if (demo) {
    for (const [i, [name, image, a, b, side, price, fee, minutes, rating]] of demos.entries()) {
      const uid = `sample:${i}`
      const owner = (await profile(uid, name)).id
      if (!(await site.postings('restaurant')).some((r) => r.owner === owner))
        await site.publish(uid, 'restaurant', {
          fields: { name, category: categories[i], image, rating, fee, minutes, open: 'yes' },
        })
      const dishes = (await site.postings('dish')).filter((d) => d.owner === owner)
      for (const [title, pic, cost] of [
        [b, side, i === 8 ? 6900 : side === 'fries' ? 1200 : 2900],
        [a, image, price],
      ]) {
        const current = dishes.find((d) => d.fields.name === title)
        const discount = title === a ? ([20, 15, 25, 10][i] ?? 0) : 0
        if (!current || current.fields.discount === undefined)
          await site.publish(uid, 'dish', {
            id: current?.id,
            fields: {
              name: title,
              image: pic,
              price: cost,
              open: 'yes',
              discount,
              section:
                pic === 'fries' ? 'Garnituri' : image === 'dessert' ? 'Deserturi' : 'Feluri principale',
              recommended: discount ? 'yes' : 'no',
            },
          })
      }
    }
  }
  const display = ({ fields, id, photo }) => ({
    ...fields,
    id,
    image: photo || `/img/${fields.image || 'hero'}.jpg`,
    open: fields.open === 'yes',
  })
  function displayDish(post) {
    const d = display(post)
    const discount = d.discount ?? 0
    return {
      ...d,
      section: d.section || 'Feluri principale',
      recommended: d.recommended === 'yes',
      discount,
      listPrice: d.price,
      price: Math.round((d.price * (100 - discount)) / 100),
    }
  }
  async function list() {
    const dishes = await site.postings('dish')
    return (await site.postings('restaurant'))
      .map((r) => ({
        ...display(r),
        owner: r.owner,
        dishes: dishes.filter((d) => d.owner === r.owner).map(displayDish),
      }))
      .sort((a, b) =>
        a.rating && b.rating ? a.id - b.id : !a.rating && !b.rating ? b.id - a.id : a.rating ? 1 : -1,
      )
  }
  async function save(user, type, b) {
    const own = (await list()).find((r) => r.owner === user.id)
    if (type === 'retire') return site.retire(user.uid, 'dish', b.id)
    const base = { name: str(b.name, 65), open: b.open === true ? 'yes' : 'no' }
    if (type === 'restaurant') {
      check(categories.includes(b.category), 'Alege categoria.')
      return site.publish(user.uid, type, {
        id: own?.id,
        photo: b.photo,
        fields: {
          ...base,
          category: b.category,
          promotion: str(b.promotion ?? own?.promotion ?? '', 140, 0),
          fee: int(b.fee, 0, 10000),
          minutes: int(b.minutes, 5, 180),
          image: demos[categories.indexOf(b.category)][1],
        },
      })
    }
    check(own, 'Creează întâi restaurantul.')
    const old = own.dishes.find((d) => d.id === b.id)
    return site.publish(user.uid, 'dish', {
      id: b.id,
      photo: b.photo,
      fields: {
        ...base,
        price: int(b.price, 100, 99999),
        section: str(b.section ?? old?.section ?? 'Feluri principale', 48),
        recommended: (b.recommended ?? old?.recommended) === true ? 'yes' : 'no',
        discount: int(b.discount ?? old?.discount ?? 0, 0, 99),
        description: str(b.description, 250),
        image: demos[categories.indexOf(own.category)][1],
      },
    })
  }
  return { site, profile, list, save, demo }
}
