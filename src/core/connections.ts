import type { Catalog, Input, Issue, Profile, Route, Terminal, Tuning } from './contracts'
import { isLocal } from './contracts'
import { configuredRoute } from './capabilities'
import type { Repository } from './repository'
import { check, publicIssue } from './errors'

export const LOCAL: Profile = {
  id: 'ollama', label: 'Ollama', provider: 'ollama', destination: 'http://127.0.0.1:11434',
  authorization: 'none', usage: 'Local', account: null, available: false
}

export type StreamEvent =
  | { kind: 'text'; text: string; reportedModel?: string }
  | { kind: 'end'; status: Terminal; reportedModel?: string; failure?: Issue; inputTokens?: number }

export interface Provider {
  catalog?(): Promise<Catalog>
  models(): Promise<string[]>
  inspect(model: string): Promise<Omit<Route, 'profile' | 'model'>>
  stream(route: Route, input: readonly Input[], signal: AbortSignal): AsyncIterable<StreamEvent>
}

export interface RemoteConnections {
  profiles(): Profile[]
  catalog(id: string): Promise<Catalog>
  resolve(id: string, model: string): Route
  stream: Provider['stream']
}

export interface StudioConnection {
  profile(): Profile
  catalog(): Promise<Catalog>
  resolve(model: string): Promise<Route>
  stream: Provider['stream']
}

// Only a trusted adapter can resolve a non-local profile. No caller-provided origins.
export class Connections {
  private readonly inspections = new Map<string, symbol>()
  constructor(private readonly store: Repository, private readonly local: Provider,
    private readonly remote?: RemoteConnections, private readonly studio?: StudioConnection,
    private readonly lm?: StudioConnection) {}

  profiles() {
    return [this.profile(LOCAL.id), ...(this.studio ? [this.studio.profile()] : []),
      ...(this.lm ? [this.lm.profile()] : []), ...(this.remote?.profiles() ?? [])]
  }

  private profile(id: string): Profile {
    const profile = this.store.profiles().find(p => p.id === id)
    check(profile && profile.id === LOCAL.id && profile.provider === LOCAL.provider
      && profile.destination === LOCAL.destination && profile.authorization === 'none'
      && profile.account === null, 'profile')
    return profile
  }

  async catalog(id: string): Promise<Catalog> {
    if (!isLocal(id)) {
      check(this.remote, 'profile')
      return this.remote.catalog(id)
    }
    const inspection = Symbol()
    this.inspections.set(id, inspection)
    const remember = (result: Catalog) => {
      check(this.inspections.get(id) === inspection, 'changed')
      return this.store.recordCatalog(result)
    }
    if (id === 'unsloth' || id === 'lmstudio') {
      const client = id === 'unsloth' ? this.studio : this.lm
      check(client, 'profile')
      return remember(await client.catalog())
    }
    const profile = this.profile(id)
    if (this.local.catalog) {
      const catalog = remember(await this.local.catalog())
      this.store.setAvailability(id, catalog.profile.available)
      return catalog
    }
    let models: string[] = []
    let issue: Issue | null = null
    try {
      models = await this.local.models()
      if (!models.length) issue = 'missing'
    } catch (error) {
      issue = publicIssue(error, 'offline')
    }
    profile.available = issue === null
    this.store.setAvailability(id, profile.available)
    return { profile, models, issue }
  }

  async resolve(profileId: string, model: string, tuning?: Tuning): Promise<Route> {
    const route = await this.lookup(profileId, model)
    return configuredRoute(isLocal(profileId) ? this.store.localReasoning(route) : route, tuning)
  }

  private async lookup(profileId: string, model: string): Promise<Route> {
    if (profileId === 'lmstudio') {
      check(this.lm, 'profile')
      return this.lm.resolve(model)
    }
    if (profileId === 'unsloth') {
      check(this.studio, 'profile')
      return this.studio.resolve(model)
    }
    if (profileId !== LOCAL.id) {
      check(this.remote, 'profile')
      return this.remote.resolve(profileId, model)
    }
    this.profile(profileId)
    check(model, 'missing')
    const info = await this.local.inspect(model)
    const profile = this.profile(profileId)
    return { ...info, profile: { ...profile, available: true }, model }
  }

  stream(route: Route, input: readonly Input[], signal: AbortSignal) {
    if (route.profile.id === LOCAL.id) return this.local.stream(route, input, signal)
    if (route.profile.id === 'lmstudio') {
      check(this.lm, 'profile')
      return this.lm.stream(route, input, signal)
    }
    if (route.profile.id === 'unsloth') {
      check(this.studio, 'profile')
      return this.studio.stream(route, input, signal)
    }
    check(this.remote, 'profile')
    return this.remote.stream(route, input, signal)
  }
}
