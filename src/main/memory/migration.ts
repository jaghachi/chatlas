import { randomUUID } from 'node:crypto'
import { setImmediate as idle } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import { unassigned } from '../../core/library'
import type { HistoryScope, MemoryAdmin, PathTip, RecordQuery, SyncRun, SyncSummary, TransferPage } from '../../core/memory'
import { check } from '../../core/errors'
import type { SQLiteStore } from '../storage'
import { activeChat, enqueue, hiddenEvidence, loadPayload, projection, unavailable, type Job, type Projection, type SourceKind } from '../storage/memorySync'
import { fingerprint } from '../storage/library'
import { bindings,liveBinding } from '../storage/memoryScope'

const counts=(db:DatabaseSync,run:string)=>Object.fromEntries(db.prepare(
  'SELECT state,count(*) AS n FROM memory_sync_jobs WHERE run=? GROUP BY state').all(run).map(r=>[String(r.state),Number(r.n)]))
function policy(db:DatabaseSync,project:string){
  const {rule,version}=bindings(db,project)
  return fingerprint([version,rule.connection,db.prepare('SELECT revision FROM projects WHERE id=?').get(project)])
}
export function syncRuns(db:DatabaseSync):SyncRun[]{
  return db.prepare(`SELECT * FROM memory_sync_runs WHERE state NOT IN ('building','complete','cancelled') OR id IN
    (SELECT id FROM memory_sync_runs WHERE state IN ('complete','cancelled') ORDER BY createdAt DESC LIMIT 50)
    ORDER BY createdAt DESC`).all()
    .map(r=>({id:String(r.id),project:String(r.project),connection:String(r.connection),createdAt:Number(r.createdAt),
      summary:JSON.parse(String(r.summary)),state:String(r.state),counts:counts(db,String(r.id))}))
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
export function pathTips(db:DatabaseSync,project:string,chat:string):PathTip[] {
  check(activeChat(db,chat,project),'restricted')
  const t=tree(db,chat)
  const text=db.prepare('SELECT substr(text,1,180) AS text FROM messages WHERE id=?')
  return t.nodes.filter(n=>n.role==='assistant' && n.status==='completed' && !unavailable(db,n.id)).reverse().slice(0,500)
    .map(n=>({id:n.id,ordinal:n.ordinal,excerpt:String(text.get(n.id)?.text??''),messages:t.path(n.id).size}))
}

export class HistoryMigration {
  private batch?:AbortController
  private scanning?:{project:string;scanned:number;controller:AbortController}
  private get db(){return this.store.library.db}
  constructor(private store:SQLiteStore){}
  get progress(){return this.scanning && {project:this.scanning.project,scanned:this.scanning.scanned}}
  cancel(){this.batch?.abort();this.scanning?.controller.abort()}
  async analyzeProjects(scope:HistoryScope,projects:string[]){
    check(!this.batch && !this.scanning && projects.length,'busy')
    const controller=new AbortController()
    this.batch=controller
    const omissions:{project:string;reason:string}[]=[]
    try{
      for(const project of projects){
        check(!controller.signal.aborted,'memoryCancelled')
        check(this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(project),'project')
        const {node,rule}=bindings(this.db,project)
        if(node.provider!=='gbrain'||node.pending||!rule.connection){
          omissions.push({project,reason:node.pending??(node.provider==='disabled'?'Memory disabled':'Native storage')})
          continue
        }
        await this.analyze({...scope,project},true)
      }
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
  async analyze(scope:HistoryScope,inBatch=false){
    const db=this.db
    const {project}=scope
    const connection=bindings(db,project).rule.connection
    check(connection && liveBinding(db,project,connection),'memoryScope')
    check(!this.scanning && (inBatch||!this.batch),'busy')
    const id=randomUUID(),version=policy(db,project)
    const summary:SyncSummary={selected:0,eligible:0,messages:0,memories:0,summaries:0,bytes:0,unchanged:0,skipped:{},ambiguous:[],proposed:0}
    const skip=(reason:string)=>{summary.skipped[reason]=(summary.skipped[reason]??0)+1}
    const filter=scope.chats.length?JSON.stringify([...new Set(scope.chats)]):null
    const page=db.prepare(`SELECT id FROM conversations WHERE projectId=? AND id>? AND
      (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY id LIMIT 40`)
    const controller=new AbortController()
    this.scanning={project,scanned:0,controller}
    let after=''
    try{
      db.prepare("DELETE FROM memory_sync_runs WHERE project=? AND state IN ('preview','building')").run(project)
      db.prepare("INSERT INTO memory_sync_runs VALUES (?,?,?,'building',?,?,?)").run(id,project,connection,Date.now(),version,'{}')
      for(;;){
        check(!controller.signal.aborted,'memoryCancelled')
        check(version===policy(db,project),'changed')
        const rows=page.all(project,after,filter,filter)
        if(!rows.length)break
        for(const row of rows){
          check(!controller.signal.aborted,'memoryCancelled')
          const chat=String(row.id)
          after=chat
          this.scanning.scanned=++summary.selected
          const record=activeChat(db,chat,project)
          if(!record){skip('Archived or trashed');continue}
          const t=tree(db,chat)
          const main=record.classified && record.mainId ? String(record.mainId):undefined
          let tip=main||scope.paths[chat]
          if(!tip && scope.unambiguous && t.leaves.length===1 && t.leaves[0]!.role==='assistant'){
            tip=t.leaves[0]!.id
            summary.proposed++
          }
          const path=tip && !unavailable(db,tip) && t.byId.get(tip)?.role==='assistant'?t.path(tip):new Set<string>()
          if((scope.messages||scope.summaries) && !path.size){
            summary.ambiguous.push(chat)
            skip('Needs a completed path')
          }
          const jobs:{localId:string;kind:SourceKind;personal?:boolean}[]=[]
          if(scope.messages)for(const localId of path){
            if(t.byId.get(localId)?.role==='assistant'&&!scope.assistants){skip('Assistant evidence off');continue}
            jobs.push({localId,kind:'message'})
          }
          if(scope.summaries && path.size)for(const card of db.prepare(`SELECT s.id FROM search_items s JOIN card_revisions c
            ON c.cardId=s.id AND c.revision=s.revision AND c.conversationId=s.conversationId
            WHERE s.conversationId=? AND s.kind='material' AND json_extract(c.data,'$.kind')='summary'`).all(chat))
            jobs.push({localId:String(card.id),kind:'summary'})
          if(scope.memories)for(const m of db.prepare("SELECT id,scope FROM memory WHERE conversationId=? AND status='accepted'").all(chat)){
            if(m.scope==='personal' && project!==unassigned){skip('Personal memories require a separate Personal transfer');continue}
            jobs.push({localId:String(m.id),kind:'memory',personal:m.scope==='personal'})
          }
          let eligible=false
          for(let i=0;i<jobs.length;i+=100){
            this.store.atomic(()=>{
              for(const item of jobs.slice(i,i+100)){
                const prior=item.kind!=='memory'?projection(db,connection,item.localId):undefined
                const format=!prior||JSON.parse(prior.metadata).format===2?2:undefined
                const payload=loadPayload(db,{chat,project,...item},item.kind==='memory'?{transfer:true,personal:item.personal}:
                  {approvedTip:main?undefined:tip,format},path)
                if(!payload){skip('Unavailable, restricted or unsupported');continue}
                if((scope.since!==undefined && (payload.date===undefined || payload.date<scope.since))||
                  (scope.until!==undefined && (payload.date===undefined || payload.date>scope.until))){skip('Outside dates or undated');continue}
                if(!enqueue(db,connection,payload,id)){summary.unchanged++;continue}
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
      check(version===policy(db,project),'changed')
      db.prepare("UPDATE memory_sync_runs SET state='preview',summary=? WHERE id=?").run(JSON.stringify(summary),id)
      return syncRuns(db).find(r=>r.id===id)!
    }finally{
      this.scanning=undefined
      if(db.isOpen)db.prepare("DELETE FROM memory_sync_runs WHERE id=? AND state='building'").run(id)
    }
  }

  change({id,action}:Extract<MemoryAdmin,{op:'run'}>){
    this.changeRuns([id],action)
  }
  changeRuns(ids:string[],action:Extract<MemoryAdmin,{op:'run'}>['action']){
    check(ids.length,'invalid')
    this.store.atomic(db=>{
      for(const id of ids){
      const row=db.prepare('SELECT * FROM memory_sync_runs WHERE id=?').get(id)
      check(row,'changed')
      const state=String(row.state)
      if(action==='cancel'){
        db.prepare("UPDATE memory_sync_jobs SET state='cancelled' WHERE run=? AND state IN ('preview','pending','failed','conflict')").run(id)
        db.prepare("UPDATE memory_sync_runs SET state='cancelled' WHERE id=?").run(id)
        continue
      }
      if(action==='pause'){
        check(state==='running','changed')
        db.prepare("UPDATE memory_sync_runs SET state='paused' WHERE id=?").run(id)
        continue
      }
      check(liveBinding(db,String(row.project),String(row.connection)),'memoryScope')
      if(action==='start'){
        check(state==='preview' && row.policy===policy(db,String(row.project)) && Date.now()-Number(row.createdAt)<3600000,'changed')
        db.prepare("UPDATE memory_sync_jobs SET state='pending' WHERE run=? AND state='preview'").run(id)
      }else if(action==='retry'){
        check(state!=='cancelled'&&state!=='preview','changed')
        db.prepare(`UPDATE memory_sync_jobs SET state=CASE WHEN json_extract(metadata,'$.uncertain')
          THEN 'verify' ELSE 'pending' END,nextAt=0,attempts=0,issue=NULL WHERE run=? AND state='failed'`).run(id)
      }else check(state==='paused','changed')
      db.prepare("UPDATE memory_sync_runs SET state='running' WHERE id=?").run(id)
      }
    })
  }
}
