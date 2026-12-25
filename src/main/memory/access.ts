import type { SQLiteStore } from '../storage'
import type { SentInput } from '../../core/graph'
import type { Candidate } from '../../core/memoryEvidence'
import { packEvidence,normalizeEvidence } from '../../core/memoryEvidence'
import type { Evidence,ExternalPin,ExternalSource,RecallPlan,RecallQuery } from '../../core/library'
import type { Knowledge, KnowledgeItem, MemoryBrowse,MemoryPreparation,MemoryReview,PreparedMemory } from '../../core/memory'
import { check, publicIssue } from '../../core/errors'
import { fingerprint } from '../storage/library'
import { ownership } from '../storage/policy'
import { recall,reviewNeeded } from '../storage/recall'
import { NativeMemory } from './native'
import type { MemorySettingsStore } from './settings'
import { bindings,allowedSources } from '../storage/memoryScope'
import { activeChat, projectionOrigin } from '../storage/memorySync'
import { scrub } from '../tools/target'

interface Handle {
  item:KnowledgeItem; policy:string;chat:string;expires:number;grant:string
}

export class MemoryAccess {
  private readonly handles=new Map<string,Handle>()
  constructor(protected store:SQLiteStore,readonly settings:MemorySettingsStore){}
  protected get db(){return this.store.library.db}
  protected scope(chat:string,projectOnly=false,editor=false){
    const scope=ownership(this.db,chat)
    const config=bindings(this.db,scope.projectId)
    const {rule}=config
    check(activeChat(this.db,chat,scope.projectId) && config.provider==='gbrain' &&
      (!editor||rule.hubEditors),'memoryScope')
    const ids=allowedSources(this.db,scope.projectId,projectOnly,editor)
    check(ids.length,'memoryLocked')
    return {...scope,...config,ids}
  }
  private handle(chat:string,pin:ExternalPin,policy:string){
    const record=this.handles.get(chat+'/'+pin.id+'/'+pin.revision)
    check(record && record.chat===chat && record.expires>Date.now() && record.policy===policy &&
      record.item.source.revision===pin.revision,'memoryConflict')
    return record
  }
  protected rememberHandle(chat:string,policy:string,item:KnowledgeItem,grant:string){
    if(this.handles.size>=512)this.handles.delete(this.handles.keys().next().value!)
    this.handles.set(chat+'/'+item.source.id+'/'+item.source.revision,{item:structuredClone(item),policy,chat,grant,expires:Date.now()+600000})
  }
  protected clearHandles(){this.handles.clear()}
  protected pinned(chat:string,pin:ExternalPin){
    const policy=this.store.policy(chat)
    const scope=this.scope(chat)
    const record=this.handle(chat,pin,policy)
    const source=record.item.source
    check(scope.ids.includes(source.connection),'memoryScope')
    this.origin(source,scope.projectId)
    return {...record,scope}
  }
  selection(chat:string,pin:ExternalPin,projectOnly:boolean){
    const {item,grant}=this.pinned(chat,pin)
    if(!this.scope(chat,projectOnly).ids.includes(item.source.connection))return
    return {item:structuredClone(item),grant}
  }
  private origin(source:ExternalSource,project:string){
    const origin=projectionOrigin(this.db,source)
    if(origin && origin.project===project){
      const id=origin.kind==='message'||origin.kind==='summary'?origin.localId:origin.dependencies[0]
      if(id)source.origin={conversationId:origin.citations?.find(c=>c.id===id)?.conversationId??origin.chat,id}
    }
    return origin
  }
  private visible(source:ExternalSource,project:string){
    try {return this.origin(source,project)??true}
    catch(e){if(publicIssue(e)==='memoryConflict')return false;throw e}
  }
  private async validate(items:{source:ExternalSource;text:string}[],grants:Record<string,string>|undefined,guard:()=>void,signal?:AbortSignal) {
    for(const id of new Set(items.map(i=>i.source.connection))){
      await this.settings.use(id,guard,async(brain,stop)=>{
        check(!grants||grants[id]===brain.session.grant,'memoryScope')
        await brain.validate(items.filter(i=>i.source.connection===id),stop)
      },signal)
    }
  }
  checkSources(chat:string,items:{source:ExternalSource;text:string}[],projectOnly=false,editor=false){
    const scope=this.scope(chat,projectOnly,editor)
    for(const {source} of items){
      check(scope.ids.includes(source.connection) && this.settings.ready(source.connection),'memoryScope')
      this.origin(source,scope.projectId)
    }
  }
  async verifySources(chat:string,items:{source:ExternalSource;text:string}[],guard:()=>void,projectOnly=false,editor=false,
    grants?:Record<string,string>,signal?:AbortSignal){
    const current=()=>{guard();this.checkSources(chat,items,projectOnly,editor)}
    current()
    await this.validate(items,grants,current,signal)
    current()
  }
  async recorded(chat:string,record:SentInput,verify:boolean,guard:()=>void,editor=false):Promise<SentInput>{
    const items=record.recall?.included.filter((e):e is Evidence<ExternalSource>=>e.source.kind==='external')??[]
    if(!items.length)return record
    if(verify){
      await this.verifySources(chat,items,guard,record.agent?.memory==='project',editor)
      return record
    }
    // The immutable archive retains exact inputs. Opening a reply alone
    // neither discloses cached external text nor contacts its provider.
    const keep=record.messages.map(m=>m.evidence?.source.kind!=='external')
    const {external:_pins,reuse:_stamp,...options}=record.request.recall??{}
    return {...record,hiddenMemory:items.length,request:{...record.request,recall:options},
      messages:record.messages.filter((_,i)=>keep[i]),reasons:record.reasons.filter((_,i)=>keep[i]),
      recall:{...record.recall!,included:record.recall!.included.filter(e=>e.source.kind!=='external'),destinations:[]}}
  }
  estimate(q:RecallQuery,editor:boolean):RecallPlan{
    const policy=this.store.policy(q.conversationId)
    const active=this.settings.activeInfo(q.conversationId,editor)
    if(active.provider==='disabled' || q.options?.disabled)return {policy,included:[],omitted:[]}
    const result:RecallPlan=recall(this.db,q,policy,undefined,undefined,active.provider==='native' && active.automatic)
    if(active.provider==='gbrain'&&!q.options?.skipExternal)result.pending=active.automatic||!!q.options?.external?.length
    return result
  }

