import { z } from 'zod'
import { bodyText, revisionNo, titleText, uid } from './graph'
import { citation, externalPin, type ExternalSource } from './library'
import type { Issue } from './contracts'
import { Fault } from './errors'

// Settings are separate from inference profiles. A connection represents one
// authorized destination, including its source, even on a multi-source server.
const provider=z.enum(['native','gbrain','disabled'])
const sources=z.array(uid).max(10000).refine(ids=>new Set(ids).size===ids.length)
export const captureMode=z.enum(['off','prompts','complete'])
export type CaptureMode=z.infer<typeof captureMode>
const access=z.enum(['all','own','personal','custom','isolated','disabled'])
const visibility=z.strictObject({global:z.boolean(),projects:z.enum(['all','selected','none']),selected:sources})
export type Visibility=z.infer<typeof visibility>
// Absence means a pre-sharing workspace. Applying preferences is an explicit
// opt-in, especially for unassigned chats, legacy personal grants and capture.
const workspacePolicy=z.strictObject({
  personal:uid.nullable(),server:uid.nullable(),global:z.enum(['all','personal','custom','disabled']),
  projects:access,globalSources:sources,projectSources:sources,
  shareGlobal:z.boolean(),shareProjects:z.boolean(),sharePersonal:z.boolean(),
  future:z.boolean(),members:sources,capture:captureMode,summaries:z.boolean()
})
export type WorkspacePolicy=z.infer<typeof workspacePolicy>
export const initialPolicy:WorkspacePolicy={personal:null,server:null,global:'personal',projects:'own',
  globalSources:[],projectSources:[],shareGlobal:false,shareProjects:false,sharePersonal:false,
  future:true,members:[],capture:'off',summaries:false}
export const memoryDefaults=z.strictObject({
  provider,automatic:z.boolean(),query:z.enum(['prompt','recent','manual']),review:z.enum(['always','changes','inline']),
  policy:workspacePolicy.optional()
})
export type MemoryDefaults=z.infer<typeof memoryDefaults>
export const defaults:MemoryDefaults={provider:'native',automatic:true,query:'prompt',review:'always'}
export const memoryBinding=z.strictObject({
  provider:z.enum(['inherit',...provider.options]), connection:uid.nullable(), personal:uid.nullable(),
  shared:sources, capture:z.boolean(), captureSummaries:z.boolean().optional(), hubEditors:z.boolean(),
  mode:z.enum(['inherit',...access.options]).optional(),selected:sources.optional(),
  requested:sources.optional(),excluded:sources.optional(),granted:sources.optional(),
  visibility:visibility.optional(),captureMode:z.enum(['inherit',...captureMode.options]).optional(),
  summaries:z.enum(['inherit','on','off']).optional()
})
export type MemoryBinding=z.infer<typeof memoryBinding>
export const inherited:MemoryBinding={provider:'inherit',connection:null,personal:null,shared:[],capture:false,hubEditors:false}
export function bindProjectSource(old:MemoryBinding|undefined,connection:string):MemoryBinding{
  return {...inherited,mode:'inherit',captureMode:'inherit',summaries:'inherit',...old,connection}
}
export const sourceName=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}$/)
const connectionInput=z.strictObject({
  name:titleText,endpoint:bodyText(2048),sourceId:sourceName,owner:z.union([uid,z.literal('personal')]),
  auth:z.enum(['bearer','oauth']),clientId:z.string().max(512)
})
export type ConnectionInput=z.infer<typeof connectionInput>
export type MemoryConnection=ConnectionInput & { id:string }
export const features=['keyword','embeddings','semantic','hybrid','facts','graph','pageListing','neighbors','entities','conflicts',
  'pages','writes','corrections','withdrawals','synchronization','extraction','synthesis','contextPack','changes','maintenance'] as const
