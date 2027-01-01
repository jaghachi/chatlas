import { Client, ClientCredentialsProvider, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { z } from 'zod'
import { check, Fault } from '../../core/errors'
import type { MemoryConnection } from '../../core/memory'
import { fingerprint } from '../storage/library'
import { checkGrant, GBrainCheckError } from './gbrainCheck'

const operations=['whoami','sources_list','request_tools','recall','remember','forget','delta','entity','synthesize',
  'context_pack','search','query','get_page','put_page','delete_page','get_write_request','traverse_graph',
  'get_backlinks','list_link_sources','find_conflicts','entity_timeline','extract_facts','list_pages','chatlas_neighbors'] as const
export type Operation=typeof operations[number]
const catalogue=z.array(z.object({name:z.string(),inputSchema:z.object({properties:z.record(z.string(),z.unknown()).optional()})})).max(1024)
const strings=z.array(z.string()).max(2000)
const identity=z.object({
  transport:z.enum(['oauth','legacy']),client_id:z.string().optional(),token_name:z.string().optional(),
  read_sources:strings,read_shared:z.boolean(),write_source:z.string().nullable(),scopes:strings,
  source_id:z.string().nullable().optional(),federated_read:strings.optional(),grant_revision:z.unknown().optional(),
  available_operations:strings.optional(),allowed_operations:strings.nullish(),
  access:z.object({applied:z.unknown().optional()}).optional(),
  readiness:z.array(z.object({capability:z.string(),state:z.string()})).optional()
})
const sources=z.object({sources:z.array(z.object({id:z.string(),federated:z.boolean()})).max(1000)})
const metadata=z.object({retrieval:z.object({vector_enabled:z.boolean().optional(),degraded:z.array(z.unknown()).optional()}).optional()})
export type McpResult={data:unknown;meta?:z.infer<typeof metadata>;pending?:boolean}
export type ServerIdentity=z.infer<typeof identity>

export function endpoint(value:string) {
  let url:URL
  try { url=new URL(value) } catch { throw new Fault('memoryEndpoint') }
  const loopback=['localhost','127.0.0.1','[::1]'].includes(url.hostname)
  check((url.protocol==='https:' || url.protocol==='http:' && loopback) && !url.username && !url.password &&
    !url.search && !url.hash && !/[\\\s?#]/.test(value) && url.pathname.endsWith('/mcp'),'memoryEndpoint')
  return url
}

export interface BrainSession {
  connection:MemoryConnection
  who:ServerIdentity
  principal:string
  grant:string
  version:string
  has(name:Operation,...args:string[]):boolean
  call(name:Operation,args?:Record<string,unknown>,signal?:AbortSignal):Promise<McpResult>
}

const MAX_RESPONSE=4*1024*1024
// No URL from a server response may receive credentials outside the reviewed
// origin. Count decoded bytes too, including chunked SSE and compressed bodies.
function safeFetch(base:URL,lifetime:AbortSignal,guard:()=>void) {
  return async(input:string|URL,init?:RequestInit)=>{
    guard()
    const url=new URL(input)
    check(url.origin===base.origin && !url.username && !url.password && !url.hash,'memoryEndpoint')
    const signal=AbortSignal.any([lifetime,AbortSignal.timeout(20000),...(init?.signal?[init.signal]:[])])
    const response=await fetch(url,{...init,redirect:'error',credentials:'omit',signal})
    check(Number(response.headers.get('content-length'))<=MAX_RESPONSE,'memoryCapability')
    if(!response.body)return response
    let bytes=0
    const body=response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
      transform(chunk,controller){
        bytes+=chunk.byteLength
        check(bytes<=MAX_RESPONSE,'memoryCapability')
        controller.enqueue(chunk)
      }
    }))
    return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers})
  }
}
function json(text:string) {
  try { return JSON.parse(text) as unknown } catch { throw new Fault('memoryCapability') }
}
const blocked=['forbidden','scope_denied','permission_denied','unauthorized','invalid_token','insufficient_scope','access_denied']
function decode(result:unknown,op:Operation):McpResult {
  const row=z.object({
    content:z.array(z.unknown()).max(128),structuredContent:z.unknown().optional(),
    isError:z.boolean().optional(),_meta:z.unknown().optional()
  }).safeParse(result)
  check(row.success,'memoryCapability')
  const first=z.object({type:z.literal('text'),text:z.string()}).safeParse(row.data.content[0])
  const data=first.success?json(first.data.text):row.data.structuredContent
  check(data!==undefined,'memoryCapability')
  const error=z.object({code:z.string().optional(),error:z.string().optional()}).safeParse(data)
  const code=error.success ? error.data.code ?? error.data.error : undefined
  if(code==='write_pending')return {data,pending:true}
  if(row.data.isError || code) {
    if(op==='get_write_request' && code==='not_found')throw new Fault('memoryReceiptMissing')
    if(code && blocked.includes(code))throw new Fault('memoryScope')
    if(code==='unknown_tool'||code==='invalid_params'||code==='tool_not_found'||code==='unavailable')throw new Fault('memoryCapability')
    if(code==='rate_limited'||code==='temporarily_unavailable')throw new Fault('memoryUnavailable')
    throw new Fault('memoryConflict')
  }
  return {data,meta:metadata.safeParse(row.data._meta).data}
}

