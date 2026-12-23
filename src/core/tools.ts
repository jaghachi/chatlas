import { z } from 'zod'
import { bodyText, geometry, revisionNo, titleText, uid } from './graph'
import { citation, type Citation, unassigned } from './library'

export const toolName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
export const operationId = z.string().regex(/^[a-zA-Z\d_.-]{1,100}$/)
export const credential = z.string().regex(/^[A-Za-z\d_-]{59}$/)
export const customTarget = z.strictObject({
  command:bodyText(1024),args:z.array(z.string().max(2048)).max(32),cwd:bodyText(1024),
  env:z.array(z.string().regex(/^[A-Z][A-Z0-9_]{1,48}$/)).max(12)
})
export type Target = z.infer<typeof customTarget>
export type Data = Record<string,unknown>
export interface Tool { name:string; description:string; inputSchema:Data }
export interface Connector {
  id:string; name:string; transport:'stdio'; enabled:boolean; revision:number
  target:Target; digest:string; envRefs:string[]
}
export interface ClientRecord {
  id:string; name:string; publicKey:string; projectId:string; revision:number; enabled:boolean
  expires:number; transport:'stdio'|'https'
  privateAccess?:{ device:string;deviceKey:string;origin:string;allowed:string[];agent?:{ id:string;revision:number } }
}
export type Effect = 'read'|'write'
export const mappedFamilies=['search','fetch','images','code','files','maps','social','browser'] as const
export interface Binding extends Tool {
  family?:typeof mappedFamilies[number]
  connector:string|null; original:string; digest:string; revision:number; enabled:boolean
  effect:Effect; resource:string; constraints:Record<string,string>; limit:number
}
export interface Grant {
  id:string; revision:number; projectId:string; subject:string; binding:string; bindingRevision:number; expires:number
  permission:'read'|'request'; epochs:Record<string,number>; sources:Citation[]; shares:string[]; enabled:boolean
}
export interface Share {
  id:string; subject:string; projectId:string; conversationId:string; epoch:number; expires:number
  messages:{ id:string; revision:0; digest:string }[]; enabled:boolean
}
export type RunMode = 'paired'|'owner'|'model'|'debate'|'agent'
export interface Caller {
  mode:RunMode; subject:string; projectId:string; allowed?:readonly string[]; tools:boolean
  chat?:string; attempt?:string; destination?:string; remote?:boolean
}
export interface Access {
  caller:Caller; client?:ClientRecord; connector?:Connector; binding:Binding; grant:Grant
  projectEnabled:boolean; upstream:boolean; now:number
}

// Identities come from an authenticated session or a frozen local run. No
// capability, project, approval or target supplied by a tool can widen them.
export function authorize({ caller,client,connector,binding,grant,projectEnabled,upstream,now }:Access) {
  const { projectId,subject,mode,allowed } = caller
  if (!projectEnabled || !upstream || !subject || !caller.tools || projectId === unassigned ||
      !binding.enabled || !grant.enabled || grant.expires <= now ||
      grant.projectId !== projectId || grant.subject !== subject || grant.binding !== binding.name ||
      grant.bindingRevision !== binding.revision || (allowed && !allowed.includes(binding.name))) return false
  if (binding.family==='browser' && mode!=='model')return false
  if (binding.connector && !(connector?.id === binding.connector && connector.enabled)) return false
  if (binding.effect === 'write' && (grant.permission !== 'request' || mode === 'debate')) return false
  if ((mode === 'agent' || mode === 'debate') && !allowed) return false
  if (mode==='paired' && client?.transport==='https' && (!client.privateAccess?.allowed.includes(binding.name) ||
      binding.effect!=='read' || binding.connector || !builtins.some(b=>b.name===binding.name))) return false
  if (mode === 'paired') return !!client?.enabled && client.expires > now && client.projectId === projectId && client.id === subject
  return !client && subject === (mode === 'owner' ? 'owner' : 'model') && !!caller.chat
}

