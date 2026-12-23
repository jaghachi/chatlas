import { generateImage,imageModel } from './media'
import { ResponseTools,responseOptions } from './responseTools'
import type { Ask } from '../../core/reviews'
import type { Routing } from '../../core/routing'
import type { ToolRound } from '../../core/toolLoop'
import { ResponseCalls } from './functionCalls'
import { protectCredential, sse } from './framing'
import type { StreamEvent } from '../../core/connections'
import type { Input, Issue, Tuning } from '../../core/contracts'
import { check, Fault } from '../../core/errors'
import { positive } from '../../core/capabilities'
import { cloudModelName, object } from '../guards'
import { API, discardBody, json, request, type Transport } from './http'
import { apiModels, planModels, type Exclusion } from './models'

const parameterErrors = new Set(['unsupported_value', 'unsupported_parameter', 'unknown_parameter', 'invalid_parameter',
  'invalid_value', 'invalid_request_error', 'subscription_sharing_unsupported_capability'])

function failure(value: unknown, plan: boolean, status?: number, sentEffort = false): Issue {
  const error = object(value) && object(value.error) ? value.error : value
  const code = object(error) ? error.code ?? error.type : null
  // Only structured rejections for the parameter actually sent invalidate
  // the selection. Never classify by untrusted human-readable error text.
  if (sentEffort && object(error) && (status === undefined || status === 400 || status === 422)) {
    const target = error.param === 'reasoning' || error.param === 'reasoning.effort' ||
      error.param === 'reasoning_effort' || error.param === 'reasoning[effort]'
    if (code === 'unsupported_reasoning_effort' || code === 'invalid_reasoning_effort' ||
        (target && (code == null || (typeof code === 'string' && parameterErrors.has(code))))) return 'reasoningRejected'
  }
  if (plan) {
    switch (code) {
      case 'subscription_sharing_user_not_eligible': return 'planUnsupported'
      case 'subscription_sharing_usage_limit_exceeded': return 'planLimit'
      case 'subscription_sharing_usage_unavailable':
      case 'subscription_sharing_user_unavailable': return 'cloudBusy'
      case 'subscription_sharing_unsupported_capability':
        return object(error) && error.param === 'model' ? 'cloudModel' : 'planFeature'
      case 'subscription_sharing_route_not_supported': return 'planConfiguration'
      case 'chatpass_v2_scope_not_authorized':
      case 'chatpass_v2_invalid_authorization_context': return 'noPlan'
      case 'subscription_sharing_invalid_user':
      case 'invalid_api_key': return 'signIn'
      case 'token_revoked': return 'signInExpired'
      case 'insufficient_quota': return 'planLimit'
    }
  }
  switch (code) {
    case 'invalid_api_key': return 'keyInvalid'
    case 'insufficient_quota':
    case 'billing_hard_limit_reached': return 'quota'
    case 'rate_limit_exceeded':
    case 429:
    case 'rate_limit_error': return 'rate'
    case 'model_not_found':
    case 'model_not_available':
    case 'model_not_supported': return 'cloudModel'
    case 'context_length_exceeded': return 'budget'
    case 'overloaded_error':
    case 'server_error': return 'cloudBusy'
    case 'content_filter':
    case 'content_policy_violation': return 'refused'
  }
  if(code==='authentication_error')return 'keyInvalid'
  if(code==='permission_error')return 'apiDenied'
  if (status === 401) return plan ? 'signIn' : 'keyInvalid'
  if (status === 403) return plan ? 'planUnsupported' : 'apiDenied'
  if (status === 404) return 'cloudModel'
  if (status === 429) return 'rate'
  if (status && status >= 500) return 'cloudBusy'
  return 'cloudError'
}

async function accepted(response: Response, plan: boolean, sentEffort = false) {
  if (response.ok) return
  const body: unknown = await response.json().catch(() => null)
  throw new Fault(failure(body, plan, response.status, sentEffort))
}

function visible(output: unknown,hosted:ResponseTools) {
  check(Array.isArray(output), 'cloudStream')
  let text = ''
  let refused = false
  let tool = false
  for (const item of output) {
    check(object(item), 'cloudStream')
    if (item.type === 'reasoning'||hosted.accepts(item.type)) continue
    if (item.type !== 'message') { tool = true; continue }
    check(item.role === 'assistant' && Array.isArray(item.content), 'cloudStream')
    for (const part of item.content) {
      check(object(part), 'cloudStream')
      if (part.type === 'output_text' && typeof part.text === 'string') text += part.text
      else if (part.type==='refusal' && (typeof part.refusal==='string' || hosted.ctx.endpoint==='grok' && typeof part.text==='string')) {
        text += String(part.refusal ?? part.text)
        refused = true
      } else throw new Fault('cloudStream')
    }
  }
  return { text, tool, refused }
}

