import { check,publicIssue } from '../../core/errors'
import type { Issue } from '../../core/contracts'
import type { SQLiteStore } from '../storage'
import { trackExternal } from '../storage/moveLinks'
import { fingerprint } from '../storage/library'
import { loadPayload,objectOf,projection,wasWithdrawn,withdrawProjection,workspaceId,
  type Meta,type Projection } from '../storage/memorySync'
import { localCopy,moveEligible,moveGrant,moveTarget,reconcileLateCopy,type MoveJob,type MoveTransfer } from '../storage/moveTransfers'
import type { GBrainMemory } from './gbrain'
import type { Mutation,Receipt } from './provider'
import type { MemorySettingsStore } from './settings'

type RecordWrite=Extract<Mutation,{op:'remember'|'page'}>
type MoveMeta=Meta & {nextHash?:string;next?:Meta}
const same=(p:Projection|undefined,t:MoveTransfer)=>p && p.owned && p.remoteId===t.remoteId &&
  p.revision===t.revision && p.hash===t.hash && p.remoteHash===t.remoteHash

// The ordinary queue owns retries, ordering and receipt IDs. A move has two
// separately authorized legs. It never changes an existing upload's target.
export class MoveWorker {
  private get db(){return this.store.library.db}
  constructor(private store:SQLiteStore,private settings:MemorySettingsStore,private closed:()=>boolean){}
  private transfer(id:string){
    return this.db.prepare('SELECT * FROM memory_move_transfers WHERE id=?').get(id) as unknown as MoveTransfer
  }
  private set(id:string,state:string,issue?:Issue,delay=0){
    if(!this.closed())this.db.prepare('UPDATE memory_sync_jobs SET state=?,issue=?,nextAt=? WHERE id=?')
      .run(state,issue??null,Date.now()+delay,id)
  }
  async tick(running:Set<string>){
    const rows=this.db.prepare(`SELECT * FROM memory_sync_jobs j INDEXED BY pending_move_queue WHERE kind IN ('moveDeliver','moveRemove')
      AND state IN ('pending','verify') AND nextAt<=? AND NOT EXISTS(
        SELECT 1 FROM memory_sync_jobs k WHERE k.localId=j.localId AND k.id!=j.id AND k.state IN ('writing','verify')
        AND NOT (j.kind='moveDeliver' AND k.kind='moveRemove' AND k.connection!=j.connection
          AND json_extract(k.metadata,'$.move')=json_extract(j.metadata,'$.move')
          AND EXISTS(SELECT 1 FROM memory_move_transfers WHERE delivery=j.id AND safe=1))
        AND (k.state='writing' OR k.state='verify' AND (j.state!='verify' OR k.rowid<j.rowid)))
      ORDER BY state='verify' DESC,nextAt,createdAt,kind='moveRemove' DESC,rowid LIMIT 32`).all(Date.now()) as unknown as MoveJob[]
    const jobs:Promise<void>[]=[]
    for(const j of rows){
      if(running.size>=2)break
      const key=j.connection+'/'+j.localId
      if([...running].some(k=>k.endsWith('/'+j.localId)))continue
      running.add(key)
      jobs.push(this.execute(j).finally(()=>running.delete(key)))
    }
    await Promise.all(jobs)
    return jobs.length
  }
  private authorized(t:MoveTransfer,source:boolean){
    const id=source?t.source:t.target
    const grant=source?t.sourceGrant:t.targetGrant
    return !!id && moveTarget(this.db,source?t.previous:t.destination,source)===id &&
      (!grant || grant===moveGrant(this.db,id))
  }
  private async use<T>(t:MoveTransfer,source:boolean,guard:()=>void,run:(brain:GBrainMemory,signal:AbortSignal)=>Promise<T>){
    const connection=source?t.source:t.target!
    const checkAccess=()=>{guard();check(this.authorized(t,source),'memoryScope')}
    return this.settings.use(connection,checkAccess,async(brain,signal)=>{
      const grant=source?t.sourceGrant:t.targetGrant
      check(!grant||brain.session.grant===grant,'memoryScope')
      check(brain.session.who.write_source===brain.session.connection.sourceId && brain.session.who.scopes.includes('write'),'memoryScope')
      // A pre-upgrade grant has an established principal and source set but
      // no saved server revision. Pin that revision on first verification.
      if(!grant){
        this.db.prepare('UPDATE memory_move_transfers SET '+(source?'sourceGrant':'targetGrant')+'=? WHERE id=?')
          .run(brain.session.grant,t.id)
        this.db.prepare('INSERT OR IGNORE INTO memory_move_grants VALUES (?,?)').run(connection,brain.session.grant)
        if(source)t.sourceGrant=brain.session.grant
        else t.targetGrant=brain.session.grant
      }
      return run(brain,signal)
    })
  }
  private async manual(t:MoveTransfer,brain:GBrainMemory,id:string,hash:string,signal:AbortSignal,original:boolean){
    const fact=await brain.moveFact(id,signal)
    const category=/^Chatlas (decision|preference|fact) · /.exec(fact.provenance)?.[1]
    const meta:Meta=JSON.parse(t.metadata)
    check(category && fact.provenance===('Chatlas '+category+' · '+
      [workspaceId(this.db),t.chat,t.localId,...(meta.dependencies??[])].join('/')).slice(0,500) &&
      fact.kind===(category==='preference'?'preference':'fact'),'memoryConflict')
    const mutation:Extract<Mutation,{op:'remember'}>={op:'remember',text:fact.text,category,
      replaces:original?meta.replaces:undefined,entity:fact.entity_slug??undefined,provenance:fact.provenance}
    if(fingerprint(mutation)!==hash)mutation.text=fact.fact
    check(fingerprint(mutation)===hash,'memoryConflict')
    delete mutation.replaces
    return mutation
  }
  private async verify(brain:GBrainMemory,id:string,revision:string,write:RecordWrite,signal:AbortSignal){
    if(write.op==='page'){
      check(write.slug===id && revision,'memoryConflict')
      await brain.verifyMovePage(id,revision,write.content,signal)
    }else{
      const fact=await brain.moveFact(id,signal)
      check((fact.text===write.text||fact.fact===write.text) && fact.provenance===write.provenance &&
        fact.kind===(write.category==='preference'?'preference':'fact') &&
        (fact.entity_slug??undefined)===write.entity,'memoryConflict')
    }
  }
  private async original(t:MoveTransfer,brain:GBrainMemory,signal:AbortSignal){
    const p=projection(this.db,t.source,t.localId)
    check(same(p,t) && p?.state==='moving','memoryConflict')
    if(t.kind==='manual')return this.manual(t,brain,t.remoteId,t.remoteHash,signal,true)
    const original=loadPayload(this.db,{chat:t.chat,localId:t.localId,kind:t.kind,project:t.destination},
      JSON.parse(t.metadata),undefined,{owner:t.previous})
    const write=original?.mutation
    check(original?.hash===t.hash && write && (write.op==='page'||write.op==='remember'),'memoryConflict')
    await this.verify(brain,t.remoteId,t.revision,write,signal)
    return write
  }
  private async execute(j:MoveJob){
    const meta:MoveMeta=JSON.parse(j.metadata)
    const t=this.transfer(meta.move!)
    const removing=j.kind==='moveRemove'
    let sent=j.state==='verify'
    const guard=()=>{
      check(!this.closed(),'memoryLocked')
      const job=this.db.prepare("SELECT state,json_extract(metadata,'$.cancelled') cancelled FROM memory_sync_jobs WHERE id=?").get(j.id)
      check(job && (job.state==='pending'||job.state==='verify'||job.state==='writing'),'changed')
      if(!sent)check(!job.cancelled && moveEligible(this.db,t) && this.authorized(t,true) &&
        (!t.target||this.authorized(t,false)),'changed')
    }
    try{
      check(t && j.id===(removing?t.removal:t.delivery) && j.hash===t.hash && j.localId===t.localId &&
        j.connection===(removing?t.source:t.target),'storage')
      guard()
      if(sent){
        const result=await this.use(t,removing,guard,(brain,signal)=>brain.mutate({op:'receipt',requestId:j.id},signal))
        return await this.finish(j,t,meta,result,guard)
      }
      const send=async(brain:GBrainMemory,signal:AbortSignal,write:Mutation)=>{
        guard()
        const caps=brain.capabilities()
        check((write.op==='remember'?caps.writes:write.op==='forget'?caps.withdrawals:caps.synchronization)==='enabled','memoryCapability')
        const hash=fingerprint(write)
        check(!meta.outboundHash || meta.outboundHash===hash,'memoryConflict')
        meta.outboundHash=hash
        meta.operation=write.op
        meta.uncertain=true
        this.db.prepare("UPDATE memory_sync_jobs SET state='writing',attempts=attempts+1,metadata=? WHERE id=?")
          .run(JSON.stringify(meta),j.id)
        sent=true
        return brain.mutate({...write,requestId:j.id},signal)
      }
      if(removing){
        const result=await this.use(t,true,guard,async(brain,signal)=>{
          await this.original(t,brain,signal)
          if(t.kind==='manual'){
            const delivered=t.target&&projection(this.db,t.target,t.localId)
            check(delivered && delivered.state==='active' && delivered.owned && delivered.remoteId===t.deliveredId &&
              delivered.remoteHash===t.deliveredHash,'memoryConflict')
            await this.use(t,false,guard,(b,s)=>this.manual({...t,metadata:delivered.metadata},b,delivered.remoteId,delivered.remoteHash,s,true))
          }else{
            check(localCopy(this.db,t),'memoryConflict')
            // With FULL synchronous SQLite this proof and both request IDs
            // survive a crash before the old server sees the removal.
            this.db.prepare('UPDATE memory_move_transfers SET safe=1 WHERE id=?').run(t.id)
          }
          return send(brain,signal,objectOf(t.kind)==='page'?{op:'delete',slug:t.remoteId,revision:t.revision}:
            {op:'forget',id:t.remoteId})
        })
        return await this.finish(j,t,meta,result,guard)
      }
      const prior=projection(this.db,t.target!,t.localId)
      const reuse=prior && prior.state!=='relocated'
      const payload=localCopy(this.db,t)
      let write:Mutation|undefined=payload?.mutation
      if(t.kind==='manual'){
        write=await this.use(t,true,guard,(brain,signal)=>this.original(t,brain,signal))
      }else{
        check(payload,'memoryConflict')
        if(!t.safe&&!(t.source===t.target&&reuse)){
          const source=projection(this.db,t.source,t.localId)
          if(source?.state!=='relocated')await this.use(t,true,guard,(brain,signal)=>this.original(t,brain,signal))
        }
      }
      check(write && (write.op==='page'||write.op==='remember'),'memoryConflict')
      const record=write
      meta.nextHash=payload?.hash??fingerprint(write)
      const sourceMeta:Meta=payload?.meta??JSON.parse(t.metadata)
      meta.next={...sourceMeta,grant:t.targetGrant??undefined,replaces:undefined,cancelled:undefined,
        operation:write.op,outboundHash:fingerprint(write),uncertain:undefined}
      if(reuse){
        check(prior.owned && prior.project===t.destination && ['active','moving'].includes(prior.state) &&
          (t.kind==='manual'||prior.hash===meta.nextHash),'memoryConflict')
        await this.use(t,false,guard,(brain,signal)=>this.verify(brain,prior.remoteId,prior.revision,record,signal))
        guard()
        this.activate(j,t,prior)
        return
      }
      const result=await this.use(t,false,guard,(brain,signal)=>send(brain,signal,record))
      return await this.finish(j,t,meta,result,guard,record)
    }catch(error){
      if(this.closed())return
      const issue=publicIssue(error,'memoryUnavailable')
      const row=this.db.prepare("SELECT state,json_extract(metadata,'$.cancelled') cancelled FROM memory_sync_jobs WHERE id=?").get(j.id)
      if(!row||row.state==='skipped'||row.state==='cancelled')return
      if(issue==='memoryReceiptMissing'){
        if(row.cancelled)this.set(j.id,'skipped')
        else this.set(j.id,'pending',issue,2000)
      }else if(issue==='memoryConflict'||issue==='memoryCapability'){
        this.set(j.id,'conflict',issue)
      }else this.set(j.id,sent?'verify':'pending',issue,Math.min(120000,2000*2**j.attempts))
    }
  }
  private async finish(j:MoveJob,t:MoveTransfer,meta:MoveMeta,result:Receipt,guard:()=>void,write?:RecordWrite){
    guard()
    if(result.state==='pending'){
      this.set(j.id,'verify','memoryPending',Math.max(1000,Math.min(120000,result.retryMs??3000)))
      return
    }
    const id=result.id
    check(id && meta.outboundHash,'memoryConflict')
    if(j.kind==='moveRemove'){
      check(result.state==='withdrawn' && id===t.remoteId && (meta.operation==='delete'||meta.operation==='forget'),'memoryConflict')
      this.store.atomic(db=>{
        db.prepare(`UPDATE memory_projections SET state='relocated' WHERE connection=? AND localId=? AND state='moving'
          AND remoteId=? AND revision=? AND hash=? AND remoteHash=?`).run(t.source,t.localId,id,t.revision,t.hash,t.remoteHash)
        this.set(j.id,'withdrawn')
      })
      return
    }
    check(result.state==='saved' && !result.superseded && meta.next && meta.nextHash &&
      (objectOf(t.kind)==='fact'?meta.operation==='remember':meta.operation==='page' && id===t.remoteId && result.revision),'memoryConflict')
    const revision=result.revision??''
    const current=this.db.prepare('SELECT projectId,epoch FROM conversations WHERE id=?').get(t.chat)
    const forgotten=!current || wasWithdrawn(this.db,t.source,t.localId) ||
      this.db.prepare('SELECT 1 FROM forgotten WHERE id=?').get(t.localId)
    if(!forgotten){
      await this.use(t,false,guard,async(brain,signal)=>{
        if(t.kind==='manual')await this.manual(t,brain,id,meta.outboundHash!,signal,false)
        else{
          const expected=write??loadPayload(this.db,{chat:t.chat,localId:t.localId,kind:t.kind,project:String(current.projectId)},
            meta.next,undefined,{owner:t.destination})?.mutation
          check(expected && (expected.op==='page'||expected.op==='remember') &&
            fingerprint(expected)===meta.outboundHash,'memoryConflict')
          await this.verify(brain,id,revision,expected,signal)
        }
      })
    }
    guard()
    const p:Projection={connection:j.connection,project:j.project,chat:j.chat,localId:j.localId,kind:t.kind,remoteId:id,
      revision,hash:meta.nextHash,remoteHash:meta.outboundHash,owned:1,transferred:t.transferred,state:'moving',
      metadata:JSON.stringify({...meta.next,grant:t.targetGrant,index:result.index,indexed:result.indexed})}
    this.activate(j,t,p)
  }
  private activate(j:MoveJob,t:MoveTransfer,p:Projection){
    this.store.atomic(db=>{
      const current=db.prepare('SELECT projectId,epoch FROM conversations WHERE id=?').get(t.chat)
      const prior=projection(db,j.connection,j.localId)
      check(!prior || prior.state==='relocated' || prior.remoteId===p.remoteId && prior.revision===p.revision &&
        prior.remoteHash===p.remoteHash,'memoryConflict')
      const forgotten=!current || wasWithdrawn(db,t.source,t.localId) || wasWithdrawn(db,j.connection,j.localId) ||
        db.prepare('SELECT 1 FROM forgotten WHERE id=?').get(t.localId)
      const active=!forgotten && moveEligible(db,t) && this.authorized(t,false) &&
        !db.prepare("SELECT 1 FROM memory_sync_jobs WHERE id=? AND json_extract(metadata,'$.cancelled')").get(j.id)
      p.state=active||forgotten?'active':'moving'
      db.prepare(`INSERT OR REPLACE INTO memory_projections(connection,localId,chat,project,kind,remoteId,revision,
        hash,remoteHash,owned,transferred,state,metadata) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(p.connection,p.localId,
          p.chat,p.project,p.kind,p.remoteId,p.revision,p.hash,p.remoteHash,p.owned,p.transferred,p.state,p.metadata)
      db.prepare(`UPDATE memory_move_transfers SET deliveredId=?,deliveredRevision=?,deliveredHash=? WHERE id=?`)
        .run(p.remoteId,p.revision,p.remoteHash,t.id)
      this.set(j.id,active?'committed':'skipped')
      if(forgotten)withdrawProjection(db,p,true)
      else if(!active){
        // A late receipt identifies a stale copy, never the current owner.
        // Reconcile it against the most recent move before cleanup.
        if(current.epoch!==t.epoch)reconcileLateCopy(db,p)
        else this.set(j.id,'verify','changed',5000)
      }else{
        trackExternal(db,[p])
        if(t.removal)db.prepare("UPDATE memory_sync_jobs SET state='pending',nextAt=0 WHERE id=? AND state='waiting'").run(t.removal)
        db.exec('UPDATE projects SET revision=revision+1; UPDATE memory_move_repair SET generation=generation+1')
      }
    })
  }
}
