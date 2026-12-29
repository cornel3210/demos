import { readFileSync } from 'node:fs'
import { check, field, filters, listing, matches, samples, cityName } from './inventory.js'
import { configure } from './motorlane-configuration.js'
import { initialize } from './motorlane-schema.js'
import { records, visible } from './content/records.js'
import { openStorage, settings } from './content/storage.js'

export async function openContent(data=settings(),store=openStorage({schema:'motorlane',...data.storage}),demos=process.env.SAMPLES!=='off') {
  const {db,objects}=await store
  await initialize(db)
  const config=await configure(db,data)
  const shared=records({db,objects},{
    table:'cars',link:'car',reserveNegativeIds:true,showDemos:demos,photoUrl:id=>`/api/photos/${id}`,
    hasType:type=>config.types.has(type),canMessage:type=>type==='car',
    title:(_,car)=>`${car.make} ${car.model}`,
    async afterInsert(tx,owner,type,values,id) {
      if (type!=='car') return
      const searches=await tx.all('SELECT uid,criteria FROM searches WHERE enabled=1 AND uid<>? AND (uid<0)=(?<0)',owner,owner)
      const recipients=new Set(searches.filter(s=>matches(values,JSON.parse(s.criteria))).map(s=>s.uid))
      for (const uid of recipients) await tx.run('INSERT INTO alerts(uid,car) VALUES(?,?)',uid,id)
    },
    async beforeRetire(tx,id) {
      await tx.run('DELETE FROM favorites WHERE car=?',id)
      await tx.run('DELETE FROM alerts WHERE car=?',id)
    },
    async beforeErase(tx,id) {
      for (const table of ['favorites','alerts']) await tx.run(`DELETE FROM ${table} WHERE uid=? OR car IN (SELECT id FROM cars WHERE owner=?)`,id,id)
      for (const table of ['searches','admins']) await tx.run(`DELETE FROM ${table} WHERE uid=?`,id)
    }
  })
  const {messages,createProfile,profile,erase,photo,clean}=shared
  const sectors=()=>db.all('SELECT id,city,name FROM sectors ORDER BY city,name')
  const isAdmin=async id=>!!await db.one('SELECT uid FROM admins WHERE uid=?',id)
  const demoUsers=()=>demos?db.all('SELECT id,name FROM users WHERE id<0 ORDER BY id DESC'):[]
  await clean()
  if (demos && !await db.one('SELECT id FROM users WHERE id=-1')) {
    await db.transaction(async tx=>{
      for (const [id,name] of [[-1,'Maia (vânzătoare)'],[-2,'Alex (vânzător)'],[-3,'Andrei (cumpărător)']]) {
        await tx.run('INSERT INTO users(id,name) VALUES(?,?)',id,name)
      }
      for (const {id,photo,...car} of samples) {
        if (car.city==='București') car.sectorId=(await tx.one('SELECT id FROM sectors WHERE city=? AND name=?',car.city,`Sector ${car.zip[1]}`))?.id
        await tx.run('INSERT INTO cars(id,owner,details,image) VALUES(?,?,?,?)',id,id%2?-1:-2,JSON.stringify(car),readFileSync('public'+photo))
      }
      await tx.run('INSERT INTO favorites VALUES(-3,-1)')
      await tx.run('INSERT INTO searches(uid,name,criteria,enabled) VALUES(-3,?,?,1)','Mașini sub 100.000 RON',JSON.stringify({priceMax:99999}))
    })
  }

  const registration=input=>({name:field(input.name,60),profile:config.custom(input,['profile'])})
  const updateProfile=async(id,input)=>shared.updateProfile(id,registration(input),config.preserveHidden)
  async function cars(where='sold=0',...args) {
    const rows=await db.all(`SELECT cars.id,owner,name,sold,details FROM cars JOIN users ON owner=users.id
      WHERE kind='car' AND ${visible} AND (${where}) ORDER BY cars.id DESC`,+demos,...args)
    return rows.map(({details,...row})=>({...row,...config.project(JSON.parse(details)),demo:row.owner<0,photo:`/api/photos/${row.id}`}))
  }
  async function account(user) {
    const {id}=user
    const admin=await isAdmin(id)
    const favorites=await cars('sold=0 AND cars.id IN (SELECT car FROM favorites WHERE uid=?)',id)
    const alerts=await db.all(`SELECT car,seen,details,name,owner FROM alerts JOIN cars ON car=cars.id JOIN users ON users.id=owner
      WHERE uid=? AND sold=0 AND ${visible} ORDER BY car DESC`,id,+demos)
    return {user,admin,profile:config.project(await profile(id),['profile']),demoUsers:admin?await demoUsers():[],
      mine:await cars('owner=?',id),favorites,
      searches:(await db.all('SELECT id,name,criteria,enabled FROM searches WHERE uid=? ORDER BY id DESC',id))
        .map(s=>({...s,criteria:JSON.parse(s.criteria)})),
      alerts:alerts.map(({car,seen,details,name,owner})=>({...config.project(JSON.parse(details)),id:car,seen,name,demo:owner<0,photo:`/api/photos/${car}`}))}
  }
  async function carDetails(owner,input) {
    const car=listing(owner<0?{...input,contact:'demo@example.invalid'}:input,config.state.fields)
    if (owner<0) delete car.contact
    Object.assign(car,config.custom(input,owner<0?['car']:['car','seller']))
    const local=await db.all('SELECT id FROM sectors WHERE city=?',car.city)
    if (local.length || input.sectorId) {
      check(local.some(s=>s.id===Number(input.sectorId)),`Alege un sector din ${car.city}.`)
      car.sectorId=Number(input.sectorId)
    }
    return car
  }
  function schema(type) {
    check(config.types.has(type) && type!=='car','Tip de anunț nevalid.')
    return config.types.get(type)
  }
  const postings=async type=>shared.postings(type,schema(type))
  async function publish(owner,type,input) {
    const {id,photo}=input
    const car=type==='car'
    const fields=car?config.state.fields:schema(type)
    check(car || (input.fields && typeof input.fields==='object' && !Array.isArray(input.fields)),'Completează câmpurile anunțului.')
    const values=car?await carDetails(owner,input):config.custom(input.fields,[type],fields)
    if (!id && car) check(photo,'Adaugă o fotografie.')
    return shared.publish(owner,type,input,values,(next,old)=>config.preserveHidden(next,old,fields))
  }
  async function retire(owner,type,id,remove) {
    if (type!=='car') schema(type)
    return shared.retire(owner,type,id,remove)
  }
  async function favorite(uid,id,save) {
    check(await db.one(`SELECT id FROM cars WHERE id=? AND kind='car' AND sold=0 AND ${visible}`,id,+demos),'Anunț indisponibil.')
    await db.run(save?'INSERT INTO favorites VALUES(?,?) ON CONFLICT DO NOTHING':'DELETE FROM favorites WHERE uid=? AND car=?',uid,id)
  }
  async function search(uid,{name,criteria,enabled}) {
    await db.run('INSERT INTO searches(uid,name,criteria,enabled) VALUES(?,?,?,?)',uid,field(name),JSON.stringify(filters(criteria,await sectors())),+!!enabled)
  }
  async function changeSearch(uid,id,{remove,enabled}) {
    if (remove) await db.run('DELETE FROM searches WHERE uid=? AND id=?',uid,id)
    else await db.run('UPDATE searches SET enabled=? WHERE uid=? AND id=?',+!!enabled,uid,id)
  }
  async function editSector(input) {
    const {id,remove}=input
    const city=cityName(input.city)
    if (id!=null) check(Number.isSafeInteger(id) && await db.one('SELECT id FROM sectors WHERE id=? AND city=?',id,city),'Sectorul nu a fost găsit.')
    if (remove) {
      const refs=await db.all("SELECT details AS v FROM cars WHERE kind='car' UNION ALL SELECT criteria FROM searches")
      check(id && !refs.some(({v})=>JSON.parse(v).sectorId===id),'Sectorul apare deja într-un anunț sau într-o căutare salvată. Îl poți redenumi.')
      await db.run('DELETE FROM sectors WHERE id=?',id)
    } else {
      const name=field(input.name,60)
      check(!await db.one('SELECT 1 FROM sectors WHERE city=? AND lower(name)=lower(?) AND id<>?',city,name,id||0),'Sectorul există deja în această localitate.')
      if (id) await db.run('UPDATE sectors SET name=? WHERE id=?',name,id)
      else await db.run('INSERT INTO sectors(city,name) VALUES(?,?)',city,name)
    }
    return sectors()
  }
  return {db,config,messages,createProfile,registration,updateProfile,erase,account,clean,
    profile:async id=>config.project(await profile(id),['profile']),cars:()=>cars(),schema,postings,publish,retire,photo,
    active:async()=> (await db.all(`SELECT id FROM cars WHERE kind='car' AND sold=0 AND ${visible}`,+demos)).map(c=>c.id),
    favorite,search,changeSearch,read:uid=>db.run('UPDATE alerts SET seen=1 WHERE uid=?',uid),
    sectors,editSector,isAdmin,demo:async id=>(await demoUsers()).find(u=>u.id===Number(id))}
}

