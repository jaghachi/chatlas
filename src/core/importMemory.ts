import {z} from 'zod'
import {uid} from './graph'
import type {Issue} from './contracts'
import type {ImportMemoryOptions,ImportPreview,ImportProgress} from './archives'
import {bindProjectSource,type CaptureMode,type ConnectionInfo,type MemoryBinding,type MemorySettings,type SyncRun} from './memory'
import {locationName,policyModel} from './memoryPolicy'

const approved={operation:uid,stamp:z.hash('sha256'),confirmed:z.literal(true)}
export const importMemoryAction=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('missing')}),
  z.strictObject({op:z.literal('status'),operation:uid.optional(),offset:z.int().nonnegative().optional()}),
  z.strictObject({op:z.literal('prepare'),operation:uid,stamp:z.hash('sha256')}),
  z.strictObject({op:z.literal('stop'),operation:uid}),
  z.strictObject({op:z.literal('choose'),operation:uid,review:uid,chat:uid,tip:uid.nullable()}),
  z.strictObject({op:z.literal('start'),...approved,review:uid}),
  z.strictObject({op:z.literal('control'),operation:uid,run:uid,confirmed:z.literal(true),
    action:z.enum(['pause','resume','cancel','retry'])}),
  z.strictObject({op:z.literal('finish'),operation:uid,confirmed:z.literal(true)}),
  z.strictObject({op:z.literal('provision'),...approved,profile:uid,project:uid.optional()}),
  z.strictObject({op:z.literal('assign'),...approved,project:uid,connection:uid})
])
export type ImportMemoryAction=z.infer<typeof importMemoryAction>
type Source=Pick<ConnectionInfo,'id'|'sourceId'|'state'|'endpoint'>
export interface ImportDestination {
  project:string;name:string;global:boolean;automatic:boolean;capture:CaptureMode;summaries:boolean
  status:'assigned'|'missing'|'unassigned'|'personal'|'blocked'|'native'|'disabled'
  reason?:string;source?:Source;available:Source[]
  chats?:number;members?:number;provisioned?:boolean;issue?:Issue;example?:string;active?:number
}
export interface ImportReview {
  progress:ImportProgress;options:ImportMemoryOptions;stamp:string
  profile?:string;destinations:ImportDestination[]
  activity?:{phase:'provisioning'|'preparing';project:string;scanned?:number}
  setup?:{total:number;linked:number;failed:number;skipped:number}
  runs:(SyncRun&{target?:string})[];issue?:Issue
  draft?:{review:string;stale:boolean;expires:number;needed:number;total:number
    paths:{project:string;chat:string;chosen?:string}[]}
}
export const checkedSources=(setup:NonNullable<ImportReview['setup']>)=>setup.linked+setup.failed+setup.skipped

type Config=Pick<MemorySettings,'projects'|'defaults'|'bindings'|'connections'>
type Target={projectId:string;name:string;create?:'project'|'folder'}
const source=({id,sourceId,state,endpoint}:ConnectionInfo):Source=>({id,sourceId,state,endpoint})

// The local review only counts remaining changes. An explicit resume also
// includes projects that received text in previously committed chunks.
export function importTargets(preview:ImportPreview):Target[]{
  return [...preview.destinations,...(preview.resume?.projects??[]).map(projectId=>({projectId,name:''}))]
}

// Project identity determines the owner, including for folder destinations.
// Never infer a binding from the server, a display name or a sharing grant.
export function importDestinations(config:Config,targets:Target[]):ImportDestination[]{
  const projects=[...config.projects],ids=new Set<string>()
  for(const {projectId:id,name,create} of targets){
    if(ids.has(id))continue
    ids.add(id)
    if(create==='project'&&!projects.some(p=>p.id===id))projects.push({id,name,personal:false,recall:false,revision:0})
  }
  const model=policyModel({...config,projects})
  const result:ImportDestination[]=[]
  for(const project of ids){
    const node=model.nodes.get(project)
    if(!node)continue
    const {global,binding:b,automatic,capture,summaries,provider}=node
    const d:ImportDestination={project,name:locationName(node.project),global,automatic,capture,summaries,status:'missing',available:[]}
    result.push(d)
    if(provider!=='gbrain'){d.status=provider;continue}
    const assigned=config.connections.find(c=>c.id===node.primary)
    if(assigned&&!node.pending){d.status='assigned';d.source=source(assigned);continue}
    if(global){d.status='personal';continue}
    // A convenience assignment must never activate or discard individually
    // configured sharing, capture, or Hub access. Keep those in Preferences.
    if(b.connection||b.personal||b.shared.length||b.requested?.length||b.granted?.length||b.selected?.length||
      b.visibility?.global||b.visibility&&b.visibility.projects!=='none'||b.hubEditors||
      b.capture||b.captureMode==='complete'||b.captureMode==='prompts'||b.summaries==='on'||b.captureSummaries||
      b.mode&&['personal','custom','all'].includes(b.mode)){
      d.status='blocked'
      d.reason=assigned?node.pending:'Review existing permissions before assigning a source'
      continue
    }
    const owned=config.connections.filter(c=>c.owner===project)
    if(owned.length){
      d.available=owned.filter(c=>c.readSources.length===1&&c.readSources[0]===c.sourceId).map(source)
      d.status=d.available.length?'unassigned':'blocked'
      if(!d.available.length)d.reason='Review the existing multi-source grant in Preferences'
    }
  }
  return result
}

// Use the usual capture defaults and project overrides. Import grants no
// cross-project sharing or Hub access and leaves project recall unchanged.
export function importBinding(old:MemoryBinding|undefined,connection:string,isolated:boolean):MemoryBinding{
  return {...bindProjectSource(old,connection),mode:isolated?'isolated':'own',
    visibility:{global:false,projects:'none',selected:[]},hubEditors:false}
}
