import test from 'node:test'
import assert from 'node:assert/strict'
import {TOTP} from 'otpauth'
import {createHub} from './hub.js'
import {token} from './security.js'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

const settings=()=>({siteId:'fixture',origin:'https://fixture.example',secret:token(),brand:'Fixture',env:{}})
const handle='case@example.invalid'
const uid='ad'.repeat(32)
const credential='b25l'
function fixture(policy='optional',delivery=true){
  const config=settings()
  config.env.MFA_POLICY=policy
  let emailCode
  const {dispatch,store,local}=createHub(':memory:',config,delivery?{
    sendMail:async message=>{emailCode=message.text.match(/\d{8}/)[0]}
  }:undefined)
  store.run("INSERT INTO users(id,email,verification) VALUES(?,?,'manual')",uid,handle)
  store.run('INSERT INTO passkeys VALUES(?,?,?,?)',uid,credential,Buffer.alloc(32),0)
  function browser(ip){
    const cookies=new Map()
    async function send(action,body={}){
      const r=await dispatch({siteId:config.siteId,origin:config.origin,ip,op:action==='state'?'check':'account',
        action,body,cookie:[...cookies.values()].join('; ')})
      if(r.setCookie)cookies.set(r.setCookie.split('=')[0],r.setCookie.split(';')[0])
      return action==='state'?r.session:r.data
    }
    // Only the WebAuthn boundary is stubbed. Challenges, settings, factors and session rotation are real.
    async function passkey(mode='login',params={}){
      if(mode==='login'||mode==='verify')await send('options',{mode,handle})
      local.finish=async()=>({mode,uid,credential,op:false,newKey:{id:'dHdv',publicKey:Buffer.alloc(32),counter:0}})
      return send('finish',params)
    }
    return {send,passkey,mfa:(action,body)=>send('mfa',{action,...body})}
  }
  return {store,browser,code:()=>emailCode,...browser('192.0.2.1')}
}

test('existing single-key installs retain credentials and counters after migration',t=>{
  const dir=mkdtempSync(join(tmpdir(),'key-migrate-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'fixture.sqlite')
  const old=new DatabaseSync(path)
  old.exec("CREATE TABLE passkeys(uid TEXT PRIMARY KEY,credential TEXT UNIQUE,key BLOB,counter INTEGER); INSERT INTO passkeys VALUES('someone','key',x'01',9)")
  old.close()
  const {store}=createHub(path,settings())
  store.run("INSERT INTO passkeys VALUES('someone','other',?,0)",Buffer.alloc(32))
  assert.equal(store.get("SELECT counter FROM passkeys WHERE credential='key'").counter,9)
  assert.equal(store.all('SELECT * FROM key_names').length,2)
  store.db.close()
})

test('a fresh verification gates passkey management; login offers all keys and the last cannot be removed',async()=>{
  const {passkey,mfa,send}=fixture()
  await passkey()
  await assert.rejects(mfa('add'),{status:428})
  await passkey('verify')
  const add=await mfa('add')
  assert.equal(add.options.excludeCredentials[0].id,credential)
  await passkey('add',{label:'Spare'})
  const keys=(await mfa('list')).keys
  assert.equal(keys[1].label,'Spare')
  const verify=await send('options',{mode:'verify'})
  assert.deepEqual(verify.options.allowCredentials.map(k=>k.id).sort(),[credential,'dHdv'].sort())
  await mfa('remove',{ref:keys[0].ref})
  await assert.rejects(mfa('remove',{ref:keys[1].ref}),/at least one/)
})

test('email MFA must be confirmed and cannot grant a session on incorrect, exhausted or replayed challenges',async()=>{
  const {passkey,mfa,send,code}=fixture()
  await passkey()
  await passkey('verify')
  await mfa('beginEmail')
  await assert.rejects(mfa('enableEmail',{code:'00000000'}),{status:403})
  assert.equal((await mfa('list')).email,false)
  await mfa('enableEmail',{code:code()})
  await send('logout')
  assert.ok((await passkey()).email)
  assert.equal(await send('state'),null)
  for(let i=0;i<5;i++)await assert.rejects(send('factor',{emailCode:'00000000'}),{status:403})
  await assert.rejects(send('factor',{emailCode:code()}),{status:403})
  assert.equal(await send('state'),null)
  await passkey()
  await send('factor',{emailCode:code()})
  assert.equal((await send('state')).uid,uid)
  await assert.rejects(send('factor',{emailCode:code()}),{status:403})
})

test('site policy requires email without enrolled TOTP and fails closed without delivery',async()=>{
  const off=fixture('required',false)
  await assert.rejects(off.passkey(),{status:503})
  assert.equal(await off.send('state'),null)
  const {send,passkey,code,mfa}=fixture('email')
  for(const mode of ['login','verify']){
    assert.ok((await passkey(mode)).email)
    await send('factor',{emailCode:code()})
  }
  await assert.rejects(mfa('disableEmail'),{status:403})
})

test('authenticator enrollment encrypts the secret and rejects a repeated time step',async()=>{
  const {passkey,mfa,send,store}=fixture()
  await passkey()
  await passkey('verify')
  const {qr,secret}=await mfa('beginTotp')
  assert.match(qr,/^data:image\/png;base64,/)
  const otp=new TOTP({secret})
  const timestamp=Date.now()
  const code=otp.generate({timestamp})
  await mfa('enableTotp',{code})
  assert.ok(!store.get('SELECT secret FROM factors').secret.includes(secret))
  await send('logout')
  assert.ok((await passkey()).totp)
  await assert.rejects(send('factor',{totp:code}),{status:403})
  assert.equal(await send('state'),null)
  await send('factor',{totp:otp.generate({timestamp:timestamp+30000})})
  assert.equal((await send('state')).uid,uid)
})

test('recovery requires mailbox proof, rotates keys and revokes prior sessions, trusted browsers and codes',async()=>{
  const {store,passkey,mfa,send,browser,code}=fixture()
  await passkey()
  await passkey('verify')
  const old=(await mfa('codes')).codes
  const {codes}=await mfa('codes')
  assert.equal(new Set(codes).size,10)
  assert.ok(!JSON.stringify(store.all('SELECT * FROM backups')).includes(codes[0].replaceAll('-','')))
  await mfa('trust',{label:'Home'})
  assert.ok((await mfa('list')).trusted[0].current)
  const other=browser('192.0.2.2')
  const recover=backup=>other.send('recovery',{action:'start',handle,backup})
  await assert.rejects(recover(old[0]),{status:403})
  assert.ok((await recover(codes[0])).emailRequired)
  await assert.rejects(other.send('recovery',{action:'confirm',code:'00000000'}),{status:403})
  assert.ok((await other.send('recovery',{action:'confirm',code:code()})).enroll)
  assert.ok((await other.passkey('recover')).recovered)
  assert.equal(await send('state'),null)
  assert.equal(await other.send('state'),null)
  assert.equal(store.get('SELECT credential FROM passkeys').credential,'dHdv')
  assert.equal(store.get('SELECT count(*) n FROM trusted').n,0)
  for(const value of codes.slice(0,2))await assert.rejects(recover(value),{status:403})
})
