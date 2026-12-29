import { check } from './fields.js'
import { images } from './images.js'
import { messaging } from './messages.js'
import { discussion } from './discussion.js'

export async function createTables(tx,dialect,table,link) {
  const serial=dialect==='sqlite'?'INTEGER PRIMARY KEY AUTOINCREMENT':'SERIAL PRIMARY KEY'
  const bytes=dialect==='sqlite'?'BLOB':'BYTEA'
  for (const definition of [
    `users(id ${serial}, name TEXT, email TEXT UNIQUE)`,
    `${table}(id ${serial}, owner INTEGER NOT NULL REFERENCES users(id), details TEXT, image ${bytes},
      sold INTEGER DEFAULT 0, kind TEXT NOT NULL DEFAULT '${link}', media TEXT)`,
    'profiles(uid INTEGER PRIMARY KEY, value TEXT)',
    'members(subject TEXT PRIMARY KEY,uid INTEGER UNIQUE,blocked INTEGER DEFAULT 0)',
    `threads(id ${serial}, ${link} INTEGER NOT NULL REFERENCES ${table}(id) ON DELETE CASCADE,
      buyer INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, UNIQUE(${link},buyer))`,
    `messages(id ${serial}, thread INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      sender INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL, sent TEXT NOT NULL, seen INTEGER DEFAULT 0)`,
    `discussion(id ${serial}, ${link} INTEGER NOT NULL REFERENCES ${table}(id) ON DELETE CASCADE,
      author INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, parent INTEGER REFERENCES discussion(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, rating INTEGER, body TEXT NOT NULL, posted TEXT NOT NULL)`,
    'retired_media(key TEXT PRIMARY KEY)'
  ]) await tx.run(`CREATE TABLE IF NOT EXISTS ${definition}`)
  await tx.run('CREATE INDEX IF NOT EXISTS messages_by_thread ON messages(thread,id)')
  await tx.run(`CREATE INDEX IF NOT EXISTS discussion_by_posting ON discussion(${link},id)`)
}

