import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { settings, sqlite, postgres, objectStore, openStorage } from './content/storage.js'
import { openContent } from './content/index.js'

const photo='data:image/jpeg;base64,'+readFileSync('public/cars/1.jpg','base64')
const car={make:'Dacia',model:'Logan',price:'30000',year:'2020',km:'10000',zip:'010011',sectorId:1,
  contact:'sales@example.org',description:'Stare bună',body:'Berlină',fuel:'Benzină',transmission:'Manuală',photo}

test('startup rejects unknown storage and incomplete cloud settings without falling back',async()=>{
  assert.throws(()=>settings({CONTENT_STORAGE:'unknown'}))
  for (const provider of ['azure','amazon','supabase']) {
    const {storage}=settings({CONTENT_STORAGE:provider})
    await assert.rejects(openStorage(storage,{}),/CONTENT_BUCKET/)
  }
})

test('upgrading existing local listings preserves photos, profile fields and admin changes',async t=>{
  const db=sqlite(':memory:')
  t.after(()=>db.close())
  await db.run('CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE)')
  await db.run('CREATE TABLE cars(id INTEGER PRIMARY KEY AUTOINCREMENT, owner INTEGER, details TEXT, image BLOB, sold INTEGER DEFAULT 0)')
  await db.run('CREATE TABLE profiles(uid INTEGER PRIMARY KEY,value TEXT)')
  await db.run('CREATE TABLE configuration(id INTEGER PRIMARY KEY,value TEXT)')
  await db.run('INSERT INTO users VALUES(1,?,?)','Ana','ana@example.org')
  await db.run('INSERT INTO profiles VALUES(1,?)',JSON.stringify({custom_city:'Iași'}))
  await db.run('INSERT INTO cars(owner,details,image) VALUES(1,?,?)',JSON.stringify({make:'Dacia'}),Buffer.from('original'))
  await db.run('INSERT INTO configuration VALUES(1,?)',JSON.stringify({counties:{},towns:{},extra:[],fields:[
    {scope:'profile',key:'custom_city',custom:true,type:'text',label:'Oraș',enabled:true,required:false},
    {scope:'car',key:'make',type:'builtin',locked:true,enabled:true,required:true,label:'Producător'}
  ]}))
  const config=settings({})
  const site=await openContent(config,{db},false)
  assert.equal((await site.cars())[0].make,'Dacia')
  assert.equal((await site.photo(1)).toString(),'original')
  assert.equal((await site.profile(1)).custom_city,'Iași')
  assert.equal(site.config.state.fields.find(f=>f.key==='make').label,'Producător')
  await site.config.editField({key:'model',label:'Versiune'})
  config.profile.push({key:'custom_contact',label:'Contact',type:'text'})
  const restarted=await openContent(config,{db},false)
  assert.equal(restarted.config.state.fields.find(f=>f.key==='model').label,'Versiune')
  assert.equal(restarted.registration({name:'Ana',custom_contact:'ok'}).profile.custom_contact,'ok')
  assert.equal((await restarted.sectors()).length,6)
})

test('cloud object adapters put, retrieve and retire private images',async()=>{
  const env={CONTENT_BUCKET:'motorlane',SUPABASE_STORAGE_URL:'https://example.invalid',SUPABASE_STORAGE_KEY:'sb_secret_test'}
  const key='postings/test.jpg'
  const bytes=Buffer.from('image')
  let stored
  const clients={
    azure:{getBlockBlobClient(name){
      assert.equal(name,key)
      return {uploadData:data=>{stored=data},downloadToBuffer:()=>stored,deleteIfExists:()=>{stored=null}}
    }},
    amazon:{send(command){
      assert.equal(command.input.Key,key)
      assert.equal(command.input.Bucket,env.CONTENT_BUCKET)
      if (command.constructor.name==='PutObjectCommand') stored=command.input.Body
      if (command.constructor.name==='DeleteObjectCommand') stored=null
      return {Body:{transformToByteArray:()=>stored}}
    }},
    fetch(url,{method,body,headers}){
      assert.equal(url,`${env.SUPABASE_STORAGE_URL}/storage/v1/object/motorlane${method==='DELETE'?'':'/'+key}`)
      assert.equal(headers.apikey,env.SUPABASE_STORAGE_KEY)
      if (method==='POST') stored=body
      if (method==='DELETE') {
        assert.deepEqual(JSON.parse(body),{prefixes:[key]})
        stored=null
      }
      return new Response(stored)
    }
  }
  for (const provider of ['supabase','azure','amazon']) {
    const store=await objectStore(provider,env,clients)
    await store.put(key,bytes)
    assert.deepEqual(await store.get(key),bytes)
    await store.remove(key)
    assert.equal(stored,null)
  }
})

