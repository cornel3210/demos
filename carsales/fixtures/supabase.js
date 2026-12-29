// Loaded only by the isolated browser test process. No external email or network.
import assert from 'node:assert/strict'
assert.equal(process.env.NODE_ENV,'test')
const codes=new Map()
globalThis.fetch=async(url,{body})=>{
  const {email,token}=JSON.parse(body)
  assert.equal(new URL(url).origin,'https://motorlane.invalid')
  if (url.endsWith('/otp')) {
    codes.set(email,'12345678')
    return Response.json({})
  }
  assert.ok(url.endsWith('/verify'))
  if (!codes.has(email) || codes.get(email)!==token) return Response.json({},{status:400})
  codes.delete(email)
  return Response.json({user:{id:`user-${email}`,email,email_confirmed_at:new Date().toISOString()}})
}
