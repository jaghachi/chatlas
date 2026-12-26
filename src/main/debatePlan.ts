import { randomUUID } from 'node:crypto'
import { groupCheck,type GroupCheck } from '../core/agents'
import { inputBudget } from '../core/capabilities'
import { isLocal,type Route } from '../core/contracts'
import { ancestry,indexMessages,measureContext } from '../core/conversations'
import { debateInput,letter,type CommonText,type Debate,type DebateInput,type DebatePreview,type Member,type Setup } from '../core/debate'
import { check,Fault } from '../core/errors'
import { refOf,type SourceRef } from '../core/graph'
import { debateTemplate,privateInput } from '../core/rounds'
import type { Participants } from './participants'
import { Debates } from './storage/debates'
import { ownership,restricted } from './storage/policy'
import { digest } from './tools/target'

function groupRequest(input:DebateInput):GroupCheck {
  const { conversationId,ref,profileId,model,settings,defaults }=input
  return groupCheck.parse({ conversationId,ref,profileId,model,settings,defaults })
}

// Cloud catalog session IDs change on refresh. Rebind only to the same
// credential scope, destination, protocol, model and generation capabilities.
// A local model digest identifies the actual installed model and must match.
export function routeFields(route:Route) {
  const { digest:instance,catalogAt:_at,capabilities,...fixed }=route
  const { verifiedAt:_date,reasoningAt:_reason,reasoningSource:_source,...caps }=capabilities ?? {}
  return { ...fixed,capabilities:caps,...(isLocal(route.profile) && { instance }) }
}
function sameMembers(members:Member[]) {
  return members.map(({ participantId:_id,route,...fields })=>({ ...fields,route:routeFields(route) }))
}
type Prepared={ setup:Setup;seal:string;expires:number }
export class DebatePlans {
  readonly db:Debates
  readonly store
  private readonly pending=new Map<string,Prepared>()
  constructor(readonly participants:Participants) {
    this.store=participants.store
    this.db=new Debates(this.store)
  }
  clear() { this.pending.clear() }
  decline(id:string) { this.pending.delete(id) }