for (const cloud of [false,true]) test(`${cloud?'PostgreSQL':'SQLite'} content lifecycle`,async t=>{
  let db
  const blobs=new Map()
  const objects=cloud?{put:(key,data)=>blobs.set(key,data),get:key=>blobs.get(key),remove:key=>blobs.delete(key)}:null
  if (cloud) {
    const pg=new PGlite()
    const query=(sql,args)=>pg.query(sql,args)
    db=postgres({query,connect:()=>({query,release(){}}),end:()=>pg.close()})
  } else db=sqlite(':memory:')
  t.after(()=>db.close())
  const config=settings({})
  config.profile.push({key:'custom_phone',type:'text',label:'Telefon',required:true})
  const site=await openContent(config,{db,objects},true)
  assert.equal((await site.cars()).length,12)
  const create=name=>db.transaction(tx=>site.createProfile(tx,{...site.registration({name,custom_phone:'123'}),email:name+'@example.org'}))
  const owner=await create('Ana')
  const buyer=await create('Vlad')
  const other=await create('Dan')
  await assert.rejects(site.updateProfile(owner,{name:'Ana'}))
  await site.updateProfile(owner,{name:'Ana',custom_phone:'456'})
  assert.deepEqual(await site.profile(owner),{custom_phone:'456'})
  await site.search(buyer,{criteria:{priceMax:35000},name:'Cheap',enabled:true})
  const {id}=await site.publish(owner,'car',{...car,custom_phone:'456'})
  assert.equal((await site.account({id:buyer})).alerts.length,1)
  assert.equal((await site.cars()).find(c=>c.id===id).custom_phone,undefined)
  assert.ok((await site.photo(id)).length)
  await site.publish(owner,'car',{...car,id})
  assert.equal(blobs.size,cloud?1:0)
  await assert.rejects(site.publish(other,'car',{...car,id}))
  await assert.rejects(site.publish(owner,'parts',{fields:{title:'Test',condition:'Invalid'}}))
  const part=await site.publish(owner,'parts',{fields:{title:'Roată',condition:'Nouă',amount:10,unknown:true}})
  assert.deepEqual((await site.postings('parts'))[0].fields,{title:'Roată',condition:'Nouă',amount:'10'})
  assert.equal((await site.cars()).length,13)
  await site.retire(owner,'parts',part.id,true)
  const {thread}=await site.messages.send(buyer,{car:id,text:'Salut'})
  await assert.rejects(site.messages.send(owner,{car:id,text:'Self'}))
  await assert.rejects(site.messages.send(-3,{car:id,text:'Demo'}))
  await assert.rejects(site.messages.conversation(other,thread))
  assert.equal((await site.messages.inbox(owner))[0].unread,1)
  await site.messages.conversation(owner,thread,true)
  assert.equal((await site.messages.inbox(owner))[0].unread,0)
  await site.messages.send(owner,{thread,text:'Bună'})
  await site.retire(owner,'car',id,false)
  assert.equal(await site.photo(id,buyer),undefined)
  assert.ok(await site.photo(id,owner))
  assert.equal((await site.messages.conversation(buyer,thread)).messages.length,2)
  await assert.rejects(site.messages.send(buyer,{thread,text:'Closed'}))
  await db.transaction(tx=>site.erase(tx,owner))
  await site.clean()
  assert.equal(blobs.size,0)
  assert.deepEqual(await site.messages.inbox(buyer),[])
  assert.deepEqual(await db.all('SELECT id FROM messages'),[])
})
