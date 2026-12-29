import { readFileSync } from 'node:fs'
import { check, field, identifier, schema } from './fields.js'
import { createTables, records } from './records.js'
import { openStorage } from './storage.js'

export async function openSite(source=process.env.CONTENT_CONFIG || 'content.json',options={}) {
  const data=typeof source==='string' || source instanceof URL?JSON.parse(readFileSync(source,'utf8')):source
  const env=options.env ?? process.env
  const site=identifier(data.site)
  const profile=schema(data.profile ?? [])
  check(data.postings && typeof data.postings==='object' && !Array.isArray(data.postings),'Expected posting types.')
  const types=new Map(Object.entries(data.postings).map(([type,list])=>[identifier(type),schema(list)]))
  check(types.size && [...types.values()].every(s=>s.active.length),'Each site needs at least one posting type with enabled fields.')
  function definition(type) {
    check(types.has(type),'Unknown posting type.')
    return types.get(type)
  }
  const storage={...data.storage,provider:env.CONTENT_STORAGE ?? data.storage?.provider}
  check(['local','azure','amazon','supabase'].includes(storage.provider),'Invalid storage provider.')
  if (storage.provider==='local') check(typeof storage.file==='string' && storage.file.trim(),'Missing storage.file.')
  const photoUrl=options.photoUrl ?? (id=>id)
  check(typeof photoUrl==='function','Expected photoUrl callback.')
  const store=await openStorage(storage,{...env,DB_FILE:undefined})
  const {db}=store
  const shared=records(store,{
    table:'postings',link:'posting',showDemos:false,photoUrl,
    hasType:type=>types.has(type),canMessage:type=>types.has(type),
    title(type,values) {
      const def=types.get(type)
      if (!def) return type
      const fields=def.project(values)
      return String(fields.title ?? Object.values(fields)[0] ?? type)
    }
  })
  try {
    await db.transaction(async tx=>{
      await tx.run('CREATE TABLE IF NOT EXISTS content_site(id INTEGER PRIMARY KEY,site TEXT NOT NULL)')
      if (!await tx.one('SELECT 1 FROM content_site WHERE id=1')) {
        const exists=db.dialect==='sqlite'?
          await tx.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('users','postings','profiles','members','threads','messages','retired_media')"):
          await tx.one("SELECT 1 FROM information_schema.tables WHERE table_schema=current_schema() AND table_name IN ('users','postings','profiles','members','threads','messages','retired_media')")
        check(!exists,'Use a dedicated empty database or schema for this site.')
      }
      await tx.run('INSERT INTO content_site VALUES(1,?) ON CONFLICT DO NOTHING',site)
      check((await tx.one('SELECT site FROM content_site WHERE id=1')).site===site,'Content store belongs to another site.')
      await createTables(tx,db.dialect,'postings','posting')
      await tx.run('CREATE INDEX IF NOT EXISTS postings_by_type ON postings(kind,sold,id)')
    })
    await shared.clean()
  } catch(e) {
    await db.close()
    throw e
  }
  function subject(value) {
    check(typeof value==='string' && value===value.trim() && value.length>0 && value.length<=512,'Invalid account subject.')
    return value
  }
  async function user(key) {
    const row=await db.one('SELECT id,name FROM users JOIN members ON users.id=members.uid WHERE subject=? AND blocked=0',subject(key))
    check(row,'Unknown account.')
    return row
  }
  const uid=async key=>(await user(key)).id
  const details=({name,fields={}})=>({name:field(name,60),profile:profile.validate(fields)})
  async function createProfile(key,input) {
    const values=details(input)
    return db.transaction(async tx=>{
      const id=await shared.createProfile(tx,values)
      check((await tx.run('INSERT INTO members(subject,uid) VALUES(?,?) ON CONFLICT DO NOTHING',subject(key),id)).changes,'Account already exists.')
      return {id}
    })
  }
  async function getProfile(key) {
    const account=await user(key)
    return {...account,fields:profile.project(await shared.profile(account.id))}
  }
  async function erase(key) {
    const id=await uid(key)
    await db.transaction(tx=>shared.erase(tx,id))
    await shared.clean()
  }
  async function publish(key,type,input) {
    const def=definition(type)
    if (input.id!==undefined) check(Number.isSafeInteger(input.id) && input.id>0,'Invalid posting ID.')
    return shared.publish(await uid(key),type,input,def.validate(input.fields),def.preserve)
  }
  async function retire(key,type,id,remove=false) {
    definition(type)
    check(typeof remove==='boolean','Expected boolean removal flag.')
    return shared.retire(await uid(key),type,id,remove)
  }
  async function bindIdentity(instance) {
    check(typeof instance==='string' && /^[0-9a-f]{64}$/.test(instance),'Invalid identity instance.')
    await db.transaction(async tx=>{
      await tx.run('CREATE TABLE IF NOT EXISTS identity_state(id INTEGER PRIMARY KEY,instance TEXT NOT NULL,ack INTEGER NOT NULL)')
      await tx.run('CREATE TABLE IF NOT EXISTS identity_members(subject TEXT PRIMARY KEY,operator INTEGER NOT NULL)')
      const state=await tx.one('SELECT instance FROM identity_state WHERE id=1')
      if (state) check(state.instance===instance,'Restore the matching IdentityHub volume.')
      else {
        check(!await tx.one('SELECT 1 FROM users LIMIT 1'),'Connect IdentityHub only to an empty content store.')
        await tx.run('INSERT INTO identity_state VALUES(1,?,0)',instance)
      }
    })
  }
  async function applyIdentity(instance,event) {
    await db.transaction(async tx=>{
      const state=await tx.one('SELECT instance,ack FROM identity_state WHERE id=1')
      check(state?.instance===instance,'Identity instance mismatch.')
      check(Number.isSafeInteger(event.seq) && event.seq>0,'Invalid identity sequence.')
      if (event.seq<=state.ack) return
      const key=subject(`identityhub:${event.uid}`)
      check(typeof event.uid==='string' && event.uid.length>0,'Invalid identity subject.')
      const member=await tx.one('SELECT uid FROM members WHERE subject=?',key)
      if (event.kind==='approved' || event.kind==='operator') {
        check(!member,'Duplicate identity approval.')
        const operator=event.kind==='operator'
        const name=field(operator?'Administrator':event.payload.name,60)
        const values=operator?{}:profile.validate(event.payload.profile?.fields ?? {})
        const id=await shared.createProfile(tx,{name,profile:values})
        await tx.run('INSERT INTO members(subject,uid) VALUES(?,?)',key,id)
        await tx.run('INSERT INTO identity_members VALUES(?,?)',key,Number(operator))
      } else if (event.kind==='block' || event.kind==='release') {
        check(member,'Unknown identity member.')
        await tx.run('UPDATE members SET blocked=? WHERE uid=?',Number(event.kind==='block'),member.uid)
      } else if (event.kind==='erase' || event.kind==='terminate') {
        if (member) await shared.erase(tx,member.uid)
        await tx.run('DELETE FROM identity_members WHERE subject=?',key)
      } else check(false,'Unsupported identity event.')
      await tx.run('UPDATE identity_state SET ack=? WHERE id=1',event.seq)
    })
    await shared.clean()
  }
  return {
    bindIdentity,applyIdentity,
    identityCursor:async()=>Number((await db.one('SELECT ack FROM identity_state WHERE id=1')).ack),
    identityReady:async()=>!!await db.one('SELECT 1 FROM identity_members WHERE operator=1'),
    identityProfile:async(key,operator)=>{
      const identity=await db.one('SELECT operator FROM identity_members WHERE subject=?',subject(key))
      check(identity && !!identity.operator===!!operator,'Unknown identity account.')
      return getProfile(key)
    },
    members:async()=>db.all('SELECT members.subject AS subject,users.name AS name FROM members JOIN users ON users.id=members.uid JOIN identity_members ON identity_members.subject=members.subject WHERE members.blocked=0 AND identity_members.operator=0 ORDER BY users.name'),
    createProfile,getProfile,erase,
    updateProfile:async(key,input)=>shared.updateProfile(await uid(key),details(input),profile.preserve),
    schema:()=>structuredClone({profile:profile.active,postings:Object.fromEntries([...types].map(([k,v])=>[k,v.active]))}),
    publish,retire,postings:async type=>shared.postings(type,definition(type).active),
    photo:async(id,key)=>shared.photo(id,key==null?null:await uid(key)),
    messages:{
      inbox:async key=>shared.messages.inbox(await uid(key)),
      send:async(key,input)=>shared.messages.send(await uid(key),input),
      conversation:async(key,id,read=false)=>shared.messages.conversation(await uid(key),id,read)
    },
    close:()=>db.close()
  }
}
