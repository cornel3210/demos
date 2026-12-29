export function normalize(value) {
  return value.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu,'')
}

export const countyOf = city=>city.split(', ').at(-1)
export const townOf = city=>city.split(', ')[0]

export function geography(cities,{counties,towns}) {
  const countyLabel = key=>counties[key] || key
  const cityLabel = key=>towns[key] || townOf(key)
  const full = key=>key==='București' ? cityLabel(key) : `${cityLabel(key)}, ${countyLabel(countyOf(key))}`
  const byCounty = new Map(Object.keys(counties).map(key=>[key,[]]))
  for (const city of cities) {
    const key = countyOf(city)
    if (!byCounty.has(key)) byCounty.set(key,[])
    byCounty.get(key).push(city)
  }
  const collator = new Intl.Collator('ro')
  const keys = [...byCounty.keys()].sort((a,b)=>collator.compare(countyLabel(a),countyLabel(b)))
  for (const list of byCounty.values()) list.sort((a,b)=>collator.compare(cityLabel(a),cityLabel(b)))
  return {keys,byCounty,countyLabel,cityLabel,full}
}

export function cityIndex(cities) {
  const index = new Map()
  for (const city of cities) {
    const full = normalize(city)
    index.set(full,city)
    const short = full.split(',')[0]
    if (short!==full) index.set(short,index.has(short) ? null : city)
  }
  return index
}