  async prepare(input:MemoryPreparation,recipient?:string,editor=false):Promise<PreparedMemory>{
    const {query:q,mode,guard,frozen,signal}=input
    const chat=q.conversationId
    const policy=this.store.policy(chat)
    const remotePins=q.options?.external??[]
    const active=this.settings.activeInfo(chat,editor)
    const plan:RecallPlan={policy,included:[],omitted:[]}
    const localOnly=active.provider!=='gbrain'
    if(q.options?.disabled)return {plan}
    if(localOnly)check(!remotePins.length && !frozen,'memoryScope')
    if(active.provider==='disabled'){
      check(!q.options?.include?.length,'restricted')
      return {plan}
    }
    const native=new NativeMemory(this.store.library,chat,localOnly && active.automatic,q.projectOnly)
    const local=await native.retrieve(q)
    guard()
    const needsReview=reviewNeeded(this.db,chat,recipient)
    const eligible=active.automatic && !q.options?.skipExternal && !!input.prompt.trim()
    const automatic=eligible && q.room>0
    if(q.options?.skipExternal)check(!remotePins.length&&!frozen,'memoryScope')
    if(localOnly || !automatic && !remotePins.length && !frozen){
      return {plan:packEvidence(plan,local.candidates,local.seen,local.exclude,q.room,needsReview)}
    }
    check(mode!=='replay','consent')
    const scope=this.scope(chat,q.projectOnly,editor)
    const question=scrub((scope.settings.query==='recent'?q.query:input.prompt.slice(0,1600)).slice(0,2000).toWellFormed())
    const key=fingerprint([chat,policy,scope.ids,scope.version,q.projectOnly,question,eligible])
    const current=()=>{
      guard()
      check(policy===this.store.policy(chat) && fingerprint(this.scope(chat,q.projectOnly,editor).ids)===fingerprint(scope.ids),'changed')
    }
    check(mode!=='dispatch'||frozen,'changed')
    check(!frozen || frozen.key===key,'changed')
    // A review holds only the bounded authorized candidates. Repacking pins,
    // editing summaries and starting a reviewed turn never rank new results.
    const review:MemoryReview=frozen??{key,grants:{},candidates:[],degraded:false,destinations:[]}
    if(!frozen && automatic) {
      for(const id of scope.ids){
        await this.settings.use(id,current,async(brain,stop)=>{
          const {candidates,degraded}=await brain.retrieve({...q,query:question},stop)
          review.degraded ||= !!degraded
          review.grants[id]=brain.session.grant
          const c=brain.session.connection
          review.destinations.push(c.name+' · '+c.sourceId)
          for(const row of candidates){
            const origin=this.visible(row.source,scope.projectId)
            if(!origin)continue
            if(origin!==true)row.covered=[origin.localId,...origin.dependencies]
            this.rememberHandle(chat,policy,row,brain.session.grant)
            review.candidates.push(row)
          }
        },signal)
      }
    }
    const required:Candidate<ExternalSource>[]=[]
    const ids=new Set<string>()
    for(const pin of remotePins){
      check(!ids.has(pin.id),'duplicate')
      ids.add(pin.id)
      let row=review.candidates.find(c=>c.source.id===pin.id && c.source.revision===pin.revision)
      if(!row){
        check(mode==='preview' && !frozen,'changed')
        const {item,grant}=this.handle(chat,pin,policy)
        const id=item.source.connection
        check(scope.ids.includes(id) && (!review.grants[id]||review.grants[id]===grant),'memoryScope')
        if(!review.grants[id]){
          review.grants[id]=grant
          const c=this.settings.connection(id)
          review.destinations.push(c.name+' · '+c.sourceId)
        }
        const origin=this.origin(item.source,scope.projectId)
        row={...item,priority:3,score:0,at:0,covered:origin?[origin.localId,...origin.dependencies]:[]}
        await this.validate([row],review.grants,current,signal)
        review.candidates.push(row)
      }
      required.push({...row,priority:0,reason:'Explicit external memory'})
    }
    const optional=automatic?review.candidates.filter(row=>!ids.has(row.source.id)):[]
    for(const row of [...required,...optional])this.origin(row.source,scope.projectId)
    current()
    plan.provider='GBrain'
    plan.degraded=review.degraded
    plan.destinations=review.destinations
    packEvidence(plan,[...local.candidates,...required,...optional],local.seen,local.exclude,q.room,
      e=>needsReview(e)||e.source.kind==='external' && scope.settings.review==='always',
      new Set(input.representedText.map(normalizeEvidence)))
    if(mode==='dispatch'){
      const external=plan.included.filter((e):e is Evidence<ExternalSource>=>e.source.kind==='external')
      await this.validate(external,review.grants,current,signal)
      current()
      for(const e of external)this.origin(e.source,scope.projectId)
    }
    return {plan,review}
  }

