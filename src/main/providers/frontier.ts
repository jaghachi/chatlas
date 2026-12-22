import type { Capabilities,Input,Issue,Route } from '../../core/contracts'
import type { StreamEvent } from '../../core/connections'
import type { Vendor } from '../../core/developer'
import { positive } from '../../core/capabilities'
import { check,Fault } from '../../core/errors'
import { cloudModelName,incompatibleType,object } from '../guards'
import { sse } from './framing'

type Row=Record<string,unknown>
type Decoder=(body:ReadableStream<Uint8Array>,secret:string)=>AsyncGenerator<StreamEvent>
type Page={ rows:unknown[];cursor?:string }
export interface Protocol {
  origin:string;version:string
  headers:(secret:string,workspace?:string)=>Record<string,string>
  list:(cursor?:string)=>string
  page:(data:Row)=>Page
  identify:(row:Row)=>unknown
  capabilities:(row:Row,id:string)=>Capabilities|undefined
  payload:(route:Route,input:readonly Input[])=>{ path:string;body:object }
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
function separate(input:readonly Input[]) {
  const system=input.filter(i=>i.role==='system').map(i=>i.content).join('\n\n')
  const messages=input.filter(i=>i.role!=='system').map(({ role,content })=>({ role,content }))
  return { system:system || undefined,messages }
}
function visible(value:unknown,secret:string):string {
  check(typeof value==='string' && value.isWellFormed() && !value.includes('\0') && !value.includes(secret),'cloudStream')
  return value
}
function model(value:unknown,key:string) { return cloudModelName(value) && !value.includes(key) ? value:undefined }
function terminal(issue?:Issue,reportedModel?:string,inputTokens?:number):StreamEvent {
  return { kind:'end',status:issue?'incomplete':'completed',failure:issue,reportedModel,inputTokens }
}
const lost:StreamEvent={ kind:'end',status:'interrupted',failure:'disconnected' }
const providerError=(event:Row):StreamEvent=>{
  const err=object(event.error)?event.error:event
  const code=err.code ?? err.type
  const failure=code==='rate_limit_error'||code===429?'rate':code==='overloaded_error'?'cloudBusy':
    code==='authentication_error'?'keyInvalid':code==='permission_error'?'apiDenied':'cloudError'
  return { kind:'end',status:'failed',failure }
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
  payload(route,input) {
    return { path:'/messages',body:{ model:route.model,stream:true,max_tokens:route.reserve,...separate(input) } }
  },
  async *decode(body,key) {
    let started=false,reason:string|undefined,reportedModel:string|undefined,inputTokens:number|undefined
    let bytes=0,tool=false,next=0
    const blocks=new Map<number,string>()
    for await (const e of sse(body)) {
      if (e.type==='error') return yield providerError(e)
      if (e.type==='ping') continue
      if (e.type==='message_start') {
        check(!started && object(e.message) && e.message.role==='assistant','cloudStream')
        started=true
        reportedModel=model(e.message.model,key)
        if (object(e.message.usage)) inputTokens=positive(e.message.usage.input_tokens)
        continue
      }
      check(started,'cloudStream')
      const index=e.index
      let part=''
      switch (e.type) {
        case 'content_block_start': {
          const block=e.content_block
          check(!reason && object(block) && typeof block.type==='string' && index===next++ && blocks.size===0,'cloudStream')
          blocks.set(index,block.type)
          if (block.type==='text') part=visible(block.text,key)
          else if (!['thinking','redacted_thinking'].includes(block.type)) tool=true
          break
        }
        case 'content_block_delta': {
          check(typeof index==='number' && blocks.has(index) && object(e.delta),'cloudStream')
          if (blocks.get(index)==='text') {
            check(e.delta.type==='text_delta','cloudStream')
            part=visible(e.delta.text,key)
          }
          break
        }
        case 'content_block_stop':
          check(typeof index==='number' && blocks.delete(index),'cloudStream')
          break
        case 'message_delta':
          check(!blocks.size && object(e.delta),'cloudStream')
          if (e.delta.stop_reason!=null) {
            check(typeof e.delta.stop_reason==='string' && !reason,'cloudStream')
            reason=e.delta.stop_reason
          }
          break
        case 'message_stop': {
          check(reason && !blocks.size,'cloudStream')
          const failure=tool || reason==='tool_use'?'tool':reason==='end_turn'?(bytes?undefined:'empty'):
            reason==='max_tokens'||reason==='model_context_window_exceeded'?'length':reason==='refusal'?'refused':'reason'
          return yield terminal(failure,reportedModel,inputTokens)
        }
      }
      if (part) {
        check((bytes+=Buffer.byteLength(part))<=4194304,'cloudStream')
        yield { kind:'text',text:part,reportedModel }
      }
    }
    yield lost
  }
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
  payload(route,input) {
    check(/^[a-zA-Z0-9][\w.-]*$/.test(route.model),'cloudModel')
    const { system,messages }=separate(input)
    return { path:'/models/'+encodeURIComponent(route.model)+':streamGenerateContent?alt=sse',body:{
      systemInstruction:system ? { parts:[{ text:system }] }:undefined,
      contents:messages.map(({ role,content })=>({ role:role==='assistant'?'model':'user',parts:[{ text:content }] })),
      generationConfig:{ candidateCount:1,maxOutputTokens:route.reserve }
    } }
  },
  async *decode(body,key) {
    let bytes=0,tool=false,reportedModel:string|undefined,inputTokens:number|undefined
    for await (const e of sse(body,false)) {
      if (e.error) return yield providerError(e)
      reportedModel=model(e.modelVersion,key) ?? reportedModel
      if (object(e.usageMetadata)) inputTokens=positive(e.usageMetadata.promptTokenCount) ?? inputTokens
      if (object(e.promptFeedback) && e.promptFeedback.blockReason) return yield terminal('promptBlocked',reportedModel)
      if (!e.candidates && e.usageMetadata) continue
      check(Array.isArray(e.candidates) && e.candidates.length===1 && object(e.candidates[0]),'cloudStream')
      const c=e.candidates[0]
      check(c.index===undefined || c.index===0,'cloudStream')
      if (c.content!==undefined) {
        check(object(c.content) && (!c.content.role || c.content.role==='model'),'cloudStream')
        const parts=c.content.parts ?? []
        check(Array.isArray(parts),'cloudStream')
        for (const part of parts) {
          check(object(part),'cloudStream')
          if (part.thought===true) continue
          if (part.functionCall || part.executableCode || part.codeExecutionResult) { tool=true;continue }
          const text=visible(part.text,key)
          check((bytes+=Buffer.byteLength(text))<=4194304,'cloudStream')
          if (text) yield { kind:'text',text,reportedModel }
        }
      }
      const reason=c.finishReason
      if (reason && reason!=='FINISH_REASON_UNSPECIFIED') {
        const failure=tool?'tool':reason==='STOP'?(bytes?undefined:'empty'):reason==='MAX_TOKENS'?'length':
          ['SAFETY','BLOCKLIST','PROHIBITED_CONTENT','SPII','RECITATION','IMAGE_SAFETY'].includes(String(reason))?'safetyStop':'reason'
        return yield terminal(failure,reportedModel,inputTokens)
      }
    }
    yield lost
  }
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
  payload(route,input) {
    return { path:'/responses',body:{ model:route.model,stream:true,store:false,input:input.map(({ role,content })=>({ role,content })) } }
  },
  async *decode(body,key) {
    let text='',refused=false,tool=false,reportedModel:string|undefined
    for await (const e of sse(body)) {
      const response=object(e.response)?e.response:undefined
      reportedModel=model(response?.model,key) ?? reportedModel
      if (e.type==='error' || e.type==='response.failed' || e.type==='response.error') return yield providerError(response ?? e)
      if (e.type==='response.refusal.delta') refused=true
      if (e.type==='response.output_text.delta') {
        const part=visible(e.delta,key)
        text+=part
        check(text.length<=4194304,'cloudStream')
        if (part) yield { kind:'text',text:part,reportedModel }
      }
      if (e.type==='response.output_item.added'||e.type==='response.output_item.done') {
        check(object(e.item),'cloudStream')
        if (!['message','reasoning'].includes(String(e.item.type))) tool=true
      }
      if (e.type==='response.incomplete') return yield terminal('length',reportedModel)
      if (e.type==='response.completed') {
        check(response?.status==='completed','cloudStream')
        if (response.output!==undefined) {
          check(Array.isArray(response.output),'cloudStream')
          let snapshot=''
          for (const item of response.output) {
            check(object(item),'cloudStream')
            if (item.type==='reasoning') continue
            if (item.type!=='message') { tool=true;continue }
            check(item.role==='assistant' && Array.isArray(item.content),'cloudStream')
            for (const part of item.content) {
              check(object(part),'cloudStream')
              if (part.type==='refusal') refused=true
              else {
                check(part.type==='output_text','cloudStream')
                snapshot+=visible(part.text,key)
              }
            }
          }
          if (snapshot) {
            check(snapshot.length<=4194304 && snapshot.startsWith(text),'cloudStream')
            if (snapshot.length>text.length) yield { kind:'text',text:snapshot.slice(text.length),reportedModel }
            text=snapshot
          }
        }
        return yield terminal(tool?'tool':refused?'refused':!text.trim()?'empty':undefined,reportedModel,
          object(response.usage)?positive(response.usage.input_tokens):undefined)
      }
    }
    yield lost
  }
}
export const protocols:Record<Vendor,Protocol>={ claude,gemini,grok }
export function validateCursor(cursor:string|undefined,seen:Set<string>,secret:string) {
  if (cursor===undefined) return
  if (!cursor || cursor.includes(secret) || cursor.length>2048 || seen.has(cursor)) throw new Fault('malformedCatalog')
  seen.add(cursor)
}