export class GBrainTransport implements BrainSession {
  private readonly client=new Client({name:'chatlas-memory',version:'1'},{capabilities:{},logger:{}})
  private readonly abort=new AbortController()
  private readonly definitions=new Map<string,Set<string>>()
  private initialized=false
  private transport?:StreamableHTTPClientTransport
  who!:ServerIdentity
  principal=''
  grant=''
  version=''
  constructor(readonly connection:MemoryConnection,private guard:()=>void=()=>{},
    private approved:string[]|true=[connection.sourceId]) {}

  async open(key:string,signal:AbortSignal) {
    const url=endpoint(this.connection.endpoint)
    const authProvider=this.connection.auth==='oauth'?
      new ClientCredentialsProvider({clientId:this.connection.clientId,clientSecret:key,expectedIssuer:url.origin,logger:{}}):
      {token:async()=>key}
    this.transport=new StreamableHTTPClientTransport(url,{
      authProvider,fetch:safeFetch(url,this.abort.signal,this.guard),onInsufficientScope:'throw',
      requestInit:{redirect:'error'},reconnectionOptions:{initialReconnectionDelay:500,maxReconnectionDelay:500,
        reconnectionDelayGrowFactor:1,maxRetries:0}
    })
    await this.client.connect(this.transport,{signal,timeout:12000})
    const info=this.client.getServerVersion()
    if(info?.name.toLowerCase()!=='gbrain' || info.version.length>80)
      throw new GBrainCheckError('memoryCapability','gbrainHandshake')
    this.version=info.version
    // Deliberately use raw requests. Never compile server-supplied JSON schemas
    // or turn them into model tools. Only parameter presence is negotiated.
    let cursor:string|undefined
    let pages=0
    do {
      check(++pages<=10,'memoryCapability')
      const page=await this.client.request({method:'tools/list',params:{cursor}},{signal,timeout:10000})
      this.describe(page.tools)
      cursor=page.nextCursor
    } while(cursor)
    if(this.has('request_tools','tools')) {
      const missing=operations.filter(n=>!this.definitions.has(n))
      for(let i=0;i<missing.length;i+=10){
        const result=await this.raw('request_tools',{tools:missing.slice(i,i+10)},signal)
        const value=z.object({tools:catalogue}).safeParse(result.data)
        if(value.success)this.describe(value.data.tools)
      }
    }
    checkGrant(this.has('whoami') && this.has('sources_list'),'gbrainTools')
    await this.authorize(signal)
    return this
  }

