import { randomUUID } from 'node:crypto'
import type { Vault } from '../credentials/vault'
import { check } from '../../core/errors'
import type { MemoryEdit,ProjectEdit } from '../../core/library'
import { validateMemoryRequest, memoryAction, type MemoryAction, type MemoryAdmin, type MemoryResult,
  type MemorySettings, type SyncRun } from '../../core/memory'
import { ownership } from '../storage/policy'
import { activeChat, enqueue, loadPayload, projection, projectionOrigin, unavailable, validSources, withdrawProjection, workspaceId, type Meta } from '../storage/memorySync'
import type { SQLiteStore } from '../storage'
import { MemoryAccess } from './access'
import { MemoryExplorer } from './explore'
import { MemorySettingsStore } from './settings'
import { bindings,liveBinding } from '../storage/memoryScope'
import { shareable } from '../storage/memoryLineage'
import { unassigned } from '../../core/library'
import type {TransferSearch} from '../../core/transfers'
import {checkTransferSearch} from './transferSearch'
import { transferStatus } from './transferStatus'
import { MemorySync } from './sync'
import { HistoryMigration,syncRuns } from './migration'
import { ImportMemory } from './importMemory'
import type { Mutation } from './provider'
import { NativeMemory } from './native'

export class MemoryService extends MemoryAccess {
  readonly explorer:MemoryExplorer
  readonly sync:MemorySync
  readonly history:HistoryMigration
  readonly imports:ImportMemory
  constructor(store:SQLiteStore,vault:Vault,automatic=true) {
    super(store,new MemorySettingsStore(store.library.db,vault,run=>store.atomic(run)))
    this.explorer=new MemoryExplorer(this.db,this.settings)
    this.sync=new MemorySync(store,this.settings,automatic)
    this.history=new HistoryMigration(store)
    this.imports=new ImportMemory(this.db,this.settings,this.history,()=>this.clearHandles())
    store.memory=this
  }
  searchTransfer(input:TransferSearch){return checkTransferSearch(this.db,this.settings,input)}
  transfers(details:boolean){return transferStatus(this.db,this.settings,details)}
  close(){
    this.explorer.close()
    this.imports.close()
    this.clearHandles()
    this.history.cancel()
    this.sync.close()
    this.settings.close()
  }
  changeProject(edit:ProjectEdit){
    const before=this.db.prepare('SELECT generation FROM memory_move_repair').get()!.generation
    const id=this.store.library.change(edit)
    if(this.db.prepare('SELECT generation FROM memory_move_repair').get()!.generation!==before)this.invalidate()
    // Creation is local even if the optional service is offline. Failures
    // remain visible beside the pending project and require explicit retry.
    if(edit.op==='create')void this.settings.provisioning.created(id).catch(()=>{})
    return id
  }
  private invalidate(){
    this.clearHandles()
    this.history.cancel()
    this.explorer.invalidate()
  }
  async native(edit:MemoryEdit){
    const chat=edit.conversationId
    const project=ownership(this.db,chat).projectId
    const config=bindings(this.db,project)
    check(config.provider==='native'||edit.op==='forget','memoryScope')
    if(edit.op!=='forget' && edit.scope==='personal' && project!==unassigned){
      check(config.node.mode!=='isolated' && (!config.settings.policy||config.personal) &&
        edit.sources.every(s=>shareable(this.db,s.id,project)),'memoryScope')
    }
    return new NativeMemory(this.store.library,chat).mutate(edit)
  }
  async admin(action:MemoryAdmin):Promise<MemorySettings>{
    validateMemoryRequest(action)
    let preview:SyncRun|undefined
    let omissions:MemorySettings['omissions']
    const availability=(id:string)=>!this.settings.ready(id)?'Unlock the original connection':
      !this.settings.usable(id)?'Check source access':undefined
    if((action.op==='runs'||action.op==='run')&&['start','resume','retry','verify'].includes(action.action)){
      for(const id of action.op==='runs'?action.ids:[action.id]){
        const row=this.db.prepare('SELECT connection FROM memory_sync_runs WHERE id=?').get(id)
        check(row,'changed')
        check(this.settings.ready(String(row.connection)),'memoryLocked')
        if(action.action==='start')check(this.settings.usable(String(row.connection)),'memoryUnavailable')
      }
    }
    switch(action.op){
      case 'status':break
      case 'test':await this.settings.use(action.id,()=>{},async()=>{});break
      case 'diagnose':await this.settings.use(action.id,()=>{},(brain,signal)=>brain.diagnose(action.question,action.slug,signal));break
      case 'connect':await this.settings.connect(action.connection,action.secret,undefined,false,action.multi);break
      case 'provisioner':await this.settings.provisioning.configure(action);break
      case 'testProvisioner':await this.settings.provisioning.test(action.id);break
      case 'removeProvisioner':this.settings.provisioning.remove(action.id);break
      case 'provision':
        check(action.stamp===this.settings.info().stamp,'changed')
        await this.settings.provisioning.provision(action.id,action.projects)
        break
      case 'unlock':await this.settings.unlock(action.id,action.secret);break
      case 'lock':this.settings.lock(action.id);break
      case 'remove':this.settings.remove(action.id);break
      case 'defaults':this.settings.configure(undefined,action.settings,undefined,action.stamp,action.editGlobalSelection);break
      case 'bind':this.settings.configure(action.project,action.binding,action.permissions,action.stamp);break
      case 'link':await this.settings.link(action);break
      case 'layout':this.settings.layout(action.positions,action.reset);break
      case 'analyze':preview=await this.history.analyze(action.scope);break
      case 'batch':omissions=await this.history.analyzeProjects(action.scope,action.projects,availability);break
      case 'runs':this.history.changeRuns(action.ids,action.action);break
      case 'stopAnalysis':this.history.cancel();break
      case 'run':this.history.change(action);break
      case 'retry':this.sync.retry(action.id);break
      case 'withdraw':{
        const item=projection(this.db,action.connection,action.id)
        check(item && item.owned && ['active','moving'].includes(item.state),'memoryScope')
        this.store.atomic(db=>{
          const copies=db.prepare("SELECT connection FROM memory_projections WHERE localId=? AND state IN ('active','moving')").all(item.localId)
          for(const row of copies)withdrawProjection(db,projection(db,String(row.connection),item.localId)!,true)
          this.store.library.bump(item.project)
        })
        break
      }
    }
    if(['bind','link','defaults','remove','lock'].includes(action.op))this.invalidate()
    else if(!['status','layout','test','testProvisioner','diagnose','analyze','stopAnalysis'].includes(action.op))this.clearHandles()
    const activity=Object.fromEntries(this.db.prepare(`SELECT state,count(*) AS n FROM memory_sync_jobs
      WHERE state!='preview' GROUP BY state`).all().map(row=>[String(row.state),Number(row.n)]))
    const issues=this.db.prepare(`SELECT id,connection,chat,kind,state,issue FROM memory_sync_jobs
      WHERE issue IS NOT NULL ORDER BY createdAt DESC LIMIT 100`).all() as unknown as MemorySettings['issues']
    return {...this.settings.info(),activity,issues,runs:syncRuns(this.db),preview,omissions,analyzing:this.history.progress}
  }
  async action(action:MemoryAction):Promise<MemoryResult>{
    check(memoryAction.safeParse(action).success)
    const chat=action.conversationId,policy=this.store.policy(chat)
    const scope=this.scope(chat,false,false,true)
    const project=scope.projectId
    if(action.op==='toExternal'){
      const row=this.db.prepare("SELECT scope FROM memory WHERE id=? AND conversationId=? AND revision=? AND status='accepted'")
        .get(action.id,chat,action.revision)
      check(row,'changed')
      const personal=row.scope==='personal'
      const connection=personal&&project!==unassigned?scope.rule.personal:scope.rule.connection
      check(connection && liveBinding(this.db,project,connection),'memoryScope')
      const payload=loadPayload(this.db,{chat,project,localId:action.id,kind:'memory'},{transfer:true,personal})
      check(payload,'restricted')
      const queued=this.store.atomic(db=>enqueue(db,connection,payload))
      return {state:queued?'pending':'skipped'}
    }
    const handle='pin' in action?this.pinned(chat,action.pin):undefined
    const source=handle?.item.source
    const connection=scope.rule.connection
    check(connection && (!source||source.connection===connection),'memoryScope')
    if(action.op==='remember')check(!action.personal||project===unassigned,'memoryScope')
    const guard=()=>check(this.store.policy(chat)===policy && this.scope(chat,false,false,true).rule.connection===connection,'changed')
    const localId=randomUUID()
    const meta:Meta={personal:project===unassigned}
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
        check(handle?.item.canExtract && source?.object==='page' && source.role!=='assistant' &&
          brain.capabilities().extraction!=='unavailable','memoryCapability')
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
