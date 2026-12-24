import type { StreamEvent } from '../../core/connections'
import { textTurns } from './history'
import type { Input,Issue,Route } from '../../core/contracts'
import { check } from '../../core/errors'
import { citation,webLink,type ResultPart,type WebSource } from '../../core/results'
import { familyNames,googleConflict,type Family } from '../../core/routing'
import type { Call,ToolRound } from '../../core/toolLoop'
import { object } from '../guards'
import { addFile,imageFile,tokens } from './assets'
import { sse } from './framing'
import { addCall,lost,model,providerError,terminal,visible,type DecodeContext,type Row } from './vendorTools'

export function geminiPayload(route:Route,input:readonly Input[],round?:ToolRound){
  check(/^[a-zA-Z0-9][\w.-]*$/.test(route.model),'cloudModel')
  const system=input.filter(i=>i.role==='system').map(i=>i.content).join('\n\n')
  const contents:Row[]=textTurns(input).map(({role,parts})=>({
    role:role==='assistant'?'model':'user',parts:parts.map(text=>({text}))}))
  const {native=[],resources}=route.routing ?? {}
  check(!googleConflict(route.model,native,!!round),'toolUnavailable')
  const tools:Row[]=[]
  if(native.includes('search'))tools.push({googleSearch:{}})
  if(native.includes('fetch'))tools.push({urlContext:{}})
  if(native.includes('maps'))tools.push({googleMaps:{}})
  if(native.includes('code'))tools.push({codeExecution:{}})
  if(native.includes('files')){
    check(resources?.stores?.length && !tools.length,'toolUnavailable')
    tools.push({fileSearch:{fileSearchStoreNames:resources.stores}})
  }
  if(round){
    if(round.tools.length)tools.push({functionDeclarations:round.tools.map(t=>({name:t.name,description:t.description,parametersJsonSchema:t.inputSchema}))})
    for(const step of round.history){
      check(step.continuation?.length,'toolSchema')
      contents.push({role:'model',parts:step.continuation},{role:'user',parts:step.calls.map((call,i)=>({
        functionResponse:{name:call.name,...(call.id && {id:call.id}),response:JSON.parse(step.outputs[i]!)}}))})
    }
  }
  return {path:'/models/'+encodeURIComponent(route.model)+':streamGenerateContent?alt=sse',body:{
    systemInstruction:system?{parts:[{text:system}]}:undefined,contents,...(tools.length && {tools}),
    ...(round && native.length && {toolConfig:{includeServerSideToolInvocations:true}}),
    generationConfig:{candidateCount:1,maxOutputTokens:route.reserve}}}
}

const googleTypes:Record<string,Family>={GOOGLE_SEARCH_WEB:'search',GOOGLE_SEARCH_IMAGE:'search',
  URL_CONTEXT:'fetch',GOOGLE_MAPS:'maps',FILE_SEARCH:'files'}
