import { randomUUID } from 'node:crypto'
import { accessDenied,catalogLifetime,excludeModel,modelBudget } from '../../core/capabilities'
import { uid } from '../../core/graph'
import type { RemoteConnections,StreamEvent } from '../../core/connections'
import type { Catalog,Input,KeyInput,Profile,Route } from '../../core/contracts'
import { developerKey,isVendor,type DeveloperKey,type Vendor } from '../../core/developer'
import { check,Fault,publicIssue } from '../../core/errors'
import { Quotas } from '../../core/quota'
import type { ToolRound } from '../../core/toolLoop'
import type { Vault } from '../credentials/vault'
import { cloudModelName,object } from '../guards'
import type { SQLiteStore } from '../storage'
import { eligible,protocols,validateCursor } from './frontier'
import { generateImage,imageModel } from './media'
import { vendorTools } from './vendorTools'
import { protectCredential } from './framing'
import { discardBody,request,type Transport } from './http'
import type { OpenAIConnections } from './openai'

type DeveloperProfile=Profile & { provider:Vendor }
interface Listing { digest:string;controller:AbortController;access:AbortController;catalog?:Catalog }
const usage='API usage · charges may apply'
function unit(profile:DeveloperProfile,model:string) {
  return JSON.stringify([profile.provider,profile.account?.trim().toLowerCase() || '*',
    profile.provider==='grok' ? model:'*'])
}
async function accept(response:Response,quotas:Quotas,group:string,discovery=false) {
  if (response.ok && !response.redirected) return
  const { status,headers }=response
  if (status===429) quotas.cool(group,headers.get('retry-after'))
  let code:unknown
  if (status===400 || status===429 || status===403) {
    const body=await response.json().catch(()=>null) as unknown
    const error=object(body) && object(body.error) ? body.error : undefined
    code=error?.code ?? error?.type ?? error?.status
    if(!discovery&&status===400&&typeof error?.message==='string'&&
      /(first message|start with.*user|roles?.*alternat|consecutive (user|assistant) messages)/i.test(error.message))
      throw new Fault('historyOrder')
    if (Array.isArray(error?.details) && error.details.some(d=>object(d) && d.reason==='API_KEY_INVALID')) code='invalid_api_key'
  } else await discardBody(response)
  if (code==='invalid_api_key' || status===401) throw new Fault('keyInvalid')
  if (['insufficient_quota','quota_exceeded','billing_error','credit_balance_too_low'].includes(String(code)) || status===402) throw new Fault('quota')
  throw new Fault(status===403?'apiDenied':status===429?'rate':status===404 && !discovery?'cloudModel':
    status>=500?'cloudBusy':'cloudError')
}

