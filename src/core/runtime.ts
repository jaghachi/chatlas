import { measureContext } from './conversations'
import type { Catalog, ContextBudget, ContextInput, Route, Tuning, TurnRequest } from './contracts'
import type { Attempt } from './repository'
import type { StreamEvent } from './connections'
import { check } from './errors'

// Codex accepts user input items. Preserve the role boundaries of reviewed
// history and data without leaking any Chatlas IDs to the service.
export function runtimeText(items:readonly ContextInput[]) {
  if(items.length===1 && items[0]!.role==='user')return items[0]!.content
  return 'Chatlas context, in order. Answer the final user message.\n'+
    JSON.stringify(items.map(({role,content})=>({role,content})))
}

// Count the entire intended window, including retained context. Escaping a
// quote-heavy source can cost more than counting its original messages.
export function runtimeEstimate(items:readonly ContextInput[],budget:ContextBudget) {
  return Math.max(measureContext(items,budget),measureContext([{role:'user',content:runtimeText(items)}],budget))
}

export type RuntimeSelection = {kind:'codex'; scope:string; discovery:string; plan?:true}
export type SandboxMode='read-only'|'workspace-write'|'danger-full-access'
export type ApprovalMode='untrusted'|'on-request'|'never'
export type Reviewer='user'|'auto_review'|'guardian_subagent'
export type WebSearchMode='live'|'cached'|'disabled'
export type RuntimeOverrides={
  sandbox?:SandboxMode
  approval?:ApprovalMode
  reviewer?:Reviewer
  search?:WebSearchMode
  effort?:string
  context?:number
}
export type NativeDetails={
  sandbox?:SandboxMode
  profile?:string
  approval?:ApprovalMode|'granular'
  reviewer?:Reviewer
  search?:WebSearchMode
  servers:{name:string;required:boolean;status?:'starting'|'ready'|'failed'|'cancelled'}[]
  features:Record<string,boolean>
  capabilities:{webSearch?:boolean;imageGeneration?:boolean;dynamicTools:boolean;paginatedHistory?:boolean;plan?:boolean}
}
export function describePolicy(policy:NativeDetails,settings:RuntimeOverrides={},effectiveSearch?:string) {
  const mode=settings.sandbox ?? policy.profile ?? policy.sandbox ?? 'Codex default'
  const approval=settings.approval ?? policy.approval
  const reviewer=settings.reviewer ?? policy.reviewer
  const search=effectiveSearch ?? (policy.capabilities.webSearch===false?'unavailable':settings.search ?? policy.search)
  return [mode,approval==='never'?'No approval prompts':approval?'Approvals '+approval:'Native approvals',
    reviewer && approval!=='never'?'Reviewer '+reviewer:undefined,search?'Web search '+search:undefined,
    policy.servers.length?policy.servers.length+' MCP server'+(policy.servers.length===1?'':'s'):undefined].filter(Boolean).join(' · ')
}
export interface RuntimeStatus {
  native?:NativeDetails
  detail?:string
  state:'idle'|'ready'|'missing'|'incompatible'|'signin'|'empty'|'blocked'|'offline'|'hub'|'project'
  workspace?:string
  version?:string
  catalog?:Catalog
  discovery?:string
  primary?:string
}
export type RuntimeAction='status'|'restore'|'choose'|'recheck'|'disconnect'
export interface RuntimePreview {
  mode:'fresh'|'resume'|'fork'
  plan?:true
  workspace:string
  policy:string
  retained:number
  threadId?:string
  lastTurnId?:string
  supplied:string
}
export interface RuntimeBinding {
  threadId:string;turnId:string;conversationId:string;attemptId:string;promptId:string;answerId:string;branch:string|null
}
export type RuntimeEvent=StreamEvent | {kind:'thread';binding:RuntimeBinding} | {kind:'activity';label:string}
export interface RuntimePlan {
  settings?:RuntimeOverrides
  searchLabel?:string
  services?:import('./routing').ServiceSession
  tools?:import('./tools').Tool[]
  request:TurnRequest
  messages:ContextInput[]
  grant:string
}
export interface AgentRuntime {
  resolve(request:TurnRequest):Route
  plan(input:RuntimePlan):RuntimePreview
  stream(input:RuntimePlan,preview:RuntimePreview,attempt:Attempt,signal:AbortSignal,guard:()=>void):AsyncIterable<RuntimeEvent>
  close():void
}

// A composer choice is never a connection fallback. The owner resolves the
// opaque account+project key again, independently of the ordinary catalogs.
export function runtimeRequest(base:TurnRequest,status:RuntimeStatus,model:string,tuning:Tuning,plan=false):TurnRequest {
  const {catalog,discovery}=status
  check(status.state==='ready' && catalog?.scope && discovery,'runtimeUnavailable')
  const {agent:_agent,...request}=base
  return {...request,profileId:catalog.profile.id,model,tuning,runtime:{kind:'codex',scope:catalog.scope,discovery,...(plan && {plan:true})}}
}
