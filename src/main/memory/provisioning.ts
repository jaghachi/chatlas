import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { check, Fault, publicIssue } from '../../core/errors'
import { unassigned } from '../../core/library'
import { sourceName, type ConnectionInput, type MemoryAdmin, type MemorySettings } from '../../core/memory'
import { policyModel } from '../../core/memoryPolicy'
import type { Issue } from '../../core/contracts'
import type { Vault } from '../credentials/vault'
import { fingerprint } from '../storage/library'
import { memoryConfig } from '../storage/memoryScope'
import { workspaceId } from '../storage/memorySync'
import { GBrainCheckError } from './gbrainCheck'

// This endpoint belongs to a separately deployed owner service. Never pass a
// GBrain credential to it or accept an MCP address chosen by its response.
type Profile={id:string;base:string;endpoint:string;credentialRef:string;automatic:number}
type Install=(value:ConnectionInput,secret:string,guard:()=>void,fromImport:boolean)=>Promise<void>
type Action<K extends MemoryAdmin['op']>=Extract<MemoryAdmin,{op:K}>
const binding=(p:Profile,workspace:string)=>fingerprint(['provisioner',workspace,p.id,p.base,p.endpoint])
const token=z.string().regex(/^[\x21-\x7e]{1,8192}$/)
const credential=z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('bearer'),token}),
  z.strictObject({type:z.literal('oauth'),client_id:z.string().regex(/^[\x21-\x7e]{1,512}$/),client_secret:token})
])
const maxBytes=32*1024
// Accept only fixed hints from a failed project PUT. Gateways may replace
// the reply, so never surface a response body or arbitrary header value.
const provisionIssues=new Map<string,Issue>([
  ['source-registration','provisionRegistration'],['source-pending','provisionPending'],
  ['source-lock-addon','provisionLockAddon'],
  ['source-access','provisionAccess'],['source-binding','provisionBinding'],
  ['source-receipt','provisionReceipt'],['client-grant','provisionGrant']
])

function baseAddress(input:string){
  let url:URL
  try{url=new URL(input)}catch{throw new Fault('provisionEndpoint')}
  check((url.protocol==='https:'||url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname))
    && !url.username && !url.password && !/[\\\s?#]/.test(input) && !url.pathname.match(/\/mcp\/?$/i),'provisionEndpoint')
  return url.href.replace(/\/+$/,'')
}
async function request(p:Profile,workspace:string,secret:string,signal:AbortSignal,project?:string){
  check(token.safeParse(secret).success,'provisionDenied')
  const root=p.base+'/v1/workspaces/'+encodeURIComponent(workspace)
  const url=root+(project?'/projects/'+encodeURIComponent(project)+'/source':'/capabilities')
  const headers:Record<string,string>={Authorization:'Bearer '+secret,Accept:'application/json'}
  let body:string|undefined
  if(project){
    headers['Content-Type']='application/json'
    headers['Idempotency-Key']='chatlas-'+workspace+'-'+project
    body=JSON.stringify({version:1,mcp_endpoint:p.endpoint,access:'single_source_read_write',federated:false})
  }
  try{
    const res=await fetch(url,{method:project?'PUT':'GET',headers,body,redirect:'error',credentials:'omit',
      cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(20000)])})
    if(res.status!==200&&!(project&&res.status===201)){
      await res.body?.cancel().catch(()=>{})
      const issue=project&&res.status===503?provisionIssues.get(res.headers.get('X-Chatlas-Provision-Issue')??''):undefined
      const failure:Record<number,Issue>={401:'provisionDenied',403:'provisionDenied',409:'provisionConflict',
        408:'provisionTimeout',504:'provisionTimeout',429:'provisionBusy',503:'provisionService'}
      throw new Fault(issue??failure[res.status]??(res.status>=500?'provisionServer':'provisionResponse'))
    }
    check(res.body && /^application\/json(?:\s*;|$)/i.test(res.headers.get('content-type')??'') &&
      Number(res.headers.get('content-length'))<=maxBytes,'provisionResponse')
    const chunks:Uint8Array[]=[]
    let size=0
    const reader=res.body.getReader()
    try{
      for(;;){
        const {done,value}=await reader.read()
        if(done)break
        size+=value.byteLength
        check(size<=maxBytes,'provisionResponse')
        chunks.push(value)
      }
    }finally{await reader.cancel().catch(()=>{})}
    try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))) as unknown}
    catch{throw new Fault('provisionResponse')}
  }catch(e){
    if(e instanceof Error&&e.name==='TimeoutError')throw new Fault('provisionTimeout')
    throw new Fault(publicIssue(e,'provisionUnavailable'))
  }
}

