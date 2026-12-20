import { randomUUID } from 'node:crypto'
import type { RemoteConnections, StreamEvent } from '../../core/connections'
import type { Catalog, Input, Issue, KeyInput, Profile, Route } from '../../core/contracts'
import { check, publicIssue } from '../../core/errors'
import type { Vault } from '../credentials/vault'
import type { Accounts } from '../credentials/accounts'
import type { SQLiteStore } from '../storage'
import { API } from './http'
import type { Choice } from './models'
import { Responses } from './responses'

interface Listing {
  controller: AbortController
  digest: string
  choices: Choice[]
}

const apiProfile = {
  provider: 'openai', destination: API, authorization: 'apiKey',
  usage: 'OpenAI API · separately billed', account: null
} as const

export class OpenAIConnections implements RemoteConnections {
  private readonly catalogs = new Map<string, Listing>()

  constructor(private readonly store: SQLiteStore, readonly vault: Vault,
              private readonly responses: Responses, private readonly accounts: Accounts) {}

  profiles() {
    const profiles: Profile[] = []
    for (const profile of this.store.profiles()) {
      if (profile.provider !== 'openai' || profile.destination !== API) continue
      if (profile.authorization !== 'apiKey' || profile.account !== null || profile.usage !== apiProfile.usage) continue
      const ref = this.store.credentialRef(profile.id)
      profiles.push({ ...profile, available: Boolean(ref && this.vault.has(ref)) })
    }
    return [...profiles, ...this.accounts.profiles()]
  }

  private profile(id: string) {
    const profile = this.profiles().find(p => p.id === id)
    check(profile, 'profile')
    return profile
  }

  private invalidate(id: string) {
    this.catalogs.get(id)?.controller.abort()
    this.catalogs.delete(id)
  }

  saveKey({ profileId, label, key }: KeyInput) {
    if (profileId) check(this.profile(profileId).authorization === 'apiKey', 'profile')
    check(!this.profiles().some(p => p.id !== profileId && p.label.toLowerCase() === label.toLowerCase()), 'duplicateLabel')
    const id = profileId ?? randomUUID()
    const old = this.store.credentialRef(id)
    const profile = { ...apiProfile, id, label, available: true }
    const ref = randomUUID()
    this.vault.put(ref, { kind: 'apiKey', profileId: id, key })
    try { this.store.saveProfile(profile, ref) }
    catch (error) { this.vault.remove(ref); throw error }
    this.invalidate(id)
    if (old) this.vault.remove(old)
    return profile
  }

  removeKey(id: string) {
    check(this.profile(id).authorization === 'apiKey', 'profile')
    this.invalidate(id)
    const ref = this.store.credentialRef(id)
    if (ref) this.vault.remove(ref)
    this.store.removeKey(id)
  }

  async signIn(profileId: string | null, enablePlan: boolean) {
    const result = await this.accounts.signIn(profileId, enablePlan)
    this.invalidate(result.profile.id)
    return result
  }

  cancelSignIn() { this.accounts.cancel() }
  usage() { return this.accounts.usage() }

  signOut(id: string) {
    check(this.profile(id).authorization === 'oauth', 'profile')
    this.invalidate(id)
    return this.accounts.signOut(id)
  }

  private async token(profile: Profile, forCatalog = false) {
    if (profile.authorization === 'oauth') return this.accounts.access(profile.id, forCatalog)
    const ref = this.store.credentialRef(profile.id)
    const saved = ref && this.vault.get(ref)
    check(saved && saved.kind === 'apiKey' && saved.profileId === profile.id && saved.key, 'keyRequired')
    return saved.key
  }

  async catalog(id: string): Promise<Catalog> {
    const profile = this.profile(id)
    this.invalidate(id)
    const listing: Listing = { digest: randomUUID(), controller: new AbortController(), choices: [] }
    this.catalogs.set(id, listing)
    let issue: Issue | null = null
    let token: string | undefined
    const plan = profile.authorization === 'oauth'
    try {
      token = await this.token(profile, true)
      const choices = await this.responses.models(token, listing.controller.signal, plan)
      if (!choices.length) issue = 'catalog'
      listing.choices = choices
    } catch (error) {
      issue = publicIssue(error, 'cloudOffline')
    }
    check(this.catalogs.get(id) === listing, 'changed')
    if (plan && token) this.accounts.observed(id, token, issue)
    this.store.setAvailability(id, !issue)
    const models = listing.choices.map(choice => choice.id)
    const names = Object.fromEntries(listing.choices.map(choice => [choice.id, choice.name]))
    const efforts = Object.fromEntries(listing.choices.map(choice => [choice.id, choice.efforts ?? []]))
    return { profile: this.profile(id), models, names, efforts, issue }
  }

  // Both preview and commit are network-free. Only an explicit connection
  // selection/refresh loads a catalog. A replacement invalidates every review.
  resolve(id: string, model: string): Route {
    const profile = this.profile(id)
    if (profile.authorization === 'oauth') this.accounts.checkPlan(id)
    else check(profile.available, 'keyRequired')
    const listing = this.catalogs.get(id)
    const choice = listing?.choices.find(option => option.id === model)
    check(listing && choice, 'cloudModel')
    return { profile, model, digest: listing.digest, efforts: choice.efforts, context: choice.context, reserve: 8192, overhead: 1024 }
  }

  async *stream(route: Route, input: readonly Input[], signal: AbortSignal): AsyncGenerator<StreamEvent> {
    const { id } = route.profile
    check(this.resolve(id, route.model).digest === route.digest, 'changed')
    const plan = route.profile.authorization === 'oauth'
    const token = await this.token(route.profile)
    try {
      for await (const event of this.responses.stream(token, route.model, input, signal, plan, route.tuning)) {
        if (plan && event.kind === 'end' && event.failure) this.accounts.observed(id, token, event.failure)
        yield event
      }
    } catch (error) {
      if (plan && !signal.aborted) this.accounts.observed(id, token, publicIssue(error, 'disconnected'))
      throw error
    }
  }

  close() {
    this.accounts.close()
    for (const id of this.catalogs.keys()) this.invalidate(id)
  }
}
