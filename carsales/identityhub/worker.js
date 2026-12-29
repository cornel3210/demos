import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHub } from './hub.js'
import { token } from './security.js'

// Only the parent web process has this IPC channel. No public identity listener.
const dir = process.env.MOTORLANE_IDENTITY_DIR || (process.platform==='win32'
  ? join(process.env.LOCALAPPDATA,'Motorlane','identityhub')
  : join('data','identityhub'))
mkdirSync(dir,{recursive:true,mode:0o700})
const file = join(dir,'accounts.sqlite')
const setup = join(dir,'operator-setup')
function secret(path) {
  if (!existsSync(path)) writeFileSync(path,token(),{flag:'wx',mode:0o600})
  const value = readFileSync(path,'utf8').trim()
  if (!/^[0-9a-f]{64}$/.test(value)) throw Error('Invalid IdentityHub key file')
  return value
}
const key = join(dir,'identity.key')
if (existsSync(file) && !existsSync(key)) throw Error('Restore the original Motorlane identity key.')
const settings = {
  siteId:'motorlane',brand:'Motorlane',origin:process.env.PUBLIC_ORIGIN,
  secret:secret(key),setupCode:()=>secret(setup),onSetup:()=>rmSync(setup,{force:true}),
  hourly:{publish:12},repeated:[]
}
const hub = createHub(file,settings)
if (hub.local.ready()) settings.onSetup()
process.on('disconnect',()=>process.exit(0))
process.on('message',async ({id,input})=>{
  try {
    const result = await hub.dispatch({...input,origin:settings.origin,siteId:settings.siteId})
    if (process.connected) process.send({id,result})
  } catch(e) {
    if (process.connected) process.send({id,status:e.status || 500,operator:e.operator})
  }
})
