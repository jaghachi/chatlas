import { check,Fault } from '../../core/errors'
import type { Ask } from '../../core/reviews'
import { familyNames,type Family,type Routing } from '../../core/routing'
import { citation,type ResultPart } from '../../core/results'
import type { ToolRound } from '../../core/toolLoop'
import { object } from '../guards'
import { API,type Transport } from './http'
import { addFile,download,imageFile,responseUsage } from './assets'
import { responseFunctions } from './functionCalls'

type Row=Record<string,unknown>
export type Endpoint='plan'|'openai'|'grok'
export const serverTypes:Record<string,Family>={
  web_search_call:'search',x_search_call:'social',file_search_call:'files',
  image_generation_call:'images',code_interpreter_call:'code',shell_call:'shell',shell_call_output:'shell',
  mcp_list_tools:'connectors',mcp_approval_request:'connectors',mcp_call:'connectors',
  tool_search_call:'discovery',tool_search_output:'discovery'
}
export function responseOptions(endpoint:Endpoint,round?:ToolRound,routing?:Routing){
  const plan=endpoint==='plan',grok=endpoint==='grok'
  const functions=round && responseFunctions(round,plan)
  const tools:Row[]=[...functions?.tools ?? []]
  const include:string[]=[]
  const native=routing?.native ?? []
  const {stores,endpoint:server_url,names}=routing?.resources ?? {}
  check(!plan || !native.some(f=>f!=='search'),'planFeature')
  const discover=native.includes('discovery') && (tools.length>0||native.includes('connectors')) && !grok
  if(discover){
    for(const tool of tools)tool.defer_loading=true
    tools.push({type:'tool_search'})
  }
  if(native.includes('search')){
    tools.push({type:'web_search'})
    if(!grok)include.push('web_search_call.action.sources')
  }
  if(native.includes('images'))tools.push({type:'image_generation'})
  if(native.includes('social') && grok)tools.push({type:'x_search'})
  if(native.includes('code'))tools.push({type:'code_interpreter',...(!grok && {container:{type:'auto'}})})
  if(native.includes('shell') && !grok){
    const skills=routing?.resources?.skills?.map(s=>{
      const [skill_id,version]=s.split('@')
      return {type:'skill_reference',skill_id,version}
    })
    tools.push({type:'shell',environment:{type:'container_auto',...(skills?.length && {skills})}})
  }
  if(native.includes('files')){
    check(stores?.length,'toolUnavailable')
    tools.push({type:'file_search',vector_store_ids:stores})
  }
  if(native.includes('connectors')){
    check(server_url && (!grok || names?.length),'toolUnavailable')
    tools.push({type:'mcp',server_label:'chatlas_hosted',server_url,allowed_tools:names?.length?names:undefined,
      ...(!grok && {require_approval:'always'}),...(discover && {defer_loading:true})})
  }
  check(!routing?.required || native.length===1 && native[0]===routing.required && tools.length===1,'toolUnavailable')
  if(round && !grok)include.push('reasoning.encrypted_content')
  return {history:functions?.history ?? [],options:{...(tools.length && {tools}),
    ...(include.length && {include}),...(routing?.required && {tool_choice:'required'})}}
}
interface Context {
  endpoint:Endpoint
  token:string
  transport:Transport
  signal:AbortSignal
  routing?:Routing
  ask?:Ask
  guard?:()=>void
  authorized:Set<string>
  seen:Set<string>
  offset:number
  origin:string
}
const identifier=(id:unknown):id is string=>typeof id==='string' && /^[a-zA-Z0-9_.-]{1,180}$/.test(id)

