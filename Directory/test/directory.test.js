import test from 'node:test'
import assert from 'node:assert/strict'
import {openSite} from '../content/site.js'
import {members as openMembers} from '../members.js'
import {directory,registration,identityEvents} from '../directory.js'
import config from '../content.json' with {type:'json'}

async function setup(){
  const content=await openSite({...structuredClone(config),storage:{provider:'local',file:':memory:'}},{env:{},photoUrl:id=>`/photo/${id}`})
  const members=openMembers(':memory:')
  const apply=identityEvents({content,members})
  const join=(uid,role,name)=>apply({kind:'approved',uid,payload:{name,profile:{role}}})
  await join('o1','owner','Olga')
  await join('o2','owner','Omar')
  await join('u1','user','Una')
  await join('u2','user','Uri')
  await apply({kind:'operator',uid:'op',payload:{}})
  const app=directory({content,members,maxListings:2})
  const me=uid=>({uid,...members.account(uid),operator:uid==='op'})
  return {content,members,app,apply,me}
}
const fields={title:'Smile Dental',category:'Dentist',city:'Berlin',description:'x'.repeat(1500)}

test('only owners list businesses; browse filters and ratings work',async t=>{
  const {content,app,me}=await setup()
  t.after(()=>content.close())
  await assert.rejects(app.actions.publish(me('u1'),{fields}),/owner/)
  const {id}=await app.actions.publish(me('o1'),{fields})
  await app.actions.publish(me('o2'),{fields:{...fields,title:'Paws',category:'Veterinarian',city:'Paris'}})
  assert.equal((await app.browse({category:'Dentist'})).items[0].fields.title,'Smile Dental')
  assert.equal((await app.browse({city:'pari'})).total,1)
  assert.equal((await app.browse({q:'zzz'})).total,0)
  await assert.rejects(app.actions.publish(me('o1'),{fields:{...fields,category:'Astrologer'}}))
  await app.actions.publish(me('o1'),{fields})
  await assert.rejects(app.actions.publish(me('o1'),{fields}),/up to 2/)
  await app.actions.post(me('u1'),{posting:id,kind:'review',text:'Great',rating:5})
  await app.actions.post(me('u2'),{posting:id,kind:'review',text:'Ok',rating:4})
  const listed=(await app.browse({sort:'rating'})).items.find(b=>b.id===id)
  assert.deepEqual([listed.reviews,listed.rating],[2,4.5])
  await app.actions.retire(me('o1'),{id,remove:false})
  assert.equal((await app.browse({})).items.some(b=>b.id===id),false)
})

test('discussion: questions, one review per user, owner replies, deletion rules',async t=>{
  const {content,app,me}=await setup()
  t.after(()=>content.close())
  const {id}=await app.actions.publish(me('o1'),{fields})
  const {id:question}=await app.actions.post(me('u1'),{posting:id,kind:'question',text:'Do you take walk-ins?'})
  await assert.rejects(app.actions.post(me('u1'),{posting:id,kind:'question',text:'x',rating:3}),/rating/)
  await assert.rejects(app.actions.post(me('o1'),{posting:id,kind:'question',text:'self'}),/own listing/)
  await assert.rejects(app.actions.post(me('op'),{posting:id,kind:'question',text:'op'}),/Operator/)
  await assert.rejects(app.actions.post(me('u1'),{posting:id,kind:'review',text:'bad',rating:9}),/rating/)
  await app.actions.post(me('u1'),{posting:id,kind:'review',text:'Nice',rating:5})
  await assert.rejects(app.actions.post(me('u1'),{posting:id,kind:'review',text:'Again',rating:1}),/already reviewed/)
  await assert.rejects(app.actions.reply(me('u2'),{entry:question,text:'hijack'}),/Only the business/)
  await app.actions.reply(me('o1'),{entry:question,text:'Yes, until 5pm'})
  await app.actions.reply(me('u1'),{entry:question,text:'Thanks'})
  const {discussion}=await app.business(id,null)
  const entry=discussion.entries.find(e=>e.id===question)
  assert.deepEqual(entry.replies.map(r=>[r.body,r.author.owner]),[['Yes, until 5pm',true],['Thanks',false]])
  assert.equal(entry.mine,false)
  await assert.rejects(app.actions.unpost(me('u2'),{id:question}))
  await assert.rejects(app.actions.unpost(me('o1'),{id:question}))
  await app.actions.unpost(me('op'),{id:question})
  assert.equal((await app.business(id,null)).discussion.entries.length,1)
})

test('messaging is private between the two participants and needs an account',async t=>{
  const {content,app,me}=await setup()
  t.after(()=>content.close())
  const {id}=await app.actions.publish(me('o1'),{fields})
  const {thread}=await app.actions.message(me('u1'),{posting:id,text:'Hello'})
  await assert.rejects(app.actions.thread(me('u2'),{thread}))
  await app.actions.message(me('o1'),{thread,text:'Hi!'})
  assert.equal((await app.actions.inbox(me('u1')))[0].unread,1)
  assert.equal((await app.actions.thread(me('u1'),{thread,read:true})).messages.length,2)
  assert.equal((await app.actions.inbox(me('u1')))[0].unread,0)
  await assert.rejects(app.actions.message(null,{posting:id,text:'anon'}),/Sign in/)
  await assert.rejects(app.actions.message(me('o1'),{posting:id,text:'self'}))
})

test('identity events: idempotent, block hides content, erase removes it',async t=>{
  const {content,members,app,apply,me}=await setup()
  t.after(()=>content.close())
  await apply({kind:'approved',uid:'u1',payload:{name:'Una',profile:{role:'owner'}}})
  assert.equal(members.account('u1').role,'user')
  await apply({kind:'approved',uid:'x',payload:{name:'Xan',profile:{role:'admin'}}})
  assert.equal(members.account('x').role,'user')
  const {id}=await app.actions.publish(me('o1'),{fields})
  await app.actions.post(me('u1'),{posting:id,kind:'question',text:'Open?'})
  await apply({kind:'block',uid:'u1',payload:{}})
  assert.equal((await app.business(id,null)).discussion.entries.length,0)
  await assert.rejects(content.discussion.post('hub:u1',{posting:id,kind:'question',text:'again'}))
  await apply({kind:'release',uid:'u1',payload:{}})
  assert.equal((await app.business(id,null)).discussion.entries.length,1)
  await apply({kind:'erase',uid:'u1',payload:{}})
  await apply({kind:'erase',uid:'u1',payload:{}})
  assert.equal((await app.business(id,null)).discussion.entries.length,0)
  assert.equal(members.account('u1'),undefined)
  await apply({kind:'terminate',uid:'o1',payload:{}})
  assert.equal((await app.browse({})).total,0)
})

test('registration validates role and evidence before reaching IdentityHub',()=>{
  const ok={name:' Ann ',role:'owner',consent:true,document:'a',selfie:'b'}
  assert.deepEqual(registration(ok),{name:'Ann',profile:{role:'owner'},photos:[],document:'a',selfie:'b',consent:true})
  assert.throws(()=>registration({...ok,role:'operator'}),/owner or a regular user/)
  assert.throws(()=>registration({...ok,consent:false}),/terms/)
  assert.throws(()=>registration({...ok,name:''}))
})
