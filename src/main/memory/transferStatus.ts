import type { DatabaseSync } from 'node:sqlite'
import type { TransferOmission } from '../../core/memory'
import type { Issue } from '../../core/contracts'
import { unassigned } from '../../core/library'
import { policyModel } from '../../core/memoryPolicy'
import { transferProgress,type MoveLeg,type MoveProgress,type SavedRecords,type TransferBatch,type TransferRun,type TransferStatus } from '../../core/transfers'
import { memoryConfig } from '../storage/memoryScope'
import { hasAcceptedMessage } from '../storage/memorySync'
import type { MemorySettingsStore } from './settings'

const leg=():MoveLeg=>({total:0,complete:0,pending:0,blocked:0,conflicts:0})
function moveStatus(db:DatabaseSync,settings:MemorySettingsStore,details:boolean,model:ReturnType<typeof policyModel>){
  const rows=db.prepare(`SELECT t.previous,t.destination,t.source,t.target,j.connection,j.kind,j.state,j.issue,
      min(j.id) request,count(*) n
    FROM memory_sync_jobs j JOIN memory_move_transfers t ON t.id=json_extract(j.metadata,'$.move')
    WHERE j.kind IN ('moveDeliver','moveRemove') AND j.state NOT IN ('skipped','cancelled')
    GROUP BY t.previous,t.destination,t.source,t.target,j.kind,j.state,j.issue ORDER BY max(j.createdAt) DESC`).all()
  if(!rows.length)return
  const groups=new Map<string,MoveProgress['groups'][number]>()
  const result:MoveProgress={delivery:leg(),removal:leg(),groups:[]}
  const name=(id:string)=>id===unassigned?'Unassigned':model.nodes.get(id)?.project.name??'Unavailable project'
  for(const row of rows){
    const key=[row.previous,row.destination,row.source,row.target].join('/')
    let group=groups.get(key)
    if(!group){
      group={from:name(String(row.previous)),to:name(String(row.destination)),delivery:leg(),removal:leg()}
      groups.set(key,group)
    }
    const which=row.kind==='moveDeliver'?'delivery':'removal'
    const owner=model.nodes.get(String(row.previous)),destination=model.nodes.get(String(row.destination))
    const denied=!owner || owner.primary!==row.source || owner.provider!=='gbrain' || owner.pending ||
      row.target && (destination?.primary!==row.target || destination.provider!=='gbrain' || destination.pending)
    const complete=['committed','withdrawn'].includes(String(row.state))
    const state=complete?'complete':row.state==='conflict'?'conflicts':
      row.state==='failed'||denied||row.state==='waiting'&&!row.target||
        !settings.usable(String(row.connection))||row.issue==='memoryScope'||row.issue==='changed'?'blocked':'pending'
    for(const item of [group[which],result[which]]){
      item.total+=Number(row.n)
      item[state]+=Number(row.n)
    }
    if(row.issue && !complete)group.issue=row.issue as Issue
    if(row.state==='failed'||row.state==='conflict')group.retry=String(row.request)
  }
  if(details)result.groups=[...groups.values()]
  return result
}

// A receipt replaces the projection for an updated record. Counting jobs
// would also count old revisions, withdrawn copies and completed move legs.
function savedRecords(db:DatabaseSync):SavedRecords {
  const saved:SavedRecords={total:0,messages:0,summaries:0,facts:0,automatic:0,pending:0,issues:0}
  for(const row of db.prepare(`SELECT kind,json_extract(metadata,'$.automatic') automatic,count(*) n
    FROM memory_projections WHERE state='active' AND owned=1 GROUP BY kind,automatic`).all()){
    const n=Number(row.n)
    saved.total+=n
    saved[row.kind==='message'?'messages':row.kind==='summary'?'summaries':'facts']+=n
    if(row.automatic)saved.automatic+=n
  }
  // Imports, project moves and removals have separate progress indicators.
  for(const row of db.prepare(`SELECT state,count(*) n FROM memory_sync_jobs WHERE run IS NULL
    AND kind IN ('message','summary','manual','memory')
    AND state IN ('pending','writing','verify','failed','conflict','review') GROUP BY state`).all()){
    if(row.state==='pending'||row.state==='writing'||row.state==='verify')saved.pending+=Number(row.n)
    else saved.issues+=Number(row.n)
  }
  return saved
}

