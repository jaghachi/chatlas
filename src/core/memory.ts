import { z } from 'zod'
import { bodyText, revisionNo, titleText, uid } from './graph'
import { citation, externalPin, type ExternalSource } from './library'
import type { Issue } from './contracts'

// Settings are separate from inference profiles. A connection represents one
// authorized destination, including its source, even on a multi-source server.
const provider=z.enum(['native','gbrain','disabled'])
export const memoryDefaults=z.strictObject({
  provider,automatic:z.boolean(),query:z.enum(['prompt','recent','manual']),review:z.enum(['always','changes'])
})
export type MemoryDefaults=z.infer<typeof memoryDefaults>
export const defaults:MemoryDefaults={provider:'native',automatic:true,query:'prompt',review:'always'}
export const memoryBinding=z.strictObject({
  provider:z.enum(['inherit',...provider.options]), connection:uid.nullable(), personal:uid.nullable(),
  shared:z.array(uid).max(8), capture:z.boolean(), captureSummaries:z.boolean().optional(), hubEditors:z.boolean()
})
export type MemoryBinding=z.infer<typeof memoryBinding>
export const inherited:MemoryBinding={provider:'inherit',connection:null,personal:null,shared:[],capture:false,hubEditors:false}
const sourceName=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}$/)
const connectionInput=z.strictObject({
  name:titleText,endpoint:bodyText(2048),sourceId:sourceName,owner:z.union([uid,z.literal('personal')]),
  auth:z.enum(['bearer','oauth']),clientId:z.string().max(512)
})
export type ConnectionInput=z.infer<typeof connectionInput>
export type MemoryConnection=ConnectionInput & { id:string }
export const features=['keyword','embeddings','semantic','hybrid','facts','graph','entities','conflicts',
  'pages','writes','corrections','withdrawals','synchronization','extraction','synthesis','contextPack','changes','maintenance'] as const
export type Feature=typeof features[number]
export type Capability='supported'|'enabled'|'verified'|'unavailable'|'unknown'|'degraded'
export type Capabilities=Record<Feature,Capability>
export interface ConnectionInfo extends MemoryConnection {
  state:'locked'|'untested'|'ready'|'offline'|'denied'
  issue?:Issue; capabilities?:Capabilities; verifiedAt?:number; serverVersion?:string
}
export interface ActiveMemory {
  provider:MemoryDefaults['provider']; automatic:boolean; query:MemoryDefaults['query']
  destinations:string[]; online?:ConnectionInfo['state']; personal:boolean; capture?:boolean
  capabilities?:Capabilities; personalCapabilities?:Capabilities
}
const historyScope=z.strictObject({
  project:uid,chats:z.array(uid).max(10000), paths:z.record(uid,uid).refine(v=>Object.keys(v).length<=10000),
  unambiguous:z.boolean(),messages:z.boolean(),assistants:z.boolean(),memories:z.boolean(),summaries:z.boolean(),
  since:revisionNo.optional(),until:revisionNo.optional()
}).refine(v=>(v.messages||v.summaries||v.memories)&&(!v.assistants||v.messages)&&
  (v.since===undefined||v.until===undefined||v.until>=v.since))
