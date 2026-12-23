import { ChatCalls } from './functionCalls'
import type { ToolRound } from '../../core/toolLoop'
import { citation,type WebSource } from '../../core/results'
import { tokens } from './assets'
import { request, type IncomingMessage } from 'node:http'
import { createParser } from 'eventsource-parser'
import { positive } from '../../core/capabilities'
import type { StreamEvent } from '../../core/connections'
import { check, Fault } from '../../core/errors'
import { object, studioPort } from '../guards'
import { rejectedRequest, rejectsEffort } from './localMetadata'

type Endpoint = '/api/health' | '/api/models/local' | '/api/models/cached-gguf' | '/api/models/cached-models'
  | `/api/models/gguf-variants?repo_id=${string}`
  | '/api/inference/status' | '/api/inference/load' | '/v1/models' | '/v1/chat/completions'
  | '/api/inference/load-progress' | '/api/v1/models'

// No renderer-provided URLs, proxy resolution, redirects, cookies or automatic retries.
function call(port: number, path: Endpoint, key?: string, body?: object, signal?: AbortSignal) {
  check(studioPort(port), 'studioService')
  const data = body && JSON.stringify(body)
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', agent: false, signal,
      headers: {
        ...(key ? { Authorization: 'Bearer ' + key } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {})
      }
    }, response => {
      const code = response.statusCode
      if (code === 200) return resolve(response)
      void rejectedRequest(body, response).then(rejected =>
        reject(new Fault(rejected ? 'reasoningRejected' : path === '/api/health' ? 'studioService' :
        code === 401 || code === 403 ? 'studioDenied' : code === 409 || code === 429 ? 'studioBusy' :
        path === '/api/inference/load' ? 'studioLoad' : 'studioError')))
    })
    req.setTimeout(path === '/api/inference/load' ? 600_000 : 300_000, () => req.destroy())
    // Only a refused connection means it is safe to consider starting a server.
    req.on('error', (e: NodeJS.ErrnoException) => reject(new Fault(
      path === '/api/health' && e.code !== 'ECONNREFUSED' ? 'studioService' : 'studioOffline')))
    req.end(data)
  })
}

function parse(text: string, requestBody?: object) {
  let result: unknown
  try { result = JSON.parse(text) } catch { /* never include server data in diagnostics */ }
  if (object(result) && !result.error) return result
  if (requestBody && rejectsEffort(requestBody, result)) throw new Fault('reasoningRejected')
  throw new Fault(requestBody ? 'studioStream' : 'studioService')
}

export async function studioJSON(port: number, path: Endpoint, key?: string, body?: object) {
  const timeout = path === '/api/inference/load' ? 600_000 : path === '/api/health' ? 4000 : 20_000
  const response = await call(port, path, key, body, AbortSignal.timeout(timeout))
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of response) {
      size += chunk.length
      check(size <= 16 * 1024 * 1024, 'studioService')
      chunks.push(chunk)
    }
  } catch { throw new Fault(path === '/api/health' ? 'studioService' : 'studioOffline') }
  return parse(Buffer.concat(chunks).toString('utf8'))
}

export async function studioHealth(port: number) {
  const result = await studioJSON(port, '/api/health')
  check(result.status === 'healthy' && result.service === 'Unsloth UI Backend', 'studioService')
}

export async function* studioChat(port: number, key: string | undefined, model: string, body: object,
                                 signal: AbortSignal,round?:ToolRound,server?:string): AsyncGenerator<StreamEvent> {
  check(!round || !server,'toolAccess')
  const calls=round && new ChatCalls(round)
  let running:string|undefined,complete=0,output:number|undefined
  const sources:WebSource[]=[]
  const response = await call(port, '/v1/chat/completions', key, body, signal)
  if (!response.headers['content-type']?.toLowerCase().startsWith('text/event-stream')) {
    response.destroy()
    throw new Fault('studioStream')
  }
  const queue: (string | null)[] = []
  const parser = createParser({
    maxBufferSize: 4 * 1024 * 1024,
    onEvent: event => queue.push(event.data),
    onError: () => queue.push(null)
  })
  let size = 0
  let reason: string | undefined
  let inputTokens: number | undefined
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for await (const chunk of response) {
    try { parser.feed(decoder.decode(chunk, { stream: true })) }
    catch { throw new Fault('studioStream') }
    for (const data of queue) {
      check(data, 'studioStream')
      if (data === '[DONE]') {
        check(reason, 'disconnected')
        const actions=calls?.finish(reason)
        const result=server || actions || output!==undefined?{result:{
          ...(sources.length && {sources}),usage:{requests:1,input:inputTokens,output}}}:{}
        if(server && (running!==undefined || !complete))yield {kind:'end',status:'incomplete',failure:'toolUnavailable',...result}
        else if(reason==='stop' || actions?.length)yield {kind:'end',status:'completed',inputTokens,...result,...(actions && {calls:actions})}
        else yield {kind:'end',status:'incomplete',inputTokens,failure:reason==='length'?'length':'reason',...result}
        return
      }
      const event = parse(data, body)
      check(!event.model || event.model === model, 'studioChanged')
      if(event.type==='tool_status' || event.type==='tool_start'||event.type==='tool_end'){
        check(server && !reason && !calls,'toolAccess')
        if(event.type==='tool_status')continue
        check(event.tool_name===server && typeof event.tool_call_id==='string','toolAccess')
        const label='Unsloth Studio · '+server
        if(event.type==='tool_start'){
          check(running===undefined && complete<8,'studioStream')
          running=event.tool_call_id
          yield {kind:'text',text:'',result:{activity:[label+' · Running']}}
        }else{
          check(running===event.tool_call_id && typeof event.result==='string' && event.result.length<=262144,'studioStream')
          running=undefined
          complete++
          if(server==='web_search')for(const match of event.result.matchAll(/https?:\/\/[^\s<>"'()\[\]]+/gi)){
            const source=citation(match[0].replace(/[.,;:!?]+$/,''),undefined,undefined,undefined,'Unsloth Studio')
            if(source)sources.push(source)
            if(sources.length>=32)break
          }
          yield {kind:'text',text:'',result:{activity:[label+' · Completed']}}
        }
        continue
      }
      if(object(event.usage)){
        inputTokens=positive(event.usage.prompt_tokens) ?? inputTokens
        output=tokens(event.usage.completion_tokens) ?? output
      }
      check(Array.isArray(event.choices), 'studioStream')
      if (!event.choices.length && event.usage) continue
      const choice = event.choices[0]
      check(!reason && event.choices.length === 1 && object(choice) && object(choice.delta), 'studioStream')
      const delta = choice.delta
      check((choice.index===undefined || choice.index===0) && !delta.function_call,'studioStream')
      if(delta.tool_calls!=null){
        check(calls,'tool')
        calls.add(delta.tool_calls)
      }
      if(choice.finish_reason==='tool_calls')check(calls,'tool')
      check(!delta.refusal, 'refused')
      if (delta.content != null) {
        const text = delta.content
        check(typeof text === 'string' && text.isWellFormed() && !text.includes('\0'), 'studioStream')
        size += Buffer.byteLength(text)
        check(size <= 4 * 1024 * 1024, 'studioStream')
        if (text) yield { kind: 'text', text }
      }
      if (typeof choice.finish_reason === 'string') reason = choice.finish_reason
    }
    queue.length = 0
  }
  throw new Fault('disconnected')
}
