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

// Phase 1A has a single built-in profile. Never resolve an origin supplied by a renderer.
export class Connections {
  constructor(private readonly store: Repository, readonly provider: Provider) {}

  private profile(id: string): Profile {
    const profile = this.store.profiles().find(p => p.id === id)
    check(profile && profile.id === LOCAL.id && profile.provider === LOCAL.provider
      && profile.destination === LOCAL.destination && profile.authorization === 'none'
      && profile.account === null, 'profile')
    return profile
  }

  async catalog(id: string): Promise<Catalog> {
    const profile = this.profile(id)
    let models: string[] = []
    let issue: Issue | null = null
    try {
      models = await this.provider.models()
      if (!models.length) issue = 'missing'
    } catch (error) {
      issue = publicIssue(error, 'offline')
    }
    profile.available = issue === null
    this.store.setAvailability(id, profile.available)
    return { profile, models, issue }
  }

  async resolve(profileId: string, model: string): Promise<Route> {
    this.profile(profileId)
    check(model, 'missing')
    const info = await this.provider.inspect(model)
    const profile = this.profile(profileId)
    return { ...info, profile: { ...profile, available: true }, model }
  }
}
