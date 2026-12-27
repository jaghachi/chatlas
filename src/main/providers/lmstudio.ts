import { textMessages } from './history'
import { chatFunctions } from './functionCalls'
import { createHash } from 'node:crypto'
import { modelBudget, positive } from '../../core/capabilities'
import type { StreamEvent, StudioConnection } from '../../core/connections'
import type { ToolRound } from '../../core/toolLoop'
import { localProviderForId, type Capabilities, type Catalog, type Input, type Issue, type Profile, type Route } from '../../core/contracts'
import { check, Fault, publicIssue } from '../../core/errors'
import { object, studioPort } from '../guards'
import { booleanField, chatControls, lmIdentifier, localLevels, publicLabel, supportsChat } from './localMetadata'
import { studioChat, studioJSON } from './studioHttp'

function lmIssue(error: unknown): Issue {
  const issue = publicIssue(error, 'disconnected')
  switch (issue) {
    case 'studioOffline': return 'lmOffline'
    case 'studioService': return 'malformedCatalog'
    case 'studioChanged': return 'lmChanged'
    case 'studioDenied': return 'lmDenied'
    case 'studioError': case 'studioStream': case 'studioBusy': return 'lmError'
    default: return issue
  }
}

interface Instance {
  id: string
  name: string
  digest: string
  capabilities: Capabilities
}

// The v1 REST catalog distinguishes the model's maximum from the context
// allocated to *each* loaded instance. Never trigger a JIT load by selecting
// an unloaded key, or choose among instances with different configurations.
function discover(body: Record<string, unknown>) {
  check(Array.isArray(body.models), 'malformedCatalog')
  const instances = new Map<string, Instance>()
  const excluded: NonNullable<Catalog['excluded']> = []
  const conflicts = new Set<string>()
  let malformed = false
  for (const entry of body.models) {
    if (!object(entry) || !lmIdentifier(entry.key) || typeof entry.type !== 'string') {
      excluded.push({ id: '(invalid model)', reason: 'Missing or invalid model key or type.' })
      malformed = true
      continue
    }
    const key = entry.key
    if (entry.type !== 'llm' || entry.remote || entry.remote_host || !supportsChat(entry)) {
      excluded.push({ id: key, reason: 'Requires a local language model with streaming text chat.' })
      continue
    }
    if (!Array.isArray(entry.loaded_instances) || !entry.loaded_instances.length) {
      malformed ||= !Array.isArray(entry.loaded_instances)
      excluded.push({ id: key, reason: 'No loaded instance. Load this model in LM Studio and refresh.' })
      continue
    }
    const features = object(entry.capabilities) ? entry.capabilities : {}
    const reasoning = object(features.reasoning) ? features.reasoning : {}
    const advertisedEfforts = localLevels(reasoning.allowed_options)
    const defaultEffort = typeof reasoning.default === 'string' && advertisedEfforts?.includes(reasoning.default)
      ? reasoning.default : undefined
    const disabled = features.reasoning === false || entry.supports_reasoning === false ||
      advertisedEfforts?.length === 1 && advertisedEfforts[0] === 'off'
    for (const loaded of entry.loaded_instances) {
      if (!object(loaded) || !lmIdentifier(loaded.id)) {
        excluded.push({ id: key, reason: 'Missing or invalid instance identifier.' })
        malformed = true
        continue
      }
      const id = loaded.id
      if (loaded.remote || loaded.remote_host || !supportsChat(loaded)) {
        excluded.push({ id, reason: 'Instance is remote or does not support streaming text chat.' })
        continue
      }
      if (conflicts.has(id)) continue
      const capabilities: Capabilities = {
        // LM Studio provides a default tool format when native support is
        // unavailable. trained_for_tool_use describes training, not support.
        ...chatControls(booleanField(features.vision), true, entry, loaded),
        structured: booleanField(features.structured_outputs),
        maxContext: positive(entry.max_context_length),
        runtimeContext: object(loaded.config) ? positive(loaded.config.context_length) : undefined,
        // /v1/chat/completions supports explicit history. Its documented
        // parameters do not include the native /api/v1/chat reasoning flag.
        advertisedEfforts, defaultEffort,
        reasoning: disabled ? 'unsupported' : advertisedEfforts?.length ? 'fixed' : 'unknown',
        reasoningSource: disabled || advertisedEfforts ? 'catalog' : 'default',
        reasoningIdentity: createHash('sha256').update(JSON.stringify([key, id, entry.selected_variant])).digest('hex')
      }
      const digest = createHash('sha256').update(JSON.stringify([key, id, entry.selected_variant, capabilities])).digest('hex')
      if (instances.has(id) && instances.get(id)!.digest !== digest) {
        conflicts.add(id)
        instances.delete(id)
        excluded.push({ id, reason: 'Conflicting instance identifiers. Rename an instance and refresh.' })
        continue
      }
      const display = publicLabel(entry.display_name) ? entry.display_name : key
      const name = entry.loaded_instances.length > 1 ? display + ' · ' + id : display
      instances.set(id, { id, name, digest, capabilities })
    }
  }
  return { instances, excluded, returned: body.models.length, malformed }
}

