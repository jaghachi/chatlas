import type { Call,ToolRound } from '../../core/toolLoop'
import { localCalls,ollamaFunctions } from './functionCalls'
import { textMessages } from './history'
import { LOCAL, type Provider, type StreamEvent, type StudioConnection } from '../../core/connections'
import { localProviderForId, type Capabilities, type Catalog, type Input, type Issue, type Profile, type Route } from '../../core/contracts'
import { freshReasoning, largestWindow, modelBudget, positive } from '../../core/capabilities'
import { Fault, check, publicIssue } from '../../core/errors'
import { modelName, object } from '../guards'
import { loopback, loopbackFor, metadata, parseObject, type Transport } from './loopback'
import { chatControls, localLevels, publicLabel, rejectsEffort, supportsChat } from './localMetadata'

function localName(name: unknown): name is string {
  return modelName(name) && publicLabel(name) && !/(^|[:/._-])cloud([:/._-]|$)/i.test(name)
}

function remote(model: Record<string, unknown>) {
  return Boolean(model.remote_host || model.remote_model || model.remote || model.cloud
    || (object(model.details) && (model.details.remote_host || model.details.remote_model)))
}

interface Tag { name: string; digest: string; capabilities?: string[] | null }

function installed(entry: unknown): entry is Tag {
  return object(entry) && !remote(entry) && localName(entry.name)
    && (!entry.model || entry.model === entry.name)
    && typeof entry.digest === 'string' && /^[0-9a-f]{64}$/i.test(entry.digest)
    && positive(entry.size) !== undefined && supportsChat(entry)
    && (entry.capabilities == null || (Array.isArray(entry.capabilities) && entry.capabilities.includes('completion')))
}

// Ollama accepts an explicit source suffix, e.g. qwen2.5:0.5b:local.
// Even if a tag is replaced after validation the server cannot follow a cloud alias.
function localRef(name: string) {
  check(localName(name), 'remote')
  return name + ':local'
}

// Ollama /api/show distinguishes named strings from JSON booleans. Keep
// that distinction when the provider happens to name a level "true".
function thinkingOptions(info: Record<string, unknown>, entry: Tag): Capabilities {
  const thinking = object(info.thinking) ? info.thinking : {}
  const raw: unknown[] | undefined = Array.isArray(thinking.values) ? thinking.values : undefined
  const label = (value: unknown) => typeof value === 'boolean' ? String(value) : value
  const advertisedEfforts = localLevels(raw?.map(label))
  const toggles = raw?.includes(true) && raw.includes(false) && !raw.includes('true') && !raw.includes('false')
  const choices = localLevels(raw?.filter(v => typeof v === 'string' || toggles && typeof v === 'boolean').map(label))
  const preferred = raw?.includes(thinking.default) ? label(thinking.default) : undefined
  const defaultEffort = advertisedEfforts?.find(level => level === preferred)
  // https://docs.ollama.com/capabilities/thinking defines [false] as
  // unsupported. An omitted descriptor explicitly means unknown.
  const fixed = raw?.length && raw.every(v => v === true)
  const unsupported = raw?.length && raw.every(v => v === false)
  return {
    reasoning: choices?.length ? 'configurable' : unsupported ? 'unsupported' : fixed ? 'fixed' : 'unknown',
    reasoningSource: advertisedEfforts ? 'detail' : 'default',
    reasoningIdentity: entry.digest, advertisedEfforts, defaultEffort,
    efforts: choices?.length ? choices : undefined, booleanEfforts: toggles ? ['false', 'true'] : undefined
  }
}

