import { z } from 'zod'
import { groupCheck,type Participant } from './agents'
import { bodyText,draftSource,geometry,sourceRef,uid,type SourceRef } from './graph'
import { citation,externalPin,type Citation,type ExternalSource } from './library'
import type { Issue,Terminal } from './contracts'
import type { Parsed,PlanItem,Position,Proposal } from './rounds'

export const debateInput=groupCheck.extend({
  origin:uid.nullable(),question:bodyText(60000),branch:z.boolean(),
  sources:z.array(z.union([sourceRef,draftSource])).max(500),memory:z.array(citation.extend({ kind:z.literal('memory') })).max(32),
  external:z.array(externalPin).max(16).optional(),
  predecessor:uid.optional(),intervention:bodyText(2000).optional()
})
export type DebateInput=z.infer<typeof debateInput>
export const launchDebate=z.strictObject({ stamp:uid,confirmed:z.literal(true),expected:z.int().nonnegative(),box:geometry })
export type LaunchDebate=z.infer<typeof launchDebate>
export const runRef=z.strictObject({ conversationId:uid,id:uid })
export type RunRef=z.infer<typeof runRef>
export const runControl=z.discriminatedUnion('op',[
  runRef.extend({ op:z.enum(['pause','resume','cancel','save']) }),
  runRef.extend({ op:z.literal('retry'),attemptId:uid,confirmed:z.literal(true) }),
  runRef.extend({ op:z.literal('correct'),attemptId:uid,confirmed:z.literal(true) })
])
export type RunControl=z.infer<typeof runControl>
export const extractDebate=runRef.extend({
  selection:z.discriminatedUnion('kind',[
    z.strictObject({ kind:z.literal('outcome') }),
    z.strictObject({ kind:z.literal('item'),item:bodyText(12) }),
    z.strictObject({ kind:z.literal('contribution'),attemptId:uid }),
    z.strictObject({ kind:z.literal('dissent'),item:bodyText(12),participantId:uid })
  ])
})
export type ExtractDebate=z.infer<typeof extractDebate>
export const saveExcerpt=extractDebate.extend({ expected:z.int().nonnegative(),box:geometry,confirmed:z.literal(true) })
export type SaveExcerpt=z.infer<typeof saveExcerpt>
export const debateAction=runRef.extend({ operation:uid })
export type DebateAction=z.infer<typeof debateAction>
export interface DebateExcerpt { label:string;text:string;origin:string|null;role?:'user'|'assistant' }
export type RunState='running'|'paused'|'blocked'|'interrupted'|'cancelled'|'sealed'|'revoked'
export type AttemptState='streaming'|Terminal|'invalid'
export interface Member extends Participant { letter:string }
export interface CommonText { label:string;text:string;source:SourceRef|{id:string;prompt:true};memory?:Citation;external?:ExternalSource }
export interface Setup {
  input:DebateInput;projectId:string;group:string;policy:string;template:number;members:Member[]
  context:CommonText[];excluded:string[];originLabel:string;reviewedAt:number
  memoryGrants?:Record<string,string>
}
export interface SlotLimit { participantId:string;required:number;available:number }
export interface DebatePreview extends Setup { stamp:string;limits:SlotLimit[];expires:number }
export interface Delivery { id:string;round:number;recipient:string;source:string }
export interface Round { number:number;opened:number;closed?:number;participants:string[];template:number }
export interface Contribution {
  id:string;round:number;participantId:string;attempt:number;started:number;ended?:number;status:AttemptState
  text:string;accepted:boolean;parsed?:Parsed;correction?:Parsed;validation?:string;failure?:Issue;uncertain:boolean
  digest:string;reportedModel?:string;estimate:number;queued:boolean
}
export interface Question extends PlanItem {
  label:string;participantId:string;attemptId:string
}
export interface Assessment extends Position { participantId:string;attemptId:string }
export interface ProposedAction extends Proposal { operation:string;authors:string[] }
export interface RunSummary extends RunRef {
  group:string;cardId:string;state:RunState;round:number;origin:string|null;created:number;updated:number;predecessor?:string
}
export interface Debate extends RunSummary {
  setup:Setup;rounds:Round[];attempts:Contribution[];deliveries:Delivery[];items:Question[];positions:Assessment[]
  actions:ProposedAction[];audit:{ at:number;action:string;attemptId?:string }[]
  problem?:{ issue:Issue;participantId?:string;limit?:SlotLimit };saving?:boolean
}
export const letter=(i:number)=>String.fromCharCode(65+i)
export const roundTitles=['Proposals','Comparison','Compromise','Final plan','Consensus'] as const
