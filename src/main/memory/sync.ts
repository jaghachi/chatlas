import { randomUUID } from 'node:crypto'
import { check, Fault, publicIssue } from '../../core/errors'
import type { Issue } from '../../core/contracts'
import type { MemoryResult } from '../../core/memory'
import type { SQLiteStore } from '../storage'
import { fingerprint } from '../storage/library'
import { activeChat, hiddenEvidence, importConflict, loadPayload, projection, queueWithdrawal, replacingSummary, retireMovedCopies, suppress, validSources, wasWithdrawn, withdrawProjection,
  type Job, type Meta, type Projection, type SourceKind } from '../storage/memorySync'
import type { Mutation, Receipt } from './provider'
import type { MemorySettingsStore } from './settings'
import { bindings,importAuthority,liveBinding } from '../storage/memoryScope'
import { reconcileLateCopy } from '../storage/moveTransfers'
import { MoveWorker } from './moveWorker'
import type { GBrainMemory } from './gbrain'

interface Manual {
  connection:string;chat:string;project:string;localId:string
  mutation:Mutation;meta:Meta
  incoming?:{kind:string;text:string;source:string}
}
const keyOf=(job:Pick<Job,'connection'|'localId'>)=>job.connection+'/'+job.localId
const sourceKey=(j:Job)=>({chat:j.chat,project:j.project,localId:j.localId,kind:j.kind as SourceKind})
const statusOf=(r:Receipt)=>r.state==='duplicate'?'duplicate':r.state==='review'?'review':
  r.state==='skipped'?'skipped':r.state==='withdrawn'?'withdrawn':r.indexed?'indexed':r.index==='embedded'?'embedded':'committed'

