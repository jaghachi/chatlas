import { createParser, type EventSourceMessage } from 'eventsource-parser'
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
    case 'rate_limit_error': return 'rate'
    case 'model_not_found':
    case 'model_not_available':
    case 'model_not_supported': return 'cloudModel'
    case 'context_length_exceeded': return 'budget'
    case 'server_error': return 'cloudBusy'
    case 'content_filter':
    case 'content_policy_violation': return 'refused'
  }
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

async function* sse(body: ReadableStream<Uint8Array>) {
  const queue: (EventSourceMessage | null)[] = []
  const parser = createParser({
    maxBufferSize: 8 * 1024 * 1024,
    onEvent: event => queue.push(event),
    onError: () => queue.push(null)
  })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const reader = body.getReader()
  try {
    while (true) {
      // Network/read errors are interruptions. A well-framed but invalid
      // provider event is a failure. Preserve text preceding either one.
      const { value, done } = await reader.read()
      try { parser.feed(decoder.decode(value, { stream: !done })) }
      catch { queue.push(null) }
      for (const event of queue) {
        check(event, 'cloudStream')
        if (event.data === '[DONE]') return
        let data: unknown
        try { data = JSON.parse(event.data) } catch { throw new Fault('cloudStream') }
        check(object(data) && typeof data.type === 'string' &&
          (!event.event || event.event === 'message' || event.event === data.type), 'cloudStream')
        yield data
      }
      queue.length = 0
      if (done) return
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function visible(output: unknown) {
  check(Array.isArray(output), 'cloudStream')
  let text = ''
  let refused = false
  let tool = false
  for (const item of output) {
    check(object(item), 'cloudStream')
    if (item.type === 'reasoning') continue
    if (item.type !== 'message') { tool = true; continue }
    check(item.role === 'assistant' && Array.isArray(item.content), 'cloudStream')
    for (const part of item.content) {
      check(object(part), 'cloudStream')
      if (part.type === 'output_text' && typeof part.text === 'string') text += part.text
      else if (part.type === 'refusal' && typeof part.refusal === 'string') {
        text += part.refusal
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

async function* events(body: ReadableStream<Uint8Array>, plan: boolean, sentEffort: boolean, token: string): AsyncGenerator<StreamEvent> {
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
        const item = visible([event.item])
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
          const final = visible(output)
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
        if (tool) {
          yield { kind: 'end', status: 'incomplete', failure: 'tool', reportedModel }
          return
        }
        const reason = object(response.incomplete_details) ? response.incomplete_details.reason : null
        const issue = refused || reason === 'content_filter' ? 'refused'
          : !completed ? (reason === 'max_output_tokens' ? 'length' : 'reason')
          : !text.trim() ? 'empty' : undefined
        const inputTokens = object(response.usage) && positive(response.usage.input_tokens)
        yield { kind: 'end', status: issue ? 'incomplete' : 'completed', failure: issue, reportedModel,
          ...(inputTokens && { inputTokens }) }
        return
      }
      // Lifecycle events and hidden reasoning never become visible text.
    }
  }
  yield { kind: 'end', status: 'interrupted', failure: 'disconnected', reportedModel }
}

export class Responses {
  constructor(private readonly transport: Transport = fetch) {}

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
    const choices = plan ? planModels({ models: rows }, excluded) : apiModels({ data: rows }, excluded)
    // A malformed catalog might reflect the submitted credential in a
    // normally public field. Never persist or forward reflected secrets.
    if (token.length >= 10) check(!JSON.stringify([choices, excluded]).includes(token), 'malformedCatalog')
    return { choices, excluded, returned: rows.length }
  }

  async *stream(token: string, model: string, input: readonly Input[], signal: AbortSignal, plan = false, tuning?: Tuning) {
    // Exactly one fetch, with explicit history. Do not replay an uncertain POST.
    const response = await request(this.transport, API + '/responses', {
      method: 'POST', signal,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ model, input: input.map(({ role, content }) =>
        ({ role: plan && role === 'system' ? 'developer' : role, content })), stream: true, store: false,
        reasoning: tuning?.effort ? { effort: tuning.effort } : undefined,
        ...(!plan && { max_output_tokens: tuning?.limit, temperature: tuning?.temperature, top_p: tuning?.topP }) })
    }, 10 * 60_000)
    const sentEffort = Boolean(tuning?.effort)
    await accepted(response, plan, sentEffort)
    // The ChatGPT plan route can omit Content-Type on a valid SSE response.
    // An explicit incompatible type is still an error on either route.
    const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (!response.body || (type !== 'text/event-stream' && !(plan && type === undefined))) {
      await discardBody(response)
      throw new Fault('cloudStream')
    }
    yield* events(response.body, plan, sentEffort, token)
  }
}
