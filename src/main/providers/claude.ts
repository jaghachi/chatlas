import type { StreamEvent } from '../../core/connections'
import { textTurns } from './history'
import type { Input,Issue,Route } from '../../core/contracts'
import { check,Fault } from '../../core/errors'
import { citation,type ResultPart } from '../../core/results'
import { familyNames,type Family } from '../../core/routing'
import type { Call,ToolRound } from '../../core/toolLoop'
import { positive } from '../../core/capabilities'
import { object } from '../guards'
import { addFile,download,tokens } from './assets'
import { sse } from './framing'
import { addCall,lost,model,providerError,terminal,visible,type DecodeContext,type Row } from './vendorTools'

const catalog:Record<string,Family>={web_search:'search',web_fetch:'fetch',code_execution:'code',
  bash_code_execution:'code',text_editor_code_execution:'code',tool_search_tool_regex:'discovery',
  tool_search_tool_bm25:'discovery',tool_search:'discovery'}
export function claudePayload(route:Route,input:readonly Input[],round?:ToolRound){
  const system=input.filter(i=>i.role==='system').map(i=>i.content).join('\n\n')||undefined
  const messages:Row[]=textTurns(input).map(({role,parts})=>({
    role,content:parts.length===1?parts[0]:parts.map(text=>({type:'text',text}))
  }))
  const {native=[],resources,required}=route.routing ?? {}
  const tools:Row[]=[]
  const headers:Record<string,string>={}
  const discover=native.includes('discovery') && (!!round?.tools.length || native.includes('connectors'))
  const beta:string[]=[]
  if(native.includes('search'))tools.push({type:'web_search_20250305',name:'web_search'})
  if(native.includes('fetch'))tools.push({type:'web_fetch_20250910',name:'web_fetch',citations:{enabled:true}})
  if(native.includes('code'))tools.push({type:'code_execution_20250825',name:'code_execution'})
  if(discover)tools.push({type:'tool_search_tool_regex_20251119',name:'tool_search_tool_regex'})
  let mcp_servers:Row[]|undefined
  if(native.includes('connectors')){
    check(resources?.endpoint && resources.names?.length,'toolUnavailable')
    beta.push('mcp-client-2025-11-20')
    mcp_servers=[{type:'url',name:'chatlas_hosted',url:resources.endpoint}]
    tools.push({type:'mcp_toolset',mcp_server_name:'chatlas_hosted',default_config:{enabled:false},
      configs:Object.fromEntries(resources.names.map(name=>[name,{enabled:true,defer_loading:discover}]))})
  }
  if(beta.length)headers['anthropic-beta']=beta.join(',')
  for(const t of round?.tools ?? [])
    tools.push({name:t.name,description:t.description,input_schema:t.inputSchema,...(discover && {defer_loading:true})})
  for(const step of round?.history ?? []){
    check(step.continuation?.length && step.calls.every(c=>c.id),'toolSchema')
    messages.push({role:'assistant',content:step.continuation},{role:'user',content:step.calls.map((call,i)=>({
      type:'tool_result',tool_use_id:call.id,content:step.outputs[i]}))})
  }
  return {path:'/messages',headers,body:{model:route.model,stream:true,max_tokens:route.reserve,system,messages,
    ...(tools.length && {tools}),mcp_servers,...(required && {tool_choice:{type:'any'}})}}
}