export class DeveloperConnections implements RemoteConnections {
  private readonly catalogs=new Map<string,Listing>()
  private readonly quotas=new Quotas()
  private closed=false
  constructor(private readonly store:SQLiteStore,private readonly vault:Vault,private readonly transport:Transport=fetch) {}
  functions(id:string,route?:Route) {
    const listing=this.catalogs.get(id)
    return !!listing && !!route && listing.digest===route.digest && listing.catalog?.models.includes(route.model)===true &&
      listing.catalog.capabilities?.[route.model]?.tools===true
  }
  profiles() {
    const result:DeveloperProfile[]=[]
    for (const p of this.store.profiles()) {
      if (p.authorization!=='apiKey' || !uid.safeParse(p.id).success || !isVendor(p.provider) || p.usage!==usage ||
        p.destination!==protocols[p.provider].origin) continue
      const ref=this.store.credentialRef(p.id)
      result.push({ ...p,provider:p.provider,available:!!ref && this.vault.has(ref) })
    }
    return result
  }
  private profile(id:string) {
    const profile=this.profiles().find(p=>p.id===id)
    check(profile,'profile')
    return profile
  }
  private async credentials(profile:DeveloperProfile) {
    const ref=this.store.credentialRef(profile.id)
    const value=ref && await this.vault.get(ref)
    check(!this.closed && this.store.credentialRef(profile.id)===ref,'changed')
    check(value && value.kind==='developer' && value.profileId===profile.id && value.provider===profile.provider,'keyRequired')
    return value
  }
  private invalidate(id:string) {
    const previous=this.catalogs.get(id)
    previous?.controller.abort()
    previous?.access.abort()
    this.catalogs.delete(id)
  }
  async save(input:DeveloperKey) {
    check(developerKey.safeParse(input).success,'keyFormat')
    const { profileId,provider,label,quota,workspace,key }=input
    if (profileId) check(this.profile(profileId).provider===provider,'profile')
    const checkLabel=()=>check(!this.store.profiles().some(p=>p.id!==profileId &&
      p.label.toLowerCase()===label.toLowerCase()),'duplicateLabel')
    checkLabel()
    const id=profileId ?? randomUUID()
    const ref=randomUUID(),old=this.store.credentialRef(id)
    const profile:DeveloperProfile={ id,label,provider,destination:protocols[provider].origin,authorization:'apiKey',
      usage,account:quota ?? null,available:true }
    await this.vault.put(ref,{ kind:'developer',profileId:id,provider,key,workspace })
    try {
      check(!this.closed && this.store.credentialRef(id)===old,'changed')
      checkLabel()
      this.store.saveProfile(profile,ref)
    } catch (error) { this.vault.remove(ref);throw error }
    this.invalidate(id)
    if (old) this.vault.remove(old)
    return profile
  }
  remove(id:string) {
    this.profile(id)
    this.invalidate(id)
    const ref=this.store.credentialRef(id)
    if (ref) this.vault.remove(ref)
    this.store.removeKey(id)
  }
  async catalog(id:string):Promise<Catalog> {
    const profile=this.profile(id)
    const { provider }=profile
    // A catalog supersedes queued reviews, not a generation already sent
    // with the same credential. Removing or replacing that credential
    // invalidates both lifetimes, including jobs on earlier listings.
    const previous=this.catalogs.get(id)
    previous?.controller.abort()
    const access=previous && !previous.access.signal.aborted ? previous.access : new AbortController()
    const listing:Listing={ digest:randomUUID(),controller:new AbortController(),access }
    this.catalogs.set(id,listing)
    const protocol=protocols[provider]
    const result:Catalog={ profile,models:[],issue:null,returned:0,capabilities:{},excluded:[],names:{} }
    const seen=new Set<string>(),ids=new Set<string>()
    let cursor:string|undefined
    try {
      const { key,workspace }=await this.credentials(profile)
      for (let page=0;page<50;page++) {
        const response=await request(this.transport,protocol.origin+protocol.list(cursor),
          { method:'GET',headers:protocol.headers(key,workspace),signal:listing.controller.signal },20000)
        await accept(response,this.quotas,unit(profile,''),true)
        const data:unknown=await response.json().catch(()=>null)
        check(object(data),'malformedCatalog')
        const parsed=protocol.page(data)
        check(result.returned!+parsed.rows.length<=5000,'malformedCatalog')
        for (const raw of parsed.rows) {
          result.returned!++
          const name=object(raw) ? protocol.identify(raw):undefined
          if (!object(raw) || !cloudModelName(name) || name.includes(key) || ids.has(name)) {
            result.issue='malformedCatalog'
            result.excluded!.push({ id:'Invalid entry',reason:'Missing, duplicate or invalid ID',malformed:true })
            continue
          }
          ids.add(name)
          if(imageModel(provider,name,raw)){(result.images ??= []).push(name);continue}
          const caps=eligible(raw) && protocol.capabilities(raw,name)
          if (!caps) { result.excluded!.push({ id:name,reason:'No supported text stream on this route.' });continue }
          result.models.push(name)
          result.names![name]=name
          result.capabilities![name]={ ...caps,routeVersion:protocol.version,inputs:['text'],outputs:['text'],streaming:true,
            ...vendorTools(provider,name,raw),verification:'configured',quotaScope:unit(profile,name),reasoning:'unknown' }
        }
        cursor=parsed.cursor
        validateCursor(cursor,seen,key)
        if (!cursor) break
      }
      check(!cursor,'malformedCatalog')
      if (!result.models.length && !result.issue) result.issue='catalog'
    } catch (error) {
      result.issue=publicIssue(error,'cloudOffline')
      result.models=[];result.images=[];result.capabilities={};result.excluded=[];result.returned=0
    }
    check(this.catalogs.get(id)===listing,'changed')
    if (result.issue && accessDenied(result.issue)) listing.access.abort()
    const catalog=this.store.recordCatalog(result)
    listing.catalog=catalog
    this.store.setAvailability(id,!!catalog.models.length && profile.available)
    return catalog
  }
  restoreService(id:string,at:number){
    if(this.catalogs.has(id))return
    const saved=this.store.serviceCatalog(this.profile(id))
    check(saved && saved.catalog.refreshedAt===at && Date.now()>=at && Date.now()-at<catalogLifetime,'expiredCatalog')
    this.catalogs.set(id,{catalog:saved.catalog,digest:randomUUID(),controller:new AbortController(),access:new AbortController()})
  }
  async image(id:string,model:string,prompt:string,signal:AbortSignal,guard:()=>void){
    const profile=this.profile(id),listing=this.catalogs.get(id)
    check(listing && listing.catalog?.images?.includes(model) && (profile.provider==='grok'||profile.provider==='gemini'),'toolUnavailable')
    const group=unit(profile,model)
    const active=AbortSignal.any([signal,listing.controller.signal,listing.access.signal,AbortSignal.timeout(600000)])
    const release=await this.quotas.acquire(group,active)
    try{
      const {key,workspace}=await this.credentials(profile)
      const {headers}=protocols[profile.provider]
      const current=()=>{
        guard()
        active.throwIfAborted()
        const at=listing.catalog?.refreshedAt
        check(at && Date.now()>=at && Date.now()-at<catalogLifetime,'expiredCatalog')
      }
      return await generateImage(this.transport,profile,model,prompt,headers(key,workspace),key,active,current,
        response=>accept(response,this.quotas,group))
    }catch(error){
      if(this.catalogs.get(id)===listing && accessDenied(publicIssue(error))){this.invalidate(id);this.store.forgetCatalog(id)}
      throw error
    }finally{release()}
  }
  resolve(id:string,model:string):Route {
    const profile=this.profile(id)
    check(profile.available,'keyRequired')
    const listing=this.catalogs.get(id)
    const catalog=listing?.catalog
    const caps=catalog?.capabilities?.[model]
    check(listing && catalog && catalog.models.includes(model) && caps &&
      caps.routeVersion===protocols[profile.provider].version,'cloudModel')
    const age=Date.now()-(catalog.refreshedAt ?? Date.now())
    check(age>=0 && age<catalogLifetime,'expiredCatalog')
    return { profile,model,capabilities:caps,digest:listing.digest,catalogAt:catalog.refreshedAt,
      ...modelBudget(caps,false),overhead:0 }
  }
  async *stream(route:Route,input:readonly Input[],signal:AbortSignal,tools?:ToolRound,guard?:()=>void):AsyncGenerator<StreamEvent> {
    const { id }=route.profile
    const caps=this.resolve(id,route.model).capabilities
    check((!tools || caps?.tools) && (route.routing?.native.every(f=>caps?.hosted?.includes(f)) ?? true),'toolAccess')
    const profile=this.profile(id)
    const listing=this.catalogs.get(id)
    check(listing && listing.digest===route.digest,'changed')
    const group=unit(profile,route.model)
    const waiting=this.quotas.waiting(group)
    if (waiting) yield { kind:'text',text:'',queued:true }
    const deadline=AbortSignal.timeout(600000)
    const approval=AbortSignal.any([signal,listing.controller.signal,deadline])
    let release:()=>void
    try { release=await this.quotas.acquire(group,approval) }
    catch (error) {
      if (signal.aborted) throw error
      throw new Fault(deadline.aborted?'rate':'changed')
    }
    try {
      if (waiting) yield { kind:'text',text:'',queued:false }
      check(!approval.aborted,'changed')
      const { key,workspace }=await this.credentials(profile)
      check(!approval.aborted && this.resolve(id,route.model).digest===route.digest &&
        route.profile.destination===profile.destination && route.profile.provider===profile.provider,'changed')
      const protocol=protocols[profile.provider]
      const {path,body,headers:extra}=protocol.payload(route,input,tools)
      const active=AbortSignal.any([signal,listing.access.signal])
      const headers={...protocol.headers(key,workspace),...extra}
      guard?.()
      const response=await request(this.transport,protocol.origin+path,{ method:'POST',body:JSON.stringify(body),
        signal:active,headers:{ ...headers,
          'Content-Type':'application/json',Accept:'text/event-stream' } },600000)
      await accept(response,this.quotas,group)
      if (!response.body || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!=='text/event-stream') {
        await discardBody(response)
        throw new Fault('cloudStream')
      }
      for await (const event of protectCredential(protocol.decode(response.body,key,{route,tools,transport:this.transport,signal:active,headers,guard}),key)) {
        check(!signal.aborted && !listing.access.signal.aborted,'changed')
        if (event.kind==='end' && event.failure==='rate') this.quotas.cool(group,response.headers.get('retry-after'))
        yield event
      }
    } catch (error) {
      const issue=publicIssue(error,'cloudOffline')
      const listing=this.catalogs.get(id)
      if (listing?.digest===route.digest && !signal.aborted) {
        if (issue==='cloudModel' && listing.catalog) {
          listing.catalog=excludeModel(listing.catalog,route.model)
          this.store.forgetCatalog(id)
        }
        if (accessDenied(issue)) { this.invalidate(id);this.store.forgetCatalog(id) }
      }
      throw new Fault(issue)
    } finally { release() }
  }
  close() {
    this.closed=true
    for (const id of this.catalogs.keys()) this.invalidate(id)
  }
}

