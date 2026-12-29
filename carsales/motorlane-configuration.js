import { randomUUID } from 'node:crypto'
import { check, field, email, choices, cities, addPlace, countyNames } from './inventory.js'
import { normalize, countyOf, townOf } from './public/locality.js'

const builtin={car:['make','model','price','km','year','zip','photo','body','fuel','transmission','description'],
  seller:['contact'],profile:['name','email']}
function definitions(scope,fields) {
  check(Array.isArray(fields) && fields.length>0,`Missing fields: ${scope}`)
  const keys=new Set()
  const result=fields.map(input=>{
    const {key}=input
    check(typeof key==='string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) &&
      !(key in Object.prototype) && !keys.has(key),`Invalid or duplicate field: ${scope}.${key}`)
    keys.add(key)
    const custom=!builtin[scope]?.includes(key)
    if (custom && builtin[scope]) check(key.startsWith('custom_'),'Use custom_ keys for additional marketplace fields')
    const type=custom?input.type:Object.hasOwn(choices,key)?'select':'builtin'
    check(!custom || ['text','email','number','select'].includes(type),`Invalid field type: ${key}`)
    const locked=!custom && !['body','fuel','transmission','description'].includes(key)
    const enabled=locked || input.enabled!==false
    const required=locked || (enabled && (input.required ?? !custom))
    check(typeof required==='boolean','Invalid required flag')
    const f={scope,key,label:field(input.label,60),type,locked,enabled,required,custom}
    if (type==='select') {
      check(Array.isArray(input.options) && input.options.length>0 && input.options.length<=100,`Missing options: ${key}`)
      f.options=input.options.map(v=>field(v,60))
      check(new Set(f.options.map(normalize)).size===f.options.length,`Duplicate options: ${key}`)
    }
    return f
  })
  for (const key of builtin[scope] || []) check(keys.has(key),`Missing field: ${scope}.${key}`)
  return result
}