// One worker per workspace lease. A lease change can leave an ambiguous HTTP
// outcome. Reconcile the original request ID before considering another write.
export class MemorySync {
  private readonly running=new Set<string>()
  private timer?:NodeJS.Timeout
  private closed=false
  private moves:MoveWorker
  private get db(){return this.store.library.db}
  constructor(private store:SQLiteStore,private settings:MemorySettingsStore,private automatic=true){
    this.moves=new MoveWorker(store,settings,()=>this.closed)
    this.db.exec(`UPDATE memory_sync_jobs SET state='verify' WHERE state='writing';
      UPDATE memory_sync_jobs SET state='verify' WHERE state='cancelled' AND json_extract(metadata,'$.uncertain')
        AND run IN (SELECT id FROM memory_sync_runs WHERE state='cancelled');
      DELETE FROM memory_sync_runs WHERE state='building';`)
    this.schedule()
  }
  close(){this.closed=true;clearTimeout(this.timer)}
  private schedule(delay=1500){
    if(this.closed||!this.automatic)return
    clearTimeout(this.timer)
    this.timer=setTimeout(()=>{void this.tick().catch(()=>this.schedule())},delay).unref()
  }
  private job(id:string){return this.db.prepare('SELECT * FROM memory_sync_jobs WHERE id=?').get(id) as unknown as Job|undefined}
  private permitted(job:Job){
    if(this.closed || !this.settings.ready(job.connection))return false
    const meta:Meta=JSON.parse(job.metadata)
    if(meta.importId){
      if(!job.run||job.kind!=='message')return false
      const run=this.db.prepare(`SELECT state,policy FROM memory_sync_runs WHERE id=? AND project=? AND connection=?
        AND json_extract(summary,'$.importId')=?`).get(job.run,job.project,job.connection,meta.importId)
      const authority=importAuthority(this.db,job.project,job.connection)
      // Pausing/cancelling stops writes. A previously sent request may still
      // need its receipt checked on the original, still-authorized source.
      return !!run&&!!authority&&(job.state==='verify'||run.state==='running'&&run.policy===authority)
    }
    if(!(job.kind==='withdraw'&&meta.privacy) && !liveBinding(this.db,job.project,job.connection))return false
    if(meta.automatic && job.state!=='verify'){
      const {rule}=bindings(this.db,job.project)
      if(job.connection!==rule.connection || meta.message?.role==='assistant' && rule.captureMode!=='complete')return false
      if(meta.editor && (!rule.hubEditors||!this.db.prepare("SELECT 1 FROM hub_clients WHERE id=? AND role='editor' AND enabled=1 AND expires>?")
        .get(meta.editor,Date.now())))return false
      if(!(job.kind==='summary'?rule.captureSummaries:rule.capture))return false
    }
    if(job.run && job.state!=='verify'){
      const run=this.db.prepare('SELECT state FROM memory_sync_runs WHERE id=?').get(job.run)
      if(run?.state!=='running')return false
    }
    return true
  }
  async tick(){
    if(this.closed)return
    const moved=await this.moves.tick(this.running)
    if(this.closed)return
    const jobs:Promise<unknown>[]=[]
    for(const run of this.db.prepare(`SELECT id,project,connection,policy FROM memory_sync_runs
      WHERE state='running' AND json_extract(summary,'$.importId') IS NOT NULL`).all()){
      const connection=String(run.connection)
      if(!this.settings.ready(connection)||run.policy!==importAuthority(this.db,String(run.project),connection))
        this.db.prepare("UPDATE memory_sync_runs SET state='paused' WHERE id=?").run(run.id!)
    }
    if(!this.db.prepare("SELECT 1 FROM memory_sync_jobs INDEXED BY pending_ordinary WHERE kind NOT IN ('moveDeliver','moveRemove') AND state IN ('pending','verify') AND nextAt<=? LIMIT 1").get(Date.now())){
      this.finishRuns()
      this.schedule(moved?30:1500)
      return
    }
    const eligible=this.db.prepare("SELECT DISTINCT project,connection FROM memory_sync_jobs INDEXED BY pending_ordinary WHERE kind NOT IN ('moveDeliver','moveRemove') AND state IN ('pending','verify') AND nextAt<=?").all(Date.now()).flatMap(row=>{
      const project=String(row.project),connection=String(row.connection)
      if(!this.settings.ready(connection))return []
      // A removed project can still owe a withdrawal on its original grant.
      if(!this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(project))
        return [{project,connection,active:false,capture:false,complete:false,summaries:false}]
      const config=bindings(this.db,project)
      return [{project,connection,active:liveBinding(this.db,project,connection),capture:config.rule.capture,
        complete:config.node.capture==='complete',summaries:!!config.rule.captureSummaries}]
    })
    if(!eligible.length){this.schedule(moved?30:1500);return}
    const pending=this.db.prepare(`SELECT j.* FROM json_each(?) e JOIN memory_sync_jobs j
      ON j.connection=json_extract(e.value,'$.connection') AND j.project=json_extract(e.value,'$.project')
      LEFT JOIN memory_sync_runs r ON r.id=j.run
      WHERE j.state IN ('pending','verify') AND j.kind NOT IN ('moveDeliver','moveRemove') AND j.nextAt<=? AND (j.run IS NULL OR r.state='running' OR j.state='verify')
      AND (json_extract(e.value,'$.active') OR j.kind='withdraw' AND json_extract(j.metadata,'$.privacy'))
      AND (j.state='verify' OR json_extract(j.metadata,'$.editor') IS NULL OR EXISTS (
        SELECT 1 FROM hub_clients h WHERE h.id=json_extract(j.metadata,'$.editor') AND h.enabled=1
          AND h.role='editor' AND h.expires>unixepoch('subsec')*1000))
      AND (j.state='verify' OR NOT coalesce(json_extract(j.metadata,'$.automatic'),0)
        OR json_extract(j.metadata,'$.message.role') IS NOT 'assistant' OR json_extract(e.value,'$.complete'))
      AND (j.state='verify' OR NOT coalesce(json_extract(j.metadata,'$.automatic'),0) OR
        CASE WHEN j.kind='summary' THEN json_extract(e.value,'$.summaries') ELSE json_extract(e.value,'$.capture') END)
      AND NOT EXISTS (SELECT 1 FROM memory_sync_jobs earlier WHERE earlier.localId=j.localId
        AND earlier.connection=j.connection AND earlier.state IN ('verify','writing') AND earlier.rowid<j.rowid)
      ORDER BY j.kind='withdraw' DESC,j.state='verify' DESC,j.createdAt,j.rowid LIMIT 16`)
    for(const row of pending.all(JSON.stringify(eligible),Date.now())){
      if(this.running.size>=2)break
      const job=row as unknown as Job
      if(!this.running.has(keyOf(job)) && this.permitted(job))jobs.push(this.execute(job))
    }
    await Promise.allSettled(jobs)
    if(this.closed)return
    this.finishRuns()
    this.schedule(jobs.length||moved?30:1500)
  }
  private finishRuns(){
    if(!this.db.prepare("SELECT 1 FROM memory_sync_runs WHERE state='running' LIMIT 1").get())return
    this.db.exec(`UPDATE memory_sync_runs SET state='complete' WHERE state='running' AND NOT EXISTS
      (SELECT 1 FROM memory_sync_jobs j WHERE j.run=memory_sync_runs.id AND j.state IN ('pending','writing','verify'))`)
  }
  retry(id:string){
    const job=this.job(id)
    check(job&&['failed','verify','conflict'].includes(job.state),'changed')
    check(this.permitted({...job,state:'verify'}),'memoryLocked')
    const meta:Meta=JSON.parse(job.metadata)
    const verify=job.kind==='manual'||job.state==='verify'||!meta.move&&job.state==='conflict'||meta.uncertain
    if(meta.restored)this.db.prepare("UPDATE memory_sync_jobs SET metadata=json_remove(metadata,'$.restored') WHERE id=?").run(id)
    if(job.run){
      const state=this.db.prepare('SELECT state FROM memory_sync_runs WHERE id=?').get(job.run)?.state
      check(state==='running'||state==='complete'||state==='cancelled'&&verify,'changed')
      if(state==='complete')this.db.prepare("UPDATE memory_sync_runs SET state='running' WHERE id=?").run(job.run)
    }
    this.db.prepare('UPDATE memory_sync_jobs SET state=?,attempts=0,issue=NULL,nextAt=0 WHERE id=?')
      .run(verify?'verify':'pending',id)
  }
  private set(id:string,state:string,issue?:Issue,delay=0){
    if(this.closed)return
    this.db.prepare('UPDATE memory_sync_jobs SET state=?,issue=?,nextAt=? WHERE id=?').run(state,issue??null,Date.now()+delay,id)
  }
  async manual(input:Manual,brain:GBrainMemory,signal:AbortSignal):Promise<MemoryResult>{
    const {connection,chat,project,localId,mutation}=input
    const hash=fingerprint(mutation)
    const intent=fingerprint([mutation.op==='remember'?{...mutation,provenance:undefined}:mutation,input.meta.citations])
    const metadata:Meta={...input.meta,grant:brain.session.grant,operation:mutation.op,outboundHash:hash,intent}
    const key=keyOf(input)
    check(!this.running.has(key),'busy')
    const id=this.store.atomic(db=>{
      // Do not turn a lost response into a second independently editable fact.
      check(!db.prepare(`SELECT 1 FROM memory_sync_jobs WHERE connection=? AND chat=? AND kind='manual'
        AND json_extract(metadata,'$.intent')=? AND (state IN ('writing','verify') OR
          (state IN ('failed','conflict') AND issue!='memoryReceiptMissing'))`).get(connection,chat,intent),'memoryPending')
      const target=metadata.replaces??metadata.remoteId
      if(target){
        check(!db.prepare("SELECT 1 FROM memory_withdrawals WHERE connection=? AND object='fact' AND remoteId=?")
          .get(connection,target),'memoryConflict')
        if(mutation.op==='forget')retireMovedCopies(db,connection,target)
        suppress(db,connection,'fact',target,localId)
        db.prepare(`UPDATE memory_projections SET state='withdrawing' WHERE connection=? AND remoteId=?
          AND kind IN ('manual','memory') AND state='active'`).run(connection,target)
      }
      if(mutation.op==='forget'){
        if(input.incoming){
          // Keep a staged, unindexed Native row through an uncertain outcome.
          // Only the remote withdrawal receipt can make this memory editable.
          const {kind,text,source}=input.incoming
          db.prepare("INSERT INTO memory VALUES (?,1,?,?,?,?,?,?,'[]',?,'incoming',NULL)").run(localId,project,chat,
            'GBrain · '+source+' · '+mutation.id,metadata.personal?'personal':'project',kind,text,Date.now())
        }
        return queueWithdrawal(db,{connection,project,chat,localId,hash},metadata)
      }
      const id=randomUUID()
      db.prepare(`INSERT INTO memory_sync_jobs(id,connection,chat,project,localId,kind,hash,metadata,state,createdAt)
        VALUES (?,?,?,?,?,'manual',?,?,'writing',?)`).run(id,connection,chat,project,localId,hash,JSON.stringify(metadata),Date.now())
      return id
    })
    const j=this.job(id)!
    this.running.add(key)
    try{
      this.set(id,'writing')
      const result=await brain.mutate({...mutation,requestId:id},signal)
      return this.finish(j,result)
    }catch(error){
      this.fail(j,error,true)
      throw error
    }finally{this.running.delete(key)}
  }
  private command(j:Job,meta:Meta):Mutation|undefined {
    if(meta.importId&&(!this.db.prepare(`SELECT 1 FROM import_history WHERE textImportId=? AND messageId=?
      AND transferBlock IS NULL`).get(meta.textImportId??meta.importId,j.localId)||projection(this.db,j.connection,j.localId)||
      importConflict(this.db,j.connection,j.chat,j.localId,j.id)))return
    if(j.kind==='message'&&!meta.importId&&j.run&&importConflict(this.db,j.connection,j.chat,j.localId,j.id))return
    if(j.kind==='withdraw'){
      check(meta.remoteId,'storage')
      if(this.db.prepare(`SELECT 1 FROM memory_move_transfers m JOIN memory_sync_jobs j ON j.id=m.removal
        WHERE m.localId=? AND m.source=? AND m.remoteId=? AND m.revision=? AND j.state='withdrawn'`)
        .get(j.localId,j.connection,meta.remoteId,meta.revision??''))return
      if(meta.incoming && (!activeChat(this.db,j.chat,j.project) ||
        !this.db.prepare("SELECT 1 FROM memory WHERE id=? AND status='incoming'").get(j.localId)))return
      return meta.object==='fact'?{op:'forget',id:meta.remoteId}:
        {op:'delete',slug:meta.remoteId,revision:meta.revision!}
    }
    if(j.kind==='manual'||wasWithdrawn(this.db,j.connection,j.localId)||
      j.kind==='summary' && hiddenEvidence(this.db,j.connection,j.localId,meta.dependencies))return
    const payload=loadPayload(this.db,sourceKey(j),meta)
    if(!payload || payload.hash!==j.hash || meta.cancelled)return
    const prev=projection(this.db,j.connection,j.localId)
    if(prev && (prev.hash===j.hash||!prev.owned||prev.transferred||prev.state!=='active'))return
    const mutation=payload.mutation
    if(prev && mutation.op==='page')mutation.expected=prev.revision
    if(prev && mutation.op==='remember')mutation.replaces=prev.remoteId
    return mutation
  }
  async execute(j:Job):Promise<MemoryResult>{
    const key=keyOf(j)
    check(!this.running.has(key) && this.permitted(j),'busy')
    this.running.add(key)
    let sent=j.state==='verify'
    const guard=()=>{
      check(!this.closed && this.permitted(j),'memoryLocked')
      const row=this.job(j.id)
      check(row && row.state!=='skipped' && row.state!=='cancelled','changed')
      if(!sent && j.kind!=='withdraw')check(!JSON.parse(row.metadata).cancelled && activeChat(this.db,j.chat,j.project),'changed')
    }
    try{
      const meta:Meta=JSON.parse(j.metadata)
      let mutation:Mutation|undefined=sent?{op:'receipt'}:this.command(j,meta)
      if(!mutation){this.set(j.id,'skipped');return {state:'skipped'}}
      const hash=fingerprint(mutation)
      if(!sent && meta.outboundHash)check(meta.outboundHash===hash,'memoryConflict')
      this.db.prepare("UPDATE memory_sync_jobs SET state='writing',attempts=attempts+1 WHERE id=?").run(j.id)
      const result=await this.settings.use(j.connection,guard,async(brain,signal)=>{
        if(sent && meta.grant)check(meta.grant===brain.session.grant,'memoryScope')
        if(!sent){
          for(const page of meta.pages??[]){
            const item=await brain.pageItem(page.slug,signal)
            check(item.source.pageRevision===page.revision,'memoryConflict')
          }
          const current=this.command(j,meta)
          check(current && fingerprint(current)===hash,'changed')
          const caps=brain.capabilities()
          if(current.op==='page'||current.op==='delete')check(caps.synchronization==='enabled','memoryCapability')
          if(current.op==='remember')check(caps.writes==='enabled' && (!current.replaces||caps.corrections==='enabled'),'memoryCapability')
          if(current.op==='forget')check(caps.withdrawals==='enabled','memoryCapability')
          const next={...meta,grant:brain.session.grant,outboundHash:hash,operation:current.op,
            ...(current.op==='remember'&&current.replaces && {replaces:current.replaces})}
          this.db.prepare('UPDATE memory_sync_jobs SET metadata=? WHERE id=?').run(JSON.stringify(next),j.id)
          sent=true
        }
        return brain.mutate({...mutation,requestId:j.id},signal)
      })
      return this.finish(j,result)
    }catch(error){
      this.fail(j,error,sent)
      return {state:'pending'}
    }finally{this.running.delete(key)}
  }
  private fail(j:Job,error:unknown,sent:boolean){
    if(this.closed)return
    const state=this.job(j.id)?.state
    if(state==='cancelled'||state==='skipped')return
    const issue=publicIssue(error,'memoryUnavailable')
    if(!sent&&j.run&&this.db.prepare("SELECT 1 FROM memory_sync_runs WHERE id=? AND state='cancelled'").get(j.run)){
      this.set(j.id,'cancelled')
      return
    }
    if(sent)this.db.prepare("UPDATE memory_sync_jobs SET metadata=json_set(metadata,'$.uncertain',1) WHERE id=?").run(j.id)
    if(issue==='memoryReceiptMissing'){
      // Retry reproducible writes only, with the same payload and request ID.
      // A manual fact's text is deliberately absent from the job log.
      if(this.db.prepare("SELECT 1 FROM memory_sync_jobs WHERE id=? AND json_extract(metadata,'$.cancelled')").get(j.id)){
        this.set(j.id,'skipped')
      }else if(j.run && this.db.prepare("SELECT 1 FROM memory_sync_runs WHERE id=? AND state='cancelled'").get(j.run)){
        this.db.prepare("UPDATE memory_sync_jobs SET metadata=json_remove(metadata,'$.uncertain') WHERE id=?").run(j.id)
        this.set(j.id,'cancelled')
      }else if(j.kind==='manual'||j.attempts>=5)this.set(j.id,'failed',issue)
      else this.set(j.id,'pending',issue,2000)
    }else if(issue==='memoryConflict'){
      this.set(j.id,'conflict',issue)
    }else if(!sent && issue==='changed'){
      this.set(j.id,'skipped')
    }else if(j.attempts>=5 || ['memoryCapability','memoryScope','restricted'].includes(issue)){
      this.set(j.id,'failed',issue)
    }else this.set(j.id,sent?'verify':'pending',issue,Math.min(120000,2000*2**j.attempts))
  }
  private finish(original:Job,result:Receipt):MemoryResult{
    if(this.closed)throw new Fault('memoryPending')
    const j=this.job(original.id)!
    if(result.state==='pending'){
      this.set(j.id,'verify','memoryPending',Math.max(1000,Math.min(120000,result.retryMs??3000)))
      return {state:'pending'}
    }
    return this.store.atomic(db=>{
      const meta:Meta=JSON.parse(j.metadata)
      const id=result.id
      if(result.state==='saved'||result.state==='duplicate'){
        if(meta.operation!=='extract'){
          check(id && j.kind!=='withdraw','memoryConflict')
          if(meta.operation==='page'){
            check(result.revision && id===['chatlas',String(db.prepare('SELECT workspaceId FROM owner_state').get()!.workspaceId),
              'conversations',j.chat,j.kind+'s',j.localId].join('/'),'memoryConflict')
          }
          if(meta.replaces){
            check(result.superseded===meta.replaces,'memoryConflict')
            retireMovedCopies(db,j.connection,meta.replaces)
            suppress(db,j.connection,'fact',meta.replaces,j.localId)
            db.prepare("UPDATE memory_projections SET state='withdrawn' WHERE connection=? AND kind IN ('manual','memory') AND remoteId=?")
              .run(j.connection,meta.replaces)
          }
          const owned=+(result.state!=='duplicate')
          // A Personal write that was already sent stays on Personal.
          // Resolve the current chat for local validation only. Never
          // redirect the request or infer a new project write grant.
          const personalOwner=meta.personal && meta.moved && owned &&
            (j.kind==='manual'||j.kind==='memory') && !wasWithdrawn(db,j.connection,j.localId) &&
            !db.prepare('SELECT 1 FROM forgotten WHERE id=?').get(j.localId) &&
            db.prepare('SELECT projectId FROM conversations WHERE id=?').get(j.chat)?.projectId
          const project=personalOwner?String(personalOwner):j.project
          const record:Projection={connection:j.connection,localId:j.localId,chat:j.chat,project,kind:j.kind,
            remoteId:id,revision:result.revision??'',hash:j.hash,remoteHash:meta.outboundHash??j.hash,owned,
            transferred:+!!meta.transfer,state:'active',metadata:JSON.stringify({...meta,index:result.index,indexed:result.indexed})}
          db.prepare(`INSERT OR REPLACE INTO memory_projections(connection,localId,chat,project,kind,remoteId,revision,hash,
            remoteHash,owned,transferred,state,metadata) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(record.connection,record.localId,
            record.chat,record.project,record.kind,record.remoteId,record.revision,record.hash,record.remoteHash,record.owned,
            record.transferred,record.state,record.metadata)
          const payload=j.kind!=='manual'?loadPayload(db,{...sourceKey(j),project},meta):undefined
          const stale=meta.cancelled && !personalOwner || !activeChat(db,j.chat,project) ||
            meta.citations && !validSources(db,meta.citations,project) ||
            j.kind!=='manual' && (wasWithdrawn(db,j.connection,j.localId) ||
              payload?.hash!==j.hash && !replacingSummary(db,record,payload))
          if(stale && meta.moved && owned && !meta.personal && !wasWithdrawn(db,j.connection,j.localId) &&
            db.prepare('SELECT 1 FROM conversations WHERE id=?').get(j.chat) &&
            !db.prepare('SELECT 1 FROM forgotten WHERE id=?').get(j.localId)){
            // The original request really committed, possibly after several
            // moves. Never delete the only current fact under the old grant.
            record.state='moving'
            record.metadata=JSON.stringify({...JSON.parse(record.metadata),moved:undefined,cancelled:undefined})
            db.prepare("UPDATE memory_projections SET state='moving',metadata=? WHERE connection=? AND localId=?")
              .run(record.metadata,record.connection,record.localId)
            reconcileLateCopy(db,record)
          }else if(stale)withdrawProjection(db,record)
          else if(meta.transfer && j.kind==='memory'){
            db.prepare("UPDATE memory SET status='transferred' WHERE id=? AND status='accepted'").run(j.localId)
            db.prepare('UPDATE projects SET revision=revision+1 WHERE id=? OR ?').run(j.project,+!!meta.personal)
          }
        }
      }else if(result.state==='withdrawn'){
        check(id && id===meta.remoteId,'memoryConflict')
        suppress(db,j.connection,meta.object??'fact',id,j.localId)
        db.prepare("UPDATE memory_projections SET state='withdrawn' WHERE connection=? AND remoteId=?").run(j.connection,id)
        if(meta.incoming){
          db.prepare(`INSERT OR REPLACE INTO memory SELECT id,revision,projectId,conversationId,owner,scope,kind,text,sources,
            effectiveAt,?,previous FROM memory WHERE id=? AND status='incoming'`)
            .run(activeChat(db,j.chat,j.project)?'accepted':'review',j.localId)
          if(original.state!=='pending')
            db.prepare('UPDATE projects SET revision=revision+1 WHERE id=? OR ?').run(j.project,+!!meta.personal)
        }
      }
      this.set(j.id,statusOf(result))
      return {state:result.state,...(id&&{id})}
    })
  }
}
