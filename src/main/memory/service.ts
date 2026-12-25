import { randomUUID } from 'node:crypto'
import type { Vault } from '../credentials/vault'
import { check } from '../../core/errors'
import type { MemoryEdit } from '../../core/library'
import { memoryAdmin, memoryAction, type MemoryAction, type MemoryAdmin, type MemoryResult,
  type MemorySettings, type SyncRun } from '../../core/memory'
import { ownership } from '../storage/policy'
import { activeChat, enqueue, loadPayload, projection, projectionOrigin, unavailable, validSources, withdrawProjection, workspaceId, type Meta } from '../storage/memorySync'
import type { SQLiteStore } from '../storage'
import { MemoryAccess } from './access'
import { MemorySettingsStore } from './settings'
import { bindings,liveBinding } from '../storage/memoryScope'
import { MemorySync } from './sync'
import { HistoryMigration,syncRuns } from './migration'
import type { Mutation } from './provider'
import { NativeMemory } from './native'

export class MemoryService extends MemoryAccess {
  readonly sync:MemorySync
  readonly history:HistoryMigration
  constructor(store:SQLiteStore,vault:Vault,automatic=true) {
    super(store,new MemorySettingsStore(store.library.db,vault,run=>store.atomic(run)))
    this.sync=new MemorySync(store,this.settings,automatic)
    this.history=new HistoryMigration(store)
    store.memory=this
  }
  close(){
    this.clearHandles()
    this.history.cancel()
    this.sync.close()
    this.settings.close()
  }
  async native(edit:MemoryEdit){
    const chat=edit.conversationId
    const project=ownership(this.db,chat).projectId
    check(bindings(this.db,project).provider==='native','memoryScope')
    return new NativeMemory(this.store.library,chat).mutate(edit)
  }
  async admin(action:MemoryAdmin):Promise<MemorySettings>{
    check(memoryAdmin.safeParse(action).success)
    let preview:SyncRun|undefined
    switch(action.op){
      case 'status':break
      case 'test':await this.settings.use(action.id,()=>{},async()=>{});break
      case 'diagnose':await this.settings.use(action.id,()=>{},(brain,signal)=>brain.diagnose(action.question,action.slug,signal));break
      case 'connect':await this.settings.connect(action.connection,action.secret);break
      case 'unlock':await this.settings.unlock(action.id,action.secret);break
      case 'lock':this.settings.lock(action.id);break
      case 'remove':this.settings.remove(action.id);break
      case 'defaults':this.settings.configure(undefined,action.settings);break
      case 'bind':this.settings.configure(action.project,action.binding,action.permissions);break
      case 'analyze':preview=await this.history.analyze(action.scope);break
      case 'stopAnalysis':this.history.cancel();break
      case 'run':this.history.change(action);break
      case 'retry':this.sync.retry(action.id);break
      case 'withdraw':{
        const item=projection(this.db,action.connection,action.id)
        check(item && item.owned && liveBinding(this.db,item.project,item.connection),'memoryScope')
        this.store.atomic(db=>{
          withdrawProjection(db,item)
          this.store.library.bump(item.project)
        })
        break
      }
    }
    if(!['status','test','diagnose','analyze','stopAnalysis'].includes(action.op))this.clearHandles()
    const activity=Object.fromEntries(this.db.prepare(`SELECT state,count(*) AS n FROM memory_sync_jobs
      WHERE state!='preview' GROUP BY state`).all().map(row=>[String(row.state),Number(row.n)]))
    const issues=this.db.prepare(`SELECT id,connection,chat,kind,state,issue FROM memory_sync_jobs
      WHERE issue IS NOT NULL ORDER BY createdAt DESC LIMIT 100`).all() as unknown as MemorySettings['issues']
    return {...this.settings.info(),activity,issues,runs:syncRuns(this.db),preview,analyzing:this.history.progress}
  }
  async action(action:MemoryAction):Promise<MemoryResult>{
    check(memoryAction.safeParse(action).success)
    const chat=action.conversationId,policy=this.store.policy(chat)
    const scope=this.scope(chat)
    const project=scope.projectId
    if(action.op==='toExternal'){
      const row=this.db.prepare("SELECT scope FROM memory WHERE id=? AND conversationId=? AND revision=? AND status='accepted'")
        .get(action.id,chat,action.revision)
      check(row,'changed')
      const personal=row.scope==='personal'
      const connection=personal?scope.rule.personal:scope.rule.connection
      check(connection && scope.ids.includes(connection),'memoryScope')
      const payload=loadPayload(this.db,{chat,project,localId:action.id,kind:'memory'},{transfer:true,personal})
      check(payload,'restricted')
      const queued=this.store.atomic(db=>enqueue(db,connection,payload))
      return {state:queued?'pending':'skipped'}
    }
    const handle='pin' in action?this.pinned(chat,action.pin):undefined
    const source=handle?.item.source
    const connection=source?.connection??(action.op==='remember'&&action.personal?scope.rule.personal:scope.rule.connection)
    check(connection && scope.ids.includes(connection) && liveBinding(this.db,project,connection),'memoryScope')
    const guard=()=>check(this.store.policy(chat)===policy && this.scope(chat).ids.includes(connection),'changed')
    const localId=randomUUID()
    const meta:Meta={personal:scope.rule.personal===connection}
    let originChat=chat
    if(action.op==='remember' && action.source){
      const s=action.source
      check(s.conversationId===chat && !unavailable(this.db,s.id) && activeChat(this.db,chat,project)
        && validSources(this.db,[s],project),'restricted')
      this.store.library.source({projectId:project,personal:scope.personal},s)
      meta.dependencies=[s.id]
      meta.citations=[s]
    }
    const result=await this.settings.use(connection,guard,async(brain,signal):Promise<MemoryResult>=>{
      if(handle){
        check(handle.grant===brain.session.grant,'memoryScope')
        await brain.validate([handle.item],signal)
        check(handle.item.writable,'memoryScope')
      }
      let mutation:Mutation
      if(action.op==='extract'){
        check(handle && source?.object==='page' && brain.capabilities().extraction!=='unavailable','memoryCapability')
        mutation={op:'extract',slug:source.remoteId,text:handle.item.text}
      }else if(action.op==='forget'||action.op==='toNative'){
        check(source?.object==='fact' && brain.capabilities().withdrawals==='enabled','memoryCapability')
        meta.remoteId=source.remoteId
        meta.object='fact'
        mutation={op:'forget',id:source.remoteId}
        if(action.op==='toNative'){
          check(handle && handle.item.text.length<=8000,'memoryCapability')
          meta.incoming=true
          return this.sync.manual({chat,connection,project,localId,mutation,meta,
            incoming:{kind:action.kind,text:handle.item.text,source:source.sourceId}},brain,signal)
        }
      }else{
        check(action.op==='remember'||action.op==='correct','invalid')
        check(brain.capabilities().writes==='enabled','memoryCapability')
        if(action.op==='correct'){
          check(source?.object==='fact' && brain.capabilities().corrections==='enabled','memoryCapability')
          const original=projectionOrigin(this.db,source)
          if(original){
            check(original.project===project && original.owned,'memoryScope')
            meta.dependencies=original.dependencies
            meta.citations=original.citations
            originChat=original.chat
          }
          meta.replaces=source.remoteId
        }
        mutation={op:'remember',text:action.text,category:action.kind,replaces:meta.replaces,entity:source?.entity,
          provenance:('Chatlas '+action.kind+' · '+[workspaceId(this.db),originChat,localId,...(meta.dependencies??[])].join('/')).slice(0,500)}
      }
      return this.sync.manual({chat:originChat,connection,project,localId,mutation,meta},brain,signal)
    })
    this.clearHandles()
    this.store.library.bump(project)
    return action.op==='toNative'&&result.state==='withdrawn'?{state:'saved',id:localId}:result
  }
}