// No network or credential reads. Do not derive membership from timestamps,
// the currently selected conversation or the Settings history window.
export function transferStatus(db:DatabaseSync,settings:MemorySettingsStore,details:boolean):TransferStatus {
  const config=memoryConfig(db),model=policyModel(config)
  const failures=db.prepare(`SELECT p.id,p.name,e.value issue FROM import_operations o,json_each(o.memoryOptions,'$.issues') e
    JOIN projects p ON p.id=e.key WHERE o.id=? ORDER BY p.name COLLATE NOCASE`)
  const reviews=db.prepare(`SELECT id,updatedAt,json_extract(memoryOptions,'$.catchUp') catchUp,
    (SELECT count(*) FROM json_each(memoryOptions,'$.issues')) errors
    FROM import_operations WHERE state='review' ORDER BY updatedAt DESC,rowid DESC`).all()
    .map(r=>{
      const errors=r.errors?failures.all(r.id!).filter(p=>{
        const owner=model.nodes.get(String(p.id))
        return !(String(p.issue).startsWith('provision')&&owner?.provider==='gbrain'&&owner.primary&&!owner.pending)
      }):[]
      return {operation:String(r.id),updatedAt:Number(r.updatedAt),catchUp:!!r.catchUp,errors:errors.length,
        attention:details?errors.map(p=>({name:String(p.name),issue:p.issue as Issue})):[]}
    })
  const result:TransferStatus={projects:{},batches:[],reviews,saved:savedRecords(db),
    hasImports:!!db.prepare("SELECT 1 FROM import_history LIMIT 1").get()}
  const moves=moveStatus(db,settings,details,model)
  if(moves)result.moves=moves
  const repair=db.prepare('SELECT done,restored,skipped FROM memory_move_repair').get()!
  if(!repair.done||repair.restored||repair.skipped)result.repair={done:!!repair.done,restored:Number(repair.restored),skipped:Number(repair.skipped)}
  const rows=db.prepare(`SELECT id,project,connection,state,createdAt,
    json_extract(summary,'$.batchId') batchId,json_extract(summary,'$.approvedAt') approvedAt,
    json_extract(summary,'$.review') review,json_extract(summary,'$.importId') operation,
    json_extract(summary,'$.catchUp') catchUp,
    ${details?`json_extract(summary,'$.omissions') omissions,json_extract(summary,'$.skipped') skipped,
      json_extract(summary,'$.unchanged') unchanged,`:''}
    json_extract(summary,'$.summaries') summaries,json_extract(summary,'$.memories') memories,
    json_extract(summary,'$.messages') messages
    FROM memory_sync_runs WHERE state NOT IN ('building','preview')
    AND (state!='cancelled' OR json_extract(summary,'$.approvedAt') IS NOT NULL
      OR EXISTS (SELECT 1 FROM memory_sync_jobs WHERE run=memory_sync_runs.id AND attempts>0))
    ORDER BY coalesce(approvedAt,createdAt) DESC,rowid DESC`).all()
  if(!rows.length)return result
  const unmatched=db.prepare("SELECT json_extract(result,'$.catchUp.unmatched') n FROM import_operations WHERE id=?")
  const sources=new Map(config.connections.map(c=>[c.id,c]))
  const counts=db.prepare('SELECT state,count(*) n FROM memory_sync_jobs WHERE run=? GROUP BY state')
  const uncertain=db.prepare("SELECT 1 FROM memory_sync_jobs WHERE run=? AND state='failed' AND json_extract(metadata,'$.uncertain') LIMIT 1")
  const issue=db.prepare("SELECT issue FROM memory_sync_jobs WHERE run=? AND state IN ('failed','conflict','verify') AND issue IS NOT NULL LIMIT 1")
  const groups=new Map<string,TransferBatch>()
  const projects=new Map<string,TransferRun[]>()
  for(const r of rows){
    const id=String(r.id),project=String(r.project),connection=String(r.connection),state=String(r.state)
    const operation=r.operation?String(r.operation):undefined
    const key=operation&&r.review?operation+'/'+String(r.review):String(r.batchId??id)
    const node=model.nodes.get(project),source=sources.get(connection)
    const run:TransferRun={id,project,connection,state,source:source?.sourceId,messages:Number(r.messages??0),
      summaries:Number(r.summaries??0),memories:Number(r.memories??0),actions:[],
      name:project===unassigned?'Personal · Unassigned':node?.project.name??'Unavailable project',
      counts:Object.fromEntries(counts.all(id).map(c=>[String(c.state),Number(c.n)]))}
    if(!Object.keys(run.counts).length)continue
    if(details&&state!=='running')run.hasAcceptedMessage=hasAcceptedMessage(db,id)
    if(!node||node.provider!=='gbrain'||node.pending||node.primary!==connection||!source)run.block='Access changed'
    else{
      const status=settings.availability(connection)
      if(status==='locked')run.block='Locked'
      if(status==='offline')run.block='Offline'
      if(status==='denied')run.block='Access denied'
    }
    if(state==='running')run.actions.push('pause')
    if(!run.block&&state==='paused')run.actions.push('resume')
    if(state==='paused'||state==='running')run.actions.push('cancel')
    if(run.counts.failed&&(!run.block||run.block==='Offline')){
      if(state==='cancelled'){
        if(uncertain.get(id))run.actions.push('verify')
      }else if(state!=='paused')run.actions.push('retry')
    }
    if(details&&(run.counts.failed||run.counts.verify||run.counts.conflict))run.issue=issue.get(id)?.issue as Issue|undefined
    let group=groups.get(key)
    if(!group){
      group={id:key,operation,approvedAt:Number(r.approvedAt??r.createdAt),runs:[],omissions:[],
        unchanged:0,exclusions:{},unmatched:details&&r.catchUp&&operation?Number(unmatched.get(operation)?.n??0):0,
        origin:r.catchUp?'Missing messages':operation?'Import':r.batchId?'Settings':'Earlier transfer'}
      groups.set(key,group)
    }
    if(details){
      const skipped:Record<string,number>=r.skipped?JSON.parse(String(r.skipped)):{}
      const omitted:TransferOmission[]=r.omissions?JSON.parse(String(r.omissions)):[]
      group.unchanged+=Number(r.unchanged??0)
      for(const o of omitted){
        group.omissions.push({project:o.project,reason:o.reason,name:o.project===unassigned?'Personal · Unassigned':
          model.nodes.get(o.project)?.project.name??'Unavailable project'})
        group.unchanged+=o.unchanged??0
        for(const [key,n] of Object.entries(o.skipped??{}))skipped[key]=(skipped[key]??0)+n
      }
      for(const [key,n] of Object.entries(skipped))group.exclusions[key]=(group.exclusions[key]??0)+n
    }
    group.runs.push(run)
    const list=projects.get(project)??[]
    list.push(run)
    projects.set(project,list)
  }
  const priority=(p:ReturnType<typeof transferProgress>)=>p.active?0:p.paused||p.blocked?1:2
  const ordered=[...groups.values()].map(batch=>({batch,progress:transferProgress(batch.runs)}))
    .sort((a,b)=>priority(a.progress)-priority(b.progress))
  // A workspace overview may include several ongoing transfers. Keep each
  // actual approval (and every unknown legacy run) distinct in the details.
  const current=ordered.filter(({progress:p})=>p.active||p.paused||p.blocked)
  result.headline=current.length?transferProgress(current.flatMap(g=>g.batch.runs)):ordered[0]?.progress
  result.projects=Object.fromEntries([...projects].map(([id,runs])=>[id,transferProgress(runs)]))
  if(details)result.batches=ordered.map(g=>g.batch)
  return result
}
