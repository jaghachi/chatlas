import { randomUUID } from 'node:crypto'
import { inputBudget } from '../core/capabilities'
import { isLocal,type Input,type Issue,type Route } from '../core/contracts'
import { measureContext } from '../core/conversations'
import { debateAction,extractDebate,launchDebate,runControl,runRef,saveExcerpt,type Debate,type DebateAction,
  type DebateExcerpt,type ExtractDebate,type LaunchDebate,type Member,type RunControl,type RunRef,type SaveExcerpt } from '../core/debate'
import { check,publicIssue } from '../core/errors'
import { Quotas } from '../core/quota'
import { privateInput,rollup } from '../core/rounds'
import { DebatePlans,routeFields } from './debatePlan'
import type { Participants } from './participants'
import type { Finish } from './storage/debates'
import { recordSources } from './storage/policy'
import { digest } from './tools/target'

interface Request { member:Member;input:Input[];estimate:number;retry?:string }
const refOf=(r:RunRef)=>({ id:r.id,conversationId:r.conversationId })
const key=(route:Route)=>isLocal(route.profile) ? 'local' : route.capabilities?.quotaScope ?? route.profile.id

export class DebateCoordinator extends DebatePlans {
  private readonly working=new Map<string,Promise<void>>()
  private readonly active=new Map<string,{ run:string;controller:AbortController }>()
  private readonly unsaved=new Map<string,Map<string,Finish>>()
  private readonly queue=new Quotas()
  private closed=false

