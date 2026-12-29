import {hubClient} from './identityhub/client.js'

export const remoteActions=['options','finish','email','register','logout','review','decision','devices','revoke','admin','export','erase','mfa','factor','recovery','social','block','release','terminate']

export async function connectIdentity({members,apply,origin,siteId,socket,call=hubClient({socketPath:socket,origin,siteId})}){
  const {site,instance}=await call({op:'info'})
  if(!members.cursor()){
    const populated=members.db.prepare('SELECT 1 FROM accounts LIMIT 1').get()
    if(populated)throw Error('Existing accounts detected without an identity cursor.')
    members.start(instance)
  }
  if(members.cursor().instance!==instance)throw Error('Restore the matching identity volume.')
  async function consume(){
    for(;;){
      const {event}=await call({op:'sync',instance,ack:members.cursor().seq})
      if(!event)return
      await apply(event)
      members.advance(event.seq)
    }
  }
  let syncing=Promise.resolve()
  const sync=()=>syncing=syncing.catch(()=>{}).then(consume)
  await sync()

  async function request(req,action,body,{ip}={}){
    const remote=remoteActions.includes(action)
    const result=await call({
      instance,op:remote?'account':'check',action,body,
      cookie:req.headers.cookie,agent:req.headers['user-agent'],
      ip:ip??req.socket.remoteAddress
    })
    if(result.changed)await sync()
    return {...result,remote}
  }
  return {site,request,sync,instance}
}
