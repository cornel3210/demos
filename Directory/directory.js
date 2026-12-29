import {roles,subject} from './members.js'

const TYPE='business'
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status})}
const need=(condition,message,status)=>{if(!condition)fail(message,status)}
const id=value=>{need(Number.isSafeInteger(value)&&value>0,'Invalid ID.');return value}
const text=(value,max)=>{
  need(typeof value==='string'&&value.trim()&&value.trim().length<=max,`Expected 1–${max} characters.`)
  return value.trim()
}

export function registration(b){
  need(b&&typeof b==='object','Invalid registration.')
  need(roles.includes(b.role),'Choose whether you are a business owner or a regular user.')
  need(b.consent===true,'Confirm the review terms.')
  need(typeof b.document==='string'&&typeof b.selfie==='string','Provide a photo ID and a selfie.')
  return {name:text(b.name,60),profile:{role:b.role},photos:[],document:b.document,selfie:b.selfie,consent:true}
}

// Account changes from IdentityHub are applied idempotently because the content
// store and member table are separate databases and a crash can replay an event.
export function identityEvents({content,members}){
  async function ensure(uid,role,name){
    try{await content.createProfile(subject(uid),{name})}
    catch(error){if(!/already exists/.test(error.message))throw error}
    members.add(uid,role,name)
  }
  async function forget(uid){
    try{await content.erase(subject(uid))}
    catch(error){if(!/Unknown account/.test(error.message))throw error}
    members.remove(uid)
  }
  return async({kind,uid,payload})=>{
    if(kind==='operator')return ensure(uid,'operator','Administrator')
    if(kind==='approved'){
      const role=roles.includes(payload.profile?.role)?payload.profile.role:'user'
      return ensure(uid,role,String(payload.name).slice(0,60))
    }
    if(kind==='block'||kind==='release'){
      members.block(uid,kind==='block')
      try{await content.setBlocked(subject(uid),kind==='block')}
      catch(error){if(!/Unknown account/.test(error.message))throw error}
      return
    }
    if(kind==='terminate'||kind==='erase')return forget(uid)
    throw Error('Unsupported account change')
  }
}

export function directory({content,members,maxListings=20}){
  const regular=me=>{
    need(me,'Sign in to continue.',401)
    need(me.role!=='operator','Operator accounts cannot take part in discussions.',403)
    return subject(me.uid)
  }
  const filters=(items,{q,category,city,sort})=>{
    const needle=String(q||'').trim().toLowerCase()
    const place=String(city||'').trim().toLowerCase()
    let found=items.filter(b=>(!category||b.fields.category===category)&&
      (!place||String(b.fields.city||'').toLowerCase().includes(place))&&
      (!needle||Object.values(b.fields).some(v=>String(v).toLowerCase().includes(needle))))
    if(sort==='rating')found=found.sort((a,b)=>(b.rating??0)-(a.rating??0)||b.reviews-a.reviews)
    else if(sort==='reviews')found=found.sort((a,b)=>b.reviews-a.reviews)
    return found
  }
  const summary=b=>({id:b.id,ownerName:b.ownerName,fields:b.fields,photo:b.photo,reviews:b.reviews,rating:b.rating})
  return {
    schema:()=>content.schema().postings[TYPE],
    async browse(query){
      const found=filters(await content.postings(TYPE),query)
      const size=24,page=Math.max(0,Math.min(Number(query.page)||0,10000))
      return {total:found.length,page,size,items:found.slice(page*size,(page+1)*size).map(summary)}
    },
    async business(listing,me){
      const key=me?subject(me.uid):null
      const business=await content.posting(TYPE,id(listing),key)
      const talk=await content.discussion.list(listing,key)
      return {business:{...summary(business),closed:business.closed,mine:!!me&&business.owner===(await content.getProfile(key)).id},discussion:talk}
    },
    async mine(me){
      need(me?.role==='owner','Business owners only.',403)
      return (await content.mine(subject(me.uid),TYPE)).map(b=>({...summary(b),closed:b.closed}))
    },
    actions:{
      async publish(me,b){
        need(me?.role==='owner','Only business owner accounts can list a business.',403)
        const key=subject(me.uid)
        const input={fields:b.fields}
        if(b.id!==undefined)input.id=id(b.id)
        else need((await content.mine(key,TYPE)).length<maxListings,`You can list up to ${maxListings} businesses.`)
        if(b.photo)input.photo=b.photo
        return content.publish(key,TYPE,input)
      },
      async retire(me,b){
        need(me?.role==='owner','Business owners only.',403)
        need(b.remove===undefined||typeof b.remove==='boolean','Invalid request.')
        await content.retire(subject(me.uid),TYPE,id(b.id),!!b.remove)
        return {}
      },
      async post(me,b){
        const key=regular(me)
        return content.discussion.post(key,{posting:id(b.posting),kind:b.kind,text:b.text,rating:b.rating})
      },
      async reply(me,b){
        return content.discussion.reply(regular(me),{entry:id(b.entry),text:b.text})
      },
      async unpost(me,b){
        need(me,'Sign in to continue.',401)
        await content.discussion.remove(subject(me.uid),id(b.id),{moderate:me.role==='operator'})
        return {}
      },
      async message(me,b){
        const key=regular(me)
        const text_=text(b.text,2000)
        return content.messages.send(key,b.thread!==undefined?{thread:id(b.thread),text:text_}:{posting:id(b.posting),text:text_})
      },
      async inbox(me){return content.messages.inbox(regular(me))},
      async thread(me,b){return content.messages.conversation(regular(me),id(b.thread),b.read===true)}
    }
  }
}