// The resolver owns membership. An ID is never selected by guessing an
// origin, key prefix, model identifier or billing mode.
export class CloudRoutes implements RemoteConnections {
  constructor(readonly openai:OpenAIConnections,readonly developer:DeveloperConnections) {}
  profiles() { return [...this.openai.profiles(),...this.developer.profiles()] }
  private adapter(id:string):RemoteConnections {
    const adapters=[this.openai,this.developer].filter(a=>a.profiles().some(p=>p.id===id))
    check(adapters.length===1,'profile')
    return adapters[0]!
  }
  restoreService(id:string,at:number){this.adapter(id).restoreService?.(id,at)}
  async image(id:string,model:string,prompt:string,signal:AbortSignal,guard:()=>void){
    const adapter=this.adapter(id)
    check(adapter.image,'toolUnavailable')
    return adapter.image(id,model,prompt,signal,guard)
  }
  functions(id:string,route?:Route) { return this.adapter(id).functions?.(id,route)===true }
  resolve(id:string,model:string) { return this.adapter(id).resolve(id,model) }
  catalog(id:string) { return this.adapter(id).catalog(id) }
  stream(route:Route,inputs:readonly Input[],signal:AbortSignal,tools?:ToolRound,guard?:()=>void) {
    const adapter=this.adapter(route.profile.id)
    check(!tools || adapter.functions?.(route.profile.id,route),'toolAccess')
    return adapter.stream(route,inputs,signal,tools,guard)
  }
  saveKey(input:KeyInput) { return this.openai.saveKey(input) }
  removeKey(id:string) {
    const owner=this.adapter(id)
    if (owner===this.developer) this.developer.remove(id)
    else this.openai.removeKey(id)
  }
  close() { this.developer.close();this.openai.close() }
}
