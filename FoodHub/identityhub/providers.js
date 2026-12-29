import {createHash,createHmac} from 'node:crypto'
import {createRemoteJWKSet,importPKCS8,jwtVerify,SignJWT} from 'jose'

const microsoft='https://login.microsoftonline.com'
const apple='https://appleid.apple.com'
const graph='https://graph.facebook.com/v27.0'
const definitions={
  google:{
    authorize:'https://accounts.google.com/o/oauth2/v2/auth',
    token:'https://oauth2.googleapis.com/token',
    issuer:['https://accounts.google.com','accounts.google.com'],
    keys:'https://www.googleapis.com/oauth2/v3/certs',pkce:true
  },
  microsoft:{
    authorize:`${microsoft}/common/oauth2/v2.0/authorize`,
    token:`${microsoft}/common/oauth2/v2.0/token`,
    keys:`${microsoft}/common/discovery/v2.0/keys`,pkce:true
  },
  apple:{
    authorize:`${apple}/auth/authorize`,token:`${apple}/auth/token`,
    issuer:apple,keys:`${apple}/auth/keys`
  },
  facebook:{
    authorize:'https://www.facebook.com/v27.0/dialog/oauth',
    token:`${graph}/oauth/access_token`
  }
}
function valid(ok){
  if(!ok)throw Error('Provider verification failed')
}
async function appleSecret(env,client){
  const pem=Buffer.from(env.APPLE_PRIVATE_KEY_BASE64,'base64').toString()
  const key=await importPKCS8(pem,'ES256')
  return new SignJWT({}).setProtectedHeader({alg:'ES256',kid:env.APPLE_KEY_ID})
    .setIssuer(env.APPLE_TEAM_ID).setSubject(client).setAudience(apple)
    .setIssuedAt().setExpirationTime('5m').sign(key)
}
export function providers({origin,env=process.env},{request=fetch,keySet=createRemoteJWKSet}={}){
  const available=new Map()
  async function json(url,options){
    const response=await request(url,{...options,redirect:'error',signal:AbortSignal.timeout(10000)})
    valid(response.ok)
    return response.json()
  }
  for(const [name,d] of Object.entries(definitions)){
    const prefix=name.toUpperCase()
    const client=env[`${prefix}_CLIENT_ID`],secret=env[`${prefix}_CLIENT_SECRET`]
    const fields=name==='apple'?[client,env.APPLE_TEAM_ID,env.APPLE_KEY_ID,env.APPLE_PRIVATE_KEY_BASE64]:[client,secret]
    if(!fields.some(Boolean))continue
    if(!fields.every(Boolean))throw Error(`Incomplete ${name} login configuration`)
    if(name==='apple'&&(!origin.startsWith('https://')||new URL(origin).hostname==='localhost'))
      throw Error('Apple web login requires a public HTTPS domain')
    const redirect_uri=`${origin}/auth/${name}/callback`
    const keys=d.keys&&keySet(new URL(d.keys))
    function authorize({state,nonce,verifier}){
      const query=new URLSearchParams({client_id:client,redirect_uri,state,response_type:'code'})
      if(name!=='facebook'){
        query.set('nonce',nonce)
        // Apple allows a query callback for code-only requests without profile scopes.
        if(name!=='apple')query.set('scope','openid')
        query.set('response_mode','query')
      }
      if(d.pkce){
        query.set('code_challenge',createHash('sha256').update(verifier).digest('base64url'))
        query.set('code_challenge_method','S256')
      }
      return `${d.authorize}?${query}`
    }
    async function exchange(code,{verifier,nonce}){
      const body=new URLSearchParams({grant_type:'authorization_code',client_id:client,redirect_uri,code,
        client_secret:name==='apple'?await appleSecret(env,client):secret})
      if(d.pkce)body.set('code_verifier',verifier)
      const result=await json(d.token,{method:'POST',body,headers:{Accept:'application/json'}})
      if(name==='facebook'){
        const access=result.access_token
        valid(typeof access==='string'&&access.length)
        const proof=createHmac('sha256',secret).update(access).digest('hex')
        const profile=await json(`${graph}/me?fields=id&appsecret_proof=${proof}`,{
          headers:{Authorization:`Bearer ${access}`}
        })
        valid(typeof profile.id==='string'&&/^\d+$/.test(profile.id))
        return ['facebook',client,profile.id]
      }
      const {payload,protectedHeader}=await jwtVerify(result.id_token,keys,{
        algorithms:['RS256'],issuer:d.issuer,audience:client,requiredClaims:['iss','sub','exp','iat','nonce'],
        maxTokenAge:'10m',clockTolerance:30
      })
      valid(payload.nonce===nonce&&typeof payload.sub==='string'&&payload.sub.length>0)
      valid(payload.azp===undefined?typeof payload.aud==='string':payload.azp===client)
      if(name==='microsoft'){
        valid(typeof payload.tid==='string'&&/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(payload.tid))
        valid(payload.iss===`${microsoft}/${payload.tid}/v2.0`)
        const signingKey=keys.jwks().keys.find(k=>k.kid===protectedHeader.kid)
        valid(signingKey?.issuer?.replace('{tenantid}',payload.tid)===payload.iss)
      }
      return [name==='google'?d.issuer[0]:payload.iss,client,payload.sub]
    }
    available.set(name,{authorize,exchange})
  }
  return available
}