  private material(input:DebateInput,members:Member[],frozen?:Setup) {
    const { conversationId:chat,origin,question,branch }=input
    const db=this.store.library.db
    const o=ownership(db,chat)
    check(o.state!=='trash' && (origin || (!branch && input.sources.length)),'restricted')
    if (input.predecessor) this.db.seal({ conversationId:chat,id:input.predecessor })
    const context:CommonText[]=[],excluded:string[]=[]
    const data=this.store.graph.head(chat).data
    const seen=new Set<string>()
    let size=question.length
    function add(item:CommonText) {
      size+=item.text.length
      check(size<=2000000 && !seen.has(item.source.id),seen.has(item.source.id)?'duplicate':'budget')
      seen.add(item.source.id)
      context.push(item)
    }
    let originLabel='New discussion root'
    if (origin) {
      const { messages }=this.store.read(chat)
      const path=ancestry(indexMessages(messages,chat),origin)
      const last=path.at(-1)!
      check(last.status==='completed' && !last.restricted,'history')
      originLabel='#'+last.ordinal+' · '+last.role
      if (branch) for (const m of path) {
        check(!m.restricted && m.status==='completed','restricted')
        // At a user origin the editable question replaces the final prompt.
        if (m.id===origin && m.role==='user') { seen.add(m.id);continue }
        add({ label:'#'+m.ordinal+' · '+m.role,text:m.text,source:refOf(m) })
      }
    }
    for (const [index,source] of input.sources.entries()) {
      if ('text' in source) {
        // Matching the launch consent seals this exact quote in the run.
        // No message, material or durable lookup for the unsent editor exists.
        add({ source:{id:source.id,prompt:true},label:'Unsent prompt '+(index+1),text:source.text })
        continue
      }
      if (!source.revision && source.id===origin && !branch) {
        const role=db.prepare('SELECT role FROM messages WHERE conversationId=? AND id=?').get(chat,origin)?.role
        if (role==='user' && this.store.graph.source(chat,source,data).text===question) continue
      }
      const value=this.store.graph.source(chat,source,data)
      add({ source,...value })
    }
    if(input.memory.length)check((this.store.activeMemory(chat)?.provider??'native')==='native','restricted')
    check(this.store.contextAccess(chat,context.map(c=>c.source.id),members.some(m=>m.memory!=='personal'),
      members.some(m=>m.memory==='off')),'restricted')
    for (const [index,source] of input.memory.entries()) {
      const record=db.prepare("SELECT * FROM memory WHERE id=? AND revision=? AND conversationId=? AND status='accepted'")
        .get(source.id,source.revision,source.conversationId)
      check(record && !restricted(db,source.id) && !db.prepare('SELECT 1 FROM forgotten WHERE id=?').get(source.id),'restricted')
      const personal=record.scope==='personal'
      if (members.some(m=>m.memory==='off' || personal && m.memory!=='personal')) {
        excluded.push('Memory '+(index+1)+' · outside the common permission scope')
        continue
      }
      const result=this.store.estimateRecall({ conversationId:chat,options:{ include:[source] },query:'',
        projectOnly:members.some(m=>m.memory!=='personal'),represented:[],room:2000000 })
      const value=result.included.find(row=>row.required && row.source.id===source.id)
      check(value,'restricted')
      add({ source:{ id:source.id,revision:source.revision },memory:source,label:'Approved memory · '+value.label,text:value.text })
    }
    const memoryGrants:Record<string,string>={}
    for(const [i,pin] of (input.external??[]).entries()){
      const label='External memory '+(i+1)+' · outside the common permission scope'
      if(members.some(m=>m.memory==='off')){excluded.push(label);continue}
      const service=this.store.memory
      check(service,'memoryScope')
      const projectOnly=members.some(m=>m.memory!=='personal')
      if(frozen){
        const entry=frozen.context.find(c=>c.external?.id===pin.id && c.external.revision===pin.revision)
        if(!entry?.external){excluded.push(label);continue}
        service.checkSources(chat,[{source:entry.external,text:entry.text}],projectOnly)
        const grant=frozen.memoryGrants?.[entry.external.connection]
        check(grant,'debatePermission')
        memoryGrants[entry.external.connection]=grant
        add(entry)
      }else{
        const selection=service.selection(chat,pin,projectOnly)
        if(!selection){excluded.push(label);continue}
        const {item,grant}=selection
        check(!memoryGrants[item.source.connection]||memoryGrants[item.source.connection]===grant,'changed')
        memoryGrants[item.source.connection]=grant
        add({source:{id:pin.id,revision:0},external:item.source,label:'Approved memory · '+item.label,text:item.text})
      }
    }
    return { context,excluded,originLabel,...(Object.keys(memoryGrants).length && {memoryGrants}) }
  }
  private auth(setup:Setup) {
    const { conversationId:chat,ref }=setup.input
    const config=this.participants.group(ref)
    const grants=setup.members.map((m,index)=>{
      const slot=config.slots[index]
      check(slot?.id===m.slotId,'debatePermission')
      this.store.definitions.resolve(groupRequest(setup.input),slot.agent,slot,setup.input.defaults,slot.alias)
      const plan=m.tools.length?this.participants.gateway.model(chat,m.route,m.tools,true):undefined
      check(m.tools.every(name=>plan?.tools.some(t=>t.name===name)),'debatePermission')
      return [this.store.credentialRef(m.profileId),plan?.stamps]
    })
    return digest([setup.input,setup.projectId,setup.template,setup.policy,sameMembers(setup.members),setup.context,
      setup.excluded,grants,...(setup.memoryGrants?[setup.memoryGrants]:[])])
  }
  guard(setup:Setup,seal:string) {
    try {
      check(this.store.policy(setup.input.conversationId)===setup.policy,'debatePermission')
      const current=this.material(setup.input,setup.members,setup)
      check(this.auth({ ...setup,...current })===seal,'debatePermission')
    } catch { throw new Fault('debatePermission') }
  }
  protected async verifyMemory(setup:Setup,seal:string,signal?:AbortSignal){
    const items=setup.context.flatMap(c=>c.external?[{source:c.external,text:c.text}]:[])
    if(!items.length)return
    const service=this.store.memory
    check(service && setup.memoryGrants,'debatePermission')
    await service.verifySources(setup.input.conversationId,items,()=>this.guard(setup,seal),
      setup.members.some(m=>m.memory!=='personal'),false,setup.memoryGrants,signal)
  }
  async verifyRoute(m:Member,setup:Setup) {
    const tuning=setup.input.settings?.find(s=>s.profileId===m.profileId && s.model===m.model)?.tuning
    const route=await this.participants.connections.resolve(m.profileId,m.model,tuning)
    check(digest(routeFields(route))===digest(routeFields(m.route)),'changed')
    return route
  }
  async preview(input:DebateInput):Promise<DebatePreview> {
    check(debateInput.safeParse(input).success,'debateState')
    const { conversationId:chat }=input
    const policy=this.store.policy(chat)
    const config=this.participants.group(input.ref)
    const members=(await this.participants.ready(groupRequest(input))).map((p,i)=>({ ...p,letter:letter(i) }))
    const projectId=ownership(this.store.library.db,chat).projectId
    const common=this.material(input,members)
    const setup:Setup={ input:structuredClone(input),projectId,group:config.name,policy,template:debateTemplate,members,
      ...common,reviewedAt:Date.now() }
    const seal=this.auth(setup)
    this.guard(setup,seal)
    if(setup.memoryGrants)await this.verifyMemory(setup,seal)
    const limits=members.map(m=>({
      participantId:m.participantId,available:inputBudget(m.route),
      required:measureContext(privateInput({ setup,attempts:[],deliveries:[],items:[] },m,1),m.route)
    }))
    const expires=Date.now()+600000,stamp=randomUUID()
    for (const [key,entry] of this.pending) if (entry.expires<Date.now()) this.pending.delete(key)
    if (this.pending.size>=12) this.pending.delete(this.pending.keys().next().value!)
    this.pending.set(stamp,{ setup,seal,expires })
    const {memoryGrants:_private,...review}=structuredClone(setup)
    return { ...review,stamp,limits,expires }
  }
  async consume(stamp:string,confirmed:boolean) {
    const entry=this.pending.get(stamp)
    check(entry && confirmed && Date.now()<entry.expires,'consent')
    this.pending.delete(stamp)
    const { setup,seal }=entry
    this.guard(setup,seal)
    for (const m of setup.members) {
      const route=await this.verifyRoute(m,setup)
      const input=privateInput({ setup,attempts:[],deliveries:[],items:[] },m,1)
      check(measureContext(input,route)<=inputBudget(route),'debateBudget')
    }
    if(setup.memoryGrants)await this.verifyMemory(setup,seal)
    this.guard(setup,seal)
    check(entry.expires>Date.now(),'consent')
    return entry
  }
  references(setup:Setup) {
    const refs:SourceRef[]=setup.context.flatMap(c=>!c.memory && !c.external && 'revision' in c.source?[{ ...c.source,fixed:true as const }]:[])
    const { origin }=setup.input
    if (origin && !refs.some(r=>r.id===origin)) refs.push({ id:origin,revision:0 })
    return refs
  }
  canRead(run:Debate) {
    const { setup,cardId }=run
    const chat=run.conversationId
    check(setup.projectId===ownership(this.store.library.db,chat).projectId && !restricted(this.store.library.db,cardId),'restricted')
    for (const item of setup.context) {
      if(item.external){
        check(this.store.memory,'restricted')
        this.store.memory.checkSources(chat,[{source:item.external,text:item.text}],setup.members.some(m=>m.memory!=='personal'))
      }else if (item.memory) {
        const db=this.store.library.db
        check(db.prepare("SELECT 1 FROM memory WHERE id=? AND revision=? AND status='accepted'")
          .get(item.memory.id,item.memory.revision) && !restricted(db,item.memory.id),'restricted')
        check(this.store.estimateRecall({conversationId:chat,options:{include:[item.memory]},query:'',represented:[],
          projectOnly:setup.members.some(m=>m.memory!=='personal'),room:2000000})
          .included.some(e=>e.required&&e.source.id===item.memory!.id),'restricted')
      } else if ('revision' in item.source) this.store.graph.source(chat,{ ...item.source,fixed:true })
    }
  }
}
