import { z } from 'zod'
import { bodyText,revisionNo,uid } from './graph'
import type { Capabilities,ConnectionInfo,KnowledgeItem } from './memory'
import type { Issue } from './contracts'

// This API is read-only and owner-only. Nothing in it changes a conversation,
// creates a grant, or acts as a pin for the current inference request.
const selection={project:z.union([uid,z.literal('all')]),folder:z.union([uid,z.literal('unfiled')]).optional()}
export const memorySelection=z.strictObject(selection)
export type MemorySelection=z.infer<typeof memorySelection>
const snapshot={...selection,stamp:uid}
export const memoryExplore=z.discriminatedUnion('op',[
  z.strictObject({...selection,op:z.literal('inventory')}),
  z.strictObject({...snapshot,op:z.literal('search'),query:bodyText(1600)}),
  z.strictObject({...snapshot,op:z.literal('messages'),chat:uid,focus:uid.optional(),offset:revisionNo.optional(),query:bodyText(1600).optional()}),
  z.strictObject({...snapshot,op:z.literal('source'),connection:uid,mode:z.enum(['check','map','everything','facts','hybrid','keyword','synthesize']),
    query:bodyText(1600).optional()}),
  z.strictObject({...snapshot,op:z.literal('links'),message:uid}),
  z.strictObject({...snapshot,op:z.literal('mapLinks'),connection:uid,offset:revisionNo}),
  z.strictObject({...snapshot,op:z.literal('neighbors'),connection:uid,offset:revisionNo}),
])
export type MemoryExplore=z.infer<typeof memoryExplore>
export interface SourceSummary {
  connection:string
  name:string
  project:string
  shared:boolean
  state:ConnectionInfo['state']
  messages:number
  embedded:number
  indexed:number
  queued:number
  capabilities?:Capabilities
  version?:string
}
export interface ConversationPoint {
  id:string
  title:string
  project:string
  connection:string
  count:number
  at:number
  folder?:string
}
export interface MemoryInventory {
  stamp:string
  provider:'native'|'disabled'|'gbrain'|'mixed'
  sources:SourceSummary[]
  chats:ConversationPoint[]
  pending?:string
  nativeFacts:{id:string;project:string;text:string;kind:string}[]
}
export interface MemoryMessage {
  id:string
  parent?:string
  role:'assistant'|'user'
  at?:number
  ordinal:number
  text:string
  clipped:boolean
}
export interface MessageMatch {chat:string;messages:string[];title?:boolean}
export interface SourceRead {
  version:string
  capabilities:Capabilities
  items:KnowledgeItem[]
  matches:MessageMatch[]
  notice?:string
  factsIssue?:Issue
  pagesIssue?:Issue
  degraded?:boolean
  askUnavailable?:string
  factsLimited?:boolean
}
export interface MapEdge {from:string;to:string;fromChat:string;toChat:string}
export interface StoredLink extends MapEdge {kind:string;fromOrdinal:number;toOrdinal:number}
export interface LinkBatch {
  offset:number
  next?:number
  checked:number
  method:'empty'|'bulk'|'native'
  limited?:boolean
  edges:StoredLink[]
}
export interface Neighbor extends MapEdge {score:number}
export interface NeighborBatch {
  index:string
  phase:'stage'|'rank'
  offset:number
  next?:number
  covered:number
  checked:number
  edges:Neighbor[]
}
export type ExploreResult=
  | {op:'inventory';inventory:MemoryInventory}
  | {op:'search';matches:MessageMatch[]}
  | {op:'messages';messages:MemoryMessage[];offset:number;total:number}
  | {op:'source';result:SourceRead}
  | {op:'links';links:StoredLink[]}
  | {op:'mapLinks';batch:LinkBatch}
  | {op:'neighbors';batch:NeighborBatch}
