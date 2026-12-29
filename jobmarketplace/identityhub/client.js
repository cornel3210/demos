import http from 'node:http'

export function hubClient({socketPath,origin,siteId}){
  return input=>new Promise((resolve,reject)=>{
    const unavailable=()=>reject(Object.assign(Error('Identity service unavailable.'),{status:503}))
    const req=http.request({socketPath,path:'/v1',method:'POST',headers:{'Content-Type':'application/json'},
      signal:AbortSignal.timeout(95000)},res=>{
      const chunks=[]
      res.on('error',unavailable)
      res.on('data',chunk=>chunks.push(chunk))
      res.on('end',()=>{
        try{
          const data=JSON.parse(Buffer.concat(chunks))
          if(res.statusCode!==200)return reject(Object.assign(Error(data.error),{status:res.statusCode,operator:data.operator}))
          resolve(data)
        }catch{unavailable()}
      })
    })
    req.on('error',unavailable)
    req.end(JSON.stringify({...input,origin,siteId}))
  })
}
