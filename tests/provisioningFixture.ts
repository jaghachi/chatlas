import {randomUUID} from 'node:crypto'
import {createServer} from 'node:http'
import type {TestContext} from 'node:test'

// Fixed scripted HTTP replies only. This test double has no source creation,
// token issuance, administrative access or persistence.
export async function mockProvisioning(t:TestContext,endpoint:string,source:string,token:string){
  const secret='fixture-'+randomUUID()
  const projects=new Map<string,{source:string;token:string;status?:number}>()
  const calls:{method:string;path:string;key?:string;body:string}[]=[]
  const result={status:0,issue:'',redirect:false,invalid:false,wrongProject:false,endpoint,source,token,
    credential:undefined as unknown,delay:undefined as Promise<void>|undefined}
  const server=createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer '+secret)return res.writeHead(401).end()
    const path=req.url!,method=req.method!
    let body=''
    for await(const data of req)body+=data
    calls.push({method,path,body,key:req.headers['idempotency-key'] as string|undefined})
    if(result.delay)await result.delay
    if(res.destroyed)return
    if(result.redirect)return res.writeHead(307,{location:'/never'}).end()
    if(result.issue)res.setHeader('X-Chatlas-Provision-Issue',result.issue)
    if(result.status)return res.writeHead(result.status).end('sensitive error '+secret)
    const parts=path.split('/').slice(1)
    const project=projects.get(parts[5]!)
    if(project?.status)return res.writeHead(project.status).end('sensitive error '+secret)
    const common={workspace_id:parts[3],mcp_endpoint:result.endpoint,version:1}
    res.writeHead(method==='PUT'?201:200,{'Content-Type':'application/json','Cache-Control':'no-store'})
    res.end(result.invalid?'malformed':JSON.stringify(method==='PUT'?{...common,project_id:result.wrongProject?randomUUID():parts[5],
      source_id:project?.source??result.source,federated:false,credential:result.credential??{type:'bearer',token:project?.token??result.token}}:{...common,capabilities:['project_sources']}))
  })
  await new Promise<void>((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok))
  t.after(()=>{server.close();server.closeAllConnections()})
  const address=server.address()
  if(!address||typeof address==='string')throw Error('Loopback address unavailable')
  return {secret,calls,result,projects,base:'http://127.0.0.1:'+address.port+'/provision'}
}