// Only a confirmed terminal response can produce a client action. Earlier
// events carry progress, completed item snapshots and partial citations.
export class ResponseTools {
  readonly result:ResultPart={}
  readonly approvals:Row[]=[]
  readonly done=new Map<number,Row>()
  private readonly running=new Map<number,{id:unknown;type:string}>()
  private readonly links=new Map<number,{content:number;row:Row}[]>()
  private readonly handled=new Set<Family>()
  private readonly files=new Set<string>()
  private readonly native:Family[]
  failed=false
  approvalOutput?:unknown[]
  constructor(readonly ctx:Context){
    this.native=ctx.routing?.native ?? []
  }
  accepts=(type:unknown)=>typeof type==='string' && Object.hasOwn(serverTypes,type) &&
    this.native.includes(serverTypes[type]!)
  add(event:Row){
    const {type,output_index:index,item}=event
    if(type==='response.output_text.annotation.added' && typeof index==='number' && object(event.annotation)){
      const list=this.links.get(index) ?? []
      const content=event.content_index ?? 0
      if(typeof content==='number' && Number.isSafeInteger(content) && content>=0 && list.length<100 && this.links.size<256){
        list.push({content,row:event.annotation})
        this.links.set(index,list)
      }
    }
    if((type!=='response.output_item.added' && type!=='response.output_item.done') || !object(item))return
    const name=String(item.type)
    // A sign-in stream may put its only copy of the message annotations on
    // the last item event and leave response.output empty.
    if(name==='message' && type==='response.output_item.done' && this.ctx.endpoint==='plan'){
      check(typeof index==='number' && Number.isSafeInteger(index) && index>=0 && index<512 && !this.done.has(index),'cloudStream')
      this.done.set(index,item)
      return
    }
    if(!this.accepts(item.type))return
    check(typeof index==='number' && Number.isSafeInteger(index) && index>=0 && index<512,'cloudStream')
    const prior=this.running.get(index)
    check(!prior || prior.type===item.type && (!prior.id || prior.id===item.id),'cloudStream')
    this.running.set(index,{type:name,id:item.id})
    if(type==='response.output_item.done'){
      const old=this.done.get(index)
      check(!old || old.id===item.id && old.type===item.type,'cloudStream')
      this.done.set(index,item)
    }
    if(!prior)return familyNames[serverTypes[name]!]+' · '+this.ctx.origin
  }
  private source(row:Row,offset:number){
    const start=typeof row.start_index==='number'?row.start_index+offset:undefined
    const end=typeof row.end_index==='number'?row.end_index+offset:undefined
    const source=citation(row.url,row.title,start,end,this.ctx.origin)
    if(!source)return
    const list=this.result.sources ??= []
    if(list.length<100 && !list.some(s=>s.url===source.url && (start===undefined||s.start===start && s.end===end)))list.push(source)
  }
  private async annotation(row:Row,offset:number,final:boolean){
    const {endpoint,origin,signal,transport,guard,token}=this.ctx
    if(row.type==='url_citation')this.source(row,offset)
    if(row.type==='file_citation' && this.native.includes('files') && typeof row.filename==='string')
      (this.result.attribution ??= []).push('File source · '+row.filename.slice(0,256))
    if(row.type!=='container_file_citation' || !final || endpoint!=='openai' ||
      !this.native.some(f=>f==='code'||f==='shell'))return
    const {file_id,container_id,filename}=row
    check(identifier(file_id) && /^cfile_[a-zA-Z0-9_-]+$/.test(file_id) && identifier(container_id) &&
      /^(?:cntr|container)_[a-zA-Z0-9_-]+$/.test(container_id) && typeof filename==='string','cloudStream')
    if(this.files.has(file_id))return
    check(this.files.size<12,'budget')
    this.files.add(file_id)
    guard?.()
    try{
      const file=await download(transport,API+'/containers/'+container_id+'/files/'+file_id+'/content',
        {Authorization:'Bearer '+token},signal,filename,origin)
      guard?.()
      addFile(this.result,file)
    }catch{
      signal.throwIfAborted()
      guard?.()
      this.failed=true
      ;(this.result.activity ??= []).push('Generated file unavailable or too large')
    }
  }
  private item(item:Row,final:boolean){
    const type=String(item.type)
    const family=serverTypes[type]!
    const {endpoint,origin,authorized,routing}=this.ctx
    if(item.status==='failed'||item.status==='incomplete'||item.error){
      this.failed=true
      ;(this.result.activity ??= []).push(familyNames[family]+' · Failed')
      return
    }
    if(type==='mcp_approval_request'){
      if(final)this.approvals.push(item)
      return
    }
    if(type==='mcp_call' || type==='mcp_list_tools'){
      check(item.server_label==='chatlas_hosted','cloudStream')
      if(type==='mcp_call'){
        check(typeof item.name==='string' && (!routing?.resources?.names?.length ||
          routing.resources.names.includes(item.name)),'toolAccess')
        if(endpoint==='openai')check(typeof item.approval_request_id==='string' &&
          authorized.delete(item.approval_request_id),'toolAccess')
      }
    }
    if(type==='tool_search_call')check(item.execution!=='client','tool')
    if(type==='shell_call')check(!object(item.environment) || item.environment.type!=='local','tool')
    if(type==='image_generation_call' && (item.result || final))
      addFile(this.result,imageFile(item.result,origin))
    if(type==='web_search_call' && object(item.action) && Array.isArray(item.action.sources)){
      for(const source of item.action.sources.slice(0,100))if(object(source))this.source(source,0)
    }
    this.handled.add(family)
    ;(this.result.activity ??= []).push(familyNames[family]+' · '+origin+(final?' · Completed':' · Partial'))
  }
  async finish(response:Row,final:boolean){
    const {offset,origin,endpoint,routing}=this.ctx
    const usage=responseUsage(response.usage)
    if(usage)this.result.usage=usage
    const output=Array.isArray(response.output)?response.output:[]
    const items=new Map<number,Row>()
    for(const [index,item] of output.entries()){
      check(object(item),'cloudStream')
      items.set(index,item)
    }
    if(!items.size && endpoint==='plan'){
      for(const [index,item] of this.done)if(item.type==='message')items.set(index,item)
    }
    for(const [index,prior] of this.running){
      const item=items.get(index)
      if(item)check(prior.type===item.type && (!prior.id || prior.id===item.id),'cloudStream')
      else if(this.done.has(index) && !items.has(index))items.set(index,this.done.get(index)!)
      else if(final)throw new Fault('cloudStream')
    }
    const ids=new Set<string>()
    let base=offset
    for(const [index,item] of [...items].sort(([a],[b])=>a-b)){
      if(item.type==='message' && Array.isArray(item.content)){
        const annotations=this.links.get(index)
        this.links.delete(index)
        for(const [content,part] of item.content.entries()){
          if(!object(part))continue
          if(Array.isArray(part.annotations))
            for(const row of part.annotations.slice(0,100))if(object(row))await this.annotation(row,base,final)
          for(const link of annotations ?? [])if(link.content===content)await this.annotation(link.row,base,final)
          if(typeof part.text==='string')base+=part.text.length
        }
      }
      if(!this.accepts(item.type))continue
      if(item.id!==undefined){
        check(identifier(item.id) && !ids.has(item.id),'cloudStream')
        ids.add(item.id)
      }
      this.item(item,final)
    }
    for(const list of this.links.values())for(const {row} of list)await this.annotation(row,offset,final)
    if(endpoint==='grok' && Array.isArray(response.citations)){
      for(const value of response.citations.slice(0,100))this.source(object(value)?value:{url:value,title:origin},0)
    }
    if(final && routing?.required && !this.handled.has(routing.required)){
      if(!(['search','social'].includes(routing.required) && this.result.sources?.length))this.failed=true
    }
    if(this.approvals.length)this.approvalOutput=output
    return Object.keys(this.result).length?{result:this.result}:{}
  }
  async review(output:unknown){
    const {ask,routing,guard,token,endpoint,seen,authorized,signal,origin}=this.ctx
    const server=routing?.resources?.endpoint
    check(endpoint==='openai' && ask && server && Array.isArray(output) && output.length && output.length<256,'toolAccess')
    const serialized=JSON.stringify(output)
    check(serialized.length<1024*1024 && !serialized.includes(token),'cloudStream')
    const approvals:Row[]=[]
    for(const item of this.approvals){
      const {name,id,arguments:args}=item
      check(identifier(id) && identifier(name) && !seen.has(id) && seen.size<8 &&
        item.server_label==='chatlas_hosted' && typeof args==='string' && args.length<=16384 &&
        (!routing?.resources?.names?.length || routing.resources.names.includes(name)),'toolAccess')
      let input:unknown
      try{input=JSON.parse(args)}catch{throw new Fault('toolSchema')}
      check(object(input),'toolSchema')
      seen.add(id)
      signal.throwIfAborted()
      guard?.()
      const answer=await ask({title:'Allow hosted MCP call?',origin:origin+'\n'+server,
        detail:name+'\n'+JSON.stringify(input,null,2)+'\nThe server receives these arguments. The API provider receives its result and will continue the answer in another billed request.',
        allow:'Allow this call'},signal)
      signal.throwIfAborted()
      guard?.()
      check(answer.allow,'toolDenied')
      authorized.add(id)
      approvals.push({type:'mcp_approval_response',approval_request_id:id,approve:true})
    }
    return [...output,...approvals]
  }
}
