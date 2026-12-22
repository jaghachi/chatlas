import { z } from 'zod'
import { bodyText,geometry,revisionNo,titleText,uid } from './graph'
import { reasoningLevels } from './capabilities'
import { toolName } from './tools'
import type { Route,TurnRequest } from './contracts'

export const versionRef=z.strictObject({ id:uid,revision:z.int().positive() })
export type VersionRef=z.infer<typeof versionRef>
export const refKey=(ref:VersionRef)=>ref.id+'@'+ref.revision
export const versionOf=({ id,revision }:VersionRef):VersionRef=>({ id,revision })
const policy=z.enum(['off','project','personal'])
const requested=z.array(toolName).max(32).refine(a=>a.length===new Set(a).size)
const fields={ profileId:bodyText(128).optional(),model:bodyText(512).optional(),memory:policy.optional(),tools:requested.optional() }
export const slotSettings=z.strictObject(fields)
export type SlotSettings=z.infer<typeof slotSettings>
export const personality=z.strictObject({ kind:z.literal('personality'),name:titleText,body:bodyText(60000),
  tags:z.array(bodyText(48)).max(32),language:bodyText(48),author:z.string().max(256),
  origin:bodyText(256),license:z.enum(['original','CC0-1.0','unknown']),reviewed:z.boolean(),forDevs:z.boolean().optional() })
export const agent=z.strictObject({ kind:z.literal('agent'),name:titleText,expertise:z.string().max(8000),
  personality:versionRef.optional(),...fields,memory:policy,tools:requested })
export const slot=z.strictObject({ id:uid,alias:titleText,agent:versionRef.optional(),...fields })
export const group=z.strictObject({ kind:z.literal('group'),name:titleText,
  slots:z.array(slot).max(16).refine(a=>new Set(a.map(s=>s.id)).size===a.length) })
export const definition=z.discriminatedUnion('kind',[personality,agent,group])
export type Definition=z.infer<typeof definition>
export type Agent=z.infer<typeof agent>
export type Personality=z.infer<typeof personality>
export type Group=z.infer<typeof group>
export type Slot=z.infer<typeof slot>
export type MemoryLevel=z.infer<typeof policy>
export interface Version<T extends Definition=Definition> extends VersionRef {
  data:T; archived:boolean; at:number; parent?:VersionRef
}
export const definitionChange=z.discriminatedUnion('op',[
  z.strictObject({ op:z.literal('save'),prior:versionRef.optional(),data:definition }),
  z.strictObject({ op:z.literal('duplicate'),source:versionRef,name:titleText }),
  z.strictObject({ op:z.literal('archive'),source:versionRef,archived:z.boolean() }),
  z.strictObject({ op:z.literal('restore'),source:versionRef,head:versionRef })
])
export type DefinitionChange=z.infer<typeof definitionChange>
export const findDefinitions=z.strictObject({ kind:z.enum(['personality','agent','group']).optional(),
  history:uid.optional(),query:z.string().max(256).optional(),offset:revisionNo.optional(),archived:z.boolean().optional(),
  reviewed:z.boolean().optional() })
export type FindDefinitions=z.infer<typeof findDefinitions>
export const agentUse=z.strictObject({ ref:versionRef,role:z.enum(['answer','review']),override:slotSettings.optional() })
export type AgentUse=z.infer<typeof agentUse>
export const agentCard=z.strictObject({ conversationId:uid,ref:versionRef,expected:revisionNo,box:geometry })
export const tuningInput=z.strictObject({
  instructions:z.string().max(100000).refine(s=>s.isWellFormed() && !s.includes('\0')).optional(),
  context:z.int().positive().optional(),limit:z.int().positive().optional(),temperature:z.number().min(0).max(2).optional(),
  topP:z.number().positive().max(1).optional(),topK:z.int().min(1).max(1000).optional(),
  effort:z.string().refine(s=>!!reasoningLevels([s])?.length).optional()
})
export const targetSettings=z.strictObject({ profileId:bodyText(128),model:bodyText(512),tuning:tuningInput })
export type TargetSettings=z.infer<typeof targetSettings>
export const groupCheck=z.strictObject({ conversationId:uid,ref:versionRef,profileId:bodyText(128),model:z.string().max(512),
  defaults:slotSettings.optional(),settings:z.array(targetSettings).max(16).optional() })
export type GroupCheck=z.infer<typeof groupCheck>
export interface Identity {
  alias:string; agent?:VersionRef; personality?:VersionRef; style?:string; role:'answer'|'review'
  instructions:string; profileId:string;model:string;memory:MemoryLevel;tools:string[]
}
export interface Execution extends Identity { authorized:string[]; missing:string[] }
export interface Participant extends Execution {
  slotId:string;participantId:string;route:Route
}
export interface GroupReview {
  ref:VersionRef;name:string;slots:{ slotId:string;alias:string;resolved?:Participant;issue?:import('./contracts').Issue }[]
}
export const starterStyles=[
  ['Evidence first','Distinguish observations, inferences and uncertainties. Name the evidence that would change your conclusion.'],
  ['Practical engineer','Prefer the smallest viable change. Explain its failure modes and how to verify it.'],
  ['Exploratory','Offer an unconventional option, state its assumptions and compare it with a familiar approach.']
] as const
export function renderStyle(style?:Personality,expertise?:string,review=false) {
  return [style?.body.trim(),expertise?.trim() ? 'Expertise · '+expertise.trim():undefined,
    review ? 'Review the selected work. Identify supported claims, errors and concrete improvements.':undefined].filter(Boolean).join('\n\n')
}
export function narrow(agent:MemoryLevel,...limits:(MemoryLevel|undefined)[]):MemoryLevel {
  const levels:MemoryLevel[]=['off','project','personal']
  return levels[Math.min(...[agent,...limits].map(v=>v ? levels.indexOf(v):2))]!
}
export function byIdentity(request:TurnRequest,identity:Identity) {
  const instructions=[request.tuning?.instructions,identity.instructions].filter(Boolean).join('\n\n')
  return { ...request,profileId:identity.profileId,model:identity.model,
    ...(instructions && { tuning:{ ...request.tuning,instructions } }),
    ...(identity.memory==='off' && { recall:{ disabled:true } }) }
}

export interface CompareRequest { request:TurnRequest;agents:[AgentUse,AgentUse];settings?:TargetSettings[] }
export interface ComparePreview { stamp:string;previews:import('./contracts').Preview[] }
export interface CompareResult { alias:string;answerId?:string;status:import('./contracts').Status;issue?:import('./contracts').Issue }
export const compareStop=z.strictObject({ stamp:uid,index:z.union([z.literal(0),z.literal(1)]) })
