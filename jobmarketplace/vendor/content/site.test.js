import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import sharp from 'sharp'
import { openSite } from '@site-kit/content'
import library from '@site-kit/content/examples/library.json' with { type:'json' }
import jobs from '@site-kit/content/examples/jobs.json' with { type:'json' }
import providers from '@site-kit/content/examples/providers.json' with { type:'json' }

test('library: identity mapping, private profile, photos, ownership, messages and erasure',async t=>{
  const config=structuredClone(library)
  config.storage.file=':memory:'
  const site=await openSite(config,{env:{},photoUrl:id=>`/covers/${id}`})
  t.after(()=>site.close())
  await site.createProfile('a',{name:'Lee',fields:{branch:'East'}})
  await site.createProfile('b',{name:'Sam'})
  await site.createProfile('c',{name:'Bo'})
  await assert.rejects(site.createProfile('a',{name:'Duplicate'}))
  await site.updateProfile('a',{name:'Lee',fields:{branch:'Central'}})
  assert.deepEqual((await site.getProfile('a')).fields,{branch:'Central'})
  const image=await sharp({create:{width:2,height:2,channels:3,background:'red'}}).png().toBuffer()
  const fields={title:'Example',author:'Writer',year:'2000',branch:'East'}
  const {id}=await site.publish('a','book',{fields,photo:`data:image/png;base64,${image.toString('base64')}`})
  const [book]=await site.postings('book')
  assert.deepEqual(book.fields,{title:'Example',author:'Writer',year:2000})
  assert.equal(book.photo,`/covers/${id}`)
  assert.equal((await sharp(await site.photo(id)).metadata()).format,'jpeg')
  await assert.rejects(site.publish('b','book',{id,fields}))
  await assert.rejects(site.retire('b','book',id,true))
  const {thread}=await site.messages.send('b',{posting:id,text:'Available?'})
  await assert.rejects(site.messages.conversation('c',thread))
  await site.messages.send('a',{thread,text:'Yes'})
  assert.equal((await site.messages.inbox('b'))[0].title,'Example')
  assert.equal((await site.messages.conversation('b',thread,true)).messages.length,2)
  await site.retire('a','book',id)
  assert.deepEqual(await site.postings('book'),[])
  assert.equal(await site.photo(id),undefined)
  assert.ok(await site.photo(id,'a'))
  await assert.rejects(site.messages.send('a',{thread,text:'Closed'}))
  await site.erase('a')
  assert.deepEqual(await site.messages.inbox('b'),[])
  await assert.rejects(site.getProfile('a'))
})

test('job board: persistence, schema isolation and validation without a marketplace',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'site-content-'))
  t.after(()=>{
    for (const file of readdirSync(dir)) rmSync(join(dir,file))
    rmdirSync(dir)
  })
  const config=structuredClone(jobs)
  config.storage.file=join(dir,'jobs.sqlite')
  const site=await openSite(config,{env:{}})
  try {
    await assert.rejects(site.createProfile('org',{name:'Org'}))
    await site.createProfile('org',{name:'Org',fields:{email:'org@example.org'}})
    await assert.rejects(site.publish('org','vacancy',{fields:{title:'Editor',location:'unknown'}}))
    await site.publish('org','vacancy',{fields:{title:'Editor',location:'Remote',salary:50000}})
  } finally {await site.close()}
  await assert.rejects(openSite({...library,storage:config.storage},{env:{}}),/another site/)
  config.postings.vacancy.at(-1).enabled=false
  const reopened=await openSite(config,{env:{}})
  try {
    assert.deepEqual(Object.keys(reopened.schema().postings),['vacancy'])
    assert.deepEqual((await reopened.postings('vacancy'))[0].fields,{title:'Editor',location:'Remote'})
  } finally {await reopened.close()}
})

test('rejects invalid schemas and incomplete cloud examples without contacting a service',async()=>{
  await assert.rejects(openSite({...jobs,profile:[{key:'name'},{key:'name'}]}),/Duplicate/)
  for (const provider of ['azure','amazon','supabase']) {
    await assert.rejects(openSite({...library,storage:providers[provider]},{env:{}}),/CONTENT_BUCKET/)
  }
})