async function capabilities(p:Profile,workspace:string,secret:string,signal:AbortSignal){
  const data=await request(p,workspace,secret,signal)
  const caps=z.object({version:z.literal(1),workspace_id:z.literal(workspace),mcp_endpoint:z.literal(p.endpoint),
    capabilities:z.array(z.string()).max(64)}).safeParse(data)
  check(caps.success&&caps.data.capabilities.includes('project_sources'),'provisionResponse')
}

export class ProjectProvisioning{
  private errors=new Map<string,Issue>()
  private running=new Map<string,AbortController>()
  private saving?:AbortController
  private closed=false
  constructor(private db:DatabaseSync,private vault:Vault,private install:Install){}
  private profile(){
    return this.db.prepare('SELECT id,base,endpoint,credentialRef,automatic FROM memory_provisioner').get() as unknown as Profile|undefined
  }
  private server(config=memoryConfig(this.db)){
    const w=config.defaults.policy,id=w?.server??w?.personal
    return config.defaults.provider==='gbrain' && id?
      this.db.prepare('SELECT endpoint FROM memory_connections WHERE id=?').get(id)?.endpoint:undefined
  }
  info():MemorySettings['provisioning']{
    const p=this.profile()
    if(!p)return
    return {id:p.id,base:p.base,endpoint:p.endpoint,automatic:!!p.automatic,active:this.server()===p.endpoint,
      unlocked:this.vault.has(p.credentialRef),running:[...this.running.keys()],errors:Object.fromEntries(this.errors)}
  }
  isRunning(project:string){return this.running.has(project)}
  interrupt(){
    this.saving?.abort()
    for(const controller of this.running.values())controller.abort()
  }
  close(){this.closed=true;this.interrupt()}
  remove(id:string){
    const p=this.profile()
    check(p?.id===id,'changed')
    this.interrupt()
    this.db.exec('DELETE FROM memory_provisioner')
    this.errors.clear()
    this.vault.remove(p.credentialRef)
  }
  private async credential(p:Profile,workspace:string){
    const secret=await this.vault.get(p.credentialRef)
    check(secret?.kind==='memory'&&secret.profileId===p.id&&secret.binding===binding(p,workspace),'memoryLocked')
    return secret.key
  }
  async test(id:string){
    const p=this.profile()
    check(p&&p.id===id,'changed')
    const workspace=workspaceId(this.db)
    const guard=()=>check(!this.closed&&this.profile()?.id===id&&this.server()===p.endpoint,'changed')
    guard()
    const secret=await this.credential(p,workspace)
    guard()
    await capabilities(p,workspace,secret,AbortSignal.timeout(20000))
    guard()
  }
  async configure(action:Action<'provisioner'>){
    check(!this.closed&&!this.saving,'busy')
    const config=memoryConfig(this.db)
    const w=config.defaults.policy
    const endpoint=this.server(config)
    check(w && (w.server??w.personal)===action.server && typeof endpoint==='string','changed')
    const workspace=workspaceId(this.db),old=this.profile()
    const p:Profile={id:randomUUID(),base:baseAddress(action.base),endpoint,credentialRef:randomUUID(),automatic:+action.automatic}
    const ctrl=this.saving=new AbortController()
    const guard=()=>check(!this.closed&&!ctrl.signal.aborted&&old?.id===this.profile()?.id&&endpoint===this.server(),'changed')
    try{
      await capabilities(p,workspace,action.secret,ctrl.signal)
      guard()
      await this.vault.put(p.credentialRef,{kind:'memory',profileId:p.id,binding:binding(p,workspace),key:action.secret})
      try{
        guard()
        this.db.prepare('INSERT OR REPLACE INTO memory_provisioner VALUES (1,?,?,?,?,?)')
          .run(p.id,p.base,p.endpoint,p.credentialRef,p.automatic)
      }catch(e){this.vault.remove(p.credentialRef);throw e}
      for(const c of this.running.values())c.abort()
      this.errors.clear()
      if(old)this.vault.remove(old.credentialRef)
    }finally{this.saving=undefined}
  }
  // Triggered only after an ordinary project creation commits, never on
  // restore, import, discovery, startup or a change to sharing preferences.
  async created(project:string){
    const p=this.profile()
    if(!p?.automatic||p.endpoint!==this.server()||!this.vault.has(p.credentialRef))return
    if(policyModel(memoryConfig(this.db)).nodes.get(project)?.provider!=='gbrain')return
    await this.one(p,project)
  }
  async provision(id:string,projects:string[],importGuard?:()=>void,signal?:AbortSignal){
    const p=this.profile()
    check(p && id===p.id && projects.length && this.server()===p.endpoint,'changed')
    for(const project of projects){
      check(!this.closed&&this.profile()?.id===id,'changed')
      await this.one(p,project,importGuard,signal)
    }
  }
  private async one(p:Profile,project:string,importGuard?:()=>void,signal?:AbortSignal){
    check(project!==unassigned&&!this.running.has(project),'memoryScope')
    const ctrl=new AbortController()
    const workspace=workspaceId(this.db)
    const guard=()=>{
      check(!this.closed&&!ctrl.signal.aborted&&this.profile()?.id===p.id,'changed')
      importGuard?.()
      const config=memoryConfig(this.db),node=policyModel(config).nodes.get(project)
      check(this.server(config)===p.endpoint&&node?.provider==='gbrain'&&!node.binding.connection&&
        !config.connections.some(c=>c.owner===project),'memoryScope')
    }
    this.running.set(project,ctrl)
    this.errors.delete(project)
    try{
      guard()
      const secret=await this.credential(p,workspace)
      guard()
      const result=await request(p,workspace,secret,signal?AbortSignal.any([signal,ctrl.signal]):ctrl.signal,project)
      guard()
      const parsed=z.strictObject({version:z.literal(1),workspace_id:z.literal(workspace),project_id:z.literal(project),
        mcp_endpoint:z.literal(p.endpoint),source_id:sourceName,federated:z.literal(false),credential}).safeParse(result)
      check(parsed.success,'provisionResponse')
      const {source_id:sourceId,credential:c}=parsed.data
      const key=c.type==='bearer'?c.token:c.client_secret
      check(key!==secret && sourceId!==secret && sourceId!==key &&
        (c.type!=='oauth'||c.client_id!==key&&c.client_id!==secret),'provisionResponse')
      await this.install({owner:project,endpoint:p.endpoint,sourceId,name:'Project · '+sourceId,auth:c.type,
        clientId:c.type==='oauth'?c.client_id:''},key,guard,!!importGuard)
    }catch(e){
      const issue=signal?.aborted?'provisionStopped':e instanceof GBrainCheckError?e.diagnostic:publicIssue(e,'provisionUnavailable')
      if(!this.closed&&this.profile()?.id===p.id)this.errors.set(project,issue)
      throw new Fault(issue)
    }finally{this.running.delete(project)}
  }
}
