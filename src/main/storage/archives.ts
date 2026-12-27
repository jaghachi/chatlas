import { randomUUID } from 'node:crypto'
import { rename,unlink,writeFile } from 'node:fs/promises'
import { check,Fault } from '../../core/errors'
import { exportOptions,importOptions,importMemoryOptions,type ImportMemoryOptions,type ExportOptions,type ExportPreview,type ImportOptions,type ImportPreview,type ImportTitleQuery,
  type ImportActivity,type ImportProgress,type Unsupported,type RecoveryPage,type RecoveryQuery,recoveryQuery } from '../../core/archives'
import { emptyPreview,applyPlan } from './import'
import { ImportStage } from './importStage'
import { ImportRoutes } from './importRoutes'
import { checkCapacity,freeBytes,scan,sourceStamp } from './scan'
import { projectExport,restorePortable } from './portable'
import type { SQLiteStore } from './index'
import type { ProvisionApproval } from '../../core/archives'
import { importTargets } from '../../core/importMemory'
import type { ImportMemory } from '../memory/importMemory'

type Staged=Awaited<ReturnType<typeof scan>>&{
  stage:ImportStage; progress:ImportProgress; stamp:string; expiry:NodeJS.Timeout; routes:ImportRoutes
  ready:boolean; files:string[]; root:string; mapping?:ImportPreview['mapping']; options:ImportOptions
  destinations:ReturnType<typeof importTargets>; grant?:ReturnType<ImportMemory['authorize']>
}
type Saving = { options:ExportOptions; stamp:string; digest:string; expires:number; policy:string[] }

export class Archives {
  private staged?:Staged
  private saving?:Saving
  private reader?:AbortController
  private step:ImportActivity|null=null
  constructor(private readonly store:SQLiteStore,private readonly free=freeBytes) {}

