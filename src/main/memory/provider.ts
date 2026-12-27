import type { Citation, EvidenceSource, ExternalSource, Memory, MemoryEdit, RecallQuery } from '../../core/library'
import type { Capabilities, Knowledge, MemoryBrowse, MemoryResult } from '../../core/memory'
import type { Candidate } from '../../core/memoryEvidence'
import { createHash } from 'node:crypto'

export function externalId(connection:string,object:string,remoteId:string) {
  const h=createHash('sha256').update(JSON.stringify([connection,object,remoteId])).digest('hex')
  return [h.slice(0,8),h.slice(8,12),'4'+h.slice(13,16),'8'+h.slice(17,20),h.slice(20,32)].join('-')
}

// A provider receives an owner-authorized request. Server addresses, source
// routing and model permissions never come from a model tool call.
export interface Retrieval<S extends EvidenceSource> {
  candidates:Candidate<S>[]
  degraded?:boolean
}
export interface MemoryProvider<S extends EvidenceSource, Command, Result, Listing> {
  capabilities():Capabilities
  retrieve(q:RecallQuery, signal?:AbortSignal):Promise<Retrieval<S>>
  validate(sources:{source:S;text:string}[], signal?:AbortSignal):Promise<void>
  list(input:MemoryBrowse, signal?:AbortSignal):Promise<Listing>
  mutate(command:Command, signal?:AbortSignal):Promise<Result>
  related?(source:S, signal?:AbortSignal):Promise<Knowledge>
}
export type LocalProvider=MemoryProvider<Citation,MemoryEdit,Memory|null,Memory[]>

export type Mutation =
  | {op:'remember';text:string;category:string;provenance:string;replaces?:string;entity?:string;date?:string}
  | {op:'page';slug:string;content:string;expected?:string}
  | {op:'forget';id:string}
  | {op:'delete';slug:string;revision:string}
  | {op:'extract';slug:string;text:string}
  | {op:'receipt'}
export type Write=Mutation & {requestId:string}
export type Receipt=MemoryResult & {revision?:string;retryMs?:number;superseded?:string;index?:string;indexed?:boolean}
export type ExternalProvider=MemoryProvider<ExternalSource,Write,Receipt,Knowledge>