  async browse(input:MemoryBrowse):Promise<Knowledge> {
    const chat=input.conversationId
    const policy=this.store.policy(chat)
    const scope=this.scope(chat)
    const handle=input.pin?this.pinned(chat,input.pin):undefined
    const id=handle?.item.source.connection??(input.personal?scope.rule.personal:scope.rule.connection)
    check(id && scope.ids.includes(id),'memoryScope')
    const guard=()=>check(this.store.policy(chat)===policy && this.scope(chat).ids.includes(id),'changed')
    return this.settings.use(id,guard,async(brain,signal)=>{
      let data:Knowledge
      if(handle){
        check(handle.grant===brain.session.grant,'memoryScope')
        await brain.validate([handle.item],signal)
        const {source}=handle.item
        if(input.op==='related')data=await brain.related(source,signal)
        else{
          check(input.op==='inspect','invalid')
          data={items:[source.object==='page'?await brain.pageItem(source.remoteId,signal):handle.item]}
        }
      }else data=await brain.list(input,signal)
      const caps=brain.capabilities()
      const returned=data.items.length
      data.items=data.items.filter(item=>{
        const origin=this.visible(item.source,scope.projectId)
        if(!origin)return false
        const own=(id===scope.rule.connection||id===scope.rule.personal) && (origin===true||!!origin.owned)
        item.canCorrect=own && caps.corrections==='enabled'
        item.canForget=own && caps.withdrawals==='enabled'
        item.canExtract=own && (caps.extraction==='enabled'||caps.extraction==='supported')
        item.writable=item.source.object==='page'?item.canExtract:item.canCorrect||item.canForget
        this.rememberHandle(chat,policy,item,brain.session.grant)
        return true
      })
      if(input.op==='synthesize')check(data.items.length===returned,'memoryConflict')
      const visible=new Set(data.items.map(i=>i.source.remoteId))
      if(handle)visible.add(handle.item.source.entity??handle.item.source.remoteId)
      if(data.links)data.links=data.links.filter(l=>visible.has(l.from)&&visible.has(l.to))
      return data
    })
  }
}
