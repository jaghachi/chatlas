import { z } from 'zod'
import { versionRef,type VersionRef } from './agents'
import { bodyText,uid } from './graph'
import { memorySelection } from './memoryExplore'

const pick=z.strictObject({chat:uid,message:uid.optional()})
const select=memorySelection.extend({stamp:uid,picks:z.array(pick).min(1).max(512),
  profileId:bodyText(128).optional(),model:bodyText(512).optional()})
export const analysisInput=z.discriminatedUnion('op',[
  select.extend({op:z.literal('agents')}),
  select.extend({op:z.literal('preview'),agent:versionRef,question:bodyText(2000)}),
  z.strictObject({op:z.literal('run'),review:uid,confirmed:z.literal(true)}),
  z.strictObject({op:z.literal('cancel'),review:uid})
])
export type AnalysisInput=z.infer<typeof analysisInput>
export type AnalysisPick=z.infer<typeof pick>
export interface MapAgent {ref:VersionRef;name:string;model:string;provider:string;destination:string}
export interface Passage {number:number;message:string;chat:string;role:'user'|'assistant';text:string;clipped:boolean}
export interface AnalysisReview {
  id:string
  agent:MapAgent
  project:string
  instructions:string
  body:string
  passages:Passage[]
  omissions:string[]
  expires:number
}
export interface SuggestedLink {
  from:number;to:number
  fromQuote:string;toQuote:string
  explanation:string
}
export interface AnalysisAnswer {answer:string;links:SuggestedLink[]}
export type AnalysisResult=
  | {op:'agents';agents:MapAgent[]}
  | {op:'preview';review:AnalysisReview}
  | {op:'run';result:AnalysisAnswer}
  | {op:'cancel'}
