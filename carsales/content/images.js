import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { check } from './fields.js'

async function jpeg(photo) {
  check(typeof photo==='string' && /^data:image\/(jpeg|png|webp);base64,/.test(photo),'Alege o fotografie JPEG, PNG sau WebP.')
  try {
    const bytes=Buffer.from(photo.split(',')[1],'base64')
    if (bytes.length>8*1024*1024) throw Error()
    const source=sharp(bytes,{limitInputPixels:50000000})
    if (!['jpeg','png','webp'].includes((await source.metadata()).format)) throw Error()
    return await source.rotate().resize(1600,1200,{fit:'inside',withoutEnlargement:true}).jpeg().toBuffer()
  } catch {
    check(false,'Alege o imagine JPEG, PNG sau WebP validă, de cel mult 8 MB și 50 de megapixeli.')
  }
}

export function images(db,objects,table) {
  async function retire(tx,key) {
    if (key) await tx.run('INSERT INTO retired_media VALUES(?) ON CONFLICT DO NOTHING',key)
  }
  async function clean() {
    if (!objects) return
    for (const {key} of await db.all('SELECT key FROM retired_media LIMIT 100')) {
      try {
        if (await db.one(`SELECT 1 FROM ${table} WHERE media=?`,key)) continue
        await objects.remove(key)
        await db.run('DELETE FROM retired_media WHERE key=?',key)
      } catch {console.warn('Content image removal pending')}
    }
  }
  async function save(photo,write) {
    const bytes=photo?await jpeg(photo):null
    if (!objects || !bytes) return db.transaction(tx=>write(tx,bytes,null))
    const key=`postings/${randomUUID()}.jpg`
    try {
      await objects.put(key,bytes)
      return await db.transaction(tx=>write(tx,null,key))
    } catch(e) {
      await retire(db,key)
      throw e
    } finally {await clean()}
  }
  return {save,retire,clean,read:row=>row.media?objects.get(row.media):Buffer.from(row.image)}
}