export type HistoryScope=z.infer<typeof historyScope>
const consent=z.literal(true)
const secret=bodyText(8192).refine(s=>!/[\r\n]/.test(s))
export const memoryAdmin=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('status')}),
  z.strictObject({op:z.literal('connect'),connection:connectionInput,secret,confirmed:consent}),
  z.strictObject({op:z.literal('unlock'),id:uid,secret,confirmed:consent}),
  z.strictObject({op:z.literal('test'),id:uid}),
  z.strictObject({op:z.literal('diagnose'),id:uid,question:bodyText(1000),slug:bodyText(1024),confirmed:consent}),
  z.strictObject({op:z.literal('lock'),id:uid}),
  z.strictObject({op:z.literal('remove'),id:uid,confirmed:consent}),
  z.strictObject({op:z.literal('defaults'),settings:memoryDefaults,confirmed:consent}),
  z.strictObject({op:z.literal('bind'),project:uid,binding:memoryBinding,confirmed:consent,
    permissions:z.strictObject({revision:revisionNo,recall:z.boolean(),personal:z.boolean()}).optional()}),
  z.strictObject({op:z.literal('analyze'),scope:historyScope}),
  z.strictObject({op:z.literal('stopAnalysis')}),
  z.strictObject({op:z.literal('run'),id:uid,action:z.enum(['start','pause','resume','cancel','retry']),confirmed:consent}),
  z.strictObject({op:z.literal('retry'),id:uid}),
  z.strictObject({op:z.literal('withdraw'),id:uid,connection:uid,confirmed:consent})
])
export type MemoryAdmin=z.infer<typeof memoryAdmin>
export interface SyncSummary {
  selected:number; eligible:number; messages:number; memories:number; summaries:number; bytes:number
  unchanged:number; skipped:Record<string,number>; ambiguous:string[]; proposed:number
}
export interface SyncRun {
  id:string;connection:string;project:string;state:string;createdAt:number;summary:SyncSummary;counts:Record<string,number>
}
export interface MemorySettings {
  defaults:MemoryDefaults;bindings:Record<string,MemoryBinding>;connections:ConnectionInfo[]
  vault:'protected'|'session'; runs:SyncRun[]; activity:Record<string,number>
  issues:{id:string;connection:string;chat:string;kind:string;state:string;issue:Issue}[]
  preview?:SyncRun
  analyzing?:{project:string;scanned:number}
}
export const pathInput=z.strictObject({project:uid,chat:uid})
export interface PathTip {id:string;ordinal:number;excerpt:string;messages:number}
export const memoryRecords=z.strictObject({project:uid,run:uid.optional(),offset:z.int().min(0).max(100000000)})
export type RecordQuery=z.infer<typeof memoryRecords>
export interface TransferRecord {
  id:string;connection:string;chat:string;kind:string;state:string;payload?:string;remoteId?:string;canWithdraw?:boolean
}
export interface TransferPage {records:TransferRecord[];more:boolean}
export const memoryBrowse=z.strictObject({
  conversationId:uid,op:z.enum(['list','search','related','inspect','synthesize','pack','changes']),
  pin:externalPin.optional(),query:bodyText(1600).optional(),personal:z.boolean().optional(),
  mode:z.enum(['keyword','hybrid']).optional(),cursor:bodyText(4096).optional(),since:revisionNo.optional()
})
export type MemoryBrowse=z.infer<typeof memoryBrowse>
export interface KnowledgeItem {
  source:ExternalSource;label:string;text:string;reason:string;inactive?:boolean;writable?:boolean
  canCorrect?:boolean;canForget?:boolean;canExtract?:boolean
}
export interface Relationship { from:string;to:string;kind:string;note?:string }
export interface Knowledge {
  items:KnowledgeItem[];links?:Relationship[];notice?:string;cursor?:string;degraded?:boolean
}
const factKind=z.enum(['fact','decision','preference'])
const fact={text:bodyText(8000),kind:factKind}
const approved={conversationId:uid,confirmed:consent}
export const memoryAction=z.discriminatedUnion('op',[
  z.strictObject({...approved,op:z.literal('remember'),...fact,personal:z.boolean(),source:citation.optional()}),
  z.strictObject({...approved,op:z.literal('correct'),...fact,pin:externalPin}),
  z.strictObject({...approved,op:z.literal('forget'),pin:externalPin}),
  z.strictObject({...approved,op:z.literal('toNative'),pin:externalPin,kind:factKind}),
  z.strictObject({...approved,op:z.literal('toExternal'),id:uid,revision:revisionNo}),
  z.strictObject({...approved,op:z.literal('extract'),pin:externalPin})
])
export type MemoryAction=z.infer<typeof memoryAction>
export interface MemoryResult { state:'saved'|'duplicate'|'withdrawn'|'pending'|'skipped'|'review'; id?:string }

// Private owner-side state. No renderer, model or paired client can provide
// candidate text, remote identifiers, grant fingerprints or a destination.
export interface MemoryReview {
  key:string; grants:Record<string,string>; candidates:import('./memoryEvidence').Candidate<ExternalSource>[]
  destinations:string[]; degraded:boolean
}
export interface MemoryPreparation {
  query:import('./library').RecallQuery
  route:import('./contracts').Route
  prompt:string; representedText:string[]; frozen?:MemoryReview
  mode:'preview'|'dispatch'|'replay'; guard:()=>void; signal?:AbortSignal
}
export interface PreparedMemory {plan:import('./library').RecallPlan;review?:MemoryReview}
