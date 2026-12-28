import { randomUUID } from 'node:crypto'
import { setImmediate as idle } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import { unassigned } from '../../core/library'
import type { HistoryScope, MemoryAdmin, PathTip, RecordQuery, SyncRun, SyncSummary, TransferPage } from '../../core/memory'
import { check } from '../../core/errors'
import type { SQLiteStore } from '../storage'
import { activeChat, enqueue, hasAcceptedMessage, importConflict, hiddenEvidence, loadPayload, projection, unavailable, type Job, type Projection, type SourceKind } from '../storage/memorySync'
import { fingerprint } from '../storage/library'
import { bindings,liveBinding,importAuthority } from '../storage/memoryScope'
import type { ImportMemoryOptions } from '../../core/archives'
import { importChats,importMembers } from '../storage/importScope'
import { completedBranches,hiddenMessage } from '../storage/memoryLineage'

const counts=(db:DatabaseSync,run:string)=>Object.fromEntries(db.prepare(
  'SELECT state,count(*) AS n FROM memory_sync_jobs WHERE run=? GROUP BY state').all(run).map(r=>[String(r.state),Number(r.n)]))
function policy(db:DatabaseSync,project:string){
  const {rule,version}=bindings(db,project)
  return fingerprint([version,rule.connection,db.prepare('SELECT revision FROM projects WHERE id=?').get(project)])
}
export function syncRuns(db:DatabaseSync,operation?:string):SyncRun[]{
  const rows=operation?db.prepare(`SELECT * FROM memory_sync_runs WHERE state!='building'
    AND json_extract(summary,'$.importId')=? ORDER BY createdAt DESC`).all(operation):
    // Bound old Settings history without cutting a visible approval in half.
    db.prepare(`WITH history AS (
      SELECT *,coalesce(json_extract(summary,'$.importId')||'/'||json_extract(summary,'$.review'),
        json_extract(summary,'$.batchId'),id) AS approval FROM memory_sync_runs
      WHERE state!='building' AND (state!='preview' OR json_extract(summary,'$.importId') IS NULL)
    ), recent AS (
      SELECT approval FROM history WHERE state IN ('complete','cancelled') ORDER BY createdAt DESC LIMIT 50
    ) SELECT * FROM history WHERE approval IN (
      SELECT approval FROM recent UNION SELECT approval FROM history WHERE state NOT IN ('complete','cancelled')
    ) ORDER BY createdAt DESC`).all()
  return rows
    .map(r=>({id:String(r.id),project:String(r.project),connection:String(r.connection),createdAt:Number(r.createdAt),
      summary:JSON.parse(String(r.summary)),state:String(r.state),counts:counts(db,String(r.id)),
      ...(!operation&&r.state==='complete'&&{hasAcceptedMessage:hasAcceptedMessage(db,String(r.id))}),
      ...(operation&&r.state!=='preview'&&{
        submitted:Number(db.prepare("SELECT count(*) n FROM memory_sync_jobs WHERE run=? AND json_extract(metadata,'$.outboundHash') IS NOT NULL")
          .get(r.id!)!.n),
        problems:db.prepare('SELECT issue,count(*) count FROM memory_sync_jobs WHERE run=? AND issue IS NOT NULL GROUP BY issue')
          .all(r.id!) as unknown as SyncRun['problems']
      })}))
}

