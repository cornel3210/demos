import nodemailer from 'nodemailer'
import {setTimeout as wait} from 'node:timers/promises'

function unavailable(message,status=503){
  throw Object.assign(new Error(message),{status})
}
export function delivery(env,request=fetch){
  let choice=env.EMAIL_PROVIDER||'auto'
  if(choice==='auto' && (env.SUPABASE_AUTH_URL || env.SUPABASE_PUBLISHABLE_KEY)) choice='supabase'
  if(!['auto','ses','smtp','supabase','off'].includes(choice))throw Error('Invalid EMAIL_PROVIDER')
  const smtp=env.SMTP_URL
  if(choice==='off')return {name:'off'}
  const ses=choice==='ses'||(choice==='auto'&&!!env.SES_REGION)
  if(ses||choice==='smtp'||(choice==='auto'&&smtp)){
    if(!env.MAIL_FROM)throw Error('MAIL_FROM is required for email delivery')
    if(ses){
      if(!/^[a-z]{2}(-[a-z]+)+-\d+$/.test(env.SES_REGION)||!env.SES_SMTP_USER||!env.SES_SMTP_PASSWORD)
        throw Error('Configure SES_REGION, SES_SMTP_USER and SES_SMTP_PASSWORD')
      return {name:'ses',mail:nodemailer.createTransport({
        host:`email-smtp.${env.SES_REGION}.amazonaws.com`,port:465,secure:true,
        auth:{user:env.SES_SMTP_USER,pass:env.SES_SMTP_PASSWORD}
      })}
    }
    if(!smtp?.startsWith('smtps://'))throw Error('SMTP_URL must use smtps://')
    return {name:'smtp',mail:nodemailer.createTransport(smtp)}
  }
  if(choice==='auto'&&!env.SUPABASE_AUTH_URL&&!env.SUPABASE_PUBLISHABLE_KEY)return {name:'off'}
  const url=new URL(env.SUPABASE_AUTH_URL)
  const key=env.SUPABASE_PUBLISHABLE_KEY
  if(url.protocol!=='https:'||url.origin!==env.SUPABASE_AUTH_URL||!key?.startsWith('sb_publishable_'))
    throw Error('Use the dedicated Supabase HTTPS project origin and publishable key')
  async function call(endpoint,body,activationPending){
    try{
      const response=await request(`${url.origin}/auth/v1/${endpoint}`,{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
        headers:{apikey:key,'Content-Type':'application/json'},body:JSON.stringify(body)
      })
      if(response.ok)return await response.json()
      if(response.status===429&&activationPending){
        // The default Supabase OTP cooldown can overlap passkey creation.
        await wait(61000)
        if(activationPending())return call(endpoint,body)
      }
      if(endpoint==='verify'&&[400,401,403,422].includes(response.status))return null
    }catch{}
    unavailable('Supabase email verification unavailable. Try again later.')
  }
  return {
    name:'supabase',issuer:url.origin,
    async send(email,create,activationPending){
      await call('otp',{email,create_user:create},activationPending)
    },
    async verify(email,code){
      if(typeof code!=='string'||!/^\d{6,10}$/.test(code))return null
      const result=await call('verify',{email,token:code,type:'email'})
      const user=result?.user
      if(!user?.email_confirmed_at||user.email?.toLowerCase()!==email||!user.id||user.is_anonymous)return null
      // Never forward or persist the Supabase access/refresh tokens.
      return user.id
    }
  }
}
