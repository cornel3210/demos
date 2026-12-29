import { fork } from 'node:child_process'
import { check } from './inventory.js'

const unavailable = ()=>Object.assign(new Error('Serviciul de autentificare nu este disponibil.'),{status:503})
function connect(origin) {
  const child = fork(new URL('./identityhub/worker.js',import.meta.url),[],{
    env:{...process.env,PUBLIC_ORIGIN:origin},stdio:['ignore','ignore','inherit','ipc']
  })
  const waiting = new Map()
  let serial=0
  child.on('exit',()=>{
    for (const complete of waiting.values()) complete({status:503})
  })
  child.on('message',msg=>waiting.get(msg.id)?.(msg))
  return input=>new Promise((resolve,reject)=>{
    if (!child.connected) return reject(unavailable())
    const id=++serial
    const timeout=setTimeout(()=>waiting.get(id)?.({status:503}),95000)
    waiting.set(id,({status,result,operator})=>{
      clearTimeout(timeout)
      waiting.delete(id)
      if (status) reject(Object.assign(unavailable(),{status,operator,identity:true}))
      else resolve(result)
    })
    child.send({id,input},err=>{if (err) waiting.get(id)?.({status:503})})
  })
}

export async function identity(content,origin) {
  const {db}=content
  const call=connect(origin)
  const info=await call({op:'info'})
  const {instance}=info
  await db.run('INSERT INTO hub_state VALUES(1,?,0) ON CONFLICT DO NOTHING',instance)
  const pin=await db.one('SELECT instance,ack FROM hub_state WHERE id=1')
  if (pin.instance!==instance) throw Error('Motorlane: IdentityHub instance mismatch')
  let ack=pin.ack
  async function apply(tx,{kind,uid:subject,payload}) {
    if (kind==='approved' || kind==='operator') {
      const operator=kind==='operator'
      const id=await content.createProfile(tx,operator?{name:'Administrator',email:null}:payload)
      await tx.run('INSERT INTO members(subject,uid) VALUES(?,?)',subject,id)
      if (operator) await tx.run('INSERT INTO admins VALUES(?)',id)
      return
    }
    const member=await tx.one('SELECT uid FROM members WHERE subject=?',subject)
    if (!member) throw Error('Unknown IdentityHub member')
    const id=member.uid
    if (kind==='block' || kind==='release') {
      await tx.run('UPDATE members SET blocked=? WHERE uid=?',+(kind==='block'),id)
      return
    }
    if (!['erase','terminate'].includes(kind)) throw Error('Unknown IdentityHub event')
    await content.erase(tx,id)
  }
  async function drain() {
    while (true) {
      const {event}=await call({op:'sync',instance,ack})
      if (!event) break
      await db.transaction(async tx=>{
        await apply(tx,event)
        await tx.run('UPDATE hub_state SET ack=? WHERE id=1',event.seq)
      })
      ack=event.seq
      if (['erase','terminate'].includes(event.kind)) await content.clean()
    }
  }
  let tail=Promise.resolve()
  function sync() {
    tail=tail.then(drain,drain)
    return tail
  }
  await sync()
  if (!info.setup && !await db.one('SELECT 1 FROM admins JOIN members ON admins.uid=members.uid')) {
    throw Error('IdentityHub already enrolled: restore the matching content database or use a new identity directory.')
  }
  async function dispatch(req,res,op,action,body={}) {
    const response=await call({instance,op,action,body,cookie:req.headers.cookie,
      ip:req.socket.remoteAddress,agent:req.get('user-agent') || ''})
    if (response.changed) await sync()
    if (response.setCookie) res.setHeader('Set-Cookie',response.setCookie)
    return response
  }
  const actions=new Set(['email','options','finish','register','factor','logout','devices','revoke','mfa','recovery'])
  async function account(req,res) {
    const action=req.params.action
    if (action==='info') {
      const {setup,mailEnabled,site}=await call({op:'info'})
      return res.json({setup,signup:!setup && mailEnabled,site})
    }
    check(actions.has(action) && !req.get('X-Motorlane-Demo'),'Acțiune indisponibilă.')
    let body=req.body
    if (action==='register') body=content.registration(body)
    const {data}=await dispatch(req,res,'account',action,body)
    res.json(data)
  }
  async function authenticate(req,res,next) {
    const demo=req.get('X-Motorlane-Demo')
    const action=demo && req.path==='/me'?'viewAs':req.method==='GET'?'state':
      req.path.startsWith('/admin/') || req.path==='/sectors'?'addField':
      (req.path==='/cars' || req.path.startsWith('/postings/')) && !req.body.id?'publish':'update'
    const {session}=await dispatch(req,res,'check',action)
    if (session) {
      req.user=await db.one(`SELECT id,name,email FROM users JOIN members ON users.id=members.uid
        WHERE subject=? AND blocked=0`,session.uid)
      if (!req.user || await content.isAdmin(req.user.id)!==session.operator) throw unavailable()
    }
    next()
  }
  return {account,authenticate}
}
