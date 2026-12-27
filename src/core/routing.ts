import { hostedId,hostedInput,hostedSelection,type Resources,type ResourceAccount } from './hosted'
import { z } from 'zod'
import type { Message,Profile,Route,TurnRequest } from './contracts'
import type { Attempt } from './repository'
import type { ResultPart } from './results'
import type { Tool } from './tools'
import type { RuntimeOverrides,RuntimeStatus } from './runtime'

export const families=['search','fetch','images','code','files','maps','social','browser','connectors','shell','discovery'] as const
export type Family=typeof families[number]
export const familyNames:Record<Family,string>={
  search:'Web search',fetch:'Read a URL',images:'Generate images',code:'Run code',files:'File search',
  maps:'Map search',social:'X search',browser:'Interactive browser',connectors:'Hosted MCP',shell:'Hosted shell',discovery:'Tool discovery'
}
export const providers={codex:'Codex',chatgpt:'ChatGPT sign-in',openai:'OpenAI API',claude:'Claude',
  gemini:'Gemini',grok:'Grok',ollama:'Ollama',lmstudio:'LM Studio',unsloth:'Unsloth Studio',compatible:'OpenAI-compatible'}
export type ProviderKey=keyof typeof providers
export function providerKey(p:Profile):ProviderKey{
  return (p.provider==='openai' && p.authorization==='oauth'?'chatgpt':p.provider) as ProviderKey
}
export const priority={node:'Node',global:'Global override',provider:'Provider global',native:'Native'}
export const permissionNames={ask:'Ask every time',session:'Allow for session',automatic:'Automatic',disabled:'Disabled'}
export type ToolPermission=keyof typeof permissionNames
export const bindingKey=z.string().regex(/^[a-f0-9]{64}$/)
const serviceChoice=z.strictObject({kind:z.literal('service'),id:bindingKey,permission:z.enum(['ask','session','automatic','disabled'])})
export const choice=z.discriminatedUnion('kind',[z.strictObject({kind:z.literal('native')}),
  z.strictObject({kind:z.literal('disabled')}),serviceChoice])
