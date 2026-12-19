import { createParser, type EventSourceMessage } from 'eventsource-parser'
import type { StreamEvent } from '../../core/connections'
import type { Input, Issue } from '../../core/contracts'
import { check, Fault } from '../../core/errors'
import { API, json, object, request, type Transport } from './http'
import { apiModels, planModels } from './models'

function failure(value: unknown, plan: boolean, status?: number): Issue {
  const error = object(value) && object(value.error) ? value.error : value
  const code = object(error) ? error.code ?? error.type : null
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

async function accepted(response: Response, plan: boolean) {
  if (response.ok) return
  const body: unknown = await response.json().catch(() => null)
  throw new Fault(failure(body, plan, response.status))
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

async function* events(body: ReadableStream<Uint8Array>, plan: boolean): AsyncGenerator<StreamEvent> {
  let text = ''
  let bytes = 0
  let refused = false
  let reportedModel: string | undefined
  for await (const event of sse(body)) {
    const response = object(event.response) ? event.response : undefined
    if (typeof response?.model === 'string' && /^(?:gpt-|o\d)[a-zA-Z0-9._-]{1,100}$/.test(response.model)) {
      reportedModel = response.model
    }
    switch (event.type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        safeText(event.delta)
        bytes += Buffer.byteLength(event.delta)
        check(bytes <= 4 * 1024 * 1024, 'cloudStream')
        refused ||= event.type === 'response.refusal.delta'
        text += event.delta
        yield { kind: 'text', text: event.delta, reportedModel }
        break
      case 'error':
      case 'response.error':
      case 'response.failed':
        yield { kind: 'end', status: 'failed', failure: failure(response ?? event, plan), reportedModel }
        return
      case 'response.incomplete':
      case 'response.completed': {
        const completed = event.type === 'response.completed'
        check(response && response.status === (completed ? 'completed' : 'incomplete'), 'cloudStream')
        if (completed || response.output !== undefined) {
          const final = visible(response.output)
          safeText(final.text)
          check(Buffer.byteLength(final.text) <= 4 * 1024 * 1024, 'cloudStream')
          if (final.text || completed) {
            // Checkpointed partials are append-only. Never duplicate a final
            // snapshot or silently alter already displayed content.
            check(final.text.startsWith(text), 'cloudStream')
            if (final.text.length > text.length) yield { kind: 'text', text: final.text.slice(text.length), reportedModel }
            text = final.text
          }
          refused ||= final.refused
          if (final.tool) {
            yield { kind: 'end', status: 'incomplete', failure: 'tool', reportedModel }
            return
          }
        }
        const reason = object(response.incomplete_details) ? response.incomplete_details.reason : null
        const issue = refused || reason === 'content_filter' ? 'refused'
          : !completed ? (reason === 'max_output_tokens' ? 'length' : 'reason')
          : !text.trim() ? 'empty' : undefined
        yield { kind: 'end', status: issue ? 'incomplete' : 'completed', failure: issue, reportedModel }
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
    const response = await request(this.transport, API + '/models', {
      method: 'GET', headers: { Authorization: 'Bearer ' + token }, signal
    }, 20_000)
    await accepted(response, plan)
    const body = await json(response, 'catalog')
    return plan ? planModels(body) : apiModels(body)
  }

  async *stream(token: string, model: string, input: readonly Input[], signal: AbortSignal, plan = false) {
    // Exactly one fetch, with explicit history. Do not replay an uncertain POST.
    const response = await request(this.transport, API + '/responses', {
      method: 'POST', signal,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ model, input: input.map(({ role, content }) => ({ role, content })), stream: true, store: false })
    }, 10 * 60_000)
    await accepted(response, plan)
    check(response.body && /^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? ''), 'cloudStream')
    yield* events(response.body, plan)
  }
}
