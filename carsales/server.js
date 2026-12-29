import express from 'express'
import { identity } from './identity.js'
import { openContent } from './content/index.js'
import { choices, ranges, check, filters, results, cities, location } from './inventory.js'

if (process.argv[2]) throw Error('Administrarea conturilor se face prin IdentityHub.')
const app=express()
const content=await openContent()
const {config,messages}=content
let origin,hub
app.use((req,res,next)=>{
  if (!hub) return res.sendStatus(503)
  if (req.get('host')!==new URL(origin).host || (req.method==='POST' && req.get('origin')!==origin)) {
    return res.status(403).json({error:'Folosește adresa oficială Motorlane.'})
  }
  res.set('X-Content-Type-Options','nosniff')
  res.set('Content-Security-Policy',"default-src 'self'; img-src 'self' blob: data:; object-src 'none'; frame-ancestors 'none'")
  next()
})
app.use(express.static('public'))
app.get('/admin',(_,res)=>res.sendFile('admin.html',{root:process.cwd()}))
app.get('/icons.svg',(_,res)=>res.sendFile('node_modules/lucide-static/sprite.svg',{root:process.cwd()}))
app.get('/font.woff2',(_,res)=>res.sendFile('node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2',{root:process.cwd()}))
app.get('/font-ext.woff2',(_,res)=>res.sendFile('node_modules/@fontsource-variable/manrope/files/manrope-latin-ext-wght-normal.woff2',{root:process.cwd()}))
app.use('/api',(req,res,next)=>{
  res.set('Cache-Control','no-store')
  if (req.method!=='GET' && !req.is('application/json')) return res.sendStatus(415)
  next()
})
app.post('/api/identity/:action',express.json({limit:'96kb'}),(req,res)=>hub.account(req,res))
app.use(express.json({limit:'12mb'}))
app.use('/api',(req,res,next)=>hub.authenticate(req,res,next))
app.use('/api',async(req,res,next)=>{
  const target=req.get('X-Motorlane-Demo')
  if (target) {
    const demo=req.user && await content.isAdmin(req.user.id) && await content.demo(target)
    if (!demo) return res.status(403).json({error:'Nu ai acces la contul demonstrativ.'})
    req.user=demo
  }
  next()
})
function id(req) {
  const value=Number(req.params.id)
  check(Number.isSafeInteger(value) && Math.abs(value)<=2147483647,'Identificator nevalid.')
  return value
}
app.get('/api/photos/:id',async(req,res)=>{
  const image=await content.photo(id(req),req.user?.id)
  if (!image) return res.sendStatus(404)
  res.type('jpeg').send(image)
})
app.get('/api/cities',(req,res)=>res.json(req.query.zip?{city:location(req.query.zip)}:cities))
app.get('/api/sectors',async(_,res)=>res.json(await content.sectors()))
app.get('/api/config',(_,res)=>{
  const {fields,counties,towns}=config.state
  res.json({fields,counties,towns})
})
const viewers=new Set()
app.get('/api/availability',async(_req,res)=>{
  const active=await content.active()
  if (res.destroyed) return
  res.type('text/event-stream')
  res.set('X-Accel-Buffering','no')
  res.write(`event: active\ndata: ${JSON.stringify(active)}\n\n`)
  viewers.add(res)
  res.on('close',()=>viewers.delete(res))
})
setInterval(()=>{
  for (const viewer of viewers) viewer.write(': keepalive\n\n')
},25000).unref()
app.get('/api/cars',async(req,res)=>{
  const criteria=filters(req.query,await content.sectors())
  res.json({inventory:results(await content.cars(),criteria),criteria,choices,ranges})
})
app.get('/api/postings/:type',async(req,res)=>{
  const {type}=req.params
  res.json({fields:content.schema(type).filter(f=>f.enabled),postings:await content.postings(type)})
})
app.get('/api/me',async(req,res)=>res.json(req.user?await content.account(req.user):{}))
app.use('/api',(req,res,next)=>{
  if (!req.user) return res.status(401).json({error:'Autentifică-te din nou.'})
  next()
})
const write=fn=>async(req,res)=>{
  await fn(req)
  res.json({})
}
app.post('/api/profile',write(req=>content.updateProfile(req.user.id,req.body)))
app.use(['/api/admin','/api/sectors'],async(req,res,next)=>{
  if (!await content.isAdmin(req.user.id)) return res.status(403).json({error:'Ai nevoie de drepturi de administrator.'})
  next()
})
app.post('/api/admin/fields',write(req=>config.editField(req.body)))
app.post('/api/admin/locations',write(req=>config.editLocation(req.body)))
app.post('/api/sectors',async(req,res)=>res.json(await content.editSector(req.body)))
app.post('/api/favorites/:id',write(req=>content.favorite(req.user.id,id(req),req.body.save)))
app.post('/api/searches',write(req=>content.search(req.user.id,req.body)))
app.post('/api/searches/:id',write(req=>content.changeSearch(req.user.id,id(req),req.body)))
app.post('/api/read',write(req=>content.read(req.user.id)))
app.get('/api/messages',async(req,res)=>res.json(await messages.inbox(req.user.id)))
app.get('/api/messages/:id',async(req,res)=>res.json(await messages.conversation(req.user.id,id(req))))
app.post('/api/messages/:id/read',async(req,res)=>res.json(await messages.conversation(req.user.id,id(req),true)))
app.post('/api/messages',async(req,res)=>res.json(await messages.send(req.user.id,req.body)))
app.post('/api/cars',async(req,res)=>res.json(await content.publish(req.user.id,'car',req.body)))
app.post('/api/cars/:id',write(async req=>{
  const car=id(req)
  await content.retire(req.user.id,'car',car,req.body.remove)
  for (const viewer of viewers) viewer.write(`event: unavailable\ndata: ${car}\n\n`)
}))
app.post('/api/postings/:type',async(req,res)=>{
  content.schema(req.params.type)
  res.json(await content.publish(req.user.id,req.params.type,req.body))
})
app.post('/api/postings/:type/:id',write(req=>{
  content.schema(req.params.type)
  return content.retire(req.user.id,req.params.type,id(req),req.body.remove)
}))
app.use((err,req,res,next)=>{
  if (err.identity || err.status===503) return res.status(err.status).json({operator:err.operator,error:({
    401:'Autentifică-te din nou.',428:'Confirmă din nou identitatea.',429:'Prea multe încercări. Încearcă mai târziu.',
    503:'Serviciul de autentificare sau livrare nu este disponibil.'
  })[err.status] || 'Verificarea nu a reușit. Verifică datele și încearcă din nou.'})
  if (!err.status) console.error('Marketplace error',err.code || err.name)
  res.status(err.status || 500).json({error:err.status===413?'Fotografia depășește limita de 8 MB.':
    err.status===400 && !err.type?err.message:'Cererea nu a putut fi procesată.'})
})
const server=app.listen(Number(process.env.PORT ?? 4187),'127.0.0.1',async err=>{
  if (err) throw err
  origin=process.env.PUBLIC_ORIGIN || `http://localhost:${server.address().port}`
  hub=await identity(content,origin)
  console.log(`Motorlane: ${origin}`)
})