interface Node {id:string;parentId:string|null;role:string;status:string;ordinal:number}
function tree(db:DatabaseSync,chat:string){
  const nodes=db.prepare('SELECT id,parentId,role,status,ordinal FROM messages WHERE conversationId=? ORDER BY ordinal')
    .all(chat) as unknown as Node[]
  const parents=new Set(nodes.map(n=>n.parentId))
  const leaves=nodes.filter(n=>!parents.has(n.id))
  const byId=new Map(nodes.map(n=>[n.id,n]))
  function path(tip:string) {
    const result=new Set<string>()
    let id:string|null=tip
    while(id){
      const node:Node|undefined=byId.get(id)
      if(!node || result.has(id) || node.status!=='completed')return new Set<string>()
      result.add(id)
      id=node.parentId
    }
    return result
  }
  return {nodes,leaves,byId,path}
}
// Evaluate the whole tree before intersecting it with this import's delta.
// An older parent may establish ancestry without itself becoming an upload.
export function importPath(db:DatabaseSync,operation:string,project:string,chat:string,options:ImportMemoryOptions,choice?:string){
  const record=activeChat(db,chat,project)
  if(!record)return
  const t=tree(db,chat),members=importMembers(db,operation,chat)
  const main=record.classified&&record.mainId?String(record.mainId):undefined
  const branches=options.allBranches?completedBranches(db,chat):undefined
  const leaf=options.unambiguous&&t.leaves.length===1?t.leaves[0]:undefined
  const tip=main??choice??(leaf?.role==='assistant'?leaf.id:undefined)
  const path=branches?new Set(branches.keys()):tip&&!unavailable(db,tip)&&!hiddenMessage(db,chat,tip)&&t.byId.get(tip)?.role==='assistant'?t.path(tip):new Set<string>()
  if(!branches&&path.size&&db.prepare(`SELECT 1 FROM import_history h JOIN messages m ON m.id=h.messageId
    WHERE m.conversationId=? AND h.transferBlock='unfinished'
    AND m.id IN (SELECT value FROM json_each(?))`).get(chat,JSON.stringify([...path])))path.clear()
  const allowed=(id:string)=>members.has(id)&&!members.get(id)&&path.has(id)&&
    (t.byId.get(id)?.role==='assistant'?options.assistants:t.byId.get(id)?.role==='user'&&options.users)
  return {members,main,tip,path,allowed,branches,proposed:!!(!branches&&!main&&!choice&&path.size)}
}

export async function eligibleImport(db:DatabaseSync,operation:string,project:string,options:ImportMemoryOptions,
  choices:Map<string,string>,guard:()=>void){
  let after=''
  for(;;){
    guard()
    const rows=importChats(db,operation,project,after)
    if(!rows.length)return
    for(const row of rows){
      const chat=after=String(row.id)
      const matches=()=>{
        const entry=importPath(db,operation,project,chat,options,choices.get(chat))
        if(!entry)return false
        for(const localId of entry.members.keys()){
          if(entry.allowed(localId)&&!importConflict(db,null,chat,localId)&&
            loadPayload(db,{project,chat,localId,kind:'message'},{format:2,branchTips:entry.branches?.get(localId)},entry.path))return true
        }
        return false
      }
      if(matches())return matches
    }
    await idle()
  }
}

interface ImportSelection {
  operation:string;review:string;options:ImportMemoryOptions;choices:Map<string,string>
  paths:Map<string,string>;signal:AbortSignal;catchUp?:boolean
}
export function pathTips(db:DatabaseSync,project:string,chat:string,offset=0):PathTip[] {
  check(activeChat(db,chat,project),'restricted')
  const t=tree(db,chat)
  const text=db.prepare('SELECT substr(text,1,180) AS text FROM messages WHERE id=?')
  const unfinished=db.prepare("SELECT 1 FROM import_history WHERE messageId=? AND transferBlock='unfinished'")
  return t.nodes.filter(n=>n.role==='assistant' && n.status==='completed' && !unavailable(db,n.id)&&
    !hiddenMessage(db,chat,n.id)&&!unfinished.get(n.id)).reverse().slice(offset,offset+50)
    .map(n=>({id:n.id,ordinal:n.ordinal,excerpt:String(text.get(n.id)?.text??''),messages:t.path(n.id).size}))
}

