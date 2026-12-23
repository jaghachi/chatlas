import type { Capabilities,Issue,Route } from '../../core/contracts'
import type { Vendor } from '../../core/developer'
import type { StreamEvent } from '../../core/connections'
import type { Family } from '../../core/routing'
import type { Call,ToolRound } from '../../core/toolLoop'
import { toolName } from '../../core/tools'
import { check } from '../../core/errors'
import { cloudModelName,object } from '../guards'
import type { Transport } from './http'

export type Row=Record<string,unknown>
export interface DecodeContext {
  route:Route
  tools?:ToolRound
  transport:Transport
  signal:AbortSignal
  headers:Record<string,string>
  guard?:()=>void
}
const geminiModels=new Set(['gemini-2.5-flash-lite','gemini-3-flash-preview','gemini-3.1-pro-preview',
  'gemini-3.1-flash-lite','gemini-3.5-flash-lite','gemini-3.6-flash','gemini-3.8-flash',
  'gemini-4-hydrogen','gemini-4-neon','gemini-4-carbon','gemini-helium'])
const grokModels=new Set(['grok-4.7','grok-4.20-0309-reasoning','grok-4.20-0309-non-reasoning',
  'grok-4-1-fast-reasoning','grok-4-1-fast-non-reasoning','grok-4-fast-reasoning','grok-4-fast-non-reasoning'])
function supported(raw:unknown){
  const value=object(raw)?raw.supported:raw
  return typeof value==='boolean'?value:undefined
}
// Explicit model metadata takes priority over documented snapshots. Unknown
// catalog entries can still use text, with no inferred hosted execution.
export function vendorTools(vendor:Vendor,id:string,row:Row):Capabilities{
  const caps=object(row.capabilities)?row.capabilities:row
  const server=object(caps.server_tools)?caps.server_tools:caps
  const listed=row.supported_tools ?? row.supportedTools ?? caps.supported_tools
  const choices:Family[]=[]
  function offered(keys:string[]){
    for(const key of keys){
      const value=supported(server[key]) ?? supported(caps[key]) ?? supported(row[key])
      if(value!==undefined)return value
    }
    if(Array.isArray(listed))return keys.some(k=>listed.includes(k))
  }
  function add(family:Family,keys:string[],known=false){
    if(supported(caps.server_tools)!==false && (offered(keys) ?? known))choices.push(family)
  }
  let functions=supported(caps.tools) ?? offered(['function_calling','functionCalling','function','functions'])
  if(vendor==='claude'){
    const modern=/^claude-(?:opus|sonnet|haiku)-(?:4-[56789]|5(?:-\d)?)(?:-\d{8})?$/.test(id)
    functions ??= modern || undefined
    add('search',['web_search'],modern)
    add('fetch',['web_fetch'],modern)
    add('code',['code_execution'],modern)
    add('discovery',['tool_search'],modern && !id.startsWith('claude-haiku'))
    add('connectors',['mcp'],modern)
  }else if(vendor==='gemini'){
    const methods=Array.isArray(row.supportedGenerationMethods)?row.supportedGenerationMethods:[]
    const known=geminiModels.has(id)
    functions ??= methods.includes('functionCalling') || known || undefined
    add('search',['googleSearch','google_search','web_search'],known || methods.includes('googleSearch'))
    add('fetch',['urlContext','url_context'],known || methods.includes('urlContext'))
    add('code',['codeExecution','code_execution'],known || methods.includes('codeExecution'))
    add('maps',['googleMaps','google_maps'],known || methods.includes('googleMaps'))
    add('files',['fileSearch','file_search'],known || methods.includes('fileSearch'))
  }else{
    const known=grokModels.has(id)
    functions ??= known || undefined
    add('search',['web_search'],known)
    add('social',['x_search'],known)
    add('code',['code_interpreter','code_execution'],known)
    add('images',['image_generation'],id==='grok-4.7')
    add('files',['file_search','collections_search'],known)
    add('connectors',['mcp'],known)
  }
  return {tools:functions,nativeTools:functions,hosted:choices,verifiedAt:'2026-12-23'}
}

export function visible(value:unknown,secret:string):string {
  check(typeof value==='string' && value.isWellFormed() && !value.includes('\0') && !value.includes(secret),'cloudStream')
  return value
}
export function model(value:unknown,key:string) { return cloudModelName(value) && !value.includes(key) ? value:undefined }
export function terminal(issue?:Issue,reportedModel?:string,inputTokens?:number):Extract<StreamEvent,{kind:'end'}> {
  return { kind:'end',status:issue?'incomplete':'completed',failure:issue,reportedModel,inputTokens }
}
export const lost:StreamEvent={kind:'end',status:'interrupted',failure:'disconnected'}
export const providerError=(event:Row):StreamEvent=>{
  const err=object(event.error)?event.error:event
  const code=err.code ?? err.type
  const failure=code==='rate_limit_error'||code===429?'rate':code==='overloaded_error'?'cloudBusy':
    code==='authentication_error'?'keyInvalid':code==='permission_error'?'apiDenied':'cloudError'
  return {kind:'end',status:'failed',failure}
}
export function addCall(calls:Call[],tools:ToolRound,name:unknown,id:unknown,args:unknown){
  check(typeof name==='string' && toolName.safeParse(name).success && tools.tools.some(t=>t.name===name) &&
    (id===undefined || typeof id==='string' && /^[\w.-]{1,160}$/.test(id) && !calls.some(c=>c.id===id)) &&
    object(args) && calls.length<8,'toolSchema')
  const data=JSON.stringify(args)
  check(Buffer.byteLength(data)<=16384,'toolSchema')
  calls.push({name,id,arguments:data})
}