const plain=(s:string)=>s.replaceAll('&amp;','&').replaceAll('&quot;','"').replaceAll('&#39;',"'")
function suggestions(entry:Row){
  const links:WebSource[]=[]
  function add(title:unknown,url:unknown){
    const href=webLink(url)
    if(!href || !/^https:\/\/(?:[\w-]+\.)*(?:google\.com|googleapis\.com)\//i.test(href))return
    const s=citation(href,title,undefined,undefined,'Google Search')
    if(s && links.length<5 && !links.some(v=>v.url===s.url))links.push(s)
  }
  // Treat the provider's HTML as inert data. Extract only the supplied
  // suggestions. Never load remote assets or scripts in the workspace.
  if(typeof entry.sdkBlob==='string' && entry.sdkBlob.length<=131072)try{
    const data:unknown=JSON.parse(Buffer.from(entry.sdkBlob,'base64').toString('utf8'))
    if(Array.isArray(data))for(const row of data)if(Array.isArray(row))add(row[0],row[1])
  }catch{/* Try the documented anchor markup. */}
  if(!links.length && typeof entry.renderedContent==='string' && entry.renderedContent.length<=131072){
    const html=entry.renderedContent
    for(const [,url,title] of html.matchAll(/<a\b[^>]{0,8192}?\bhref=["']([^"'<>]+)["'][^>]*>([\s\S]*?)<\/a>/gi))
      add(plain(title!.replace(/<[^>]+>/g,'')).trim(),plain(url!))
  }
  return links
}

function segmentRange(segment:Row,text:string,parts:{text:string;offset:number}[]){
  const start=tokens(segment.startIndex) ?? 0,end=tokens(segment.endIndex)
  const specified=typeof segment.text==='string'?segment.text:undefined
  // Google ranges refer to UTF-8 bytes in one Part, while the renderer uses
  // UTF-16 offsets over the concatenation of every visible text delta.
  const part=parts[tokens(segment.partIndex) ?? 0]
  for(const p of [part,{text,offset:0}]){
    if(!p || !end || start>=end || end>Buffer.byteLength(p.text))continue
    const bytes=Buffer.from(p.text)
    const before=bytes.subarray(0,start).toString()
    const value=bytes.subarray(start,end).toString()
    if(Buffer.byteLength(before)!==start || value.includes('\ufffd') || specified && value!==specified)continue
    return {start:p.offset+before.length,end:p.offset+before.length+value.length}
  }
  if(specified && text.indexOf(specified)>=0 && text.indexOf(specified)===text.lastIndexOf(specified))
    return {start:text.indexOf(specified),end:text.indexOf(specified)+specified.length}
}

class Grounding {
  readonly chunks:Row[]=[]
  readonly supports:Row[]=[]
  readonly queries=new Set<string>()
  readonly families=new Set<Family>()
  readonly links:WebSource[]=[]
  readonly labels=new Set<string>()
  readonly suggestions:WebSource[]=[]
  add(candidate:Row){
    const meta=candidate.groundingMetadata
    if(object(meta)){
      if(Array.isArray(meta.groundingChunks))for(const row of meta.groundingChunks){
        check(object(row) && this.chunks.length<2048,'cloudStream')
        this.chunks.push(row)
        if(row.maps)this.families.add('maps')
        if(row.web)this.families.add('search')
        if(row.retrievedContext)this.families.add('files')
      }
      if(Array.isArray(meta.groundingSupports))for(const row of meta.groundingSupports){
        check(object(row) && this.supports.length<2048,'cloudStream')
        this.supports.push(row)
      }
      if(Array.isArray(meta.webSearchQueries))for(const q of meta.webSearchQueries)
        if(typeof q==='string' && q.length<=4096 && this.queries.size<100)this.queries.add(q)
      if(this.queries.size||meta.searchEntryPoint)this.families.add('search')
      if(object(meta.searchEntryPoint))this.suggestions.push(...suggestions(meta.searchEntryPoint))
    }
    const urls=candidate.urlContextMetadata
    if(object(urls) && Array.isArray(urls.urlMetadata)){
      this.families.add('fetch')
      for(const row of urls.urlMetadata.slice(0,100))if(object(row)){
        const source=citation(row.retrievedUrl,undefined,undefined,undefined,'Gemini URL context')
        if(source && this.links.length<100 && row.urlRetrievalStatus==='URL_RETRIEVAL_STATUS_SUCCESS')this.links.push(source)
      }
    }
  }
  finish(result:ResultPart,text:string,parts:{text:string;offset:number}[]){
    const seen=new Set<number>()
    const mark=(index:number,range?:{start:number;end:number})=>{
      const row=this.chunks[index]
      if(!row || this.links.length>=100)return
      const ref=row.web ?? row.maps ?? row.retrievedContext
      if(!object(ref))return
      seen.add(index)
      const origin=row.maps?'Google Maps':row.web?'Google Search':'Gemini file search'
      const source=citation(ref.uri ?? ref.googleMapsUri,ref.title,range?.start,range?.end,origin)
      if(source)this.links.push(source)
      else if(row.retrievedContext && typeof ref.title==='string')this.labels.add('File source · '+ref.title.slice(0,256))
    }
    for(const support of this.supports){
      if(!object(support.segment) || !Array.isArray(support.groundingChunkIndices))continue
      const range=segmentRange(support.segment,text,parts)
      for(const index of support.groundingChunkIndices.slice(0,100))if(typeof index==='number')mark(index,range)
    }
    for(const i of this.chunks.keys())if(!seen.has(i))mark(i)
    if(this.families.has('search')){
      this.labels.add('Google Search')
      const count=this.queries.size
      if(count)(result.activity ??= []).push('Google Search · '+count+(count===1?' query shown':' queries shown'))
    }
    if(this.families.has('maps'))this.labels.add('Google Maps')
    if(this.families.has('search') || this.families.has('maps'))result.grounded=true
    if(this.labels.size)result.attribution=[...this.labels].slice(0,24)
    if(this.links.length || this.suggestions.length)result.sources=[...this.suggestions.slice(0,5),...this.links].slice(0,100)
  }
}

export async function* geminiEvents(body:ReadableStream<Uint8Array>,key:string,ctx?:DecodeContext):AsyncGenerator<StreamEvent>{
  let text='',bytes=0,continuationSize=0,reportedModel:string|undefined,issue:Issue|undefined
  const calls:Call[]=[],continuation:Row[]=[],parts:{text:string;offset:number}[]=[]
  const result:ResultPart={},grounding=new Grounding()
  const {native=[],required}=ctx?.route.routing ?? {}
  const pending=new Map<string,Family>()
  const used=new Set<string>()
  for await(const event of sse(body,false)){
    if(event.error)return yield providerError(event)
    reportedModel=model(event.modelVersion,key) ?? reportedModel
    const usage=event.usageMetadata
    if(object(usage))result.usage={input:tokens(usage.promptTokenCount),output:tokens(usage.candidatesTokenCount),
      cached:tokens(usage.cachedContentTokenCount),reasoning:tokens(usage.thoughtsTokenCount),requests:1}
    if(object(event.promptFeedback) && event.promptFeedback.blockReason)return yield terminal('promptBlocked',reportedModel)
    if(!event.candidates && usage)continue
    check(Array.isArray(event.candidates) && event.candidates.length===1 && object(event.candidates[0]),'cloudStream')
    const c=event.candidates[0]
    check(c.index===undefined || c.index===0,'cloudStream')
    grounding.add(c)
    if(c.content!==undefined){
      check(object(c.content) && (!c.content.role || c.content.role==='model'),'cloudStream')
      const values=c.content.parts ?? []
      check(Array.isArray(values),'cloudStream')
      for(const p of values){
        check(object(p),'cloudStream')
        if(ctx?.tools){
          check((continuationSize+=Buffer.byteLength(JSON.stringify(p)))<=4194304,'toolBudget')
          // Preserve exact thought signatures, tool replies and call order only
          // until the next request to this model. These never reach a card.
          continuation.push(p)
        }
        if(p.thought===true)continue
        if(p.functionCall!==undefined){
          if(!ctx?.tools){issue='tool';continue}
          check(object(p.functionCall),'toolSchema')
          const {name,id,args}=p.functionCall
          addCall(calls,ctx.tools,name,id,args ?? {})
        }else if(p.toolCall || p.toolResponse){
          const action=p.toolCall ?? p.toolResponse
          check(object(action) && typeof action.toolType==='string' && Object.hasOwn(googleTypes,action.toolType),'tool')
          const family=googleTypes[action.toolType]!
          check(native.includes(family),'tool')
          if(typeof action.id==='string'){
            if(p.toolCall){
              check(!used.has(action.id) && used.size<128,'cloudStream')
              pending.set(action.id,family);used.add(action.id)
            }else{
              check(pending.get(action.id)===family,'cloudStream')
              pending.delete(action.id)
            }
          }
          grounding.families.add(family)
          if(p.toolCall)yield {kind:'text',text:'',result:{activity:[familyNames[family]+' · Gemini']}}
        }else if(p.executableCode || p.codeExecutionResult){
          if(!native.includes('code')){issue='tool';continue}
          if(p.executableCode)yield {kind:'text',text:'',result:{activity:['Code execution · Gemini']}}
          if(object(p.codeExecutionResult)){
            if(p.codeExecutionResult.outcome!=='OUTCOME_OK')issue='toolUnavailable'
            grounding.families.add('code')
          }
        }else if(object(p.inlineData)){
          check(native.includes('code') && typeof p.inlineData.mimeType==='string' && p.inlineData.mimeType.startsWith('image/'),'tool')
          addFile(result,imageFile(p.inlineData.data,'Gemini'))
        }else if(p.text!==undefined){
          const delta=visible(p.text,key)
          check((bytes+=Buffer.byteLength(delta))<=4194304,'cloudStream')
          parts.push({text:delta,offset:text.length})
          text+=delta
          if(delta)yield {kind:'text',text:delta,reportedModel}
        }else check(typeof p.thoughtSignature==='string','cloudStream')
      }
    }
    const reason=c.finishReason
    if(reason && reason!=='FINISH_REASON_UNSPECIFIED'){
      grounding.finish(result,text,parts)
      if(reason!=='STOP')issue=reason==='MAX_TOKENS'?'length':
        ['SAFETY','BLOCKLIST','PROHIBITED_CONTENT','SPII','RECITATION','IMAGE_SAFETY'].includes(String(reason))?'safetyStop':'reason'
      else if(pending.size || required && !grounding.families.has(required))issue='toolUnavailable'
      else if(!text.trim() && !calls.length && !result.files?.length)issue ??= 'empty'
      return yield {...terminal(issue,reportedModel,result.usage?.input),...(Object.keys(result).length && {result}),
        ...(!issue && calls.length && {calls,continuation})}
    }
  }
  yield lost
}
