import { check, field } from './fields.js'

const kinds=['question','review']
const blocked='SELECT uid FROM members WHERE blocked=1'

export function discussion(db,{table,link,canDiscuss}) {
  const lock=db.dialect==='postgres'?' FOR UPDATE':''

  async function open(tx,posting,viewer) {
    const row=await tx.one(`SELECT id,owner,kind,sold FROM ${table} WHERE id=? AND owner NOT IN (${blocked})`,posting)
    check(row && canDiscuss(row.kind) && (!row.sold || row.owner===viewer),'Listing unavailable.')
    return row
  }

  async function list(posting,viewer=null) {
    check(Number.isSafeInteger(posting),'Invalid listing.')
    const post=await open(db,posting,viewer)
    const rows=await db.all(`SELECT d.id,d.parent,d.author,d.kind,d.rating,d.body,d.posted,u.name
      FROM discussion d JOIN users u ON u.id=d.author
      WHERE d.${link}=? AND d.author NOT IN (${blocked}) ORDER BY d.id`,posting)
    const shape=row=>({id:row.id,kind:row.kind,rating:row.rating,body:row.body,posted:row.posted,
      author:{name:row.name,owner:row.author===post.owner},mine:row.author===viewer})
    const entries=new Map()
    for (const row of rows) if (row.parent==null) entries.set(row.id,{...shape(row),replies:[]})
    for (const row of rows) entries.get(row.parent)?.replies.push(shape(row))
    return {closed:!!post.sold,entries:[...entries.values()].reverse()}
  }

  async function post(uid,{[link]:posting,kind,text,rating}) {
    check(kinds.includes(kind),'Choose question or review.')
    const body=field(text,2000)
    check(Number.isSafeInteger(posting),'Invalid listing.')
    if (kind==='review') check(Number.isInteger(rating) && rating>=1 && rating<=5,'Choose a rating from 1 to 5.')
    else check(rating==null,'Questions cannot carry a rating.')
    return db.transaction(async tx=>{
      const row=await open(tx,posting,null)
      check(!row.sold && row.owner!==uid,'You cannot post on your own listing.')
      if (kind==='review') {
        check(!await tx.one(`SELECT 1 FROM discussion WHERE ${link}=? AND author=? AND kind='review'`,posting,uid),
          'You have already reviewed this listing.')
      }
      return tx.one(`INSERT INTO discussion(${link},author,kind,rating,body,posted) VALUES(?,?,?,?,?,?) RETURNING id`,
        posting,uid,kind,kind==='review'?rating:null,body,new Date().toISOString())
    })
  }

  async function reply(uid,{entry,text}) {
    const body=field(text,2000)
    check(Number.isSafeInteger(entry),'Invalid entry.')
    return db.transaction(async tx=>{
      const parent=await tx.one(`SELECT id,${link},author FROM discussion WHERE id=? AND parent IS NULL`+lock,entry)
      check(parent,'Entry unavailable.')
      const row=await open(tx,parent[link],null)
      check(!row.sold && (uid===row.owner || uid===parent.author),'Only the business or the original author can reply.')
      return tx.one(`INSERT INTO discussion(${link},author,parent,kind,body,posted) VALUES(?,?,?,'reply',?,?) RETURNING id`,
        parent[link],uid,entry,body,new Date().toISOString())
    })
  }

  async function remove(uid,id,{moderate=false}={}) {
    check(Number.isSafeInteger(id),'Invalid entry.')
    const row=await db.one('SELECT author FROM discussion WHERE id=?',id)
    check(row && (moderate || row.author===uid),'Entry unavailable.')
    await db.run('DELETE FROM discussion WHERE id=?',id)
  }

  async function summaries(type) {
    const rows=await db.all(`SELECT d.${link} AS posting,count(*) AS reviews,avg(d.rating) AS average
      FROM discussion d JOIN ${table} p ON p.id=d.${link}
      WHERE d.kind='review' AND p.kind=? AND d.author NOT IN (${blocked}) GROUP BY d.${link}`,type)
    return new Map(rows.map(r=>[r.posting,{reviews:Number(r.reviews),average:Math.round(Number(r.average)*10)/10}]))
  }

  return {list,post,reply,remove,summaries}
}
