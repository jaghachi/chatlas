import { z } from 'zod'
import { personality,versionRef,type Personality,type VersionRef } from './agents'
import { uid } from './graph'

export const datasetRevision='0b5fb18b0302d9d49e22eb5b7c9ab071885bf468'
export const datasetHash='9b4198d07bd5820e7e775c5d779b14ec673b14a93f399449e2bc577a7efd30d0'
export const promptFile=z.strictObject({ format:z.literal('chatlas-personalities'),version:z.literal(1),
  rows:z.array(personality.omit({ reviewed:true })).min(1).max(20000) })
export interface PromptRow {
  row:number; hash:string;data:Personality;duplicate?:VersionRef;changed?:VersionRef
}
export interface PromptStage {
  id:string;hash:string;reference?:string;rows:PromptRow[];errors:{ row:number;reason:string }[];invalid:number;unsupported:number
}
export const importStyles=z.strictObject({ id:uid,confirmed:z.literal(true),
  rows:z.array(z.strictObject({ row:z.int().positive(),revise:versionRef.optional() })).min(1).max(20000) })
export type ImportStyles=z.infer<typeof importStyles>
export const exportStyles=z.array(versionRef).min(1).max(1000)