// Check both transfer routes inside the transaction that changes previews
// to pending. A race invalidates approval rather than silently shrinking it.
export function competingTransfer(db:DatabaseSync,run:string){
  return !!db.prepare(`SELECT 1 FROM memory_sync_jobs j WHERE j.run=? AND j.kind='message' AND (
    EXISTS(SELECT 1 FROM memory_sync_jobs x WHERE x.chat=j.chat AND x.localId=j.localId AND x.id!=j.id AND
      (x.state IN ('pending','writing','verify','failed','conflict') OR x.state='cancelled' AND json_extract(x.metadata,'$.uncertain')))
    OR EXISTS(SELECT 1 FROM memory_withdrawals w WHERE w.localId=j.localId)
    OR EXISTS(SELECT 1 FROM memory_projections p WHERE p.chat=j.chat AND p.localId=j.localId AND
      (p.hash=j.hash OR p.connection!=j.connection OR p.state!='active' OR json_extract(j.metadata,'$.importId') IS NOT NULL))
    OR (json_extract(j.metadata,'$.importId') IS NOT NULL AND NOT EXISTS(
      SELECT 1 FROM import_history h WHERE h.messageId=j.localId AND h.transferBlock IS NULL
        AND h.textImportId=coalesce(json_extract(j.metadata,'$.textImportId'),json_extract(j.metadata,'$.importId'))))
    ) LIMIT 1`).get(run)
}

export function emptyDestination({project,summary:{skipped,unchanged}}:SyncRun){
  return {project,skipped,unchanged,reason:Object.keys(skipped).length?'No eligible new records':
    unchanged?'Already handled':'No selected records'}
}

