import { esc, money, icon } from './ui.js'

const presets = [
  'Aperitive',
  'Supe și ciorbe',
  'Feluri principale',
  'Preparate din carne',
  'Salate',
  'Garnituri',
  'Sosuri',
  'Deserturi',
  'Băuturi',
]
export function sectionInput(dishes, dish) {
  const sections = new Set([...presets, ...dishes.map((d) => d.section)])
  return `<label>Secțiune în meniu
    <input name="section" list="sections" maxlength="48" required placeholder="Alege sau scrie o secțiune" value="${esc(dish?.section || 'Feluri principale')}">
    <datalist id="sections">${[...sections].map((s) => `<option value="${esc(s)}"></option>`).join('')}</datalist>
    <small>Alege o sugestie sau scrie o categorie nouă.</small></label>`
}
export function grouped(dishes, render) {
  const groups = new Map()
  for (const d of dishes) {
    if (!groups.has(d.section)) groups.set(d.section, [])
    groups.get(d.section).push(d)
  }
  const names = [...new Set([...presets, ...groups.keys()])].filter((s) => groups.has(s))
  return names
    .map(
      (name) =>
        `<section class="menuSection"><h3>${esc(name)}</h3>${groups
          .get(name)
          .sort((a, b) => Number(b.recommended) - Number(a.recommended))
          .map(render)
          .join('')}</section>`,
    )
    .join('')
}
export function pricing(d) {
  return `${d.recommended ? '<small class="pick">★ Recomandarea casei</small>' : ''}
    ${d.discount ? `<del>${money(d.listPrice)}</del> <span class="discount">−${d.discount}%</span> ` : ''}<strong>${money(d.price)}</strong>`
}
export const promotion = (r) =>
  r.promotion ? `<span class="offer">${icon('badge-percent')}${esc(r.promotion)}</span>` : ''
