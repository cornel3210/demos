import test from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPair,exportPKCS8,SignJWT,jwtVerify} from 'jose'
import {providers} from './providers.js'

const origin='https://fixture.example'
const flow={nonce:'one',state:'state',verifier:'a'.repeat(64)}
const client='example-client'
const env={GOOGLE_CLIENT_ID:client,GOOGLE_CLIENT_SECRET:'fixture'}
const json=value=>Response.json(value)

test('only configured providers appear; Google checks PKCE, signature, nonce, issuer and audience without needing email',async()=>{
  const {privateKey,publicKey}=await generateKeyPair('RS256')
  const other=await generateKeyPair('RS256')
  let id_token
  const available=providers({origin,env},{keySet:()=>publicKey,request:async(url,{body})=>{
    assert.equal(body.get('code_verifier'),flow.verifier)
    return json({id_token})
  }})
  assert.deepEqual([...available.keys()],['google'])
  const google=available.get('google')
  const query=new URL(google.authorize(flow)).searchParams
  assert.equal(query.get('redirect_uri'),origin+'/auth/google/callback')
  assert.equal(query.get('code_challenge_method'),'S256')
  const base={iss:'https://accounts.google.com',aud:client,sub:'subject',nonce:flow.nonce}
  for(const change of [null,{nonce:'bad'},{iss:'other'},{aud:'other'},{sub:''},{badKey:true}]){
    id_token=await new SignJWT({...base,...change}).setProtectedHeader({alg:'RS256'})
      .setIssuedAt().setExpirationTime('5m').sign(change?.badKey?other.privateKey:privateKey)
    const result=google.exchange('code',flow)
    if(change)await assert.rejects(result)
    else assert.deepEqual(await result,[base.iss,client,'subject'])
  }
})

test('Microsoft requires the token tenant issuer to match the signing key issuer',async()=>{
  const {privateKey,publicKey}=await generateKeyPair('RS256')
  const tid='12345678-1234-1234-1234-123456789012'
  const iss=`https://login.microsoftonline.com/${tid}/v2.0`
  let issuer=iss.replace(tid,'{tenantid}')
  const keys=Object.assign(async()=>publicKey,{jwks:()=>({keys:[{kid:'1',issuer}]})})
  const id_token=await new SignJWT({iss,tid,aud:client,sub:'subject',nonce:flow.nonce})
    .setProtectedHeader({alg:'RS256',kid:'1'}).setIssuedAt().setExpirationTime('5m').sign(privateKey)
  const ms=providers({origin,env:{MICROSOFT_CLIENT_ID:client,MICROSOFT_CLIENT_SECRET:'fixture'}},
    {keySet:()=>keys,request:async()=>json({id_token})}).get('microsoft')
  assert.deepEqual(await ms.exchange('code',flow),[iss,client,'subject'])
  issuer='https://login.microsoftonline.com/other/v2.0'
  await assert.rejects(ms.exchange('code',flow))
})

test('Apple signs a client secret for the Services ID and requests code only',async()=>{
  const key=await generateKeyPair('ES256',{extractable:true})
  const signer=await generateKeyPair('RS256')
  const issuer='https://appleid.apple.com'
  const apple=providers({origin,env:{APPLE_CLIENT_ID:client,APPLE_KEY_ID:'kid',APPLE_TEAM_ID:'team',
    APPLE_PRIVATE_KEY_BASE64:Buffer.from(await exportPKCS8(key.privateKey)).toString('base64')}},
    {keySet:()=>signer.publicKey,request:async(url,{body})=>{
      const {payload}=await jwtVerify(body.get('client_secret'),key.publicKey,{issuer:'team',audience:issuer})
      assert.equal(payload.sub,client)
      return json({id_token:await new SignJWT({iss:issuer,sub:'subject',aud:client,nonce:flow.nonce})
        .setProtectedHeader({alg:'RS256'}).setIssuedAt().setExpirationTime('5m').sign(signer.privateKey)})
    }}).get('apple')
  const query=new URL(apple.authorize(flow)).searchParams
  assert.equal(query.get('response_mode'),'query')
  assert.equal(query.has('scope'),false)
  assert.deepEqual(await apple.exchange('code',flow),[issuer,client,'subject'])
})

test('Facebook uses the app-scoped Graph ID, not an email or a browser profile',async()=>{
  let id='123'
  const fb=providers({origin,env:{FACEBOOK_CLIENT_ID:client,FACEBOOK_CLIENT_SECRET:'fixture'}},
    {request:async(url,options)=>{
      if(options.method==='POST')return json({access_token:'fixture-token'})
      assert.equal(options.headers.Authorization,'Bearer fixture-token')
      assert.ok(new URL(url).searchParams.has('appsecret_proof'))
      return json({id,email:'ignored@example.invalid'})
    }}).get('facebook')
  assert.deepEqual(await fb.exchange('code',flow),['facebook',client,id])
  id=null
  await assert.rejects(fb.exchange('code',flow))
})