export function records({db,objects},options) {
  const {table,showDemos,photoUrl,afterInsert,beforeRetire,beforeErase}=options
  const media=images(db,objects,table)
  const messages=messaging(db,options)
  const talk=discussion(db,options)
  const lock=db.dialect==='postgres'?' FOR UPDATE':''
  async function createProfile(tx,{name,email=null,profile={}}) {
    const sql=db.dialect==='sqlite' && options.reserveNegativeIds?
      'INSERT INTO users(id,name,email) SELECT max(0,coalesce(max(id),0))+1,?,? FROM users RETURNING id':
      'INSERT INTO users(name,email) VALUES(?,?) RETURNING id'
    const {id}=await tx.one(sql,name,email)
    await tx.run('INSERT INTO profiles VALUES(?,?)',id,JSON.stringify(profile))
    return id
  }
  async function profile(id,tx=db) {
    return JSON.parse((await tx.one('SELECT value FROM profiles WHERE uid=?',id))?.value || '{}')
  }
  async function updateProfile(id,{name,profile:values},preserve) {
    await db.transaction(async tx=>{
      check((await tx.run('UPDATE users SET name=? WHERE id=?',name,id)).changes,'Unknown profile.')
      preserve(values,await profile(id,tx))
      await tx.run('INSERT INTO profiles VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET value=excluded.value',id,JSON.stringify(values))
    })
  }
  async function erase(tx,id) {
    for (const {media:key} of await tx.all(`SELECT media FROM ${table} WHERE owner=?`+lock,id)) await media.retire(tx,key)
    await beforeErase?.(tx,id)
    for (const name of ['profiles','members']) await tx.run(`DELETE FROM ${name} WHERE uid=?`,id)
    await tx.run(`DELETE FROM ${table} WHERE owner=?`,id)
    await tx.run('DELETE FROM users WHERE id=?',id)
  }
  const shape=(row,type,enabled,ratings)=>{
    const values=JSON.parse(row.details)
    const rating=ratings?.get(row.id)
    return {id:row.id,owner:row.owner,ownerName:row.name,type,closed:!!row.sold,
      fields:Object.fromEntries(enabled.filter(f=>Object.hasOwn(values,f.key)).map(f=>[f.key,values[f.key]])),
      photo:row.pictured?photoUrl(row.id):null,
      reviews:rating?.reviews ?? 0,rating:rating?.average ?? null}
  }
  const columns=`p.id,p.owner,p.details,p.sold,u.name,(p.media IS NOT NULL OR p.image IS NOT NULL) AS pictured
      FROM ${table} p JOIN users u ON u.id=p.owner`
  async function postings(type,fields) {
    const enabled=fields.filter(f=>f.enabled)
    const rows=await db.all(`SELECT ${columns} WHERE p.kind=? AND p.sold=0 AND ${visible} ORDER BY p.id DESC`,type,+showDemos)
    const ratings=await talk.summaries(type)
    return rows.map(row=>shape(row,type,enabled,ratings))
  }
  async function posting(id,type,fields,uid) {
    const enabled=fields.filter(f=>f.enabled)
    const row=await db.one(`SELECT ${columns} WHERE p.id=? AND p.kind=? AND ${visible} AND (p.sold=0 OR p.owner=?)`,
      id,type,+showDemos,uid ?? null)
    check(row,'Listing unavailable.')
    return shape(row,type,enabled,await talk.summaries(type))
  }
  async function mine(uid,type,fields) {
    const enabled=fields.filter(f=>f.enabled)
    const rows=await db.all(`SELECT ${columns} WHERE p.owner=? AND p.kind=? ORDER BY p.id DESC`,uid,type)
    const ratings=await talk.summaries(type)
    return rows.map(row=>shape(row,type,enabled,ratings))
  }
  async function setBlocked(id,value) {
    await db.run('UPDATE members SET blocked=? WHERE uid=?',+value,id)
  }
  async function publish(owner,type,{id,photo},values,preserve) {
    const available=`SELECT details,media FROM ${table} WHERE id=? AND owner=? AND kind=? AND sold=0`
    if (id) check(await db.one(available,id,owner,type),'Listing unavailable.')
    return media.save(photo,async(tx,image,key)=>{
      if (id) {
        const old=await tx.one(available+lock,id,owner,type)
        check(old,'Listing unavailable.')
        preserve(values,JSON.parse(old.details))
        if (photo) await media.retire(tx,old.media)
        await tx.run(`UPDATE ${table} SET details=?,image=coalesce(?,image),media=coalesce(?,media) WHERE id=?`,JSON.stringify(values),image,key,id)
        return {id}
      }
      const row=await tx.one(`INSERT INTO ${table}(owner,kind,details,image,media) VALUES(?,?,?,?,?) RETURNING id`,owner,type,JSON.stringify(values),image,key)
      await afterInsert?.(tx,owner,type,values,row.id)
      return row
    })
  }
  async function retire(owner,type,id,remove) {
    await db.transaction(async tx=>{
      const row=await tx.one(`SELECT media FROM ${table} WHERE id=? AND owner=? AND kind=?`+lock,id,owner,type)
      check(row,'Listing unavailable.')
      if (remove) await media.retire(tx,row.media)
      await beforeRetire?.(tx,id)
      await tx.run(remove?`DELETE FROM ${table} WHERE id=?`:`UPDATE ${table} SET sold=1 WHERE id=?`,id)
    })
    if (remove) await media.clean()
  }
  async function photo(id,uid) {
    const row=await db.one(`SELECT image,media,kind FROM ${table} WHERE id=? AND ${visible} AND (sold=0 OR owner=?)`,id,+showDemos,uid ?? null)
    if (row && options.hasType(row.kind) && (row.image || row.media)) return media.read(row)
  }
  return {messages,discussion:talk,createProfile,profile,updateProfile,erase,postings,posting,mine,setBlocked,publish,retire,photo,clean:media.clean}
}

export const visible='(owner>0 OR ?=1) AND owner NOT IN (SELECT uid FROM members WHERE blocked=1)'
