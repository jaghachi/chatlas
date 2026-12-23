import { uid } from '../../core/graph'
import type { ToolRound } from '../../core/toolLoop'
import { randomUUID } from 'node:crypto'
import type { RemoteConnections, StreamEvent } from '../../core/connections'
import type { Catalog, Input, Issue, KeyInput, Profile, Route } from '../../core/contracts'
import { check, publicIssue } from '../../core/errors'
import { accessDenied, catalogLifetime, excludeModel, freshReasoning, modelBudget, rejectReasoning, validTuning } from '../../core/capabilities'
import type { Vault } from '../credentials/vault'
import type { Accounts } from '../credentials/accounts'
import type { SQLiteStore } from '../storage'
import { API } from './http'
import { Responses } from './responses'

interface Listing {
  controller: AbortController
  digest: string
  catalog?: Catalog
}

const apiProfile = {
  provider: 'openai', destination: API, authorization: 'apiKey',
  usage: 'OpenAI API · separately billed', account: null
} as const

export class OpenAIConnections implements RemoteConnections {
  functions() { return true }
  private readonly catalogs = new Map<string, Listing>()
  private closed = false

  constructor(private readonly store: SQLiteStore, readonly vault: Vault,
              private readonly responses: Responses, private readonly accounts: Accounts) {}

