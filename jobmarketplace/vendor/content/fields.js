export function check(condition,message) {
  if (!condition) throw Object.assign(new Error(message),{status:400})
}

export function field(value,max) {
  check(typeof value==='string' && value.trim() && value.trim().length<=max,`Expected 1–${max} characters.`)
  return value.trim()
}

export function identifier(value) {
  check(typeof value==='string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value) && !(value in Object.prototype),'Invalid identifier.')
  return value
}

export function schema(input) {
  check(Array.isArray(input),'Expected a field array.')
  const keys=new Set()
  const fields=input.map(f=>{
    const key=identifier(f.key)
    check(!keys.has(key),`Duplicate field: ${key}`)
    keys.add(key)
    const {type='text',required=false,enabled=true}=f
    check(['text','email','number','select'].includes(type),`Invalid type: ${key}`)
    check(typeof required==='boolean' && typeof enabled==='boolean',`Invalid flags: ${key}`)
    const {maxLength=250}=f
    check(Number.isSafeInteger(maxLength) && maxLength>=1 && maxLength<=10000,`Invalid maximum length: ${key}`)
    const def={key,type,required,enabled,label:field(f.label ?? key,100),maxLength}
    if (type==='select') {
      check(Array.isArray(f.options) && f.options.length>0 && f.options.length<=100,`Missing options: ${key}`)
      def.options=f.options.map(v=>field(v,250))
      check(new Set(def.options).size===def.options.length,`Duplicate options: ${key}`)
    }
    return def
  })
  const active=fields.filter(f=>f.enabled)
  function validate(input) {
    check(input && typeof input==='object' && !Array.isArray(input),'Expected a fields object.')
    const data={}
    for (const {key,type,required,options,maxLength} of active) {
      const value=input[key]
      if (value==null || value==='') {
        check(!required,`Required field: ${key}`)
        continue
      }
      const text=field(type==='number' && typeof value==='number'?String(value):value,maxLength)
      if (type==='select') check(options.includes(text),`Invalid option: ${key}`)
      if (type==='email') check(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text),`Invalid email: ${key}`)
      if (type==='number') check(/^-?\d+(\.\d+)?$/.test(text) && Number.isFinite(+text),`Invalid number: ${key}`)
      data[key]=type==='number'?Number(text):text
    }
    return data
  }
  function preserve(data,old) {
    for (const f of fields) if (!f.enabled && Object.hasOwn(old,f.key)) data[f.key]=old[f.key]
  }
  const project=data=>Object.fromEntries(active.filter(f=>Object.hasOwn(data,f.key)).map(f=>[f.key,data[f.key]]))
  return {active,validate,preserve,project}
}