export type Feature=typeof features[number]
export type Capability='supported'|'enabled'|'verified'|'unavailable'|'unknown'|'degraded'
export type Capabilities=Record<Feature,Capability>
export interface ConnectionInfo extends MemoryConnection {
  state:'locked'|'untested'|'ready'|'offline'|'denied'
  issue?:Issue; capabilities?:Capabilities; verifiedAt?:number; serverVersion?:string
  readSources:string[]
}
export interface ActiveMemory {
  provider:MemoryDefaults['provider']; automatic:boolean; query:MemoryDefaults['query']
  destinations:string[]; online?:ConnectionInfo['state']; personal:boolean; capture?:boolean
  capabilities?:Capabilities; personalCapabilities?:Capabilities
  captureMode?:CaptureMode; mode?:string; global?:boolean; pending?:boolean; sharing?:boolean; provisioning?:boolean
  writeDestination?:string
  sources?:{id:string;name:string;own:boolean;personal:boolean}[]
}
const historyScope=z.strictObject({
  project:uid,chats:z.array(uid).max(10000), paths:z.record(uid,uid).refine(v=>Object.keys(v).length<=10000),
  unambiguous:z.boolean(),allBranches:z.boolean().optional(),messages:z.boolean(),assistants:z.boolean(),memories:z.boolean(),summaries:z.boolean(),
  since:revisionNo.optional(),until:revisionNo.optional()
}).refine(v=>(v.messages||v.summaries||v.memories)&&(!v.assistants||v.messages)&&
  (v.since===undefined||v.until===undefined||v.until>=v.since))
export type HistoryScope=z.infer<typeof historyScope>
const consent=z.literal(true)
export const memoryCredential=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('connect'),connection:connectionInput,confirmed:consent,multi:z.boolean().optional()}),
  z.strictObject({op:z.literal('provisioner'),base:bodyText(2048),server:uid,automatic:z.boolean(),confirmed:consent}),
  z.strictObject({op:z.literal('unlock'),id:uid,confirmed:consent})
])
export type MemoryCredential=z.infer<typeof memoryCredential>
const secret=bodyText(8192).refine(s=>!/[\r\n]/.test(s))
export const memoryAdmin=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('status')}),
  z.strictObject({op:z.literal('connect'),connection:connectionInput,secret,confirmed:consent,multi:z.boolean().optional()}),
  z.strictObject({op:z.literal('provisioner'),base:bodyText(2048),server:uid,secret,
    automatic:z.boolean(),confirmed:consent}),
  z.strictObject({op:z.literal('removeProvisioner'),id:uid,confirmed:consent}),
  z.strictObject({op:z.literal('testProvisioner'),id:uid}),
  z.strictObject({op:z.literal('provision'),id:uid,projects:sources,stamp:z.hash('sha256'),confirmed:consent}),
  z.strictObject({op:z.literal('unlock'),id:uid,secret,confirmed:consent}),
  z.strictObject({op:z.literal('test'),id:uid}),
  z.strictObject({op:z.literal('diagnose'),id:uid,question:bodyText(1000),slug:bodyText(1024),confirmed:consent}),
  z.strictObject({op:z.literal('lock'),id:uid}),
  z.strictObject({op:z.literal('remove'),id:uid,confirmed:consent}),
  z.strictObject({op:z.literal('defaults'),settings:memoryDefaults,confirmed:consent,stamp:z.string().optional(),
    editGlobalSelection:z.boolean().optional()}),
  z.strictObject({op:z.literal('link'),from:uid,to:uid,enabled:z.boolean(),both:z.boolean(),
    stamp:z.hash('sha256'),confirmed:consent}),
  z.strictObject({op:z.literal('layout'),positions:z.record(uid,z.strictObject({
    x:z.number().min(-10000000).max(10000000),y:z.number().min(-10000000).max(10000000)
  })).refine(p=>Object.keys(p).length<=10002),reset:z.boolean()}),
  z.strictObject({op:z.literal('bind'),project:uid,binding:memoryBinding,confirmed:consent,
    stamp:z.string().optional(),
    permissions:z.strictObject({revision:revisionNo,recall:z.boolean(),personal:z.boolean()}).optional()}),
  z.strictObject({op:z.literal('analyze'),scope:historyScope}),
  z.strictObject({op:z.literal('batch'),scope:historyScope,projects:sources}),
  z.strictObject({op:z.literal('runs'),ids:sources,action:z.enum(['start','pause','resume','cancel','retry','verify']),confirmed:consent}),
  z.strictObject({op:z.literal('stopAnalysis')}),
  z.strictObject({op:z.literal('run'),id:uid,action:z.enum(['start','pause','resume','cancel','retry','verify']),confirmed:consent}),
  z.strictObject({op:z.literal('retry'),id:uid}),
  z.strictObject({op:z.literal('withdraw'),id:uid,connection:uid,confirmed:consent})
])
export type MemoryAdmin=z.infer<typeof memoryAdmin>

