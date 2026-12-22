import type { Catalog, Input, Issue, Profile, Route, Terminal } from './contracts'
import type { Repository } from './repository'
import { check, publicIssue } from './errors'

export const LOCAL: Profile = {
  id: 'ollama', label: 'Ollama', provider: 'ollama', destination: 'http://127.0.0.1:11434',
  authorization: 'none', usage: 'Local', account: null, available: false
}

export type StreamEvent =
  | { kind: 'text'; text: string; reportedModel?: string }
  | { kind: 'end'; status: Terminal; reportedModel?: string; failure?: Issue }

export interface Provider {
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
  constructor(private readonly store: Repository, private readonly local: Provider,
    private readonly remote?: RemoteConnections, private readonly studio?: StudioConnection) {}

  profiles() {
    return [this.profile(LOCAL.id), ...(this.studio ? [this.studio.profile()] : []), ...(this.remote?.profiles() ?? [])]
  }

  private profile(id: string): Profile {
    const profile = this.store.profiles().find(p => p.id === id)
    check(profile && profile.id === LOCAL.id && profile.provider === LOCAL.provider
      && profile.destination === LOCAL.destination && profile.authorization === 'none'
      && profile.account === null, 'profile')
    return profile
  }

  async catalog(id: string): Promise<Catalog> {
    if (id === 'unsloth') {
      check(this.studio, 'profile')
      return this.studio.catalog()
    }
    if (id !== LOCAL.id) {
      check(this.remote, 'profile')
      return this.remote.catalog(id)
    }
    const profile = this.profile(id)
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

  async resolve(profileId: string, model: string): Promise<Route> {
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
    if (route.profile.id === 'unsloth') {
      check(this.studio, 'profile')
      return this.studio.stream(route, input, signal)
    }
    check(this.remote, 'profile')
    return this.remote.stream(route, input, signal)
  }
}