  private describe(tools:unknown) {
    const list=catalogue.safeParse(tools)
    check(list.success,'memoryCapability')
    for(const def of list.data)if(operations.some(n=>n===def.name))
      this.definitions.set(def.name,new Set(Object.keys(def.inputSchema.properties ?? {})))
  }
  has(name:Operation,...args:string[]) {
    const fields=this.definitions.get(name)
    if(this.who?.read_sources.length>1 && !fields?.has('source_id') &&
      !['remember','forget','get_write_request','whoami','sources_list'].includes(name))return false
    return !!fields && args.every(key=>fields.has(key)) &&
      (!this.who?.available_operations||this.who.available_operations.includes(name)) &&
      (!this.who?.allowed_operations||this.who.allowed_operations.includes(name))
  }
  async authorize(signal:AbortSignal) {
    const {sourceId,clientId,auth}=this.connection
    const who=identity.safeParse((await this.raw('whoami',{},signal)).data)
    checkGrant(who.success,'gbrainIdentity')
    const w=who.data
    const reads=new Set(w.read_sources)
    checkGrant(w.scopes.includes('read') && !w.scopes.some(s=>s.includes('*')||/(^|[_:.])admin($|[_:.])/i.test(s)) &&
      w.read_shared===false,'gbrainGrant')
    checkGrant(reads.size===w.read_sources.length && w.read_sources.every(s=>/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}$/.test(s)),
      'gbrainSources')
    checkGrant(reads.has(sourceId) && (!w.source_id || w.source_id===sourceId) &&
      (!w.federated_read || w.federated_read.every(id=>reads.has(id))) &&
      (!w.write_source || w.write_source===sourceId),'gbrainSource')
    checkGrant(this.approved===true || (this.approved.length===reads.size && this.approved.every(id=>reads.has(id))),
      this.approved!==true && this.approved.length===1 && reads.size>1?'gbrainMultiple':'gbrainSource')
    checkGrant(auth!=='oauth'||w.transport==='oauth' && w.client_id===clientId,'gbrainIdentity')
    const name=w.transport==='oauth'?w.client_id:w.token_name
    checkGrant(name,'gbrainIdentity')
    const principal=fingerprint([w.transport,name,sourceId,w.access?.applied])
    check(!this.principal||this.principal===principal,'memoryScope')
    this.who=w
    this.principal=principal
    this.grant=fingerprint([principal,w.grant_revision,w.scopes,w.allowed_operations,w.available_operations,
      [...reads].sort(),w.write_source])
    const visible=sources.safeParse((await this.raw('sources_list',{},signal)).data)
    checkGrant(visible.success && visible.data.sources.length===reads.size &&
      new Set(visible.data.sources.map(s=>s.id)).size===reads.size &&
      visible.data.sources.every(s=>reads.has(s.id) && s.federated===false),'gbrainSources')
    if(!this.initialized && this.client.getServerCapabilities()?.resources) {
      const r=await this.client.request({method:'resources/read',params:{uri:'gbrain://capabilities'}},{signal,timeout:8000})
      const item=r.contents.find(i=>i.uri==='gbrain://capabilities')
      if(item && 'text' in item && typeof item.text==='string'){
        const resource=identity.partial().safeParse(json(item.text))
        check(resource.success,'memoryCapability')
        const info=resource.data
        check((!info.source_id || info.source_id===sourceId) && !info.federated_read?.some(id=>!reads.has(id)) &&
          !info.read_sources?.some(id=>!reads.has(id)) && !info.read_shared &&
          !info.scopes?.includes('admin'),'memoryScope')
        if(!this.who.readiness)this.who.readiness=info.readiness
      }
    }
    this.initialized=true
  }
  private async raw(name:Operation,args:Record<string,unknown>,signal?:AbortSignal) {
    this.guard()
    check(this.definitions.has(name),'memoryCapability')
    const response=await this.client.request({method:'tools/call',params:{name,arguments:args,_meta:{hot_memory:'off'}}},
      {signal,timeout:15000})
    this.guard()
    return decode(response,name)
  }
  async call(name:Operation,args:Record<string,unknown>={},signal?:AbortSignal) {
    check(this.initialized && this.has(name,...Object.keys(args)),'memoryCapability')
    const multiple=this.who.read_sources.length>1
    if('source_ids' in args){
      const list=args.source_ids
      check(['recall','search','query'].includes(name) && !('source_id' in args) && Array.isArray(list) &&
        list.length>0 && list.every(s=>typeof s==='string' && s && this.who.read_sources.includes(s)),'memoryScope')
    }else if('source_id' in args)check(args.source_id===this.connection.sourceId,'memoryScope')
    else if(multiple)check(['remember','forget','get_write_request'].includes(name),'memoryScope')
    return this.raw(name,args,signal)
  }
  close() {
    this.abort.abort()
    void this.client.close().catch(()=>{})
  }
}