  profiles() {
    const profiles: Profile[] = []
    for (const profile of this.store.profiles()) {
      if (profile.provider !== 'openai' || profile.destination !== API || !uid.safeParse(profile.id).success) continue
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

  async saveKey({ profileId, label, key }: KeyInput) {
    if (profileId) check(this.profile(profileId).authorization === 'apiKey', 'profile')
    const checkLabel = () => check(!this.store.profiles().some(p => p.id !== profileId &&
      p.label.toLowerCase() === label.toLowerCase()), 'duplicateLabel')
    checkLabel()
    const id = profileId ?? randomUUID()
    const old = this.store.credentialRef(id)
    const profile = { ...apiProfile, id, label, available: true }
    const ref = randomUUID()
    await this.vault.put(ref, { kind: 'apiKey', profileId: id, key })
    try {
      check(!this.closed && this.store.credentialRef(id) === old, 'changed')
      checkLabel()
      this.store.saveProfile(profile, ref)
    }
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
    this.store.forgetCatalog(id)
    return this.accounts.signOut(id)
  }

  private async token(profile: Profile, forCatalog = false) {
    if (profile.authorization === 'oauth') return this.accounts.access(profile.id, forCatalog)
    const ref = this.store.credentialRef(profile.id)
    const saved = ref && await this.vault.get(ref)
    check(!this.closed && this.store.credentialRef(profile.id) === ref, 'changed')
    check(saved && saved.kind === 'apiKey' && saved.profileId === profile.id && saved.key, 'keyRequired')
    return saved.key
  }

  async catalog(id: string): Promise<Catalog> {
    const profile = this.profile(id)
    this.invalidate(id)
    const listing: Listing = { digest: randomUUID(), controller: new AbortController() }
    this.catalogs.set(id, listing)
    let issue: Issue | null = null
    let token: string | undefined
    const plan = profile.authorization === 'oauth'
    let result: Omit<Catalog, 'profile' | 'issue'> = { models: [] }
    try {
      token = await this.token(profile, true)
      check(this.catalogs.get(id) === listing, 'changed')
      const { choices, excluded, returned,images } = await this.responses.discover(token, listing.controller.signal, plan)
      if (excluded.some(row => row.malformed)) issue = 'malformedCatalog'
      else if (!choices.length) issue = 'catalog'
      result = { returned, excluded,...(images?.length && {images}), models: choices.map(m => m.id),
        names: Object.fromEntries(choices.map(m => [m.id, m.name])),
        capabilities: Object.fromEntries(choices.map(m => [m.id, m.capabilities])),
        efforts: Object.fromEntries(choices.map(m => [m.id, m.efforts])) }
    } catch (error) {
      issue = publicIssue(error, 'cloudOffline')
      // Failure of the listing endpoint says nothing about an individual model.
      if (issue === 'cloudModel') issue = 'cloudError'
    }
    check(this.catalogs.get(id) === listing, 'changed')
    if (plan && token) {
      await this.accounts.observed(id, token, issue)
      check(this.catalogs.get(id) === listing, 'changed')
    }
    const catalog = this.store.recordCatalog({ ...result, profile: this.profile(id), issue })
    listing.catalog = catalog
    this.store.setAvailability(id, !!catalog.models.length && catalog.profile.available)
    return catalog
  }

  restoreService(id:string,at:number){
    if(this.catalogs.has(id))return
    const saved=this.store.serviceCatalog(this.profile(id))
    check(saved && saved.catalog.refreshedAt===at && Date.now()>=at && Date.now()-at<catalogLifetime,'expiredCatalog')
    this.catalogs.set(id,{catalog:saved.catalog,digest:randomUUID(),controller:new AbortController()})
  }
  async image(id:string,model:string,prompt:string,signal:AbortSignal,guard:()=>void){
    const profile=this.profile(id),listing=this.catalogs.get(id)
    check(profile.authorization==='apiKey' && listing && listing.catalog?.images?.includes(model),'toolUnavailable')
    const checkCurrent=()=>{
      guard()
      check(this.catalogs.get(id)===listing && !listing.controller.signal.aborted,'changed')
      const at=listing.catalog?.refreshedAt
      check(at && Date.now()>=at && Date.now()-at<catalogLifetime,'expiredCatalog')
    }
    checkCurrent()
    const token=await this.token(profile)
    checkCurrent()
    try{
      return await this.responses.image(profile,model,prompt,token,AbortSignal.any([signal,listing.controller.signal]),checkCurrent)
    }catch(error){
      if(this.catalogs.get(id)===listing && accessDenied(publicIssue(error))){this.invalidate(id);this.store.forgetCatalog(id)}
      throw error
    }
  }

  // Both preview and commit are network-free. Only an explicit connection
  // selection/refresh loads a catalog. A replacement invalidates every review.
  async resolve(id: string, model: string): Promise<Route> {
    const profile = this.profile(id)
    if (profile.authorization === 'oauth') await this.accounts.checkPlan(id)
    else check(profile.available, 'keyRequired')
    const listing = this.catalogs.get(id)
    const catalog = listing?.catalog
    const entry = catalog?.capabilities?.[model]
    check(listing && catalog?.models.includes(model) && entry, 'cloudModel')
    const now = Date.now()
    if (catalog.refreshedAt) {
      const age = now - catalog.refreshedAt
      check(age >= 0 && age < catalogLifetime, 'expiredCatalog')
    }
    const capabilities = freshReasoning(entry, now)
    return { profile, model, digest: listing.digest, catalogAt: catalog.refreshedAt, capabilities, efforts: capabilities.efforts,
      ...modelBudget(capabilities, false), overhead: 0 }
  }

  private rejected(route: Route, issue: Issue) {
    const id = route.profile.id
    const listing = this.catalogs.get(id)
    if (!listing?.catalog || listing.digest !== route.digest) return
    if (issue === 'reasoningRejected' && route.tuning?.effort) {
      listing.catalog = rejectReasoning(listing.catalog, route.model, route.catalogAt)
      this.store.rejectEffort(route)
    } else if (issue === 'cloudModel') {
      listing.catalog = excludeModel(listing.catalog, route.model)
      this.store.forgetCatalog(id)
    } else if (accessDenied(issue)) {
      this.invalidate(id)
      this.store.forgetCatalog(id)
    }
  }

  async *stream(route: Route, input: readonly Input[], signal: AbortSignal,round?:ToolRound,guard?:()=>void): AsyncGenerator<StreamEvent> {
    const { id } = route.profile
    const current = await this.resolve(id, route.model)
    check(current.digest === route.digest && current.capabilities, 'changed')
    const plan = route.profile.authorization === 'oauth'
    const token = await this.token(route.profile)
    check(this.catalogs.get(id)?.digest === route.digest, 'changed')
    guard?.()
    try {
      const settings = validTuning(current.capabilities, route.tuning ?? {})
      check(route.routing?.native.every(f=>current.capabilities?.hosted?.includes(f)) ?? true,'toolAccess')
      const verify=()=>{guard?.();check(this.catalogs.get(id)?.digest===route.digest,'changed')}
      for await (const event of this.responses.stream(token,route.model,input,signal,plan,settings,round,route.routing,verify,route.profile.label)) {
        if (event.kind === 'end' && event.failure) {
          if (plan) await this.accounts.observed(id, token, event.failure)
          this.rejected(route, event.failure)
        }
        yield event
      }
    } catch (error) {
      if (!signal.aborted) {
        const issue = publicIssue(error, 'disconnected')
        if (plan) await this.accounts.observed(id, token, issue)
        this.rejected(route, issue)
      }
      throw error
    }
  }

  close() {
    this.closed = true
    this.accounts.close()
    for (const id of this.catalogs.keys()) this.invalidate(id)
  }
}