function describe(info: Record<string, unknown>, entry: Tag, runtimeContext?: number) {
  check(!remote(info), 'remote')
  const features = info.capabilities ?? entry.capabilities
  check(Array.isArray(features), 'malformedCatalog')
  check(features.includes('completion') && supportsChat(info), 'unsupported')
  // Model-supplied example conversations would silently add unpreviewed history.
  check(info.messages === undefined || (Array.isArray(info.messages) && !info.messages.length), 'unsupported')
  const metadata = info.model_info
  const architecture = object(metadata) && metadata['general.architecture']
  const trained = object(metadata) && typeof architecture === 'string' ? metadata[architecture + '.context_length'] : undefined
  const details = object(info.details) ? info.details.context_length : undefined
  const capacity = largestWindow(trained, details)
  const configured = typeof info.parameters === 'string'
    ? Number(info.parameters.match(/^num_ctx\s+(\d+)\s*$/m)?.[1]) : undefined
  const capabilities: Capabilities = {
    ...chatControls(features.includes('vision'), features.includes('tools'), info), endpoint: 'ollama', structured: true,
    adjustableContext: true, architecture: capacity, maxContext: capacity, runtimeContext,
    // Ollama's localServingContextLength resolves the current server/model
    // defaults. Request options.num_ctx can override them up to the model's
    // own window. /api/ps reports the allocation for a running instance.
    defaultContext: largestWindow(info.serving_context_length, configured),
    ...thinkingOptions(info, entry)
  }
  // The Go template program is never sent to the tokenizer. The shared
  // per-message framing estimate covers role separators and delimiters.
  const overhead = typeof info.system === 'string' ? Buffer.byteLength(info.system) : 0
  return { digest: entry.digest, overhead, capabilities, efforts: capabilities.efforts, ...modelBudget(capabilities, true) }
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

export async function* parseOllama(chunks: AsyncIterable<Uint8Array>, body?: object): AsyncGenerator<StreamEvent> {
  const calls:Call[]=[]
  let reportedModel: string | undefined
  let bytes = 0
  for await (const record of records(chunks)) {
    if ('error' in record) throw new Fault(rejectsEffort(body, record) ? 'reasoningRejected' : 'provider')
    check(!remote(record), 'remote')
    check(typeof record.done === 'boolean', 'stream')
    if (typeof record.model === 'string' && localName(record.model.replace(/:local$/, ''))) {
      if(body && 'tools' in body && 'model' in body && typeof body.model==='string')
        check(record.model.replace(/:local$/,'')===body.model.replace(/:local$/,''),'changed')
      reportedModel = record.model
    }
    const message = record.message
    if (message !== undefined) {
      check(object(message) && message.role === 'assistant', 'stream')
      if (message.refusal) throw new Fault('refused')
      if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
        check(body && 'tools' in body && Array.isArray(body.tools) && body.tools.length,'tool')
        localCalls(calls,message.tool_calls)
      }
      check(typeof message.content === 'string', 'stream')
      if (message.content) {
        check(!message.content.includes('\0') && message.content.isWellFormed(), 'stream')
        bytes += Buffer.byteLength(message.content)
        check(bytes <= 4 * 1024 * 1024, 'stream')
        yield { kind: 'text', text: message.content, reportedModel }
      }
    } else check(record.done, 'stream')
    if (record.done) {
      const inputTokens = positive(record.prompt_eval_count)
      const usage = {...(inputTokens && {inputTokens}),...(positive(record.eval_count) &&
        {result:{usage:{requests:1,input:inputTokens,output:positive(record.eval_count)}}})}
      if (record.done_reason === 'stop') yield { kind: 'end', status: 'completed', reportedModel, ...usage,...(calls.length && { calls }) }
      else yield {
        kind: 'end', status: 'incomplete', reportedModel, ...usage,
        failure: record.done_reason === 'length' ? 'length' : 'reason'
      }
      return
    }
  }
  // An orderly HTTP EOF without done:true is still an interrupted generation.
  yield { kind: 'end', status: 'interrupted', failure: 'disconnected', reportedModel }
}

export class Ollama implements Provider {
  readonly functions=true
  private readonly transport: Transport
  constructor(transport?: Transport, private readonly connection = LOCAL) {
    this.transport = transport ?? (connection === LOCAL ? loopback : loopbackFor(connection.destination))
  }

  private async tags() {
    const response = await metadata(this.transport, '/api/tags', null)
    check(Array.isArray(response.models), 'provider')
    return response.models
  }

  async models() {
    return (await this.catalog()).models
  }

  private async running() {
    // Older servers can omit this endpoint. Do not mistake an unrelated or
    // replaced model's loaded context for the requested tag's allocation.
    const ps = await metadata(this.transport, '/api/ps', null).catch(() => null)
    const windows = new Map<string, number>()
    for (const row of ps && Array.isArray(ps.models) ? ps.models : []) {
      if (!object(row) || remote(row) || typeof row.digest !== 'string') continue
      const size = positive(row.context_length)
      const name = row.name ?? row.model
      if (size && localName(name)) {
        const key = name + '/' + row.digest
        windows.set(key, Math.max(size, windows.get(key) ?? 0))
      }
    }
    return windows
  }

  private async describe(entry: Tag, windows: Map<string, number>) {
    const info = await metadata(this.transport, '/api/show', { model: localRef(entry.name) })
    return describe(info, entry, windows.get(entry.name + '/' + entry.digest))
  }