// Report only a field category. Validation errors can contain credential values.
export function validateMemoryRequest(value:unknown,method:'memoryAdmin'|'memoryCredential'='memoryAdmin'){
  const result=(method==='memoryCredential'?memoryCredential:memoryAdmin).safeParse(value)
  if(result.success)return
  const [key,field]=result.error.issues[0]?.path??[]
  if(key==='connection'){
    if(field==='sourceId')throw new Fault('gbrainSourceId')
    if(field==='name')throw new Fault('gbrainName')
    if(field==='owner')throw new Fault('gbrainOwner')
    if(field==='endpoint')throw new Fault('memoryEndpoint')
    if(field==='clientId')throw new Fault('gbrainClientId')
  }
  if(key==='secret')throw new Fault('gbrainSecret')
  throw new Fault('memorySettingsInput')
}

export interface TransferOmission {project:string;reason:string;skipped?:Record<string,number>;unchanged?:number}
export interface SyncSummary {
  omissions?:TransferOmission[]
  selected:number; eligible:number; messages:number; memories:number; summaries:number; bytes:number
  unchanged:number; skipped:Record<string,number>; ambiguous:string[]; proposed:number
  batchId?:string; approvedAt?:number; catchUp?:boolean; importId?:string; review?:string; users?:number; assistants?:number
}
export interface SyncRun {
  id:string;connection:string;project:string;state:string;createdAt:number;summary:SyncSummary;counts:Record<string,number>
  hasAcceptedMessage?:boolean;submitted?:number;problems?:{issue:Issue;count:number}[]
}
export interface MemorySettings {
  defaults:MemoryDefaults;bindings:Record<string,MemoryBinding>;connections:ConnectionInfo[]
  projects:import('./library').Project[];stamp:string
  positions:Record<string,{x:number;y:number}>
  pending:Record<string,number>
  provisioning?:{id:string;base:string;endpoint:string;automatic:boolean;unlocked:boolean;active:boolean
    running:string[];errors:Record<string,Issue>}
  workspaceId:string
  omissions?:TransferOmission[]
  vault:'protected'|'session'; runs:SyncRun[]; activity:Record<string,number>
  issues:{id:string;connection:string;chat:string;kind:string;state:string;issue:Issue}[]
  preview?:SyncRun
  analyzing?:{project:string;scanned:number}
}
export const pathInput=z.strictObject({project:uid,chat:uid,offset:z.int().nonnegative().optional()})
export interface PathTip {id:string;ordinal:number;excerpt:string;messages:number}
export const memoryRecords=z.strictObject({project:uid,run:uid.optional(),offset:z.int().nonnegative()})
export type RecordQuery=z.infer<typeof memoryRecords>
export interface TransferRecord {
  id:string;connection:string;chat:string;kind:string;state:string;payload?:string;remoteId?:string;canWithdraw?:boolean
}
export interface TransferPage {records:TransferRecord[];more:boolean}
export const memoryBrowse=z.strictObject({
  conversationId:uid,op:z.enum(['list','search','related','exchange','inspect','synthesize','pack','changes']),
  source:uid.optional(),all:z.boolean().optional(),
  reply:bodyText(1024).optional(),pin:externalPin.optional(),query:bodyText(1600).optional(),personal:z.boolean().optional(),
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
  destinations:string[]; degraded:boolean; unavailable?:string[]
}
export interface MemoryPreparation {
  query:import('./library').RecallQuery
  route:import('./contracts').Route
  prompt:string; representedText:string[]; frozen?:MemoryReview
  historyIds?:string[]; summarizing?:boolean
  mode:'preview'|'dispatch'|'replay'; guard:()=>void; signal?:AbortSignal
}
export interface PreparedMemory {plan:import('./library').RecallPlan;review?:MemoryReview}
