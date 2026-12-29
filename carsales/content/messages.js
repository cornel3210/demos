import { check, field } from './fields.js'

export function messaging(db,{table,link,title,canMessage}) {
  const participants=`FROM threads t JOIN ${table} c ON c.id=t.${link}
    JOIN users buyer ON buyer.id=t.buyer JOIN users seller ON seller.id=c.owner
    WHERE (t.buyer=? OR c.owner=?) AND NOT EXISTS
    (SELECT 1 FROM members WHERE blocked=1 AND uid IN (t.buyer,c.owner))`
  async function inbox(uid) {
    const rows=await db.all(`SELECT t.id,t.${link},t.buyer,c.owner,c.kind,c.details,c.sold,buyer.name AS buyername,seller.name AS sellername,
      (SELECT max(id) FROM messages WHERE thread=t.id) AS latest,
      (SELECT count(*) FROM messages WHERE thread=t.id AND sender<>? AND seen=0) AS unread
      ${participants} ORDER BY latest DESC`,uid,uid,uid)
    return rows.map(row=>{
      return {id:row.id,[link]:row[link],title:title(row.kind,JSON.parse(row.details)),closed:!!row.sold,
        name:row.buyer===uid?row.sellername:row.buyername,unread:Number(row.unread)}
    })
  }
  async function conversation(uid,id,read=false) {
    return db.transaction(async tx=>{
      const thread=await tx.one(`SELECT t.id,c.sold ${participants} AND t.id=?`,uid,uid,id)
      check(thread,'Conversație indisponibilă.')
      const rows=await tx.all('SELECT id,body,sender,sent FROM messages WHERE thread=? ORDER BY id',id)
      if (read && rows.length) await tx.run('UPDATE messages SET seen=1 WHERE thread=? AND sender<>? AND id<=?',id,uid,rows.at(-1).id)
      return {closed:!!thread.sold,messages:rows.map(({sender,...message})=>({...message,mine:sender===uid}))}
    })
  }
  async function send(uid,{[link]:posting,thread,text}) {
    const body=field(text,2000)
    check((Number.isSafeInteger(posting) && thread==null) || (Number.isSafeInteger(thread) && posting==null),'Conversație nevalidă.')
    return db.transaction(async tx=>{
      const lock=db.dialect==='postgres'?' FOR UPDATE OF c':''
      if (posting!=null) {
        const post=await tx.one(`SELECT owner,kind FROM ${table} c WHERE id=? AND sold=0
          AND owner NOT IN (SELECT uid FROM members WHERE blocked=1)${lock}`,posting)
        check(post && canMessage(post.kind) && post.owner!==uid && (post.owner<0)===(uid<0),'Anunț indisponibil.')
        await tx.run(`INSERT INTO threads(${link},buyer) VALUES(?,?) ON CONFLICT DO NOTHING`,posting,uid)
        thread=(await tx.one(`SELECT id FROM threads WHERE ${link}=? AND buyer=?`,posting,uid)).id
      } else {
        check(await tx.one(`SELECT t.id ${participants} AND t.id=? AND c.sold=0${lock}`,uid,uid,thread),'Conversație indisponibilă.')
      }
      await tx.run('INSERT INTO messages(thread,sender,body,sent) VALUES(?,?,?,?)',thread,uid,body,new Date().toISOString())
      return {thread}
    })
  }
  return {inbox,conversation,send}
}