const id=(v:unknown):v is string=>typeof v==='string' && /^[\w.-]{1,180}$/.test(v)
function getInput(block:Row,partial:string){
  if(!partial)return block.input
  check(!object(block.input) || !Object.keys(block.input).length,'cloudStream')
  try{return JSON.parse(partial) as unknown}catch{throw new Fault('toolSchema')}
}
export async function* claudeEvents(body:ReadableStream<Uint8Array>,key:string,ctx?:DecodeContext):AsyncGenerator<StreamEvent>{
  let started=false,reason:string|undefined,reportedModel:string|undefined,inputTokens:number|undefined
  let bytes=0,next=0,size=0,offset=0,partial='',base=0
  let block:Row|undefined,issue:Issue|undefined
  const {native=[],required,resources}=ctx?.route.routing ?? {}
  const calls:Call[]=[],continuation:Row[]=[]
  const result:ResultPart={}
  const open=new Map<string,Family>(),finished=new Set<Family>(),ids=new Set<string>()
  const files=new Set<string>()
  const source=(row:Row,start?:number,end?:number)=>{
    const link=citation(row.url,row.title,start,end,'Claude')
    if(link && (result.sources?.length ?? 0)<100)(result.sources ??= []).push(link)
  }
  for await(const event of sse(body)){
    if(event.type==='error')return yield providerError(event)
    if(event.type==='ping')continue
    if(event.type==='message_start'){
      const msg=event.message
      check(!started && object(msg) && msg.role==='assistant','cloudStream')
      started=true
      reportedModel=model(msg.model,key)
      if(object(msg.usage)){
        inputTokens=positive(msg.usage.input_tokens)
        result.usage={input:inputTokens,cached:tokens(msg.usage.cache_read_input_tokens),requests:1}
      }
      continue
    }
    check(started,'cloudStream')
    const {index}=event
    let part=''
    switch(event.type){
      case 'content_block_start':{
        check(!reason && !block && index===next++ && object(event.content_block) && typeof event.content_block.type==='string','cloudStream')
        block={...event.content_block}
        base=offset
        partial=''
        if(block.type==='text')part=visible(block.text,key)
        else if(block.type==='tool_use'){
          if(!ctx?.tools)issue='tool'
          else check(id(block.id) && !ids.has(block.id),'cloudStream')
        }else if(block.type==='server_tool_use' || block.type==='mcp_tool_use'){
          const name=String(block.name)
          const family=block.type==='mcp_tool_use'?'connectors':Object.hasOwn(catalog,name)?catalog[name]:undefined
          if(!family || !native.includes(family)){issue='tool';break}
          check(id(block.id) && !ids.has(block.id) && ids.size<128,'cloudStream')
          if(family==='connectors')check(block.server_name==='chatlas_hosted' && resources?.names?.includes(name),'toolAccess')
          ids.add(block.id)
          open.set(block.id,family)
          yield {kind:'text',text:'',result:{activity:[familyNames[family]+' · Claude']}}
        }else if(String(block.type).endsWith('_tool_result')){
          const right=block.tool_use_id
          if(!id(right) || !open.has(right)){issue='tool';break}
          const family=open.get(right)!
          const expected=String(block.type).replace(/_tool_result$/,'')
          check(expected==='mcp'?family==='connectors':Object.hasOwn(catalog,expected) && catalog[expected]===family,'cloudStream')
          open.delete(right)
          const items=Array.isArray(block.content)?block.content:[block.content]
          for(const item of items){
            if(!object(item))continue
            if(String(item.type).endsWith('_error') || item.error_code || block.is_error)issue='toolUnavailable'
            if(family==='search'||family==='fetch')source(item)
            if(family==='code' && Array.isArray(item.content)){
              for(const output of item.content)if(object(output) && id(output.file_id) && /^file_[a-zA-Z0-9_-]+$/.test(output.file_id)){
                check(files.size<12,'budget')
                files.add(output.file_id)
              }
            }
          }
          finished.add(family)
          ;(result.activity ??= []).push(familyNames[family]+' · Claude · '+(issue?'Failed':'Completed'))
        }else if(!['thinking','redacted_thinking'].includes(String(block.type)))issue='tool'
        break
      }
      case 'content_block_delta':{
        const delta=event.delta
        check(index===next-1 && block && object(delta),'cloudStream')
        if(block.type==='text'){
          if(delta.type==='text_delta'){
            part=visible(delta.text,key)
            block.text=String(block.text)+part
          }else{
            check(delta.type==='citations_delta' && object(delta.citation),'cloudStream')
            if(!Array.isArray(block.citations))block.citations=[]
            ;(block.citations as unknown[]).push(delta.citation)
          }
        }else if(['tool_use','server_tool_use','mcp_tool_use'].includes(String(block.type)) && !issue){
          check(delta.type==='input_json_delta' && typeof delta.partial_json==='string' &&
            (partial+=delta.partial_json).length<=(block.type==='tool_use'?16384:262144),'cloudStream')
        }else if(block.type==='thinking'){
          if(delta.type==='signature_delta')block.signature=String(block.signature ?? '')+visible(delta.signature,key)
          if(delta.type==='thinking_delta')block.thinking=String(block.thinking ?? '')+visible(delta.thinking,key)
        }
        break
      }
      case 'content_block_stop':{
        check(index===next-1 && block,'cloudStream')
        if(!issue && ['tool_use','server_tool_use','mcp_tool_use'].includes(String(block.type))){
          block.input=getInput(block,partial)
          if(block.type==='tool_use'){
            check(id(block.id) && ctx?.tools,'toolSchema')
            ids.add(block.id)
            addCall(calls,ctx.tools,block.name,block.id,block.input)
          }
        }
        if(block.type==='text' && Array.isArray(block.citations))
          for(const c of block.citations)if(object(c))source(c,base,offset)
        if(ctx?.tools){
          check((size+=Buffer.byteLength(JSON.stringify(block)))<=4194304,'toolBudget')
          continuation.push(block)
        }
        block=undefined
        break
      }
      case 'message_delta':
        check(!block && object(event.delta),'cloudStream')
        if(event.delta.stop_reason!=null){
          check(typeof event.delta.stop_reason==='string' && !reason,'cloudStream')
          reason=event.delta.stop_reason
        }
        if(object(event.usage))result.usage={requests:1,...result.usage,output:tokens(event.usage.output_tokens)}
        break
      case 'message_stop':{
        check(reason && !block,'cloudStream')
        if(reason==='max_tokens'||reason==='model_context_window_exceeded')issue='length'
        else if(reason==='refusal')issue='refused'
        else if(open.size || required && !finished.has(required))issue='toolUnavailable'
        else if(reason==='tool_use' && !calls.length || reason!=='tool_use' && calls.length)issue='tool'
        else if(reason!=='tool_use' && reason!=='end_turn' && reason!=='stop_sequence')issue='reason'
        if(!issue && ctx)for(const file of files){
          ctx.guard?.()
          const payload=await download(ctx.transport,'https://api.anthropic.com/v1/files/'+file+'/content',
            ctx.headers,ctx.signal,'Claude file '+((result.files?.length ?? 0)+1),'Claude')
          ctx.guard?.()
          addFile(result,payload)
        }
        if(!bytes && !result.files?.length && !calls.length)issue ??= 'empty'
        return yield {...terminal(issue,reportedModel,inputTokens),...(Object.keys(result).length && {result}),
          ...(!issue && calls.length && {calls,continuation})}
      }
    }
    if(part){
      check((bytes+=Buffer.byteLength(part))<=4194304,'cloudStream')
      offset+=part.length
      yield {kind:'text',text:part,reportedModel}
    }
  }
  yield lost
}