  constructor(participants:Participants,private readonly notify:(chat:string)=>void=()=>{},private readonly width=1) {
    super(participants)
  }
  private running(id:string) {
    return !this.closed && !this.unsaved.has(id) && this.db.state(id)==='running'
  }
  private stop(id:string) {
    for (const live of this.active.values()) if (live.run===id) live.controller.abort()
  }
  close() {
    if (this.closed) return
    this.closed=true
    this.clear()
    for (const { controller } of this.active.values()) controller.abort()
    this.db.interrupt()
  }
  view(ref:RunRef) {
    check(runRef.safeParse(ref).success)
    const run=this.db.read(ref)
    this.canRead(run)
    const writes=this.unsaved.get(ref.id)
    if (writes) {
      run.saving=true
      run.problem={ issue:'recovery' }
      for (const row of run.attempts) {
        const value=writes.get(row.id)
        if (value) row.text=value.text
      }
    }
    return run
  }
  async launch(input:LaunchDebate,authorize?:(id:string)=>void) {
    check(!this.closed && launchDebate.safeParse(input).success,'consent')
    const { setup,seal }=await this.consume(input.stamp,input.confirmed)
    check(!this.closed,'debateState')
    this.guard(setup,seal)
    const id=randomUUID()
    const { conversationId:chat }=setup.input
    const graph=this.store.graph.insert(chat,input.expected,{ kind:'debate',title:('Debate · '+setup.group).slice(0,160).toWellFormed(),
      body:setup.members.length+' participants · 5 rounds\nOpen to inspect progress, proposals and positions.',
      debate:id,sources:this.references(setup) },input.box,undefined,card=>{
        this.db.register(id,card,setup,seal)
        authorize?.(id)
      })
    this.kick({ id,conversationId:chat })
    return { graph,id }
  }
  async settled(id:string) { await this.working.get(id) }
  private block(ref:RunRef,issue:Issue,member?:Member) {
    if (this.closed) return
    this.db.block(ref.id,issue,member?.participantId)
    if (this.db.state(ref.id)==='revoked') this.stop(ref.id)
  }
  control(command:RunControl) {
    check(!this.closed && runControl.safeParse(command).success,'debateState')
    const ref=refOf(command)
    const { id }=ref
    const run=this.view(ref)
    if (command.op==='cancel') {
      this.db.change(ref,'cancelled')
      this.unsaved.delete(id)
      this.stop(id)
    } else if (command.op==='pause') {
      check(run.state==='running','debateState')
      this.db.change(ref,'paused')
    } else {
      check(!this.working.has(id),'busy')
      try { this.guard(run.setup,this.db.seal(ref)) }
      catch (e) { this.block(ref,publicIssue(e));throw e }
      if (command.op==='save') {
        const pending=this.unsaved.get(id)
        check(pending,'debateState')
        for (const [key,value] of pending) {
          this.db.finish(ref,value)
          pending.delete(key)
        }
        this.unsaved.delete(id)
        if (this.running(id)) this.kick(ref)
      } else {
        check(!this.unsaved.has(id),'recovery')
        if (command.op==='correct') this.db.correct(ref,command.attemptId)
        else {
          const retry=command.op==='retry'?command.attemptId:undefined
          this.db.change(ref,'running',retry)
          this.kick(ref,retry)
        }
      }
    }
    this.notify(ref.conversationId)
  }
  private kick(ref:RunRef,retry?:string) {
    check(!this.closed && !this.working.has(ref.id),'busy')
    const job=this.run(ref,retry).catch(e=>{
      if (!this.closed) this.block(ref,publicIssue(e))
    }).finally(()=>{
      this.working.delete(ref.id)
      if (!this.closed) this.notify(ref.conversationId)
    })
    this.working.set(ref.id,job)
  }
  private async run(ref:RunRef,retry?:string) {
    while (this.running(ref.id)) {
      const run=this.db.read(ref)
      const seal=this.db.seal(ref)
      this.guard(run.setup,seal)
      const pending:Request[]=[]
      const { round }=run
      // Every required input has to fit before the first peer can start.
      for (const member of run.setup.members) {
        const participantId=member.participantId
        const prior=run.attempts.findLast(a=>a.round===round && a.participantId===participantId)
        const input=privateInput(run,member,round)
        let route:Route
        try { route=await this.verifyRoute(member,run.setup) }
        catch (e) { this.block(ref,publicIssue(e),member);return }
        if (!this.running(ref.id)) return
        const estimate=measureContext(input,route),available=inputBudget(route)
        if (estimate>available) {
          this.db.block(ref.id,'debateBudget',participantId,{ participantId,required:estimate,available })
          return
        }
        if (prior?.accepted || prior && prior.id!==retry) continue
        pending.push({ member,input,estimate,retry:prior?.id })
      }
      this.guard(run.setup,seal)
      if (retry) pending.sort((a,b)=>Number(!!b.retry)-Number(!!a.retry))
      for (let i=0;i<pending.length && this.running(ref.id);i+=this.width) {
        const jobs=pending.slice(i,i+this.width).map(async request=>{
          try { await this.dispatch(run,seal,request) }
          catch (e) { this.block(ref,publicIssue(e),request.member) }
        })
        await Promise.all(jobs)
      }
      retry=undefined
      if (!this.running(ref.id)) return
      const finished=this.db.read(ref)
      if (finished.attempts.filter(a=>a.round===round && a.accepted).length!==run.setup.members.length) {
        this.block(ref,'debateState')
        return
      }
      for (const m of run.setup.members) {
        await this.verifyRoute(m,run.setup)
        if (!this.running(ref.id)) return
      }
      this.guard(run.setup,seal)
      this.db.advance(ref,round)
      this.notify(ref.conversationId)
    }
  }

private async dispatch(run:Debate,seal:string,request:Request) {
    const { member,input,estimate,retry }=request
    const { id,round,conversationId:chat }=run
    const controller=new AbortController()
    const token=randomUUID()
    this.active.set(token,{ run:id,controller })
    let release:(()=>void)|undefined
    try {
      release=await this.queue.acquire(key(member.route),controller.signal)
      if (!this.running(id)) return
      const route=await this.verifyRoute(member,run.setup)
      if(run.setup.memoryGrants)await this.verifyMemory(run.setup,seal,controller.signal)
      if (!this.running(id)) return
      this.guard(run.setup,seal)
      check(estimate===measureContext(input,route) && estimate<=inputBudget(route),'debateBudget')
      const proof=digest([seal,id,round,member.participantId,routeFields(route),input])
      const attempt=this.db.claim(run,round,member,proof,estimate,retry)
      const result:Finish={ id:attempt,text:'',status:'interrupted',failure:'disconnected',uncertain:true }
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(600000)])
      let checkpoint=0
      this.notify(chat)
      try {
        // Plain text transport only. Frozen, separately reviewed evidence is
        // the only tool material a peer can see. Native calls cannot execute.
        for await (const event of this.participants.connections.stream(route,input,signal,undefined,()=>this.guard(run.setup,seal))) {
          if (this.closed || controller.signal.aborted) return
          signal.throwIfAborted()
          if (event.reportedModel) result.reportedModel=event.reportedModel
          if (event.kind==='end') {
            result.status=event.calls?.length?'incomplete':event.status
            result.failure=event.calls?.length?'toolAccess':event.failure
            result.uncertain=event.status==='interrupted' || (event.status==='cancelled' && !isLocal(route.profile))
            break
          }
          result.text+=event.text
          if (result.text.length>200000) {
            result.text=result.text.slice(0,200000).toWellFormed()
            result.status='incomplete'
            result.failure='length'
            break
          }
          if (Date.now()-checkpoint>=150 || event.queued!==undefined) {
            this.guard(run.setup,seal)
            if (!this.db.progress(attempt,result.text,!!event.queued)) return
            checkpoint=Date.now()
            this.notify(chat)
          }
        }
      } catch (e) {
        if (this.closed || controller.signal.aborted) return
        result.failure=publicIssue(e,'disconnected')
        result.status=signal.aborted || result.failure==='disconnected'?'interrupted':'failed'
        result.uncertain=result.status==='interrupted' || ['cloudOffline','cloudStream','cloudError'].includes(result.failure)
      }
      if (this.closed || controller.signal.aborted) return
      this.guard(run.setup,seal)
      try { this.db.finish(run,result) }
      catch (error) {
        if (publicIssue(error)!=='storage') throw error
        // No subsequent model call can start until this exact response has
        // committed, or the run has been cancelled.
        const pending=this.unsaved.get(id) ?? new Map<string,Finish>()
        pending.set(attempt,result)
        this.unsaved.set(id,pending)
      }
      this.notify(chat)
    } finally {
      controller.abort()
      release?.()
      this.active.delete(token)
    }
  }

  excerpt(input:ExtractDebate):DebateExcerpt {
    check(extractDebate.safeParse(input).success)
    const run=this.view(refOf(input))
    const { selection:s }=input
    const { origin }=run
    const role=origin ? this.store.read(run.conversationId).messages.find(m=>m.id===origin)?.role:undefined
    const author=(id:string)=>{
      const m=run.setup.members.find(p=>p.participantId===id)
      check(m,'debateState')
      return m.letter+' · '+m.alias
    }
    if (s.kind==='contribution') {
      const a=run.attempts.find(v=>v.id===s.attemptId && v.accepted)
      check(a && run.rounds[a.round-1]?.closed,'debateState')
      return { origin,role,label:author(a.participantId)+' · round '+a.round,text:a.text }
    }
    check(run.state==='sealed','debateState')
    if (s.kind==='item') {
      const q=rollup(run).find(q=>q.label===s.item)
      check(q,'debateState')
      return { origin,role,label:'Recommendation · '+q.label+' · '+author(q.participantId),text:q.recommendation+'\n'+q.status }
    }
    if (s.kind==='dissent') {
      const q=run.items.find(q=>q.label===s.item)
      const p=run.positions.find(p=>p.participantId===s.participantId && p.item===s.item && p.position!=='agree')
      check(q && p,'debateState')
      return { origin,role,label:'Dissent · '+author(p.participantId)+' · '+p.item,
        text:q.label+' · '+q.recommendation+'\n'+p.position+' · '+p.reason }
    }
    const text=rollup(run).map(q=>[q.label+' · '+author(q.participantId)+' · '+q.recommendation,q.status,
      ...q.opinions.map(p=>author(p.participantId)+' · '+p.position+' · '+p.reason)].join('\n')).join('\n\n')
    return { origin,role,label:'Outcome · '+run.group,text }
  }
  saveExcerpt(input:SaveExcerpt) {
    check(saveExcerpt.safeParse(input).success,'consent')
    const { box,expected,confirmed:_approval,...source }=input
    const item=this.excerpt(source)
    check(item.text.length<=200000,'budget')
    const run=this.view(refOf(input))
    const label=item.label.slice(0,160).toWellFormed()
    return this.store.graph.insert(input.conversationId,expected,{
      kind:'excerpt',title:label,body:item.text,debate:run.id,sources:[],digest:digest(source)
    },box,undefined,id=>recordSources(this.store.library.db,run.conversationId,id,[{ id:run.cardId }]))
  }
  async propose(input:DebateAction) {
    check(!this.closed && debateAction.safeParse(input).success,'toolAccess')
    const run=this.view(refOf(input))
    const action=run.actions.find(a=>a.operation===input.operation)
    check(run.state==='sealed' && action,'toolAccess')
    const gateway=this.participants.gateway
    const owner=gateway.owner(run.conversationId)
    check(gateway.access(owner,action.name).binding.effect==='write','toolAccess')
    return gateway.invoke(owner,{ name:action.name,args:action.args,operation:action.operation },undefined,()=>{
      const current=this.view(refOf(input))
      check(!this.closed && current.state==='sealed' && current.actions.some(a=>digest(a)===digest(action)),'toolAccess')
    })
  }
}