export class HistoryMigration {
  private batch?:AbortController
  private scanning?:{project:string;scanned:number;controller:AbortController}
  private get db(){return this.store.library.db}
  constructor(private store:SQLiteStore){}
  get progress(){return this.scanning && {project:this.scanning.project,scanned:this.scanning.scanned}}
  cancel(){this.batch?.abort();this.scanning?.controller.abort()}
  async analyzeProjects(scope:HistoryScope,projects:string[],availability?:(id:string)=>string|undefined){
    check(!this.batch && !this.scanning && projects.length,'busy')
    const controller=new AbortController()
    this.batch=controller
    const omissions:NonNullable<SyncSummary['omissions']>=[]
    const empty:NonNullable<SyncSummary['omissions']>=[]
    let first:string|undefined
    try{
      for(const project of projects){
        check(!controller.signal.aborted,'memoryCancelled')
        check(this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(project),'project')
        const {node,rule}=bindings(this.db,project)
        if(node.provider!=='gbrain'||node.pending||!rule.connection){
          omissions.push({project,reason:node.pending??(node.provider==='disabled'?'Memory disabled':'Native storage')})
          continue
        }
        const reason=availability?.(rule.connection)
        if(reason){omissions.push({project,reason});continue}
        const run=await this.analyze({...scope,project},true)
        if(!run.counts.preview)empty.push(emptyDestination(run))
        else first??=run.id
      }
      // Snapshot exclusions once per review. They are never approved jobs
      // and should stay out of the progress denominator.
      if(first&&(omissions.length||empty.length))this.db.prepare(
        "UPDATE memory_sync_runs SET summary=json_set(summary,'$.omissions',json(?)) WHERE id=? AND state='preview'")
        .run(JSON.stringify([...omissions,...empty]),first)
      return omissions
    }finally{this.batch=undefined}
  }
  records({project,run,offset}:RecordQuery):TransferPage {
    if(!run){
      const rows=this.db.prepare(`SELECT * FROM memory_projections WHERE project=? ORDER BY rowid DESC LIMIT 11 OFFSET ?`)
        .all(project,offset) as unknown as Projection[]
      return {more:rows.length>10,records:rows.slice(0,10).map(r=>({id:r.localId,connection:r.connection,chat:r.chat,
        kind:r.kind,state:r.state==='active' && (r.kind==='message'||r.kind==='summary') &&
          hiddenEvidence(this.db,r.connection,r.localId,JSON.parse(r.metadata).dependencies)?'hidden from recall':r.state,
        remoteId:r.remoteId,canWithdraw:!!r.owned && r.state==='active'}))}
    }
    const rows=this.db.prepare(`SELECT j.* FROM memory_sync_jobs j JOIN memory_sync_runs r ON r.id=j.run
      WHERE j.project=? AND j.run=? AND r.state='preview' ORDER BY j.rowid LIMIT 11 OFFSET ?`)
      .all(project,run,offset) as unknown as Job[]
    return {more:rows.length>10,records:rows.slice(0,10).map(j=>{
      const data=loadPayload(this.db,{chat:j.chat,localId:j.localId,project,kind:j.kind as SourceKind},JSON.parse(j.metadata))
      const valid=data && data.hash===j.hash && j.state==='preview'
      return {id:j.localId,connection:j.connection,chat:j.chat,kind:j.kind,state:valid?'preview':'skipped',
        ...(valid && {payload:JSON.stringify(data.mutation,null,2)})}
    })}
  }
  async analyze(scope:HistoryScope,inBatch=false,selection?:ImportSelection){
    const db=this.db
    const {project}=scope
    const connection=bindings(db,project).rule.connection
    check(connection && liveBinding(db,project,connection),'memoryScope')
    check(!this.scanning && (inBatch||!this.batch),'busy')
    const id=randomUUID(),version=policy(db,project)
    const summary:SyncSummary={selected:0,eligible:0,messages:0,memories:0,summaries:0,bytes:0,unchanged:0,skipped:{},ambiguous:[],proposed:0}
    if(selection)Object.assign(summary,{importId:selection.operation,review:selection.review,users:0,assistants:0,catchUp:selection.catchUp})
    const skip=(reason:string)=>{summary.skipped[reason]=(summary.skipped[reason]??0)+1}
    const filter=scope.chats.length?JSON.stringify([...new Set(scope.chats)]):null
    const page=db.prepare(`SELECT id FROM conversations WHERE projectId=? AND id>? AND
      (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY id LIMIT 40`)
    const controller=new AbortController()
    this.scanning={project,scanned:0,controller}
    const abort=()=>controller.abort()
    selection?.signal.addEventListener('abort',abort,{once:true})
    let after=''
    try{
      if(!selection)db.prepare(`DELETE FROM memory_sync_runs WHERE project=? AND state IN ('preview','building')
        AND json_extract(summary,'$.importId') IS NULL`).run(project)
      db.prepare("INSERT INTO memory_sync_runs VALUES (?,?,?,'building',?,?,?)")
        .run(id,project,connection,Date.now(),version,JSON.stringify(summary))
      for(;;){
        check(!controller.signal.aborted,'memoryCancelled')
        check(version===policy(db,project),'changed')
        const rows=selection?importChats(db,selection.operation,project,after):page.all(project,after,filter,filter)
        if(!rows.length)break
        for(const row of rows){
          check(!controller.signal.aborted,'memoryCancelled')
          const chat=String(row.id)
          after=chat
          this.scanning.scanned=++summary.selected
          const record=activeChat(db,chat,project)
          if(!record){skip('Archived or trashed');continue}
          const jobs:{localId:string;kind:SourceKind;personal?:boolean}[]=[]
          let main:string|undefined,tip:string|undefined,path:Set<string>
          let branches:ReturnType<typeof completedBranches>|undefined
          if(selection){
            const {operation,options,choices,paths}=selection
            const entry=importPath(db,operation,project,chat,options,choices.get(chat))!
            main=entry.main;tip=entry.tip;path=entry.path;branches=entry.branches
            if(!branches&&!main&&(!path.size||choices.has(chat)))paths.set(chat,project)
            if(entry.proposed)summary.proposed++
            if(!branches&&!path.size){skip(main?'Incomplete main path':'Needs a completed path');continue}
            for(const [localId,blocked] of entry.members){
              if(blocked){skip(blocked==='restored'?'Restored after deletion':'Unfinished reply');continue}
              if(!path.has(localId)){skip(branches?'Incomplete or unavailable branch':'Outside chosen path');continue}
              if(!entry.allowed(localId)){skip('Role excluded');continue}
              jobs.push({localId,kind:'message'})
            }
          }else{
            const t=tree(db,chat)
            main=record.classified && record.mainId ? String(record.mainId):undefined
            tip=main||scope.paths[chat]
            if(scope.allBranches&&scope.messages)branches=completedBranches(db,chat)
            if(!tip && scope.unambiguous&&(!branches||scope.summaries) && t.leaves.length===1 && t.leaves[0]!.role==='assistant'){
              tip=t.leaves[0]!.id
              summary.proposed++
            }
            path=tip && !unavailable(db,tip) && t.byId.get(tip)?.role==='assistant'?t.path(tip):new Set<string>()
            if((scope.messages&&!branches||scope.summaries) && !path.size){
              summary.ambiguous.push(chat)
              skip('Needs a completed path')
            }
            if(branches)for(const n of t.nodes)if(!branches.has(n.id))skip('Incomplete or unavailable branch')
            if(scope.messages)for(const localId of branches?.keys()??path){
              if(t.byId.get(localId)?.role==='assistant'&&!scope.assistants){skip('Assistant evidence off');continue}
              jobs.push({localId,kind:'message'})
            }
          }
          if(!selection && scope.summaries && path.size)for(const card of db.prepare(`SELECT s.id FROM search_items s JOIN card_revisions c
            ON c.cardId=s.id AND c.revision=s.revision AND c.conversationId=s.conversationId
            WHERE s.conversationId=? AND s.kind='material' AND json_extract(c.data,'$.kind')='summary'`).all(chat))
            jobs.push({localId:String(card.id),kind:'summary'})
          if(!selection && scope.memories)for(const m of db.prepare("SELECT id,scope FROM memory WHERE conversationId=? AND status='accepted'").all(chat)){
            if(m.scope==='personal' && project!==unassigned){skip('Personal memories require a separate Personal transfer');continue}
            jobs.push({localId:String(m.id),kind:'memory',personal:m.scope==='personal'})
          }
          const messagePath=branches?new Set(branches.keys()):path
          let eligible=false
          for(let i=0;i<jobs.length;i+=100){
            this.store.atomic(()=>{
              for(const item of jobs.slice(i,i+100)){
                const prior=item.kind!=='memory'?projection(db,connection,item.localId):undefined
                const format=!prior||JSON.parse(prior.metadata).format===2?2:undefined
                const branchTips=item.kind==='message'?branches?.get(item.localId):undefined
                const textImportId=selection?.catchUp?
                  db.prepare('SELECT textImportId FROM import_history WHERE messageId=?').get(item.localId)?.textImportId:undefined
                const payload=loadPayload(db,{chat,project,...item},item.kind==='memory'?{transfer:true,personal:item.personal}:
                  {approvedTip:main||branchTips?undefined:tip,branchTips,format,...(selection&&{importId:selection.operation}),
                    ...(textImportId&&{textImportId:String(textImportId)})},item.kind==='message'?messagePath:path)
                if(!payload){skip('Unavailable, restricted or unsupported');continue}
                if((scope.since!==undefined && (payload.date===undefined || payload.date<scope.since))||
                  (scope.until!==undefined && (payload.date===undefined || payload.date>scope.until))){skip('Outside dates or undated');continue}
                const conflict=(selection||branchTips)&&importConflict(db,connection,chat,item.localId)
                if(conflict){skip(conflict);continue}
                if(selection&&prior){
                  if(prior.state==='active'&&prior.hash===payload.hash)summary.unchanged++
                  else skip('Existing synchronization record')
                  continue
                }
                if(!enqueue(db,connection,payload,id)){
                  if(selection)skip('Already queued or restricted')
                  else summary.unchanged++
                  continue
                }
                if(selection){
                  if(payload.meta.message?.role==='assistant')summary.assistants!++
                  else summary.users!++
                }
                summary[item.kind==='message'?'messages':item.kind==='summary'?'summaries':'memories']++
                summary.bytes+=payload.bytes
                eligible=true
              }
            })
            if(jobs.length>100){await idle();check(!controller.signal.aborted,'memoryCancelled')}
          }
          if(eligible)summary.eligible++
          if(summary.selected%5===0)await idle()
        }
        await idle()
      }
      check(!controller.signal.aborted,'memoryCancelled')
      check(version===policy(db,project),'changed')
      db.prepare("UPDATE memory_sync_runs SET state='preview',summary=? WHERE id=?").run(JSON.stringify(summary),id)
      return {id,project,connection,createdAt:Number(db.prepare('SELECT createdAt FROM memory_sync_runs WHERE id=?').get(id)!.createdAt),
        state:'preview',summary,counts:counts(db,id)} as SyncRun
    }finally{
      selection?.signal.removeEventListener('abort',abort)
      this.scanning=undefined
      if(db.isOpen)db.prepare("DELETE FROM memory_sync_runs WHERE id=? AND state='building'").run(id)
    }
  }

