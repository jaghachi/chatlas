import { LOCAL, type Provider, type StreamEvent } from '../../core/connections'
import type { Input, Route } from '../../core/contracts'
import { Fault, check } from '../../core/errors'
import { loopback, metadata, object, parseObject, type Transport } from './loopback'

function localName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 240
    && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)*(:[a-zA-Z0-9][a-zA-Z0-9_.+-]*)?$/.test(name)
    && !/(^|[:/._-])cloud([:/._-]|$)/i.test(name)
}

function remote(model: Record<string, unknown>) {
  return Boolean(model.remote_host || model.remote_model || model.remote || model.cloud
    || (object(model.details) && (model.details.remote_host || model.details.remote_model)))
}

function installed(entry: unknown): entry is { name: string; digest: string } {
  return object(entry) && !remote(entry) && localName(entry.name)
    && (!entry.model || entry.model === entry.name)
    && typeof entry.digest === 'string' && /^[0-9a-f]{64}$/i.test(entry.digest)
    && typeof entry.size === 'number' && entry.size > 0
    && (entry.capabilities === undefined || (Array.isArray(entry.capabilities) && entry.capabilities.includes('completion')))
}

// Ollama accepts an explicit source suffix, e.g. qwen2.5:0.5b:local.
// Even if a tag is replaced after validation the server cannot follow a cloud alias.
function localRef(name: string) {
  check(localName(name), 'remote')
  return name + ':local'
}

function budget(info: Record<string, unknown>) {
  const metadata = info.model_info
  const architecture = object(metadata) && metadata['general.architecture']
  const trained = object(metadata) && typeof architecture === 'string' ? metadata[architecture + '.context_length'] : undefined
  const served = info.serving_context_length
  const details = object(info.details) ? info.details.context_length : undefined
  const configured = typeof info.parameters === 'string'
    ? Number(info.parameters.match(/^num_ctx\s+(\d+)\s*$/m)?.[1]) : undefined
  const limits = [served, trained, details, configured].filter((x): x is number =>
    typeof x === 'number' && Number.isSafeInteger(x) && x > 0)
  check(limits.length, 'unknownBudget')
  const context = Math.min(...limits, 16384)
  const reserve = Math.min(2048, Math.floor(context / 4))
  const overhead = [info.template, info.system].reduce<number>((n, value) =>
    n + (typeof value === 'string' ? Buffer.byteLength(value) : 0), 0)
  return { context, reserve, overhead }
}

function decode(decoder: TextDecoder, bytes?: Uint8Array) {
  try { return decoder.decode(bytes, { stream: !!bytes }) }
  catch { throw new Fault('stream') }
}

async function* records(chunks: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const maxLength = 1024 * 1024
  let buffer = ''
  for await (const chunk of chunks) {
    buffer += decode(decoder, chunk)
    let offset = 0
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n', offset)) {
      check(end - offset <= maxLength, 'stream')
      const line = buffer.slice(offset, end).trim()
      offset = end + 1
      if (line) yield parseObject(line)
    }
    buffer = buffer.slice(offset)
    check(buffer.length <= maxLength, 'stream')
  }
  buffer += decode(decoder)
  if (buffer.trim()) yield parseObject(buffer)
}

export async function* parseOllama(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<StreamEvent> {
  let reportedModel: string | undefined
  let bytes = 0
  for await (const record of records(chunks)) {
    check(!('error' in record), 'provider')
    check(!remote(record), 'remote')
    check(typeof record.done === 'boolean', 'stream')
    if (typeof record.model === 'string' && localName(record.model.replace(/:local$/, ''))) {
      reportedModel = record.model
    }
    const message = record.message
    if (message !== undefined) {
      check(object(message) && message.role === 'assistant', 'stream')
      if (message.refusal) throw new Fault('refused')
      if (Array.isArray(message.tool_calls) && message.tool_calls.length) throw new Fault('tool')
      check(typeof message.content === 'string', 'stream')
      if (message.content) {
        check(!message.content.includes('\0') && message.content.isWellFormed(), 'stream')
        bytes += Buffer.byteLength(message.content)
        check(bytes <= 4 * 1024 * 1024, 'stream')
        yield { kind: 'text', text: message.content, reportedModel }
      }
    } else check(record.done, 'stream')
    if (record.done) {
      if (record.done_reason === 'stop') yield { kind: 'end', status: 'completed', reportedModel }
      else yield {
        kind: 'end', status: 'incomplete', reportedModel,
        failure: record.done_reason === 'length' ? 'length' : 'reason'
      }
      return
    }
  }
  // An orderly HTTP EOF without done:true is still an interrupted generation.
  yield { kind: 'end', status: 'interrupted', failure: 'disconnected', reportedModel }
}

export class Ollama implements Provider {
  constructor(private readonly transport: Transport = loopback) {}

  private async tags() {
    const response = await metadata(this.transport, '/api/tags', null)
    check(Array.isArray(response.models), 'provider')
    return response.models.filter(installed)
  }

  async models() {
    const tags = await this.tags()
    return Array.from(new Set(tags.map(tag => tag.name))).sort()
  }

  async inspect(model: string) {
    const ref = localRef(model)
    const entry = (await this.tags()).find(tag => tag.name === model)
    check(entry, 'missing')
    const info = await metadata(this.transport, '/api/show', { model: ref })
    check(!remote(info), 'remote')
    check(Array.isArray(info.capabilities) && info.capabilities.includes('completion'), 'unsupported')
    // Model-supplied example conversations would silently add unpreviewed history.
    check(info.messages === undefined || (Array.isArray(info.messages) && !info.messages.length), 'unsupported')
    return { digest: entry.digest, ...budget(info) }
  }

  async *stream(route: Route, messages: readonly Input[], signal: AbortSignal) {
    check(route.profile.destination === LOCAL.destination && route.profile.id === LOCAL.id, 'profile')
    const body = {
      model: localRef(route.model), messages, stream: true, think: false,
      truncate: false, shift: false, options: { num_ctx: route.context, num_predict: route.reserve,
        ...(route.tuning && { temperature: route.tuning.temperature, top_p: route.tuning.topP, top_k: route.tuning.topK }) }
    }
    const response = await this.transport('/api/chat', body, signal)
    yield* parseOllama(response)
  }
}
