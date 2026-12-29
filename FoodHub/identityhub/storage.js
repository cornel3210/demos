import {createHash,randomUUID} from 'node:crypto'
import {S3Client,PutObjectCommand,GetObjectCommand,DeleteObjectCommand} from '@aws-sdk/client-s3'

const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const unavailable=()=>Object.assign(Error('Upload storage unavailable. Try again later.'),{status:503})

function bucket(env,kind){
  const {S3_BUCKET:Bucket,S3_REGION:region,S3_ENDPOINT:endpoint,S3_ACCESS_KEY_ID:accessKeyId,
    S3_SECRET_ACCESS_KEY:secretAccessKey,S3_SESSION_TOKEN:sessionToken}=env
  const prefix=env.S3_PREFIX||'plusone'
  const pathStyle=env.S3_FORCE_PATH_STYLE||'true'
  if(!Bucket||!region||!accessKeyId||!secretAccessKey||!/^[a-zA-Z0-9_-]+$/.test(prefix)||
    !['true','false'].includes(pathStyle))throw Error('Invalid or incomplete S3 storage configuration')
  if(endpoint){
    const url=new URL(endpoint)
    if(url.username||url.password||url.search||url.hash||
      !(url.protocol==='https:'||url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname)))
      throw Error('Use HTTPS for the S3 endpoint')
  }
  const client=new S3Client({region,endpoint:endpoint||undefined,forcePathStyle:pathStyle==='true',
    credentials:{accessKeyId,secretAccessKey,sessionToken:sessionToken||undefined},
    requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED',maxAttempts:2})
  const target=JSON.stringify([endpoint||'aws',region,Bucket,prefix,kind])
  async function send(Command,key,extra={}){
    try{
      const result=await client.send(new Command({Bucket,Key:`${prefix}/${kind}/${key}`,...extra}),
        {abortSignal:AbortSignal.timeout(20000)})
      if(Command===GetObjectCommand){
        if(!(result.ContentLength>0&&result.ContentLength<=32000000)){
          result.Body.destroy()
          throw unavailable()
        }
        return Buffer.from(await result.Body.transformToByteArray())
      }
    }catch{throw unavailable()}
  }
  return {target,put:(key,Body)=>send(PutObjectCommand,key,{Body,ContentType:'application/octet-stream'}),
    read:key=>send(GetObjectCommand,key),remove:key=>send(DeleteObjectCommand,key)}
}

export function storage(db,kind,env={}){
  const mode=env.STORAGE_BACKEND||'local'
  if(!['local','s3'].includes(mode))throw Error('STORAGE_BACKEND must be local or s3')
  const review=kind==='reviews'
  const get=(sql,...args)=>db.prepare(sql).get(...args)
  const run=(sql,...args)=>db.prepare(sql).run(...args)
  db.exec(`
    CREATE TABLE IF NOT EXISTS stored_objects(
      key TEXT PRIMARY KEY, target TEXT NOT NULL, owner TEXT UNIQUE, digest TEXT NOT NULL, retry INTEGER);
    CREATE INDEX IF NOT EXISTS object_cleanup ON stored_objects(retry);
    CREATE TRIGGER IF NOT EXISTS retire_upload AFTER DELETE ON ${review?'pending':'photos'} BEGIN
      UPDATE stored_objects SET owner=NULL,retry=0 WHERE owner=old.${review?'uid':'id'};
    END;
  `)
  const remote=mode==='s3'||get('SELECT 1 FROM stored_objects LIMIT 1')?bucket(env,kind):null
  if(remote&&get('SELECT 1 FROM stored_objects WHERE target<>?',remote.target))
    throw Error('Restore the original S3 destination before opening this database')

  let cleaning=false
  async function cleanup(){
    if(!remote||cleaning)return
    cleaning=true
    try{
      for(const {key} of db.prepare('SELECT key FROM stored_objects WHERE retry<=? ORDER BY retry LIMIT 50').all(Date.now())){
        try{
          await remote.remove(key)
          run('DELETE FROM stored_objects WHERE key=? AND owner IS NULL',key)
        }catch{
          run('UPDATE stored_objects SET retry=? WHERE key=?',Date.now()+60000,key)
          console.error(`Deferred ${kind} object deletion`)
        }
      }
    }finally{cleaning=false}
  }
  if(remote){
    // A process exit between PUT and the SQLite commit leaves an unclaimed object.
    run('UPDATE stored_objects SET retry=0 WHERE owner IS NULL AND retry IS NULL')
    setInterval(()=>cleanup().catch(()=>console.error('Storage cleanup deferred')),30000).unref()
  }
  async function write(entries,transaction,commit){
    if(mode==='local')return transaction(()=>commit(entries))
    const staged=[]
    try{
      for(const {id,data} of entries){
        const key=randomUUID()
        run('INSERT INTO stored_objects(key,target,digest) VALUES(?,?,?)',key,remote.target,digest(data))
        staged.push({id,key})
        await remote.put(key,data)
      }
      // Claim objects in the same synchronous transaction as the application rows.
      return transaction(()=>{
        for(const {id,key} of staged)run('UPDATE stored_objects SET owner=? WHERE key=?',id,key)
        return commit(staged.map(({id})=>({id,data:null})))
      })
    }finally{
      for(const {key} of staged)run('UPDATE stored_objects SET retry=0 WHERE key=? AND owner IS NULL',key)
    }
  }
  async function read(id,local){
    if(local!=null)return Buffer.from(local)
    const row=get('SELECT key,digest FROM stored_objects WHERE owner=?',id)
    if(!row)throw unavailable()
    const bytes=await remote.read(row.key)
    if(digest(bytes)!==row.digest)throw unavailable()
    return bytes
  }
  return {read,write,cleanup}
}
