import type { Call, ToolRound } from './toolLoop'
import type { Catalog, Input, Issue, Profile, Route, Terminal, Tuning } from './contracts'
import { isLocal } from './contracts'
import { configuredRoute } from './capabilities'
import type { Repository } from './repository'
import { check, publicIssue } from './errors'

export const LOCAL: Profile = {
  id: 'ollama', label: 'Ollama', provider: 'ollama', destination: 'http://127.0.0.1:11434',
  authorization: 'none', usage: 'Local', account: null, available: false
}

export type StreamEvent = (
  | { kind: 'text'; text: string; queued?:boolean; reportedModel?: string }
  | { kind: 'end'; status: Terminal; reportedModel?: string; failure?: Issue; inputTokens?: number; calls?:Call[]; continuation?:unknown[] }) & {result?:import('./results').ResultPart}

export interface Provider {
  catalog?(): Promise<Catalog>
  models(): Promise<string[]>
  inspect(model: string): Promise<Omit<Route, 'profile' | 'model'>>
  functions?:boolean
  // An adapter that awaits quota, credentials or runtime metadata must call
  // this guard again immediately before transmitting user content.
  stream(route: Route, input: readonly Input[], signal: AbortSignal, tools?:ToolRound, guard?:()=>void): AsyncIterable<StreamEvent>
}

export interface RemoteConnections {
  profiles(): Profile[]
  catalog(id: string): Promise<Catalog>
  resolve(id: string, model: string): Route | Promise<Route>
  functions?(id:string,route?:Route):boolean
  restoreService?(id:string,at:number):void
  image?(id:string,model:string,prompt:string,signal:AbortSignal,guard:()=>void):Promise<import('./results').ResultPart>
  stream: Provider['stream']
}

export interface StudioConnection {
  profile(): Profile
  catalog(): Promise<Catalog>
  resolve(model: string): Promise<Route>
  functions?:boolean
  stream: Provider['stream']
}

// Only a trusted adapter can resolve a non-local profile. No caller-provided origins.
export class Connections {
  private readonly inspections = new Map<string, symbol>()
  private readonly instances = new Map<string, StudioConnection>()
  constructor(private readonly store: Repository, private readonly local?: Provider,
    private readonly remote?: RemoteConnections, ...instances: (StudioConnection | undefined)[]) {
    for (const instance of instances) {
      if (!instance) continue
      this.register(instance)
    }
  }

  get localAdapters(): ReadonlyMap<string, StudioConnection> { return this.instances }

  register(instance: StudioConnection, replace = false) {
    const profile = instance.profile()
    check(isLocal(profile) && !(this.local && profile.id === LOCAL.id) && (replace || !this.instances.has(profile.id)), 'profile')
    this.inspections.delete(profile.id)
    this.instances.set(profile.id, instance)
  }

  unregister(id: string) {
    this.inspections.delete(id)
    this.instances.delete(id)
  }

  profiles() {
    return [...(this.local ? [this.profile(LOCAL.id)] : []),
      ...Array.from(this.instances.values(), client => client.profile()), ...(this.remote?.profiles() ?? [])]
  }

  private profile(id: string): Profile {
    const profile = this.store.profiles().find(p => p.id === id)
    check(profile && profile.id === LOCAL.id && profile.provider === LOCAL.provider
      && profile.destination === LOCAL.destination && profile.authorization === 'none'
      && profile.account === null, 'profile')
    return profile
  }

  // Check the adapter result before it can replace another connection's
  // catalog or use a different runtime. Cloud adapters own the registration
  // and credential lookup for their individual accounts.
  private verify(id: string, profile: Profile) {
    const bound = this.local && id === LOCAL.id ? LOCAL : this.instances.get(id)?.profile()
    check(profile.id === id && isLocal(profile) === !!bound, 'profile')
    if (bound) check(bound.id === id && profile.provider === bound.provider &&
      profile.destination === bound.destination && profile.authorization === bound.authorization, 'profile')
  }

  async catalog(id: string): Promise<Catalog> {
    const instance = this.instances.get(id)
    if (!(this.local && id === LOCAL.id) && !instance) {
      check(this.remote, 'profile')
      const result = await this.remote.catalog(id)
      this.verify(id, result.profile)
      return result
    }
    const inspection = Symbol()
    this.inspections.set(id, inspection)
    const remember = (result: Catalog) => {
      check(this.inspections.get(id) === inspection, 'changed')
      this.verify(id, result.profile)
      return this.store.recordCatalog(result)
    }
    if (instance) return remember(await instance.catalog())
    check(this.local, 'profile')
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
    check(route.model === model, 'profile')
    this.verify(profileId, route.profile)
    return configuredRoute(isLocal(route.profile) ? this.store.localReasoning(route) : route, tuning)
  }

  private async lookup(profileId: string, model: string): Promise<Route> {
    const instance = this.instances.get(profileId)
    if (instance) {
      const route = await instance.resolve(model)
      check(this.instances.get(profileId) === instance, 'changed')
      return route
    }
    if (!this.local || profileId !== LOCAL.id) {
      check(this.remote, 'profile')
      return this.remote.resolve(profileId, model)
    }
    this.profile(profileId)
    check(model, 'missing')
    const info = await this.local.inspect(model)
    const profile = this.profile(profileId)
    return { ...info, profile: { ...profile, available: true }, model }
  }

  async verifyLocal(route:Route){
    if(!isLocal(route.profile))return
    const id=route.profile.id
    const live=await this.lookup(id,route.model)
    this.verify(id,live.profile)
    check(live.model===route.model && live.digest===route.digest && live.capabilities?.tools===true,'changed')
  }
  restoreService(id:string,at:number){
    this.remote?.restoreService?.(id,at)
  }
  async image(id:string,model:string,prompt:string,signal:AbortSignal,guard:()=>void){
    check(this.remote?.image,'toolUnavailable')
    return this.remote.image(id,model,prompt,signal,guard)
  }

  supportsFunctions(route:Route) {
    if (route.capabilities?.tools!==true) return false
    const id=route.profile.id
    const instance=this.local && id===LOCAL.id ? this.local : this.instances.get(id)
    return instance ? instance.functions===true : this.remote?.functions?.(id,route)===true
  }

  private async *localRound(route:Route,input:readonly Input[],signal:AbortSignal,tools:ToolRound,guard:()=>void){
    await this.verifyLocal(route)
    guard()
    check(this.local, 'profile')
    yield* this.local.stream(route,input,signal,tools,guard)
  }

  stream(route: Route, input: readonly Input[], signal: AbortSignal, tools?:ToolRound, guard?:()=>void) {
    const instance = this.instances.get(route.profile.id)
    const authorize=()=>{
      signal.throwIfAborted()
      check(this.instances.get(route.profile.id) === instance, 'changed')
      this.verify(route.profile.id,route.profile)
      guard?.()
    }
    authorize()
    check(!tools || this.supportsFunctions(route),'toolAccess')
    if (this.local && route.profile.id === LOCAL.id) return tools?this.localRound(route,input,signal,tools,authorize):
      this.local.stream(route,input,signal,undefined,authorize)
    if (instance) return instance.stream(route, input, signal, tools, authorize)
    check(this.remote, 'profile')
    return this.remote.stream(route, input, signal, tools, authorize)
  }
}