function safeText(value: unknown): asserts value is string {
  check(typeof value === 'string' && value.isWellFormed() && !value.includes('\0'), 'cloudStream')
}

const maxTextBytes = 4 * 1024 * 1024

export async function* responseEvents(body: ReadableStream<Uint8Array>,hosted:ResponseTools,sentEffort=false,functions=false):AsyncGenerator<StreamEvent> {
  const {token,endpoint}=hosted.ctx
  const plan=endpoint==='plan'
  const pending=functions ? new ResponseCalls(token,plan) : undefined
  let text = ''
  let bytes = 0
  let refused = false
  let tool = false
  const items = new Map<number, string>()
  let itemBytes = 0
  let reportedModel: string | undefined
  for await (const event of sse(body)) {
    const response = object(event.response) ? event.response : undefined
    if (cloudModelName(response?.model) && !response.model.includes(token)) {
      reportedModel = response.model
    }
    pending?.add(event)
    const progress=hosted.add(event)
    if(progress)yield {kind:'text',text:'',reportedModel,result:{activity:[progress]}}
    switch (event.type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        safeText(event.delta)
        bytes += Buffer.byteLength(event.delta)
        check(bytes <= maxTextBytes, 'cloudStream')
        refused ||= event.type === 'response.refusal.delta'
        text += event.delta
        yield { kind: 'text', text: event.delta, reportedModel }
        break
      case 'response.output_item.done': {
        if (!plan) break
        // Plan streams can leave response.output empty. Keep only the visible
        // snapshot of each item until the terminal event confirms the result.
        const item = visible([event.item],hosted)
        refused ||= item.refused
        tool ||= item.tool
        if (!item.text) break
        safeText(item.text)
        const index = event.output_index
        check(typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && !items.has(index), 'cloudStream')
        itemBytes += Buffer.byteLength(item.text)
        check(itemBytes <= maxTextBytes, 'cloudStream')
        items.set(index, item.text)
        break
      }
      case 'error':
      case 'response.error':
      case 'response.failed':
        yield { kind: 'end', status: 'failed', failure: failure(response ?? event, plan, undefined, sentEffort), reportedModel }
        return
      case 'response.incomplete':
      case 'response.completed': {
        const completed = event.type === 'response.completed'
        check(response && response.status === (completed ? 'completed' : 'incomplete'), 'cloudStream')
        let snapshot: string | undefined
        const output = response.output
        if (plan && (output === undefined || (Array.isArray(output) && !output.length))) {
          if (items.size) {
            snapshot = [...items].sort(([a], [b]) => a - b).map(([, value]) => value).join('')
            // An incomplete response may have deltas for a still-open item.
            if (!completed && text.startsWith(snapshot)) snapshot = undefined
          }
        } else if (completed || output !== undefined) {
          const final = visible(output,hosted)
          snapshot = final.text
          refused ||= final.refused
          tool ||= final.tool
        }
        if (snapshot !== undefined && (snapshot || completed)) {
          // Checkpointed partials are append-only. Never duplicate a final
          // snapshot or silently alter already displayed content.
          safeText(snapshot)
          check(Buffer.byteLength(snapshot) <= maxTextBytes && snapshot.startsWith(text), 'cloudStream')
          if (snapshot.length > text.length) yield { kind: 'text', text: snapshot.slice(text.length), reportedModel }
          text = snapshot
        }
        const result=await hosted.finish(response,completed && !refused)
        const structured = completed && !refused ? pending?.finish(output,hosted.accepts) : undefined
        if(hosted.failed){
          yield {kind:'end',status:'incomplete',failure:'toolUnavailable',reportedModel,...result}
          return
        }
        if(hosted.approvals.length){
          check(!structured?.calls.length && !tool && !refused && completed,'tool')
          yield {kind:'end',status:'completed',reportedModel,...result}
          return
        }
        if (structured?.calls.length) {
          yield { kind:'end',status:'completed',reportedModel,...structured,...result }
          return
        }
        if (tool) {
          yield { kind: 'end', status: 'incomplete', failure: 'tool', reportedModel,...result }
          return
        }
        const reason = object(response.incomplete_details) ? response.incomplete_details.reason : null
        const issue = refused || reason === 'content_filter' ? 'refused'
          : !completed ? (reason === 'max_output_tokens' ? 'length' : 'reason')
          : !text.trim() && !result.result?.files?.length && !(hosted.ctx.routing?.required && result.result?.sources?.length) ? 'empty' : undefined
        const inputTokens = object(response.usage) && positive(response.usage.input_tokens)
        yield { kind: 'end', status: issue ? 'incomplete' : 'completed', failure: issue, reportedModel,
          ...(inputTokens && { inputTokens }),...result }
        return
      }
      // Lifecycle events and hidden reasoning never become visible text.
    }
  }
  yield { kind: 'end', status: 'interrupted', failure: 'disconnected', reportedModel }
}