  change({id,action}:Extract<MemoryAdmin,{op:'run'}>){
    this.changeRuns([id],action)
  }
  changeRuns(ids:string[],action:Extract<MemoryAdmin,{op:'run'}>['action'],approval?:{operation:string;review:string;omissions?:SyncSummary['omissions']}){
    check(ids.length,'invalid')
    const batchId=randomUUID(),approvedAt=Date.now()
    this.store.atomic(db=>{
      for(const id of ids){
      const row=db.prepare('SELECT * FROM memory_sync_runs WHERE id=?').get(id)
      check(row,'changed')
      const state=String(row.state)
      const summary:SyncSummary=JSON.parse(String(row.summary))
      if(action==='start'&&(summary.importId||approval)){
        check(approval&&summary.importId===approval.operation&&summary.review===approval.review&&
          bindings(db,String(row.project)).rule.connection===row.connection,'memoryScope')
      }
      if(action==='cancel'){
        if(state==='preview'){
          db.prepare('DELETE FROM memory_sync_runs WHERE id=?').run(id)
          continue
        }
        db.prepare(`UPDATE memory_sync_jobs SET state='verify',nextAt=0 WHERE run=?
          AND state IN ('pending','failed','conflict') AND json_extract(metadata,'$.uncertain')`).run(id)
        db.prepare("UPDATE memory_sync_jobs SET state='cancelled',issue=NULL WHERE run=? AND state IN ('preview','pending','failed','conflict')").run(id)
        db.prepare("UPDATE memory_sync_runs SET state='cancelled' WHERE id=?").run(id)
        continue
      }
      if(action==='pause'){
        check(state==='running','changed')
        db.prepare("UPDATE memory_sync_runs SET state='paused' WHERE id=?").run(id)
        continue
      }
      check(liveBinding(db,String(row.project),String(row.connection)),'memoryScope')
      if(action==='verify'){
        // A failed receipt lookup after cancellation may be checked again.
        // Never restart this run or return a job to the write queue.
        check(state==='cancelled'&&importAuthority(db,String(row.project),String(row.connection)),'changed')
        check(db.prepare(`UPDATE memory_sync_jobs SET state='verify',nextAt=0,attempts=0,issue=NULL
          WHERE run=? AND state='failed' AND json_extract(metadata,'$.uncertain')`).run(id).changes,'changed')
        continue
      }
      if(action==='start'){
        check(state==='preview' && row.policy===policy(db,String(row.project)) && Date.now()-Number(row.createdAt)<3600000,'changed')
        const total=summary.messages+summary.summaries+summary.memories
        check(total>0&&counts(db,id).preview===total&&!competingTransfer(db,id),'changed')
        db.prepare("UPDATE memory_sync_runs SET summary=json_set(summary,'$.batchId',?,'$.approvedAt',?) WHERE id=?")
          .run(batchId,approvedAt,id)
        if(id===ids[0]&&approval?.omissions?.length)
          db.prepare("UPDATE memory_sync_runs SET summary=json_set(summary,'$.omissions',json(?)) WHERE id=?")
            .run(JSON.stringify(approval.omissions),id)
        db.prepare("UPDATE memory_sync_jobs SET state='pending' WHERE run=? AND state='preview'").run(id)
      }else if(action==='retry'){
        check(state==='running'||state==='complete','changed')
        db.prepare(`UPDATE memory_sync_jobs SET state=CASE WHEN json_extract(metadata,'$.uncertain')
          THEN 'verify' ELSE 'pending' END,nextAt=0,attempts=0,issue=NULL WHERE run=? AND state='failed'`).run(id)
      }else check(state==='paused','changed')
      if(summary.importId){
        const authority=importAuthority(db,String(row.project),String(row.connection))
        check(authority,'memoryScope')
        check(action!=='retry'||state!=='paused','changed')
        db.prepare('UPDATE memory_sync_runs SET policy=? WHERE id=?').run(authority,id)
      }
      db.prepare("UPDATE memory_sync_runs SET state='running' WHERE id=?").run(id)
      }
    })
  }
}
