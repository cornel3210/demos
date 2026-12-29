import http from 'node:http'
import {mkdirSync,readFileSync,existsSync,writeFileSync,createReadStream} from 'node:fs'
import {extname} from 'node:path'
import QRCode from 'qrcode'
import {createHmac} from 'node:crypto'
import {security,token,requireThat} from './security.js'
import {store,field} from './store.js'
import {testing} from './testing.js'
import {connectIdentity} from './integration.js'

process.umask(0o077)
const demo=process.argv.includes('--demo')
const env=process.env,port=Number(env.PORT||3000)
const origin=env.PUBLIC_ORIGIN||`http://localhost:${port}`
if(demo&&new URL(origin).hostname!=='localhost')throw Error('Demo requires localhost')
const dir=env.DATA_DIR||'data'
mkdirSync(dir,{recursive:true})
const base=`${dir}/${demo?'demo':'app'}`
function localKey(file){
  if(!existsSync(file))writeFileSync(file,token(),{flag:'wx'})
  return readFileSync(file,'utf8').trim()
}
const config={origin,demo,externalIdentity:!demo,secret:localKey(base+'.key'),limit:Number(env.REQUEST_LIMIT||2),period:env.REQUEST_PERIOD||'week'}
if(!['week','month'].includes(config.period)||!Number.isSafeInteger(config.limit)||config.limit<1||new URL(origin).origin!==origin)
  throw Error('Invalid REQUEST_PERIOD, REQUEST_LIMIT or PUBLIC_ORIGIN')