export class Responses {
  constructor(private readonly transport: Transport = fetch,private readonly ask?:Ask) {}

  async models(token: string, signal: AbortSignal, plan = false) {
    return (await this.discover(token, signal, plan)).choices
  }

  async discover(token: string, signal: AbortSignal, plan: boolean) {
    const rows: unknown[] = []
    const cursors = new Set<string>()
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
    let query = ''
    for (;;) {
      const response = await request(this.transport, API + '/models' + query, {
        method: 'GET', headers: { Authorization: 'Bearer ' + token }, signal: deadline
      }, 20_000)
      await accepted(response, plan)
      const body = await json(response, 'malformedCatalog')
      const page = plan ? body.models : body.data
      check(Array.isArray(page) && !body.error, 'malformedCatalog')
      for (const row of page) rows.push(row)
      if (plan || body.has_more === undefined || body.has_more === false) break
      const cursor = body.last_id
      check(body.has_more === true && page.length && typeof cursor === 'string' && cursor.length &&
        cursor.length <= 512 && cursor.isWellFormed() && !cursors.has(cursor), 'malformedCatalog')
      cursors.add(cursor)
      query = '?after=' + encodeURIComponent(cursor)
    }
    const excluded: Exclusion[] = []
    const images=plan?[]:[...new Set(rows.flatMap(row=>object(row) && typeof row.id==='string' && imageModel('openai',row.id,row)?[row.id]:[]))]
    const choices = plan ? planModels({ models: rows }, excluded) : apiModels({ data: rows }, excluded).filter(c=>!images.includes(c.id))
    // A malformed catalog might reflect the submitted credential in a
    // normally public field. Never persist or forward reflected secrets.
    if (token.length >= 10) check(!JSON.stringify([choices, excluded,images]).includes(token), 'malformedCatalog')
    return { choices, excluded:excluded.filter(row=>!images.includes(row.id)),images, returned: rows.length }
  }

  image(profile:import('../../core/contracts').Profile,model:string,prompt:string,token:string,signal:AbortSignal,guard:()=>void){
    check(profile.destination===API && profile.provider==='openai','profile')
    return generateImage(this.transport,profile,model,prompt,{Authorization:'Bearer '+token},token,
      signal,guard,response=>accepted(response,false))
  }

  async *stream(token:string,model:string,input:readonly Input[],signal:AbortSignal,plan=false,tuning?:Tuning,round?:ToolRound,
      routing?:Routing,guard?:()=>void,origin=plan?'ChatGPT sign-in':'OpenAI API'):AsyncGenerator<StreamEvent>{
    const endpoint=plan?'plan':'openai'
    const {options,history}=responseOptions(endpoint,round,routing)
    const messages:unknown[]=[...input.map(({role,content})=>({role:plan && role==='system'?'developer':role,content})),...history]
    const authorized=new Set<string>(),seen=new Set<string>()
    let offset=0
    // A second POST is only a continuation with a reviewed MCP response.
    // Stop on transport ambiguity. Never replay a previous approval.
    for(;;){
      const hosted=new ResponseTools({endpoint,origin,signal,token,transport:this.transport,routing,
        ask:this.ask,guard,authorized,seen,offset})
      signal.throwIfAborted()
      guard?.()
      try{
        const response=await request(this.transport,API+'/responses',{
          method:'POST',signal,
          headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'text/event-stream'},
          body:JSON.stringify({model,input:messages,stream:true,store:false,...options,
            reasoning:tuning?.effort?{effort:tuning.effort}:undefined,
            ...(!plan && {max_output_tokens:tuning?.limit,temperature:tuning?.temperature,top_p:tuning?.topP})})
        },600_000)
        await accepted(response,plan,!!tuning?.effort)
        // Some valid plan streams have no Content-Type header.
        const type=response.headers.get('content-type')?.split(';',1)[0]?.trim().toLowerCase()
        if(!response.body || type!=='text/event-stream' && !(plan && type===undefined)){
          await discardBody(response)
          throw new Fault('cloudStream')
        }
        const events=responseEvents(response.body,hosted,!!tuning?.effort,!!round)
        for await(const event of protectCredential(events,token)){
          signal.throwIfAborted()
          if(event.kind==='text'){
            offset+=event.text.length
            yield event
            continue
          }
          if(authorized.size)throw new Fault('toolUncertain')
          if(!hosted.approvalOutput){
            yield event
            return
          }
          check(event.status==='completed' && !event.failure,'cloudStream')
          yield {kind:'text',text:'',result:event.result}
        }
      }catch(error){
        if(authorized.size)throw new Fault('toolUncertain')
        throw error
      }
      check(hosted.approvalOutput && seen.size<8,'cloudStream')
      messages.push(...await hosted.review(hosted.approvalOutput))
    }
  }
}
