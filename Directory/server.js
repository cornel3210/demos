import http from 'node:http'
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto'
import {mkdirSync,readFileSync,existsSync,createReadStream} from 'node:fs'
import {join,extname} from 'node:path'
import {openSite} from './content/site.js'
import {members as openMembers} from './members.js'
import {directory,registration,identityEvents} from './directory.js'
import {connectIdentity} from './integration.js'
import {seedDemo} from './demo.js'

const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status})}
const need=(condition,message,status)=>{if(!condition)fail(message,status)}

const assets={
  '/':'public/index.html','/style.css':'public/style.css','/app.js':'public/app.js','/auth.js':'public/auth.js',
  '/passkeys.js':'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js'
}
const mime={'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript'}

async function readBody(req,max){
  need(req.headers['content-type']==='application/json','JSON required.',415)
  const chunks=[]
  let size=0
  for await(const chunk of req){
    size+=chunk.length
    need(size<=max,'Upload too large.',413)
    chunks.push(chunk)
  }
  try{
    const body=JSON.parse(Buffer.concat(chunks))
    if(body&&typeof body==='object'&&!Array.isArray(body))return body
  }catch{}
  return fail('Invalid request.')
}

export async function createServer({env=process.env,call}={}){
  const port=Number(env.PORT||3000)
  const origin=env.PUBLIC_ORIGIN||`http://localhost:${port}`
  need(new URL(origin).origin===origin,'Invalid PUBLIC_ORIGIN')
  const dir=env.DATA_DIR||'data'
  mkdirSync(dir,{recursive:true})
  const config=JSON.parse(readFileSync(env.CONTENT_CONFIG||'content.json','utf8'))
  if(config.storage?.provider==='local')config.storage.file=join(dir,'content.sqlite')
  const content=await openSite(config,{env,photoUrl:id=>`/photo/${id}`})
  const members=openMembers(join(dir,'app.sqlite'))
  const app=directory({content,members,maxListings:Number(env.MAX_LISTINGS||20)})
  const identity=await connectIdentity({
    members,apply:identityEvents({content,members}),origin,siteId:env.SITE_ID||'directory',
    socket:env.IDENTITY_SOCKET||'/run/identityhub/api.sock',call
  })
  if(env.SEED_DEMO==='1'&&await seedDemo({content,members,app}))console.log('Demo data created')
  const siteName=env.SITE_NAME||'Directory'
  const reads=new Set(['inbox','thread'])

  // Identity result -> local account. The role always comes from the local table.
  const canImpersonate=env.ALLOW_IMPERSONATION==='1'
  const secret=randomBytes(32)
  const sign=(operator,uid)=>createHmac('sha256',secret).update(operator+'|'+uid).digest('base64url')
  const impersonated=(req,operator)=>{
    const raw=/(?:^|; )imp=([^;]+)/.exec(req.headers.cookie||'')?.[1]
    const [uid,sig]=raw?decodeURIComponent(raw).split('.'):[]
    if(!canImpersonate||!uid||!sig)return null
    const expected=Buffer.from(sign(operator,uid)),given=Buffer.from(sig)
    return expected.length===given.length&&timingSafeEqual(expected,given)?uid:null
  }
  function actor(result){
    const s=result.session
    if(!s)return null
    const account=members.account(s.uid)
    need(account&&!account.blocked,'Account restricted.',403)
    need((account.role==='operator')===s.operator,'Unknown account.',403)
    const target=s.operator&&result.imp?members.account(result.imp):null
    if(target&&!target.blocked&&target.role!=='operator')return {uid:target.uid,role:target.role,name:target.name,operator:false,impersonatedBy:s.uid}
    return {uid:s.uid,role:account.role,name:account.name,operator:s.operator}
  }
  const ip=req=>env.TRUST_PROXY==='1'?req.headers['x-real-ip']:undefined
  async function identify(req,res,action='state',body={}){
    const result=await identity.request(req,action,body,{ip:ip(req)})
    if(result.setCookie)res.setHeader('Set-Cookie',result.setCookie)
    if(result.session?.operator)result.imp=impersonated(req,result.session.uid)
    return result
  }
  const viewer=async(req,res)=>req.headers.cookie?actor(await identify(req,res)):null
  async function state(req,res){
    const result=await identify(req,res)
    const me=actor(result)
    return {
      name:siteName,info:result.info,schema:app.schema(),
      me:me&&{name:me.name,role:me.role,operator:me.operator,impersonating:!!me.impersonatedBy,admin:!!result.session?.operator,canImpersonate,notifications:result.data?.notifications||[]}
    }
  }
  async function post(req,res,name){
    const b=await readBody(req,name==='register'?16000000:name==='publish'?3000000:600000)
    need(name!=='social'||b.action!=='callback','Use the provider callback.',403)
    if(name==='impersonate'||name==='unimpersonate'){
      need(canImpersonate,'Impersonation is disabled.',403)
      const result=await identify(req,res)
      need(result.session?.operator,'Operator only.',403)
      const secure=origin.startsWith('https:')?'; Secure':''
      const cookie=(value,age)=>`imp=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure}`
      if(name==='unimpersonate'){
        res.appendHeader('Set-Cookie',cookie('',0))
        members.audit(result.session.uid,null,'stop')
        return {}
      }
      const target=members.account(String(b.uid))
      need(target&&!target.blocked&&target.role!=='operator','Unknown member.',404)
      res.appendHeader('Set-Cookie',cookie(target.uid+'.'+sign(result.session.uid,target.uid),3600))
      members.audit(result.session.uid,target.uid,'start')
      console.log('Impersonation started:',result.session.uid.slice(0,8),'->',target.uid.slice(0,8))
      return {}
    }
    if(reads.has(name)){
      const me=actor(await identify(req,res))
      need(me,'Sign in to continue.',401)
      return app.actions[name](me,b)
    }
    if(Object.hasOwn(app.actions,name)){
      const result=await identify(req,res,name,{text:b.text})
      const me=actor(result)
      need(me,'Sign in to continue.',401)
      return app.actions[name](me,b)
    }
    const result=await identify(req,res,name,name==='register'?registration(b):b)
    need(result.remote,'Not found.',404)
    const me=name==='logout'||name==='erase'?null:actor(result)
    const data=result.data
    if(name==='admin')return {...data,members:members.list()}
    if(name==='export'&&me?.role==='owner')return {...data,listings:await app.mine(me)}
    return data
  }
  const query=url=>Object.fromEntries(new URL(url,origin).searchParams)

  const server=http.createServer(async(req,res)=>{
    const path=req.url.split('?')[0]
    const cloud=identity.site?' https://challenges.cloudflare.com':''
    res.setHeader('Content-Security-Policy',`default-src 'self'; script-src 'self'${cloud}; frame-src 'self'${cloud}; img-src 'self' data: blob:; frame-ancestors 'none'; form-action 'self'; object-src 'none'; base-uri 'none'`)
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('Permissions-Policy','geolocation=(), camera=(self), microphone=()')
    res.setHeader('Cache-Control','no-store')
    if(origin.startsWith('https:'))res.setHeader('Strict-Transport-Security','max-age=31536000')
    try{
      if(path==='/health')return res.end('ok')
      need(req.headers.host===new URL(origin).host,'Use the configured site address.',403)
      const callback=path.match(/^\/auth\/(google|facebook|apple|microsoft)\/callback$/)
      if(callback&&req.method==='GET'){
        const params=new URL(req.url,origin).searchParams
        let status='failed'
        if(!params.has('error')&&params.getAll('code').length===1&&params.getAll('state').length===1){
          try{
            const result=await identify(req,res,'social',{action:'callback',provider:callback[1],state:params.get('state'),code:params.get('code')})
            status=result.data.linked?'linked':'continue'
          }catch{}
        }
        res.writeHead(303,{Location:'/#social-'+status})
        return res.end()
      }
      const json=async work=>{
        res.setHeader('Content-Type','application/json')
        res.end(JSON.stringify(await work()))
      }
      if(req.method==='GET'&&path==='/api/state')return await json(()=>state(req,res))
      if(req.method==='GET'&&path==='/api/browse')return await json(()=>app.browse(query(req.url)))
      const listing=path.match(/^\/api\/business\/(\d+)$/)
      if(req.method==='GET'&&listing)return await json(async()=>{
        return app.business(Number(listing[1]),await viewer(req,res))
      })
      if(req.method==='GET'&&path==='/api/mine')return await json(async()=>app.mine(actor(await identify(req,res))))
      if(/^\/api\/[a-zA-Z]+$/.test(path)){
        need(req.method==='POST'&&req.headers.origin===origin,'Origin not allowed.',403)
        return await json(()=>post(req,res,path.slice(5)))
      }
      need(req.method==='GET','Not found.',404)
      const photo=path.match(/^\/photo\/(\d+)$/)
      if(photo){
        const me=await viewer(req,res)
        const image=await content.photo(Number(photo[1]),me?`hub:${me.uid}`:null)
        need(image,'Not found.',404)
        res.setHeader('Content-Type','image/jpeg')
        res.setHeader('Cache-Control','private, max-age=300')
        return res.end(image)
      }
      const file=Object.hasOwn(assets,path)?assets[path]:null
      need(file&&existsSync(file),'Not found.',404)
      res.setHeader('Content-Type',mime[extname(file)])
      res.setHeader('Cache-Control','no-cache')
      createReadStream(file).on('error',()=>res.destroy()).pipe(res)
    }catch(error){
      res.statusCode=error.status||500
      if(!error.status)console.error('Request failed:',error.name,error.code||'')
      res.setHeader('Content-Type','application/json')
      res.end(JSON.stringify({error:error.status?error.message:'Unable to complete this request. Try again shortly.',operator:!!error.operator}))
    }
  })
  server.requestTimeout=30000
  const close=async()=>{
    server.close()
    await content.close()
    members.close()
  }
  return {server,port,origin,close,content,members}
}

if(process.argv[1]?.endsWith('server.js')){
  const {server,port,origin}=await createServer()
  server.listen(port,'0.0.0.0',()=>console.log(`Directory ready: ${origin}`))
  const stop=()=>process.exit(0)
  process.on('SIGTERM',stop)
  process.on('SIGINT',stop)
}