export class LMStudio implements StudioConnection {
  readonly functions=true
  private available = false

  constructor(private readonly port = 1234, private readonly id = 'lmstudio', private readonly label = 'LM Studio') {
    check(localProviderForId(id) === 'lmstudio' && studioPort(port), 'profile')
  }

  profile(): Profile {
    return { id: this.id, provider: 'lmstudio', label: this.label, destination: 'http://127.0.0.1:' + this.port,
      authorization: 'none', account: null, usage: 'LM Studio · loopback', available: this.available }
  }

  private async inspect() {
    try { return discover(await studioJSON(this.port, '/api/v1/models')) }
    catch (error) { throw new Fault(lmIssue(error)) }
  }

  async catalog(): Promise<Catalog> {
    try {
      const { instances, excluded, returned, malformed } = await this.inspect()
      this.available = instances.size > 0
      const choices = [...instances.values()]
      return { profile: this.profile(), models: [...instances.keys()], excluded, returned,
        names: Object.fromEntries(choices.map(m => [m.id, m.name])),
        capabilities: Object.fromEntries(choices.map(m => [m.id, m.capabilities])),
        issue: malformed ? 'malformedCatalog' : choices.length ? null : 'lmEmpty' }
    } catch (error) {
      this.available = false
      return { profile: this.profile(), models: [], issue: lmIssue(error) }
    }
  }

  async resolve(model: string): Promise<Route> {
    const instance = (await this.inspect()).instances.get(model)
    check(instance, 'lmChanged')
    const { digest, capabilities } = instance
    return { profile: { ...this.profile(), available: true }, model, modelLabel: instance.name,
      digest, capabilities, overhead: 0, ...modelBudget(capabilities, true) }
  }

  async *stream(route: Route, messages: readonly Input[], signal: AbortSignal, tools?:ToolRound, guard?:()=>void): AsyncGenerator<StreamEvent> {
    check(route.profile.id === this.id && route.profile.destination === this.profile().destination, 'profile')
    const current = await this.resolve(route.model)
    check(current.digest === route.digest, 'lmChanged')
    guard?.()
    check(!tools || current.capabilities?.tools,'toolAccess')
    const extra=tools && chatFunctions(tools)
    const options = route.tuning
    try {
      yield* studioChat(this.port, undefined, route.model, {
        model:route.model,messages:[...textMessages(messages),...extra?.history??[]],tools:extra?.tools,stream:true, stream_options: { include_usage: true },
        max_tokens: options?.limit, temperature: options?.temperature, top_p: options?.topP, top_k: options?.topK
      },signal,tools)
    } catch (error) { throw new Fault(lmIssue(error)) }
  }
}
