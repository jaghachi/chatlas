import { createHash } from 'node:crypto'
import { largestWindow, modelBudget, positive } from '../../core/capabilities'
import type { StreamEvent, StudioConnection } from '../../core/connections'
import { isLocal, localProviderForId, type Capabilities, type Catalog, type Input, type Issue, type Profile, type Route } from '../../core/contracts'
import { check, Fault, publicIssue } from '../../core/errors'
import type { ToolRound } from '../../core/toolLoop'
import { cloudModelName, object, studioPort } from '../guards'
import { protectCredential } from './framing'
import { textMessages } from './history'
import { chatControls, supportsChat } from './localMetadata'
import { studioChat, studioJSON } from './studioHttp'

// The loopback transport is shared with Studio. Its errors must not point
// someone using a different server at Unsloth's settings or model controls.
function compatibleIssue(error: unknown): Issue {
  const issue = publicIssue(error, 'disconnected')
  switch (issue) {
    case 'studioOffline': return 'cloudOffline'
    case 'studioService': return 'malformedCatalog'
    case 'studioDenied': return 'keyInvalid'
    case 'studioBusy': return 'cloudBusy'
    case 'studioError': return 'cloudError'
    case 'studioStream': return 'cloudStream'
    case 'studioChanged': return 'changed'
    default: return issue
  }
}

function discover(data: unknown, key?: string) {
  check(Array.isArray(data), 'malformedCatalog')
  const choices = new Map<string, Capabilities>()
  const excluded: NonNullable<Catalog['excluded']> = []
  const blocked = new Set<string>()
  for (const entry of data) {
    if (!object(entry) || !cloudModelName(entry.id) || (key && entry.id.includes(key)) ||
        (entry.object != null && entry.object !== 'model')) {
      excluded.push({ id: '(invalid model)', reason: 'Missing or invalid model record.', malformed: true })
      continue
    }
    const id = entry.id
    if (blocked.has(id)) continue
    const endpoints = entry.supported_endpoints ?? entry.endpoints
    if (!supportsChat(entry) || entry.remote || entry.remote_host || entry.remote_model || entry.cloud ||
        entry.disabled || entry.enabled === false || entry.supports_chat_completions === false ||
        (Array.isArray(endpoints) && !endpoints.some(path => typeof path === 'string' &&
          /^\/?(?:v1\/)?chat\/completions\/?$/.test(path)))) {
      blocked.add(id)
      choices.delete(id)
      excluded.push({ id, reason: 'Requires a local model with streaming text chat.' })
      continue
    }
    const capabilities: Capabilities = {
      ...chatControls(false, false, entry), topK: false,
      runtimeContext: largestWindow(entry.context_length, entry.max_model_len, entry.n_ctx),
      defaultContext: largestWindow(entry.default_context_window, entry.context_window),
      maxContext: largestWindow(entry.max_context_length, entry.max_context_window),
      maxInput: positive(entry.max_input_tokens), maxOutput: positive(entry.max_output_tokens)
    }
    const previous = choices.get(id)
    if (previous && JSON.stringify(previous) !== JSON.stringify(capabilities)) {
      blocked.add(id)
      choices.delete(id)
      excluded.push({ id, reason: 'Conflicting model identifiers.', malformed: true })
    } else choices.set(id, capabilities)
  }
  return { choices, excluded, returned: data.length }
}

export class Compatible implements StudioConnection {
  private readonly port: number
  private readonly connection: Profile

  constructor(profile: Profile, private readonly getKey: () => Promise<string | undefined>,
              private readonly credentialRef?: string) {
    const port = Number(profile.destination.split(':').at(-1))
    check(localProviderForId(profile.id) === 'compatible' && profile.provider === 'compatible' && isLocal(profile) && studioPort(port) &&
      profile.destination === 'http://127.0.0.1:' + port && profile.authorization !== 'oauth', 'profile')
    this.port = port
    this.connection = { ...profile }
  }

  profile() { return { ...this.connection } }

  private async inspect() {
    try {
      const key = await this.getKey()
      if (this.connection.authorization === 'apiKey') check(key && /^[!-~]+$/.test(key), 'keyRequired')
      else check(key === undefined, 'profile')
      const result = await studioJSON(this.port, '/v1/models', key)
      return { key, ...discover(result.data, key) }
    } catch (error) { throw new Fault(compatibleIssue(error)) }
  }

  async catalog(): Promise<Catalog> {
    try {
      const { choices, excluded, returned } = await this.inspect()
      this.connection.available = true
      return { profile: this.profile(), models: [...choices.keys()], excluded, returned,
        capabilities: Object.fromEntries(choices),
        issue: excluded.some(row => row.malformed) ? 'malformedCatalog' : choices.size ? null : 'catalog' }
    } catch (error) {
      this.connection.available = false
      return { profile: this.profile(), models: [], issue: compatibleIssue(error) }
    }
  }

  private async lookup(model: string) {
    const { key, choices } = await this.inspect()
    const capabilities = choices.get(model)
    check(capabilities, 'cloudModel')
    const profile = { ...this.connection, available: true }
    const digest = createHash('sha256').update(JSON.stringify([profile.id, profile.destination, this.credentialRef, model, capabilities])).digest('hex')
    const route: Route = { profile, model, capabilities, digest, overhead: 0, ...modelBudget(capabilities, true) }
    return { route, key }
  }

  async resolve(model: string) { return (await this.lookup(model)).route }

  async *stream(route: Route, messages: readonly Input[], signal: AbortSignal, tools?: ToolRound,
                guard?: () => void): AsyncGenerator<StreamEvent> {
    check(route.profile.id === this.connection.id && route.profile.destination === this.connection.destination, 'profile')
    check(!tools && !route.routing?.required, 'toolAccess')
    const current = await this.lookup(route.model)
    check(current.route.digest === route.digest, 'changed')
    const options = route.tuning
    guard?.()
    try {
      const events = studioChat(this.port, current.key, route.model, {
        model: route.model, messages: textMessages(messages), stream: true,
        max_tokens: options?.limit, temperature: options?.temperature, top_p: options?.topP
      }, signal)
      yield* current.key ? protectCredential(events, current.key) : events
    } catch (error) { throw new Fault(compatibleIssue(error)) }
  }
}