const expires = z.int().positive()
const subject = z.union([uid,z.enum(['owner','model'])])
const grantFields = { projectId:uid,subject,expires }
export const toolAdmin = z.discriminatedUnion('op',[
  z.strictObject({ op:z.literal('policy'),projectId:uid,enabled:z.boolean() }),
  z.strictObject({ op:z.literal('pair'),projectId:uid,name:titleText,publicKey:credential,expires,confirmed:z.literal(true) }),
  z.strictObject({ op:z.literal('connect'),name:titleText,target:customTarget,confirmed:z.literal(true) }),
  z.strictObject({ op:z.literal('inspect'),id:uid }),
  z.strictObject({ op:z.literal('publish'),family:z.enum(mappedFamilies).optional(),id:uid,original:toolName,digest:bodyText(80),name:toolName,
    effect:z.enum(['read','write']),resource:titleText,constraints:z.record(toolName,bodyText(256)),
    limit:z.int().min(128).max(16384),confirmed:z.literal(true) }),
  z.strictObject({ op:z.literal('grant'),...grantFields,binding:toolName,revision:revisionNo,
    permission:z.enum(['read','request']),sources:z.array(citation).max(128) }),
  z.strictObject({ op:z.literal('share'),...grantFields,subject:uid,conversationId:uid,
    path:z.array(uid).min(1).max(256),confirmed:z.literal(true) }),
  z.strictObject({ op:z.literal('revoke'),kind:z.enum(['grant','client','share','connector','binding']),id:toolName.or(uid) }),
  z.strictObject({ op:z.literal('approve'),id:uid,stamp:uid,allow:z.boolean() }),
  z.strictObject({ op:z.literal('reconcile'),id:uid,outcome:z.enum(['applied','not-applied']) })
])
export type ToolAdmin = z.infer<typeof toolAdmin>
export const toolQuery = z.strictObject({ projectId:uid,conversationId:uid.optional(),attempt:uid.optional(),
  filter:bodyText(120).optional(),offset:z.int().nonnegative().max(100000).optional() })
export type ToolQuery = z.infer<typeof toolQuery>
export const invocation = z.strictObject({ name:toolName,args:z.record(z.string().max(128),z.unknown()),operation:operationId })
export type Invocation = z.infer<typeof invocation>
export const manualCall = invocation.extend({ conversationId:uid })
export const toolCard = z.strictObject({ id:uid,conversationId:uid,expected:revisionNo,box:geometry })
export const bridgeInput = z.discriminatedUnion('op',[
  z.strictObject({ op:z.literal('list') }),invocation.extend({ op:z.literal('call'),operation:operationId.optional() })
])
export type BridgeInput = z.infer<typeof bridgeInput>
export type Status = 'pending'|'running'|'denied'|'failed'|'success'|'unknown'|'applied'|'not-applied'
export interface Outcome { id:string; status:Status; text?:string; unavailable?:boolean }
export interface Audit {
  id:string; subject:string; projectId:string; attempt?:string; chat?:string; name:string; revision:number
  destination:string; resource:string; decision:string; status:Status; start:number; end?:number
}
export interface Approval extends Audit {
  operation:string; stamp:string; expires:number; args:string; reason:string; output?:string
}
export interface Candidate extends Tool { digest:string }
export interface ToolState {
  enabled:boolean; clients:ClientRecord[]; connectors:Connector[]; bindings:Binding[]; grants:Grant[]; shares:Share[]
  audit:(Audit & { text?:string })[]; approvals:Approval[]; ownerFile?:string; root?:string
}
export const builtins = [
  { name:'chatlas_search_memory',description:'Find approved project evidence. Returns citations and short untrusted excerpts.',
    properties:{ query:{ type:'string',minLength:1,maxLength:256 } } },
  { name:'chatlas_read_source',description:'Read an authorized source excerpt at its cited revision.',
    properties:{ id:{ type:'string',maxLength:36 }, revision:{ type:'integer',minimum:0 } } },
  { name:'chatlas_read_branch',description:'Read a reviewed branch by its opaque snapshot ID. No linked content.',
    properties:{ snapshot:{ type:'string',maxLength:36 } } }
].map(({ name,description,properties }):Binding => ({ name,original:name,description,digest:'1',
  inputSchema:{ type:'object',properties,required:Object.keys(properties),additionalProperties:false },
  connector:null,revision:1,enabled:true,effect:'read',resource:'Explicitly shared content',constraints:{},limit:32768 }))
