import {z} from 'zod'
import {uid,bodyText} from './graph'
import type { Issue } from './contracts'
import type { SyncRun, TransferOmission } from './memory'

export const transferSearch=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('samples'),run:uid,offset:z.int().nonnegative()}),
  z.strictObject({op:z.literal('check'),run:uid,job:uid,question:bodyText(1000),confirmed:z.literal(true)})
])
export type TransferSearch=z.infer<typeof transferSearch>
export interface SamplePage {
  source:string;endpoint:string;more:boolean
  messages:{job:string;title:string;role:string;excerpt:string}[]
}
export type SearchResult=SamplePage|{verified:boolean}

export type TransferAction='pause'|'resume'|'retry'|'cancel'|'verify'
export interface TransferRun {
  id:string;name:string;project:string;connection:string;source?:string;state:string
  counts:Record<string,number>;messages:number;summaries:number;memories:number;block?:'Locked'|'Access changed'|'Offline'|'Access denied'
  actions:TransferAction[];issue?:Issue;hasAcceptedMessage?:boolean
}
export interface TransferBatch {
  id:string;operation?:string;approvedAt:number;origin:'Import'|'Settings'|'Earlier transfer'|'Missing messages'
  runs:TransferRun[]
  omissions:(TransferOmission&{name:string})[]
  exclusions:Record<string,number>;unchanged:number;unmatched:number
}
export interface MoveLeg {
  total:number;complete:number;pending:number;blocked:number;conflicts:number
}
export interface MoveProgress {
  delivery:MoveLeg;removal:MoveLeg
  groups:{from:string;to:string;delivery:MoveLeg;removal:MoveLeg;retry?:string;issue?:Issue}[]
}
// Current workspace records and work outside approved transfer batches.
export interface SavedRecords {
  total:number;messages:number;summaries:number;facts:number;automatic:number
  pending:number;issues:number
}
export interface TransferStatus {
  saved:SavedRecords
  moves?:MoveProgress
  repair?:{done:boolean;restored:number;skipped:number}
  headline?:TransferProgress
  projects:Record<string,TransferProgress>
  batches:TransferBatch[]
  reviews:{operation:string;updatedAt:number;catchUp:boolean;errors:number;attention:{name:string;issue:Issue}[]}[]
  hasImports:boolean
}
type Entry=Pick<SyncRun,'counts'|'state'>&Partial<Pick<TransferRun,'block'|'messages'|'summaries'|'memories'>>
export type TransferProgress=ReturnType<typeof transferProgress>
export function accepted(c:Record<string,number>){
  return (c.committed??0)+(c.embedded??0)+(c.indexed??0)
}
export function transferProgress(runs:Entry[]){
  const totals:Record<string,number>={}
  let total=0,paused=0,blocked=0,active=0,summaries=0,memories=0
  for(const run of runs){
    const {counts,state,block}=run
    if(state==='preview'||state==='building')continue
    summaries+=run.summaries??0
    memories+=run.memories??0
    for(const [key,count] of Object.entries(counts)){
      if(key==='preview')continue
      totals[key]=(totals[key]??0)+count
      total+=count
    }
    if(state==='paused')paused++
    if(state==='running'||counts.verify||counts.writing||state==='paused'){
      if(block)blocked++
      else if(state==='running'||counts.verify||counts.writing)active++
    }
  }
  const {pending=0,writing=0,verify=0,failed=0,conflict=0,cancelled=0,skipped=0,indexed=0,embedded=0,
    duplicate=0,review=0}=totals
  const saved=accepted(totals)
  const problem=failed+conflict+review
  const label=active?verify&&!pending&&!writing?'Checking receipts':'Transferring':
    blocked?runs.some(r=>r.block==='Locked'&&(r.state==='paused'||r.state==='running'||r.counts.verify))?'Locked':'Check access':
    paused?'Paused':problem?'Needs attention':cancelled||runs.some(r=>r.state==='cancelled')?'Cancelled':
    skipped||duplicate?'Finished with exclusions':saved===total?'Transfer complete':'Needs attention'
  return {total,accepted:saved,percent:total?Math.floor(saved*100/total):0,active,paused,blocked,label,
    pending,writing,verify,failed,conflict,cancelled,skipped,indexed,embedded,duplicate,review,
    messages:total-memories-summaries,summaries,memories,mixed:!!(summaries+memories),unresolved:!!(active||blocked||paused||problem)}
}

export function acceptedLabel(p:TransferProgress){
  return p.accepted.toLocaleString()+' of '+p.total.toLocaleString()+' accepted'
}