const live=store(base+'.sqlite',{...config,env})
const {user,event,get,run,transaction,state,action}=live
const tests=testing(base+'-testing.sqlite',config,live)
const identity=demo?security(live.db,config):await connectIdentity(live,tests,origin)
const {site}=identity
if(!demo)setInterval(()=>identity.forwardAlerts().catch(()=>console.error('Identity alert delivery deferred')),15000).unref()
if(!demo){
  // Older Stripe profiles stored their verification selfie at position zero.
  transaction(()=>{
    for(const row of live.all("SELECT id,photos FROM users WHERE verification LIKE 'vs_%' AND verification NOT LIKE 'migrated:%'")){
      const photos=JSON.parse(row.photos)
      run('DELETE FROM photos WHERE uid=? AND id=?',row.id,photos.shift()?.slice(10)||'')
      run("UPDATE users SET photos=?,verification='migrated:'||id WHERE id=?",JSON.stringify(photos),row.id)
    }
  })
}
const qrCode=(e,minute)=>createHmac('sha256',config.secret).update(`check:${e.id}:${e.guest}:${minute}`).digest('hex')
const preview=!demo?store(':memory:',{...config,demo:true}).state(null).events:null
const assets={
  '/placeholder.svg':'public/placeholder.svg',
  '/':'public/index.html','/style.css':'public/style.css','/app.js':'public/app.js','/local.js':'public/local.js',
  '/icons.js':'node_modules/lucide/dist/umd/lucide.min.js',
  '/passkeys.js':'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js',
  '/ocr.js':'node_modules/tesseract.js/dist/tesseract.min.js',
  '/worker.js':'node_modules/tesseract.js/dist/worker.min.js',
  '/core.js':'node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js',
  '/eng.traineddata.gz':'node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
  '/sans.woff2':'node_modules/@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2',
  '/serif.woff2':'node_modules/@fontsource-variable/fraunces/files/fraunces-latin-wght-normal.woff2'
}
const mime={'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.woff2':'font/woff2','.webp':'image/webp','.gz':'application/octet-stream'}
async function body(req,max){
  requireThat(req.headers['content-type']==='application/json','JSON required.',415)
  const chunks=[]
  let n=0
  for await(const chunk of req){
    n+=chunk.length
    requireThat(n<=max,'Upload too large.',413)
    chunks.push(chunk)
  }
  try{const b=JSON.parse(Buffer.concat(chunks));if(b&&typeof b==='object'&&!Array.isArray(b))return b}catch{}
  requireThat(false)
}
async function api(req,res,a){
  const testId=req.headers['x-plusone-test']
  if(testId!==undefined)requireThat(/^[a-f0-9]{64}$/.test(testId),'Invalid testing session.',410)
  const read=req.method==='GET'&&a==='state'
  requireThat(read||req.method==='POST'&&req.headers.origin===origin,'Origin not allowed.',403)
  const b=read?{}:await body(req,a==='register'?16000000:32000)
  requireThat(a!=='social'||b.action!=='callback','Use the provider callback.',403)
  const remote=!demo&&await identity.request(req,res,a,b,testId)
  if(remote.handled)return remote.data
  const ctx=demo?identity.context(req,res):{s:remote.session,guard:()=>{}}
  const {s,guard,rotate}=ctx
  if(testId||a==='startTest')return tests.dispatch(s,testId,a,b,guard)
  if(demo&&!s&&a==='state')rotate('you')
  const u=user(s?.uid||(demo?'you':''))
  if(read){
    const data=state(u)
    if(!demo&&!u&&!data.events.length&&remote.info.setup){data.events=preview;data.preview=true}
    if(!demo&&data.me)data.me.notifications=[...remote.data.notifications,...data.me.notifications].sort((x,y)=>y.at-x.at).slice(0,5)
    return {...data,...(demo?{ready:false,setup:false,mailEnabled:false,provider:'off'}:remote.info)}
  }
  if(demo&&a==='switch'){
    const p=user(field(b.uid))
    requireThat(p&&!p.blocked,'Account unavailable.')
    rotate(b.uid)
    return {}
  }
  if(demo&&['options','finish','email','logout'].includes(a))return ctx.auth(a,b)
  requireThat(u,'Sign in to continue.',401)
  requireThat((!u.blocked&&u.ban<=Date.now())||['erase','export'].includes(a),'Account restricted.',403)
  guard(a,b)
  if(demo&&(a==='devices'||a==='revoke'))return identity.local.sessions(u,s,a==='devices'?{}:b)
  if(a==='testLog')return tests.history(u,b)
  if(a==='openEvent'){requireThat(event(field(b.id)),'Listing unavailable.',404);return {}}
  if(a==='qr'||a==='scan'){
    const e=event(field(b.id)),now=Date.now()
    requireThat(e?.state==='confirmed'&&!live.blocked(e.host,e.guest)&&Math.abs(e.start-now)<=2700000,'Check in within 45 minutes of the start.')
    const minute=Math.floor(now/60000)
    if(a==='qr'){
      requireThat(e.host===u.id,'Host only.',403)
      return {image:await QRCode.toDataURL(`${origin}/#check/${e.id}/${qrCode(e,minute)}`,{width:300})}
    }
    requireThat(e.guest===u.id&&[minute,minute-1].some(t=>qrCode(e,t)===b.code),'Invalid or expired check-in code.',403)
    return transaction(()=>action(u,'check',b,true))||{}
  }
  const result=transaction(()=>action(u,a,b))
  if(!demo&&a==='admin'){
    for(const key of ['alerts','log'])remote.data[key]=[...remote.data[key],...result[key]].sort((x,y)=>y.at-x.at).slice(0,100)
    return {...result,...remote.data}
  }
  if(!demo&&a==='export'){
    for(const row of live.all('SELECT id FROM photos WHERE uid=? AND photo IS NULL',u.id))
      result.photos.push((await live.portraits.read(row.id)).toString('base64'))
    return {...result,...remote.data}
  }
  if(a==='terminate'||a==='erase')tests.remove(a==='erase'?u.id:b.uid)
  if(a==='erase')rotate()
  return result||{}
}
const server=http.createServer(async(req,res)=>{
  const path=req.url.split('?')[0]
  const cloud=site?' https://challenges.cloudflare.com':''
  res.setHeader('Content-Security-Policy',`default-src 'self'; script-src 'self'${cloud}${path==='/worker.js'?" 'wasm-unsafe-eval'":''}; frame-src 'self'${cloud}; img-src 'self' data: blob:; worker-src 'self'; frame-ancestors 'none'; form-action 'self'; object-src 'none'; base-uri 'none'`)
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('Permissions-Policy','geolocation=(self), camera=(), microphone=()')
  res.setHeader('Cache-Control','no-store')
  if(origin.startsWith('https:'))res.setHeader('Strict-Transport-Security','max-age=31536000')
  try{
    if(path==='/health')return res.end('ok')
    requireThat(req.headers.host===new URL(origin).host,'Use the configured site address.',403)
    const callback=path.match(/^\/auth\/(google|facebook|apple|microsoft)\/callback$/)
    if(!demo&&callback&&req.method==='GET'){
      const query=new URL(req.url,origin).searchParams
      let status='failed'
      if(!query.has('error')&&query.getAll('code').length===1&&query.getAll('state').length===1){
        try{
          const {data}=await identity.request(req,res,'social',{
            action:'callback',provider:callback[1],state:query.get('state'),code:query.get('code')
          })
          status=data.linked?'linked':'continue'
        }catch{}
      }
      res.writeHead(303,{Location:'/#social-'+status})
      return res.end()
    }
    if(/^\/api\/[a-zA-Z]+$/.test(path)){
      res.setHeader('Content-Type','application/json')
      return res.end(JSON.stringify(await api(req,res,path.slice(5))))
    }
    requireThat(req.method==='GET','Not found.',404)
    if(/^\/portrait\/[a-f0-9]{64}$/.test(path)){
      const row=get('SELECT photo,uid FROM photos WHERE id=?',path.slice(10))
      requireThat(row,'Not found.',404)
      const s=demo?identity.context(req,res).s:(await identity.request(req,res,'state',{})).session
      requireThat(s?.uid&&!live.blocked(s.uid,row.uid),'Sign in to view photos.',403)
      res.setHeader('Content-Type','image/webp')
      return res.end(await live.portraits.read(path.slice(10),row.photo))
    }
    const file=/^\/images\/\d+\.webp$/.test(path)?'public'+path:Object.hasOwn(assets,path)?assets[path]:null
    requireThat(file&&existsSync(file),'Not found.',404)
    res.setHeader('Content-Type',path==='/placeholder.svg'?'image/svg+xml':mime[extname(file)])
    if(path!=='/')res.setHeader('Cache-Control','public, max-age=0, must-revalidate')
    createReadStream(file).on('error',()=>res.destroy()).pipe(res)
  }catch(err){
    res.statusCode=err.status||500
    if(!err.status)console.error('Request failed:',err.name,err.code||'')
    res.setHeader('Content-Type','application/json')
    res.end(JSON.stringify({error:err.status?err.message:'Unable to complete this request. Try again shortly.',operator:!!err.operator}))
  }
})
server.requestTimeout=30000
server.listen(port,demo&&env.NODE_ENV!=='production'?'127.0.0.1':'0.0.0.0',()=>console.log(`PlusOne ${demo?'local demo':'self-hosted'}: ${origin}`))