  activity(stamp?:string) {
    if(stamp&&this.staged?.stamp===stamp)this.staged.expiry.refresh()
    return this.step
  }
  titles(query:ImportTitleQuery) {
    const pending=this.staged
    check(pending&&pending.stamp===query.stamp&&!pending.progress.processed,'staleImport')
    return pending.routes.titles(query)
  }
  async revise(stamp:string,options:ImportOptions) {
    const pending=this.staged
    check(pending&&pending.stamp===stamp&&!pending.progress.processed,'staleImport')
    return this.preview(pending.files,options,pending.root)
  }
  async preview(paths:string[],input:ImportOptions,root=process.cwd()):Promise<ImportPreview> {
    const parsed=importOptions.safeParse(input)
    check(parsed.success&&paths.length&&!this.reader,'importFailed')
    const options=parsed.data
    const files=[...paths].sort(new Intl.Collator('en',{numeric:true}).compare)
    const routes=new ImportRoutes(options,this.store.library.projects(),this.store.organizer())
    this.discardStage()
    const stage=new ImportStage()
    const controller=this.reader=new AbortController()
    this.step={phase:'scan',processed:0,bytes:0}
    const stamp=randomUUID()
    const preview=emptyPreview(stamp,'')
    try {
      const result=await scan(this.store.library.db,stage,files,root,options,preview,routes,controller,step=>{this.step=step},this.free)
      const expiry=setTimeout(()=>this.discardStage(),900000).unref()
      this.staged={...result,stage,stamp,expiry,routes,files,root,options,ready:preview.ready,mapping:preview.mapping,
        destinations:structuredClone(importTargets(preview)),
        progress:{operation:options.resume??randomUUID(),added:0,updated:0,skipped:result.invalid,omitted:0,
          batch:preview.batch,processed:0,total:result.total,done:false}}
      return preview
    } catch(e) {
      stage.close()
      this.step=null
      if(e instanceof Fault)throw e
      if(e instanceof Error&&('code' in e&&e.code==='ENOSPC'||'errcode' in e&&e.errcode===13))throw new Fault('importSpace')
      throw new Fault('importFailed')
    } finally {this.reader=undefined}
  }
  apply(stamp:string,confirmed:true,limit=8,memory?:ImportMemoryOptions,provision?:ProvisionApproval):ImportProgress {
    const staged=this.staged
    check(staged&&confirmed===true&&staged.stamp===stamp&&staged.ready,'staleImport')
    const {progress,stage,portable,routes,media,options}=staged
    if(!progress.processed) {
      checkCapacity(this.store.library.db,staged.requiredBytes,this.free)
      try {check(staged.source===sourceStamp(staged.files),'staleImport')}
      catch {throw new Fault('staleImport')}
      staged.grant=undefined
      if(memory?.provision&&(memory.users||memory.assistants)&&provision){
        try{staged.grant=this.store.memory?.imports.authorize(staged.destinations,provision)}
        catch{/* Local import remains independent of optional provisioning. */}
      }
    }
    const end=Math.min((progress.processed||staged.start)+limit,progress.total)
    const next={...progress}
    const updated=this.store.atomic(db=>{
      const organizer=routes.begin(db)
      const previous=db.prepare("SELECT result FROM import_operations WHERE id=? AND batch=? AND state='applying'").get(next.operation,next.batch)
      if(progress.processed||options.resume){
        check(previous,'staleImport')
        const saved:ImportProgress=JSON.parse(String(previous.result))
        check(saved.processed===(progress.processed||staged.start)&&saved.total===next.total,'staleImport')
        Object.assign(next,saved)
      }else{
        db.prepare("UPDATE import_operations SET state='closed',memoryOptions=NULL WHERE batch=? AND state='applying'").run(next.batch)
        db.prepare(`INSERT INTO import_operations(id,batch,state,startedAt,updatedAt,result)
          VALUES (?,?,'applying',?,?,'{}')`).run(next.operation,next.batch,Date.now(),Date.now())
      }
      if(!progress.processed){
        const prefs=memory&&importMemoryOptions.parse(memory)
        db.prepare('UPDATE import_operations SET memoryOptions=? WHERE id=?')
          .run(prefs&&(prefs.users||prefs.assistants)?JSON.stringify({options:prefs}):null,next.operation)
      }
      if(!next.processed&&staged.mapping&&options.mapping?.save)
        db.prepare('INSERT OR REPLACE INTO import_mappings VALUES(?,?)').run(staged.mapping.signature,
          JSON.stringify({...options.mapping,confirmOrder:false}))
      const receipt=db.prepare('INSERT OR IGNORE INTO import_receipts VALUES (?,?,?,?,?)')
      let rows=0,bytes=0
      while(next.processed<end) {
        const plan=stage.plan(next.processed)
        media.changes(plan)
        const size=plan.nodes.length+plan.rejected.length
        const files=plan.files.reduce((a,x)=>a+(x.ref.state==='available'?x.ref.size:0),0)
        if(rows&&(rows+size>300||bytes+files>8*1024**2))break
        routes.assign(db,organizer,plan)
        const counts=applyPlan(db,plan,!!portable,next.batch,next.operation)
        if(!plan.blocked) {
          media.persist(db,stage,plan)
          if(portable)restorePortable(this.store,db,plan,portable.chats[next.processed]!)
          receipt.run(next.batch,plan.source,plan.id,Date.now(),JSON.stringify(counts))
        }
        for(const key of Object.keys(counts) as (keyof typeof counts)[])next[key]+=counts[key]
        next.processed++
        rows+=size
        bytes+=files
      }
      next.done=next.processed===progress.total
      db.prepare(`UPDATE import_operations SET result=?,updatedAt=?,state=CASE WHEN ?=0 THEN 'applying'
        WHEN memoryOptions IS NULL OR NOT EXISTS(SELECT 1 FROM import_history WHERE textImportId=?) THEN 'closed'
        ELSE 'review' END WHERE id=?`).run(JSON.stringify(next),Date.now(),+next.done,next.operation,next.operation)
      return routes.save(db,organizer)
    })
    routes.committed(this.store.library.db,updated)
    if(next.done){
      this.discardStage()
      if(staged.grant)void this.store.memory?.imports.provision(next.operation,staged.grant)
    }
    else {
      staged.progress=next
      staged.expiry.refresh()
    }
    return {...next}
  }
  private discardStage() {
    if (!this.staged) return
    clearTimeout(this.staged.expiry)
    this.staged.stage.close()
    this.staged = undefined
    this.step=null
  }
  cancel() {
    this.reader?.abort()
    this.discardStage()
    this.saving = undefined
  }
  providerLink(chat:string,id:string) {
    const result = this.store.library.db.prepare(`SELECT i.providerLink FROM import_meta i JOIN messages m ON i.messageId=m.id
      WHERE m.id=? AND m.conversationId=? AND m.id NOT IN (SELECT id FROM restricted_items)`).get(id,chat)
    const link = String(result?.providerLink ?? '')
    check(/^https:\/\/chatgpt\.com\/c\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(link),'unavailable')
    return link
  }
  unsupported(chat:string):Unsupported[] {
    const db=this.store.library.db
    return db.prepare(`SELECT r.id,r.reason,r.text,r.role,r.at FROM import_archive r CROSS JOIN workspace w
      WHERE r.conversationId=? AND r.id NOT IN (SELECT id FROM restricted_items)
      AND coalesce(json_extract(w.organizer,'$.chats."'||r.conversationId||'".state'),'')!='trash'
      ORDER BY r.at,r.id LIMIT 500`).all(chat) as unknown as Unsupported[]
  }
  recovery(query:RecoveryQuery):RecoveryPage {
    check(recoveryQuery.safeParse(query).success&&(!query.parent||query.chat))
    const db=this.store.library.db
    const from=` FROM import_archive r JOIN conversations c ON c.id=r.conversationId CROSS JOIN workspace w
      WHERE c.projectId=? AND r.id NOT IN (SELECT id FROM restricted_items) AND
      coalesce(json_extract(w.organizer,'$.chats."'||c.id||'".state'),'')!='trash'`
    const batches=db.prepare('SELECT DISTINCT r.batch'+from+' AND r.batch IS NOT NULL ORDER BY r.batch')
      .all(query.projectId).map(v=>String(v.batch))
    let filter=from
    const args=[query.projectId]
    if(query.chat){filter+=' AND c.id=?';args.push(query.chat)}
    if(query.id){filter+=' AND r.id=?';args.push(query.id)}
    if(query.batch){filter+=' AND r.batch=?';args.push(query.batch)}
    if(query.parent){filter+=' AND r.sourceParent=?';args.push(query.parent)}
    if(query.search){
      filter+=' AND (instr(lower(r.text),lower(?)) OR instr(lower(c.title),lower(?)))'
      args.push(query.search,query.search)
    }
    const reasons=db.prepare('SELECT r.reason,count(*) count'+filter+' GROUP BY r.reason ORDER BY count DESC')
      .all(...args) as unknown as RecoveryPage['reasons']
    if(query.reason){filter+=' AND r.reason=?';args.push(query.reason)}
    const total=reasons.reduce((n,r)=>n+(!query.reason||query.reason===r.reason?r.count:0),0)
    const items=db.prepare(`SELECT r.id,r.reason,r.role,r.at,r.source,r.sourceParent AS parent,r.batch,r.provider,c.title,c.id chat,
      ${query.id?'r.text':'substr(r.text,1,180)'} text,
      (SELECT count(*) FROM import_archive f WHERE f.conversationId=c.id AND f.sourceParent=r.source
        AND f.id NOT IN (SELECT id FROM restricted_items)) children`
      +filter+' ORDER BY c.updatedAt DESC,c.id,r.at,r.rowid LIMIT 50 OFFSET ?').all(...args,query.offset) as unknown as Unsupported[]
    return {items,total,reasons,batches}
  }
  planExport(options:ExportOptions):ExportPreview {
    check(exportOptions.safeParse(options).success,'exportFailed')
    const { json,result,digest } = projectExport(this.store,options)
    const stamp = randomUUID()
    this.saving = { stamp,options:structuredClone(options),digest,expires:Date.now()+600000,
      policy:options.chats.map(id => this.store.library.version(id)) }
    return { stamp,digest,conversations:result.chats.length,bytes:Buffer.byteLength(json),excluded:result.manifest.excluded,
      messages:result.chats.reduce((n,c)=>n+c.messages.length,0),materials:result.chats.reduce((n,c)=>n+c.materials.length,0),
      memories:result.chats.reduce((n,c)=>n+c.memory.length,0) }
  }
  async save(file:string,stamp:string,confirmed:true) {
    const job = this.saving
    check(job && job.stamp === stamp && job.expires > Date.now() && confirmed && /\.json$/i.test(file),'consent')
    this.saving = undefined
    const { json,digest } = projectExport(this.store,job.options)
    check(digest === job.digest,'changed')
    const partial = file + '.' + randomUUID() + '.partial'
    try {
      await writeFile(partial,json,{ flag:'wx',mode:0o600,flush:true })
      check(job.options.chats.every((id,i) => this.store.library.version(id)===job.policy[i]) &&
        projectExport(this.store,job.options).digest===digest,'changed')
      await rename(partial,file)
    } catch (err) {
      await unlink(partial).catch(() => {})
      if (err instanceof Fault) throw err
      throw new Fault('exportFailed')
    }
  }
}