export async function configure(db,data) {
  const types=new Map()
  for (const [type,fields] of Object.entries(data.postings)) {
    check(/^[a-z][a-z0-9_-]{0,39}$/.test(type) && !['seller','profile'].includes(type) && !(type in Object.prototype),'Invalid posting type')
    types.set(type,definitions(type,fields))
  }
  check(types.has('car'),'Missing car schema')
  const defaults=[...types.get('car'),...definitions('seller',data.seller),...definitions('profile',data.profile)]
  check(new Set(defaults.map(f=>f.key)).size===defaults.length,'Duplicate marketplace field key')
  const state = JSON.parse((await db.one('SELECT value FROM configuration WHERE id=1'))?.value || 'null') ||
    {fields:[],counties:{},towns:{},extra:[]}
  const previous=state.fields.filter(f=>f.key!=='password')
  const overrides=new Set(state.overrides ?? previous.filter(f=>{
    const base=defaults.find(d=>d.key===f.key)
    return f.custom || !f.enabled || !f.required || f.label!==base?.label ||
      JSON.stringify(f.options)!==JSON.stringify(base?.options)
  }).map(f=>f.key))
  state.fields=defaults.map(f=>{
    const old=previous.find(p=>p.key===f.key)
    check(!old || (old.type===f.type && old.scope===f.scope),`Incompatible field change: ${f.key}`)
    return old && overrides.has(f.key)?old:f
  })
  state.fields.push(...previous.filter(f=>overrides.has(f.key) && !defaults.some(d=>d.key===f.key)))
  for (const place of state.extra) addPlace(place)
  const counties = new Set(cities.map(countyOf))
  for (const key of Object.keys(state.counties)) {
    counties.add(key)
    countyNames.set(normalize(key),key)
  }
  const save = ()=>db.run('INSERT INTO configuration VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',JSON.stringify({...state,overrides:[...overrides]}))
  function updateChoices() {
    for (const f of state.fields) if (f.key in choices) choices[f.key] = f.options
  }
  updateChoices()
  async function editField(input) {
    const old = state.fields.find(f=>f.key===input.key)
    check(!input.key || old,'Câmp inexistent.')
    const scope = old?.scope || input.scope
    const type = old?.type || input.type
    check(['car','seller','profile'].includes(scope) && (old || ['text','number','email','select'].includes(type)),'Tip de câmp nevalid.')
    const label = field(input.label,60)
    check(!state.fields.some(f=>f!==old && f.scope===scope && normalize(f.label)===normalize(label)),'Numele câmpului există deja.')
    const f = old || {scope,type,key:'custom_'+randomUUID(),custom:true}
    const enabled = !!f.locked || input.enabled===true
    const required = !!f.locked || (enabled && input.required===true)
    if (type==='select') {
      check(Array.isArray(input.options) && input.options.length>0 && input.options.length<=100,'Introdu între 1 și 100 de opțiuni.')
      const options = input.options.map(v=>field(v,60))
      check(new Set(options.map(normalize)).size===options.length,'Opțiunile trebuie să fie unice.')
      if (old && old.options.some(value=>!options.includes(value))) {
        const used = await db.all(`SELECT details AS v FROM cars WHERE kind='car'
          UNION ALL SELECT criteria FROM searches UNION ALL SELECT value FROM profiles`)
        check(!used.some(({v})=>JSON.parse(v)[f.key] && !options.includes(JSON.parse(v)[f.key])),'Nu poți elimina o opțiune deja utilizată.')
      }
      f.options = options
    }
    Object.assign(f,{label,enabled,required})
    if (!old) state.fields.push(f)
    updateChoices()
    overrides.add(f.key)
    await save()
  }
  async function editLocation(input) {
    const {kind,key,county} = input
    const name = field(input.name,80)
    check(!name.includes(',') && !['__proto__','prototype','constructor'].includes(name),'Nume nevalid.')
    if (kind==='county') {
      check(!key || counties.has(key),'Județ inexistent.')
      check(![...counties].some(k=>k!==key && (normalize(k)===normalize(name) ||
        normalize(state.counties[k] || k)===normalize(name))),'Județul există deja.')
      counties.add(key || name)
      countyNames.set(normalize(key || name),key || name)
      state.counties[key || name] = name
    } else {
      check(kind==='city' && counties.has(county),'Alege un județ.')
      check(!key || (cities.includes(key) && countyOf(key)===county),'Localitate nevalidă.')
      check(!cities.some(k=>k!==key && countyOf(k)===county && (normalize(townOf(k))===normalize(name) ||
        normalize(state.towns[k] || townOf(k))===normalize(name))),'Localitatea există deja.')
      if (!key) {
        const place = {city:`${name}, ${county}`,zip:input.zip,lat:Number(input.lat),lon:Number(input.lon)}
        addPlace(place)
        state.extra.push(place)
      } else state.towns[key] = name
    }
    await save()
  }
  function custom(input,scopes,fields=state.fields) {
    const values = {}
    for (const f of fields) {
      if (!f.custom || !scopes.includes(f.scope) || !f.enabled) continue
      const value = input[f.key]
      if (value==null || value==='') {
        check(!f.required,`Completează câmpul „${f.label}”.`)
        continue
      }
      const text = field(f.type==='number' && typeof value==='number'?String(value):value,250)
      if (f.type==='select') check(f.options.includes(text),`Opțiune nevalidă: ${f.label}.`)
      if (f.type==='number') check(/^-?\d+(\.\d+)?$/.test(text) && Number.isFinite(+text),`Număr nevalid: ${f.label}.`)
      values[f.key] = f.type==='email' ? email(text) : text
    }
    return values
  }
  function project(data,scopes=['car','seller']) {
    const allowed=new Set(state.fields.filter(f=>f.enabled && scopes.includes(f.scope)).map(f=>f.key))
    if (scopes.includes('car')) {allowed.add('city'); allowed.add('sectorId')}
    return Object.fromEntries(Object.entries(data).filter(([k])=>allowed.has(k)))
  }
  function preserveHidden(data,previous,fields=state.fields) {
    for (const f of fields) {
      if (!f.enabled && Object.hasOwn(previous,f.key)) data[f.key]=previous[f.key]
    }
    return data
  }
  return {state,editField,editLocation,custom,project,preserveHidden,types}
}
