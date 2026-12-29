import http from 'node:http'
import {existsSync,mkdirSync,readFileSync,writeFileSync,rmSync,chmodSync} from 'node:fs'
import {join} from 'node:path'
import {createHub} from './hub.js'
import {token,requireThat} from './security.js'

process.umask(0o077)
const env=process.env
const dir=env.IDENTITY_DIR||'/var/lib/identityhub'
const socket=env.IDENTITY_SOCKET||'/run/identityhub/api.sock'
mkdirSync(dir,{recursive:true})
function secret(name){
  const path=join(dir,name)
  if(!existsSync(path))writeFileSync(path,token(),{flag:'wx'})
  const value=readFileSync(path,'utf8').trim()
  if(!/^[0-9a-f]{64}$/.test(value))throw Error('Invalid identity key')
  return value
}
const path=join(dir,'accounts.sqlite')
if(existsSync(path)&&!existsSync(join(dir,'identity.key')))throw Error('Restore identity key before starting')
const setup=join(dir,'operator-setup')
const hourly=JSON.parse(env.ACTION_LIMITS||'{}')
const repeated=(env.REPEATED_TEXT_ACTIONS||'').split(',').filter(Boolean)
if(!hourly||Array.isArray(hourly)||typeof hourly!=='object'||
  Object.values(hourly).some(n=>!Number.isSafeInteger(n)||n<1)||
  [...Object.keys(hourly),...repeated].some(name=>!/^[A-Za-z]{1,64}$/.test(name)))throw Error('Invalid action policy')
const config={siteId:env.SITE_ID,brand:env.SITE_NAME,origin:env.PUBLIC_ORIGIN,secret:secret('identity.key'),
  hourly,repeated,
  setupCode:()=>secret('operator-setup'),onSetup:()=>rmSync(setup,{force:true})}
const hub=createHub(path,config)
if(hub.local.ready())config.onSetup()
const server=http.createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json')
  res.setHeader('Cache-Control','no-store')
  try{
    if(req.url==='/health')return res.end('true')
    requireThat(req.url==='/v1'&&req.method==='POST'&&req.headers['content-type']==='application/json','Invalid endpoint.',404)
    const chunks=[]
    let size=0
    for await(const chunk of req){
      size+=chunk.length
      requireThat(size<=16100000,'Upload too large.',413)
      chunks.push(chunk)
    }
    const input=JSON.parse(Buffer.concat(chunks))
    res.end(JSON.stringify(await hub.dispatch(input)))
  }catch(error){
    res.statusCode=error.status||500
    res.end(JSON.stringify({error:error.status?error.message:'Identity service error.',operator:error.operator}))
  }
})
server.requestTimeout=30000
if(existsSync(socket)){
  const {lstatSync}=await import('node:fs')
  if(!lstatSync(socket).isSocket())throw Error('Identity socket path is occupied')
  rmSync(socket)
}
server.listen(socket,()=>{chmodSync(socket,0o600); console.log(`IdentityHub ready for ${config.siteId}`)})