  async catalog(): Promise<Catalog> {
    const excluded: NonNullable<Catalog['excluded']> = []
    const unavailable = (issue: Issue, returned?: number): Catalog =>
      ({ profile: { ...this.connection, available: false }, models: [], issue, excluded, returned })
    try {
      const tags = await this.tags()
      const candidates = new Map<string, Tag>()
      let failure: Issue | undefined
      for (const tag of tags) {
        if (installed(tag)) {
          if (candidates.has(tag.name)) excluded.push({ id: tag.name, reason: 'Duplicate model identifier.' })
          else candidates.set(tag.name, tag)
        } else {
          const id = object(tag) && modelName(tag.name) && publicLabel(tag.name) ? tag.name : '(invalid tag)'
          const cloud = object(tag) && (remote(tag) || id !== '(invalid tag)' && !localName(id))
          const incompatible = object(tag) &&
            (Array.isArray(tag.capabilities) && !tag.capabilities.includes('completion') || !supportsChat(tag))
          if (!cloud && !incompatible) failure = 'malformedCatalog'
          excluded.push({ id, reason: cloud ? 'Cloud-backed model on a local connection.' :
            incompatible ? 'Requires streaming text completion.' : 'Incomplete or invalid local tag.' })
        }
      }
      const windows = candidates.size ? await this.running() : new Map<string, number>()
      const queue = candidates.values()
      const capabilities: Record<string, Capabilities> = Object.create(null)
      const worker = async () => {
        for (const entry of queue) {
          try { capabilities[entry.name] = (await this.describe(entry, windows)).capabilities }
          catch (error) {
            const issue = publicIssue(error, 'offline')
            if (issue !== 'remote' && issue !== 'unsupported') failure = issue
            excluded.push({ id: entry.name, reason: issue === 'remote' ? 'Cloud-backed model on a local connection.' :
              issue === 'unsupported' ? 'Requires text completion without preset messages.' : 'Unable to inspect this tag. Refresh to retry.' })
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, candidates.size) }, worker))
      const models = [...candidates.keys()].filter(id => capabilities[id])
      if (!models.length) return unavailable(failure ?? 'missing', tags.length)
      return { profile: { ...this.connection, available: true }, models, capabilities, returned: tags.length, excluded,
        efforts: Object.fromEntries(models.map(id => [id, capabilities[id]!.efforts ?? []])),
        issue: failure ? 'malformedCatalog' : null }
    } catch (error) { return unavailable(publicIssue(error, 'offline')) }
  }

  async inspect(model: string) {
    check(localName(model), 'remote')
    const entry = (await this.tags()).filter(installed).find(tag => tag.name === model)
    check(entry, 'missing')
    return this.describe(entry, await this.running())
  }

  async *stream(route: Route, messages: readonly Input[], signal: AbortSignal,round?:ToolRound,guard?:()=>void) {
    check(route.profile.destination === this.connection.destination && route.profile.id === this.connection.id, 'profile')
    const level = route.tuning?.effort
    const caps = route.capabilities && freshReasoning(route.capabilities, Date.now())
    const sendLevel = level && caps?.reasoning === 'configurable' && caps.efforts?.includes(level) &&
      caps.reasoningIdentity === route.digest
    if(round){
      check(caps?.tools,'toolAccess')
      signal.throwIfAborted()
      guard?.()
    }
    const extra=round && ollamaFunctions(round)
    const body = {
      model: localRef(route.model), messages:[...textMessages(messages),...extra?.history??[]], stream: true,
      ...(extra && { tools:extra.tools }),
      ...(sendLevel && { think: caps.booleanEfforts?.includes(level) ? level === 'true' : level }),
      truncate: false, shift: false, options: { num_ctx: route.context,
        ...(route.tuning?.limit && { num_predict: route.tuning.limit }),
        ...(route.tuning && { temperature: route.tuning.temperature, top_p: route.tuning.topP, top_k: route.tuning.topK }) }
    }
    const response = await this.transport('/api/chat', body, signal)
    yield* parseOllama(response, body)
  }
}

export class OllamaInstance implements StudioConnection {
  private readonly bound: Profile
  private readonly provider: Provider

  constructor(profile: Profile, provider?: Provider) {
    check(localProviderForId(profile.id) === 'ollama' && profile.provider === 'ollama' &&
      profile.authorization === 'none' && profile.account === null, 'profile')
    this.bound = { ...profile }
    const transport = loopbackFor(this.bound.destination)
    this.provider = provider ?? new Ollama(transport, this.bound)
  }

  get functions() { return this.provider.functions === true }

  profile() { return { ...this.bound } }

  async catalog(): Promise<Catalog> {
    if (this.provider.catalog) {
      const catalog = await this.provider.catalog()
      check(catalog.profile.id === this.bound.id && catalog.profile.destination === this.bound.destination &&
        catalog.profile.provider === 'ollama' && catalog.profile.authorization === 'none', 'profile')
      this.bound.available = catalog.profile.available
      return { ...catalog, profile: this.profile() }
    }
    try {
      const models = await this.provider.models()
      this.bound.available = models.length > 0
      return { profile: this.profile(), models, issue: models.length ? null : 'missing' }
    } catch (error) {
      this.bound.available = false
      return { profile: this.profile(), models: [], issue: publicIssue(error, 'offline') }
    }
  }

  async resolve(model: string): Promise<Route> {
    check(model, 'missing')
    const info = await this.provider.inspect(model)
    return { ...info, profile: { ...this.bound, available: true }, model }
  }

  async *stream(route: Route, input: readonly Input[], signal: AbortSignal, tools?: ToolRound, guard?: () => void) {
    check(route.profile.id === this.bound.id && route.profile.destination === this.bound.destination, 'profile')
    if (tools) {
      check(this.functions && route.capabilities?.tools, 'toolAccess')
      const current = await this.provider.inspect(route.model)
      check(current.digest === route.digest && current.capabilities?.tools, 'changed')
    }
    signal.throwIfAborted()
    guard?.()
    yield* this.provider.stream(route, input, signal, tools, guard)
  }
}
