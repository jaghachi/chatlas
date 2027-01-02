import type { SQLiteStore } from '../storage'
import type { SentInput } from '../../core/graph'
import type { Candidate } from '../../core/memoryEvidence'
import { packEvidence,normalizeEvidence } from '../../core/memoryEvidence'
import type { Evidence,ExternalPin,ExternalSource,RecallPlan,RecallQuery } from '../../core/library'
import type { Knowledge, KnowledgeItem, MemoryBrowse,MemoryPreparation,MemoryReview,PreparedMemory } from '../../core/memory'
import { check, publicIssue } from '../../core/errors'
import { fingerprint } from '../storage/library'
import { ownership } from '../storage/policy'
import { nativeCandidates,recall,reviewNeeded } from '../storage/recall'
import { NativeMemory } from './native'
import type { MemorySettingsStore } from './settings'
import { bindings } from '../storage/memoryScope'
import { activeChat, projectionOrigin } from '../storage/memorySync'
import { cleanEvidence,type Meta } from '../storage/memorySync'
import { canSendRecent, onMainPath, previousEvidence } from '../storage/memoryLineage'
import { bounded,retrieveSources } from './retrieval'

interface Handle {
  item:KnowledgeItem; policy:string;chat:string;expires:number;grant:string
}

export class MemoryAccess {
  private readonly handles=new Map<string,Handle>()
  constructor(protected store:SQLiteStore,readonly settings:MemorySettingsStore){}
  protected get db(){return this.store.library.db}
  protected scope(chat:string,projectOnly=false,editor=false,writing=false){
    const scope=ownership(this.db,chat)
    const config=bindings(this.db,scope.projectId,projectOnly,editor)
    const {rule}=config
    check(activeChat(this.db,chat,scope.projectId) && config.provider==='gbrain' &&
      (!editor||rule.hubEditors),'memoryScope')
    const ids=config.ids
    check(writing?rule.connection:ids.length,'memoryLocked')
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
    const origin=projectionOrigin(this.db,source,project)
    if(origin && origin.kind==='message'){
      const meta:Meta=JSON.parse(origin.metadata)
      const row=this.db.prepare('SELECT parentId,role FROM messages WHERE id=?').get(origin.localId)
      const assistant=row?.role==='assistant'
      source.role=assistant?'assistant':'user'
      source.exchange=assistant?String(row?.parentId??origin.localId):origin.localId
      // A retained handle can outlive a new main selection or a withdrawal.
      // Rebuild links from active pages in this same source and conversation.
      delete source.counterpart
      delete source.replies
      delete source.branch
      const opposite=this.db.prepare(`SELECT p.remoteId,p.localId,p.revision FROM memory_projections p JOIN messages m ON p.localId=m.id
        WHERE p.connection=? AND p.kind='message' AND p.state='active' AND p.chat=? AND p.project=?
        AND ((? AND m.id=? AND m.role='user') OR (NOT ? AND m.parentId=? AND m.role='assistant')) ORDER BY m.ordinal`)
        .all(origin.connection,origin.chat,origin.project,+assistant,source.exchange,+assistant,origin.localId)
        .filter(p=>{
          try{
            return !!projectionOrigin(this.db,{...source,remoteId:String(p.remoteId),pageRevision:String(p.revision)})
          }catch(e){if(publicIssue(e)==='memoryConflict')return false;throw e}
        })
      if(assistant){
        if(opposite.length)source.counterpart=String(opposite[0]!.remoteId)
        const main=this.db.prepare('SELECT mainId FROM conversations WHERE id=? AND classified=1').get(origin.chat)?.mainId
        if(main)source.branch=onMainPath(this.db,origin.chat,origin.localId)?'main':'alternative'
        else if(meta.branchTips&&this.db.prepare(`SELECT 1 FROM messages WHERE conversationId=? AND role='assistant'
          AND parentId IS ? AND id!=? AND status='completed'`).get(origin.chat,row?.parentId??null,origin.localId))source.branch='unranked'
      }else if(opposite.length){
        source.replies=opposite.map(p=>({remoteId:String(p.remoteId),main:onMainPath(this.db,origin.chat,String(p.localId))}))
          .sort((a,b)=>+b.main-+a.main)
        source.counterpart=source.replies[0]!.remoteId
      }
      if(meta.message?.model)source.model=meta.message.model
      if(meta.message?.provider)source.inference=meta.message.provider
    }
    if(origin && origin.project!==project){
      // A shared fact's provenance contains private local chat and
      // citation IDs. Its provider identity still supports revalidation.
      delete source.origin
      delete source.provenance
    }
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
    await bounded([...new Set(items.map(i=>i.source.connection))],async id=>{
      await this.settings.use(id,guard,async(brain,stop)=>{
        check(!grants||grants[id]===brain.session.grant,'memoryScope')
        await brain.validate(items.filter(i=>i.source.connection===id),stop)
      },signal)
    },signal)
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
    // Re-resolve historical citations through the same Native checks as a
    // pinned excerpt. This also covers changed main paths and legacy Personal
    // entries whose originating project has since been isolated.
    const local=(record.recall?.included??[]).filter(e=>{
      const s=e.source
      if(s.kind==='external')return false
      if(record.agent?.memory==='off')return true
      try{
        const {candidates}=nativeCandidates(this.db,{conversationId:chat,query:'',room:0,represented:[],
          projectOnly:record.agent?.memory==='project',editor,options:{include:[s]}},undefined,false)
        return !candidates.some(c=>c.text===e.text)
      }catch(error){
        if(publicIssue(error)==='restricted')return true
        throw error
      }
    })
    const history=record.messages.map(m=>{
      if(m.evidence||m.memoryOmitted)return true
      const ids=m.summaryOf??(m.source?[m.source.id]:m.id?[m.id]:[])
      return !ids.length||this.store.contextAccess(chat,ids,record.agent?.memory==='project',record.agent?.memory==='off',false,editor)
    })
    const blocked=history.filter(visible=>!visible).length
    if(!items.length && !local.length && !blocked)return record
    const hidden=new Set(local.map(e=>e.source.id))
    if(verify&&items.length){
      await this.verifySources(chat,items,guard,record.agent?.memory==='project',editor)
      if(!local.length&&!blocked)return record
    }
    // The immutable archive retains exact inputs. Opening a reply alone
    // neither discloses cached external text nor contacts its provider.
    const visible=(e:Evidence)=>e.source.kind==='external'?verify:!hidden.has(e.source.id)
    const keep=record.messages.map((m,i)=>history[i]&&(!m.evidence||visible(m.evidence)))
    const {external:_pins,reuse:_stamp,...options}=record.request.recall??{}
    return {...record,hiddenMemory:blocked+local.length+(verify?0:items.length),canVerifyMemory:!verify&&!!items.length,
      request:{...record.request,recall:options},
      messages:record.messages.filter((_,i)=>keep[i]),reasons:record.reasons.filter((_,i)=>keep[i]),
      recall:record.recall&&{...record.recall,included:record.recall.included.filter(visible),destinations:[],unavailable:[]}}
  }
  estimate(q:RecallQuery,editor:boolean):RecallPlan{
    const policy=this.store.policy(q.conversationId)
    const active=this.settings.activeInfo(q.conversationId,editor)
    if(active.provider==='disabled' || q.options?.disabled)return {policy,included:[],omitted:[]}
    const result:RecallPlan=recall(this.db,{...q,editor},policy,undefined,undefined,active.provider==='native' && active.automatic)
    if(active.provider==='gbrain'&&!q.options?.skipExternal&&!(q.projectOnly&&active.global))
      result.pending=active.automatic||!!q.options?.external?.length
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
    if(active.provider==='disabled'||q.projectOnly&&active.global){
      check(!q.options?.include?.length&&!remotePins.length,'restricted')
      return {plan}
    }
    const native=new NativeMemory(this.store.library,chat,localOnly && active.automatic,q.projectOnly)
    const local=await native.retrieve({...q,editor})
    guard()
    const needsReview=reviewNeeded(this.db,chat,recipient)
    const eligible=active.automatic && !q.options?.skipExternal && !!input.prompt.trim()
    const automatic=eligible && q.room>0
    if(q.options?.skipExternal)check(!remotePins.length&&!frozen,'memoryScope')
    // A prior answer can carry evidence that today's ranking did not return.
    // Resolve only its existing references, without reranking the prompt.
    if(!localOnly&&active.automatic&&!q.options?.skipExternal&&input.historyIds?.length&&
        (mode==='dispatch'||input.summarizing)){
      const prior=previousEvidence(this.db,input.historyIds)
      if(prior.length)await this.verifySources(chat,prior,guard,q.projectOnly,editor,undefined,signal)
    }
    if(localOnly || !automatic && !remotePins.length && !frozen){
      return {plan:packEvidence(plan,local.candidates,local.seen,local.exclude,q.room,needsReview)}
    }
    check(mode!=='replay','consent')
    const scope=this.scope(chat,q.projectOnly,editor)
    const recent=scope.settings.query==='recent' && canSendRecent(this.db,chat,q.represented)
    const question=cleanEvidence((recent?q.query:input.prompt).slice(0,2000).toWellFormed())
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
      const data=await retrieveSources(this.settings,scope.ids,scope.rule.connection,{...q,query:question},current,signal)
      review.grants=data.grants
      review.degraded=data.degraded
      review.destinations=data.destinations
      if(data.unavailable.length)review.unavailable=data.unavailable
      for(const row of data.rows){
        const origin=this.visible(row.source,scope.projectId)
        if(!origin)continue
        if(origin!==true)row.covered=[origin.localId,...origin.dependencies]
        this.attribute(row)
        if(row.source.branch==='alternative')row.priority++
        this.rememberHandle(chat,policy,row,data.grants[row.source.connection]!)
        review.candidates.push(row)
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
    if(review.unavailable?.length){plan.unavailable=review.unavailable;plan.review=true}
    // Inline is the desktop owner's opt-in for GBrain excerpts. Keep Native
    // disclosures, partial results and remote editors on their own checks.
    const reviewMode=scope.settings.review
    packEvidence(plan,[...local.candidates,...required,...optional],local.seen,local.exclude,q.room,e=>{
      if(e.source.kind!=='external'||reviewMode==='changes')return needsReview(e)
      return editor||reviewMode!=='inline'
    },new Set(input.representedText.map(normalizeEvidence)))
    if(mode==='dispatch'){
      const external=plan.included.filter((e):e is Evidence<ExternalSource>=>e.source.kind==='external')
      await this.validate(external,review.grants,current,signal)
      current()
      for(const e of external)this.origin(e.source,scope.projectId)
    }
    return {plan,review}
  }

  private attribute(item:KnowledgeItem){
    const s=item.source
    if(!s.role)return
    const label=s.role==='assistant'?'Assistant response · unverified':s.role==='user'?'User message':'Reviewed summary'
    const branch=s.branch==='main'?' · Main branch':s.branch==='alternative'?' · Alternative branch':
      s.branch==='unranked'?' · Alternative branch (no main selected)':''
    item.label='GBrain · '+s.sourceId+' · '+label+branch+(s.model?' · '+s.model:'')
  }
  async browse(input:MemoryBrowse):Promise<Knowledge> {
    const chat=input.conversationId
    const policy=this.store.policy(chat)
    const scope=this.scope(chat)
    const handle=input.pin?this.pinned(chat,input.pin):undefined
    if(input.all){
      check(!handle&&!input.source&&!input.personal && (input.op==='list'||input.op==='search'&&!!input.query),'memoryScope')
      const guard=()=>check(this.store.policy(chat)===policy &&
        fingerprint(this.scope(chat).ids)===fingerprint(scope.ids),'changed')
      const result=await retrieveSources(this.settings,scope.ids,scope.rule.connection,input,guard)
      const items=result.rows.filter(row=>this.visible(row.source,scope.projectId)).slice(0,100)
      for(const item of items){
        this.attribute(item)
        this.rememberHandle(chat,policy,item,result.grants[item.source.connection]!)
      }
      return {items,degraded:result.degraded,notice:result.unavailable.length?'Unavailable · '+result.unavailable.join(', '):undefined}
    }
    const id=handle?.item.source.connection??input.source??(input.personal?scope.rule.personal:scope.rule.connection)
    check(id && scope.ids.includes(id),'memoryScope')
    const guard=()=>check(this.store.policy(chat)===policy && this.scope(chat).ids.includes(id),'changed')
    return this.settings.use(id,guard,async(brain,signal)=>{
      let data:Knowledge
      if(handle){
        check(handle.grant===brain.session.grant,'memoryScope')
        await brain.validate([handle.item],signal)
        const {source}=handle.item
        if(input.op==='exchange'){
          check(source.object==='page' && source.counterpart && source.exchange,'memoryScope')
          if(input.reply)check(source.replies?.some(r=>r.remoteId===input.reply),'memoryScope')
          const opposite=await brain.pageItem(input.reply??source.counterpart,signal)
          const found=this.origin(opposite.source,scope.projectId)
          check(found && opposite.source.exchange===source.exchange && opposite.source.role!==source.role,'memoryScope')
          data={items:[opposite]}
        }else if(input.op==='related')data=await brain.related(source,signal)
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
        this.attribute(item)
        const own=id===scope.rule.connection && (origin===true||!!origin.owned)
        item.canCorrect=own && caps.corrections==='enabled'
        item.canForget=own && caps.withdrawals==='enabled'
        item.canExtract=own && item.source.role!=='assistant' && (caps.extraction==='enabled'||caps.extraction==='supported')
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