export type Choice=z.infer<typeof choice>
export const toolChoices=z.partialRecord(z.enum(families),choice)
export type ToolChoices=z.infer<typeof toolChoices>
export const runOverrides=z.strictObject({
  sandbox:z.enum(['read-only','workspace-write','danger-full-access']).optional(),
  approval:z.enum(['untrusted','on-request','never']).optional(),
  reviewer:z.enum(['user','auto_review','guardian_subagent']).optional(),
  search:z.enum(['live','cached','disabled']).optional(),
  effort:z.string().regex(/^[a-zA-Z0-9_.-]{1,48}$/).optional(),context:z.int().min(257).max(100_000_000).optional()
})
export const nodeSettings=z.strictObject({
  choices:toolChoices.optional(),run:runOverrides.optional(),browserProfile:z.string().uuid().optional()
})
export type NodeSettings=z.infer<typeof nodeSettings>
export type RunScope='project'|'conversation'|'branch'
export interface RunPreference {
  scope:RunScope
  project:string
  owner:string
  model:string
  chat?:string
  branch?:string
  value:RuntimeOverrides
}
export interface Service {
  id:string
  family:Family
  name:string
  destination:string
  account:string
  usage:string
  execution:'model'|'connector'|'desktop'|'media'|'server'|'online'
  unavailable?:string
}
export interface Preferences {
  revision:number
  global:ToolChoices
  providers:Partial<Record<ProviderKey,ToolChoices>>
  runs:RunPreference[]
  services:Service[]
  accounts:ResourceAccount[]
  web?:{connected:boolean;mode:'session'|'protected'}
}
export const emptyPreferences=():Preferences=>({revision:0,global:{},providers:{},runs:[],services:[],accounts:[]})
const resourceScope={chat:z.string().uuid(),revision:z.int().nonnegative(),scope:bindingKey}
export const settingsAction=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('read'),chat:z.string().uuid()}),
  z.strictObject({op:z.literal('tools'),chat:z.string().uuid(),revision:z.int().nonnegative(),
    provider:z.enum(Object.keys(providers) as [ProviderKey,...ProviderKey[]]).nullable(),choices:toolChoices}),
  z.strictObject({op:z.literal('codex'),chat:z.string().uuid(),revision:z.int().nonnegative(),owner:bindingKey,
    project:z.string().uuid(),scope:z.enum(['project','conversation','branch']),branch:z.string().uuid().optional(),
    model:z.string().min(1).max(256),value:runOverrides}),
  z.strictObject({op:z.literal('web'),chat:z.string().uuid(),revision:z.int().nonnegative(),
    key:z.string().regex(/^[\x21-\x7e]{10,1024}$/).refine(k=>!/^(?:sk-|AIza|xai-|Bearer)/i.test(k)).nullable()}),
  z.strictObject({op:z.literal('saveResource'),...resourceScope,id:hostedId.optional(),connection:hostedInput}),
  z.strictObject({op:z.literal('removeResource'),...resourceScope,id:hostedId}),
  z.strictObject({op:z.literal('resources'),...resourceScope,selected:hostedSelection}),
  z.strictObject({op:z.literal('revoke'),chat:z.string().uuid()})
])
export type SettingsAction=z.infer<typeof settingsAction>
export function chooseService(family:Family,prefs:Pick<Preferences,'global'|'providers'>,provider:ProviderKey,node?:ToolChoices){
  for(const [source,choices] of [['node',node],['global',prefs.global],['provider',prefs.providers[provider]]] as const){
    if(choices?.[family])return {source,choice:choices[family]!}
  }
  return {source:'native' as const,choice:{kind:'native'} as Choice}
}
export function runSettings(runs:RunPreference[],owner:string,model:string,project:string,chat:string,path:string[],prompt?:RuntimeOverrides){
  const projectLevel:RuntimeOverrides={},conversation:RuntimeOverrides={}
  const branches=new Map<string|undefined,RuntimeOverrides>()
  for(const row of runs){
    if(row.owner!==owner || row.project!==project || row.model && row.model!==model)continue
    if(row.scope==='project')Object.assign(projectLevel,row.value)
    else if(row.chat===chat){
      if(row.scope==='conversation')Object.assign(conversation,row.value)
      else branches.set(row.branch,{...branches.get(row.branch),...row.value})
    }
  }
  let inherited={...projectLevel,...conversation}
  for(const id of path){
    const value=branches.get(id)
    if(value)inherited={...inherited,...value}
  }
  return {project:projectLevel,conversation,branch:branches.get(path.at(-1)) ?? {},prompt:prompt ?? {},
    inherited,effective:{...inherited,...prompt}}
}
export function settingsTarget(r:Pick<TurnRequest,'targetId'|'action'>,parent:string|null){
  return r.action==='edit'?parent:r.targetId
}
export interface Selection {
  family:Family
  source:keyof typeof priority
  state:'native'|'disabled'|'service'|'unavailable'
  native:boolean
  service?:Service
  permission?:ToolPermission
  reason?:string
  fallback?:boolean
}
export interface Routing {
  choices:Selection[]
  required?:Family
  resources?:Resources
  native:Family[]
  run?:RuntimeOverrides
  revision:number
  browserProfile?:string
}
export interface Offer {
  native:Family[]
  functions:boolean
  replaceable?:Family[]
  reasons?:Partial<Record<Family,string>>
}
export function resolveTools(prefs:Preferences,provider:ProviderKey,offer:Offer,node?:NodeSettings):Routing {
  const choices:Selection[]=families.map(family=>{
    const {source,choice}=chooseService(family,prefs,provider,node?.choices)
    const native=offer.native.includes(family)
    const replaceable=!native || !offer.replaceable || offer.replaceable.includes(family)
    const base={family,source,native}
    if(choice.kind==='disabled'||(choice.kind==='service' && choice.permission==='disabled')){
      return {...base,state:'disabled',...(!replaceable && {reason:'Codex cannot suppress this native tool on this installation.'})}
    }
    if(choice.kind==='native'){
      if(native)return {...base,state:'native'}
      return {...base,state:'unavailable',reason:offer.reasons?.[family] ?? 'Unavailable for this model or connection.'}
    }
    const service=prefs.services.find(s=>s.id===choice.id && s.family===family)
    const permission=choice.permission
    const reason=!replaceable?'The installed runtime cannot hide the equivalent native tool.':
      !offer.functions?'This model cannot initiate a Chatlas tool call.':
      !service?'The selected connection is missing or has changed.':service.unavailable
    if(reason)return {...base,state:'unavailable',reason,service,permission}
    return {...base,state:'service',service,permission}
  })
  return {revision:prefs.revision,choices,native:choices.filter(x=>x.state==='native').map(x=>x.family),
    ...(node?.browserProfile && {browserProfile:node.browserProfile})}
}
export function nativeOffer(route:Route,functions:boolean,status?:RuntimeStatus,run:RuntimeOverrides={},value:Resources={}):Offer{
  if(route.profile.provider!=='codex'){
    const reasons={...route.capabilities?.limitations}
    const native=(route.capabilities?.hosted ?? []).filter(f=>{
      if(f==='search' && route.profile.provider==='openai' && route.tuning?.effort==='minimal'){
        reasons.search='Web search is unavailable at minimal reasoning. Select low or higher.'
        return false
      }
      if(f==='files' && !value.stores?.length){
        reasons.files='Select file stores for this API connection under Hosted tools.'
        return false
      }
      if(f==='connectors' && !value.endpoint){
        reasons.connectors='Select a saved public MCP server for this API connection under Hosted tools.'
        return false
      }
      return true
    })
    return {functions,native,reasons}
  }
  const n=status?.native
  const search=run.search ?? n?.search
  const native:Family[]=[]
  const reasons:Offer['reasons']={}
  if(n?.capabilities.webSearch!==false && search!=='disabled')native.push('search')
  else reasons.search=search==='disabled'?'Disabled in Codex settings.':'The Codex service does not offer search.'
  if(n?.capabilities.imageGeneration!==false && n?.features.image_generation!==false)native.push('images')
  if(n?.features.in_app_browser || n?.features.computer_use)reasons.browser='The CLI does not expose a desktop browser session. Select a browser service.'
  return {functions:!!n?.capabilities.dynamicTools,native,replaceable:['search','images'],reasons}
}
export function googleConflict(model:string,families:Family[],functions:boolean){
  if(!families.length)return
  if(functions && !/^gemini-(?:[34](?:[.-]|$)|helium$)/.test(model))
    return 'This Gemini version cannot mix hosted tools and functions. Disable the external functions to use native tools.'
  if(families.includes('files') && families.some(f=>f!=='files'))
    return 'Gemini file search runs separately from other built-in tools. Choose Native for the preferred tool on this node.'
  if(families.includes('maps') && families.includes('search') &&
     !/^gemini-(?:4(?:[.-]|$)|3\.[5-9](?:[.-]|$)|helium$)/.test(model))
    return 'Combining Google Search and Maps needs Gemini 3.5 or later. Choose Native for the preferred tool on this node.'
}
// Give a more specific explicit choice priority when Google disallows a tool
// combination. Preserve the reason for every skipped native tool in preview.
export function combineServices(provider:ProviderKey,model:string,routing:Routing,hasFunctions:boolean){
  function hide(family:Family,reason:string){
    const row=routing.choices.find(s=>s.family===family && s.state==='native')
    if(!row)return
    row.state='unavailable'
    row.native=false
    row.reason=reason
    routing.native=routing.native.filter(f=>f!==family)
  }
  if(!hasFunctions && !routing.native.includes('connectors'))
    hide('discovery','Tool discovery needs function definitions or a hosted MCP server.')
  if(provider!=='gemini')return
  const order=Object.keys(priority)
  const weight=(family:Family)=>order.indexOf(routing.choices.find(c=>c.family===family)!.source)
  const active:Family[]=[]
  for(const family of [...routing.native].sort((a,b)=>weight(a)-weight(b))){
    const reason=googleConflict(model,[...active,family],hasFunctions)
    if(reason)hide(family,reason)
    else active.push(family)
  }
  for(const row of routing.choices)if(row.state==='unavailable' && row.native){
    const reason=googleConflict(model,[...active,row.family],hasFunctions)
    if(reason){row.native=false;row.reason=[row.reason,reason].join(' ')}
    else active.push(row.family)
  }
}
export type NativeSearch=(query:string,signal:AbortSignal,guard:()=>void)=>Promise<{text:string;result?:ResultPart}>
export interface ServiceSession {
  route:Route
  tools:Tool[]
  activity:string[]
  browserEpoch?:()=>number
  send:(name:string,args:unknown,operation:string,request?:{browserEpoch?:number;signal?:AbortSignal;search?:NativeSearch})=>Promise<{text:string;result?:ResultPart}>
  close?:()=>void
}
export interface RoutingPlan {
  routing:Routing
  guard:()=>void
  tools:Tool[]
  fingerprint:string
  activate:(attempt:Attempt,signal:AbortSignal,guard:()=>void)=>Promise<ServiceSession>
}
export interface RoutingEngine {
  prepare(request:TurnRequest,route:Route,messages:Message[],parent:string|null):RoutingPlan
}
