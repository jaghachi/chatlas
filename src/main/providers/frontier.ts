import { claudeEvents,claudePayload } from './claude'
import { geminiEvents,geminiPayload } from './gemini'
import { responseEvents } from './responses'
import { ResponseTools,responseOptions } from './responseTools'
import type { DecodeContext } from './vendorTools'
import type { ToolRound } from '../../core/toolLoop'
import type { Capabilities,Input,Route } from '../../core/contracts'
import type { StreamEvent } from '../../core/connections'
import type { Vendor } from '../../core/developer'
import { positive } from '../../core/capabilities'
import { check,Fault } from '../../core/errors'
import { cloudModelName,incompatibleType,object } from '../guards'

type Row=Record<string,unknown>
type Decoder=(body:ReadableStream<Uint8Array>,secret:string,ctx?:DecodeContext)=>AsyncGenerator<StreamEvent>
type Page={ rows:unknown[];cursor?:string }
export interface Protocol {
  origin:string;version:string
  headers:(secret:string,workspace?:string)=>Record<string,string>
  list:(cursor?:string)=>string
  page:(data:Row)=>Page
  identify:(row:Row)=>unknown
  capabilities:(row:Row,id:string)=>Capabilities|undefined
  payload:(route:Route,input:readonly Input[],round?:ToolRound)=>{ path:string;body:object;headers?:Record<string,string> }
  decode:Decoder
}
const bearer=(key:string)=>({ Authorization:'Bearer '+key })
const compatible=(items:unknown)=>!Array.isArray(items) || items.some(v=>String(v).toLowerCase()==='text')
export function eligible(row:Row) {
  return !(incompatibleType(row) || row.streaming===false || row.supports_streaming===false || row.available===false ||
    row.lifecycle==='retired' || row.retired===true || row.status==='disabled' ||
    !compatible(row.input_modalities ?? row.inputModalities) || !compatible(row.output_modalities ?? row.outputModalities))
}
function limits(input:unknown,output:unknown) {
  const maxInput=positive(input),maxOutput=positive(output)
  return { providerContext:maxInput,maxInput,maxOutput }
}
const claude:Protocol={
  origin:'https://api.anthropic.com/v1',version:'2026-10-21',
  headers:(key,workspace)=>({ ...bearer(key),'anthropic-version':'2026-10-21',...(workspace && { 'anthropic-workspace-id':workspace }) }),
  list:cursor=>'/models?limit=100'+(cursor?'&after_id='+encodeURIComponent(cursor):''),
  page:data=>{
    check(Array.isArray(data.data) && (!data.has_more || cloudModelName(data.last_id)),'malformedCatalog')
    return { rows:data.data,cursor:data.has_more ? String(data.last_id):undefined }
  },
  identify:row=>row.id,
  capabilities(row) {
    if (row.type && row.type!=='model') return
    const features=object(row.capabilities) ? row.capabilities : {}
    if (features.messages===false || features.streaming===false) return
    return { endpoint:'messages',...limits(row.max_input_tokens,row.max_tokens),outputLimit:true,
      nativeTools:object(features.tools) ? features.tools.supported===true:undefined,
      reference:'https://platform.claude.com/docs/en/api/models/list' }
  },
  payload:claudePayload,decode:claudeEvents
}

const gemini:Protocol={
  origin:'https://generativelanguage.googleapis.com/v1beta',version:'v1beta',
  headers:key=>({ 'x-goog-api-key':key }),
  list:cursor=>'/models?pageSize=100'+(cursor?'&pageToken='+encodeURIComponent(cursor):''),
  page:data=>{
    check(Array.isArray(data.models) && (!data.nextPageToken || typeof data.nextPageToken==='string'),'malformedCatalog')
    return { rows:data.models,cursor:data.nextPageToken?String(data.nextPageToken):undefined }
  },
  identify:row=>typeof row.name==='string'?row.name.replace(/^models\//,''):undefined,
  capabilities(row,id) {
    const methods=row.supportedGenerationMethods
    if (!/^[\w.-]+$/.test(id) || !Array.isArray(methods) ||
      !methods.some(m=>m==='generateContent'||m==='streamGenerateContent') ||
      /(?:^|-)(?:tts|embedding|live|native-audio|image|veo)(?:-|$)/i.test(id)) return
    return { endpoint:'generateContent',...limits(row.inputTokenLimit,row.outputTokenLimit),outputLimit:true,
      nativeTools:methods.includes('functionCalling') || undefined,reference:'https://aistudio.google.com/api-reference/models' }
  },
  payload:geminiPayload,decode:geminiEvents
}

const grok:Protocol={
  origin:'https://api.grok.com/v1',version:'v1/responses',headers:bearer,
  list:cursor=>'/models'+(cursor?'?after='+encodeURIComponent(cursor):''),
  page:data=>{
    check(Array.isArray(data.data) && (!data.has_more || cloudModelName(data.last_id)),'malformedCatalog')
    return { rows:data.data,cursor:data.has_more ? String(data.last_id):undefined }
  },
  identify:row=>row.id,
  capabilities(row,id) {
    if (row.object && row.object!=='model' || /(?:^|-)(?:embed(?:ding)?|imagine|tts|voice|stt|video|audio)(?:-|$)/i.test(id)) return
    if (!Array.isArray(row.output_modalities) && typeof row.completion_text_token_price!=='number' &&
      !/^grok(?:-|$)/i.test(id) && row.text_generation!==true) return
    return { endpoint:'responses',...limits(row.context_length,row.max_output_tokens),
      nativeTools:typeof row.function_calling==='boolean' ? row.function_calling:undefined,
      reference:'https://docs.grok.com/developers/rest-api-reference/inference/models' }
  },
  payload(route,input,round){
    const {options,history}=responseOptions('grok',round,route.routing)
    return {path:'/responses',body:{model:route.model,stream:true,store:false,
      input:[...input.map(({role,content})=>({role,content})),...history],...options}}
  },
  async *decode(body,key,ctx){
    const hosted=new ResponseTools({endpoint:'grok',origin:'Grok',transport:ctx?.transport ?? fetch,
      signal:ctx?.signal ?? new AbortController().signal,token:key,guard:ctx?.guard,offset:0,
      authorized:new Set(),seen:new Set(),routing:ctx?.route.routing})
    yield* responseEvents(body,hosted,false,!!ctx?.tools)
  }
}
export const protocols:Record<Vendor,Protocol>={ claude,gemini,grok }
export function validateCursor(cursor:string|undefined,seen:Set<string>,secret:string) {
  if (cursor===undefined) return
  if (!cursor || cursor.includes(secret) || cursor.length>2048 || seen.has(cursor)) throw new Fault('malformedCatalog')
  seen.add(cursor)
}
