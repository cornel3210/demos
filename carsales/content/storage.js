import { DatabaseSync } from 'node:sqlite'
import { readFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export function settings(env=process.env) {
  const data=JSON.parse(readFileSync(env.CONTENT_CONFIG || 'content.json','utf8'))
  const provider=env.CONTENT_STORAGE ?? data.storage.provider
  if (!['local','supabase','azure','amazon'].includes(provider)) throw Error('Invalid content storage provider')
  return {...data,storage:{...data.storage,provider}}
}

function required(env,key) {
  if (!env[key]?.trim()) throw Error(`Missing ${key}`)
  return env[key]
}

export async function objectStore(provider,env,clients={}) {
  const bucket=required(env,'CONTENT_BUCKET')
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw Error('Invalid CONTENT_BUCKET')
  if (provider==='azure') {
    const {BlobServiceClient}=await import('@azure/storage-blob')
    const container=clients.azure ?? BlobServiceClient.fromConnectionString(required(env,'AZURE_STORAGE_CONNECTION_STRING')).getContainerClient(bucket)
    const blob=key=>container.getBlockBlobClient(key)
    return {
      put:(key,data)=>blob(key).uploadData(data,{blobHTTPHeaders:{blobContentType:'image/jpeg'}}),
      get:key=>blob(key).downloadToBuffer(),
      remove:key=>blob(key).deleteIfExists()
    }
  }
  if (provider==='amazon') {
    const {S3Client,PutObjectCommand,GetObjectCommand,DeleteObjectCommand}=await import('@aws-sdk/client-s3')
    const client=clients.amazon ?? new S3Client({region:required(env,'AWS_REGION')})
    const params=Key=>({Bucket:bucket,Key})
    return {
      put:(key,data)=>client.send(new PutObjectCommand({...params(key),Body:data,ContentType:'image/jpeg'})),
      async get(key) {
        const {Body}=await client.send(new GetObjectCommand(params(key)))
        return Buffer.from(await Body.transformToByteArray())
      },
      remove:key=>client.send(new DeleteObjectCommand(params(key)))
    }
  }
  if (provider!=='supabase') throw Error('Unknown object store')
  const url=required(env,'SUPABASE_STORAGE_URL')
  if (new URL(url).origin!==url || !url.startsWith('https://')) throw Error('Expected Supabase HTTPS project origin')
  const secret=required(env,'SUPABASE_STORAGE_KEY')
  async function request(method,key,data) {
    const headers={apikey:secret}
    if (!secret.startsWith('sb_secret_')) headers.Authorization=`Bearer ${secret}`
    const removing=method==='DELETE'
    if (removing) {
      headers['Content-Type']='application/json'
      data=JSON.stringify({prefixes:[key]})
    } else if (data) headers['Content-Type']='image/jpeg'
    const response=await (clients.fetch ?? fetch)(`${url}/storage/v1/object/${bucket}${removing?'':'/'+key}`,{
      method,headers,body:data,redirect:'error',signal:AbortSignal.timeout(30000)
    })
    if (!response.ok) throw Error(`Supabase storage: ${response.status}`)
    if (method==='GET') return Buffer.from(await response.arrayBuffer())
  }
  return {put:(key,data)=>request('POST',key,data),get:key=>request('GET',key),remove:key=>request('DELETE',key)}
}

function queries(query) {
  const all=async(sql,...args)=>(await query(sql,args)).rows
  return {all,one:async(...args)=>(await all(...args))[0],run:async(sql,...args)=>query(sql,args)}
}

export function postgres(pool) {
  function connection(client) {
    return queries(async(sql,args)=>{
      let index=0
      const result=await client.query(sql.replaceAll('?',()=>`$${++index}`),args)
      return {rows:result.rows,changes:result.rowCount ?? result.affectedRows}
    })
  }
  return {...connection(pool),dialect:'postgres',close:()=>pool.end(),
    async transaction(fn) {
      const client=await pool.connect()
      try {
        await client.query('BEGIN')
        const result=await fn(connection(client))
        await client.query('COMMIT')
        return result
      } catch(e) {
        await client.query('ROLLBACK')
        throw e
      } finally {client.release()}
    }}
}

export function sqlite(file) {
  mkdirSync(dirname(file),{recursive:true})
  const db=new DatabaseSync(file)
  const direct=queries((sql,args)=>{
    const statement=db.prepare(sql)
    return statement.columns().length ? {rows:statement.all(...args)} : statement.run(...args)
  })
  // Prevent another request from sharing an open SQLite transaction across awaits.
  let tail=Promise.resolve()
  function queue(work) {
    const result=tail.then(work)
    tail=result.catch(()=>{})
    return result
  }
  const api=Object.fromEntries(Object.entries(direct).map(([key,fn])=>[key,(...args)=>queue(()=>fn(...args))]))
  return {...api,dialect:'sqlite',close:()=>db.close(),transaction:fn=>queue(async()=>{
    db.exec('BEGIN IMMEDIATE')
    try {
      const result=await fn(direct)
      db.exec('COMMIT')
      return result
    } catch(e) {
      db.exec('ROLLBACK')
      throw e
    }
  })}
}

export async function openStorage({provider,file,schema='site_content'},env=process.env) {
  if (provider==='local') return {db:sqlite(env.DB_FILE || file)}
  if (typeof schema!=='string' || !/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw Error('Invalid content schema')
  const objects=await objectStore(provider,env)
  const connectionString=required(env,`${provider.toUpperCase()}_DATABASE_URL`)
  const url=new URL(connectionString)
  if (!['postgresql:','postgres:'].includes(url.protocol) || url.search) {
    throw Error('Use a PostgreSQL URL without query parameters; TLS verification is mandatory.')
  }
  const {Pool}=await import('pg')
  const ssl={rejectUnauthorized:true}
  if (env.CONTENT_CA_FILE) ssl.ca=readFileSync(env.CONTENT_CA_FILE,'utf8')
  const pool=new Pool({connectionString,ssl,connectionTimeoutMillis:10000,
    onConnect:async client=>{await client.query(`SET search_path TO "${schema}"`)}})
  pool.on('error',()=>console.error('Content database connection closed'))
  try {await pool.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)}
  catch(e) {await pool.end(); throw e}
  return {db:postgres(pool),objects}
}
