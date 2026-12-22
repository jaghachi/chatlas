import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import { check,publicIssue } from '../core/errors'
import { agentCard,groupCheck,versionOf,type Agent,type AgentUse,type CompareRequest,type CompareResult,
  type Group,type GroupCheck,type GroupReview,type Participant,type Slot,type TargetSettings,type VersionRef } from '../core/agents'
import type { Connections } from '../core/connections'
import type { AttemptRef,Preview,TurnRequest } from '../core/contracts'
import type { Turns } from '../core/turns'
import type { ToolGateway } from './tools/gateway'
import type { SQLiteStore } from './storage'
import { ownership } from './storage/policy'
import { fingerprint } from './storage/library'

export class Participants {
  constructor(readonly store:SQLiteStore,readonly connections:Connections,readonly gateway:ToolGateway) {}
  resolve(request:TurnRequest,use:AgentUse,settings?:TargetSettings[]) {
    const identity=this.store.definitions.resolve(request,use.ref,undefined,use.override,undefined,use.role==='review')
    const { profileId,model }=identity
    const different=profileId!==request.profileId || model!==request.model
    const tuning=settings?.find(s=>s.profileId===profileId && s.model===model)?.tuning ?? (different ? undefined:request.tuning)
    const { tuning:_old,...rest }=request
    return { ...rest,agent:use,profileId,model,...(tuning && { tuning }) }
  }
  private async participant(input:GroupCheck,slot:Slot):Promise<Participant> {
    const { conversationId:chat }=input
    const identity=this.store.definitions.resolve(input,slot.agent,slot,input.defaults,slot.alias)
    const tuning=input.settings?.find(s=>s.profileId===identity.profileId && s.model===identity.model)?.tuning
    const route=await this.connections.resolve(identity.profileId,identity.model,tuning)
    if (tuning?.instructions) identity.instructions=[tuning.instructions,identity.instructions].filter(Boolean).join('\n\n')
    const o=ownership(this.store.library.db,chat)
    check(o.state!=='trash','restricted')
    if (identity.memory==='personal' && !o.personal) identity.memory='project'
    const tools=this.connections.supportsFunctions(route) && this.gateway.model(chat,route,identity.tools,true)
    const authorized=tools ? tools.tools.map(t=>t.name) : []
    return { ...identity,authorized,missing:identity.tools.filter(t=>!authorized.includes(t)),
      slotId:slot.id,participantId:randomUUID(),route }
  }
  async review(input:GroupCheck):Promise<GroupReview> {
    check(groupCheck.safeParse(input).success,'identity')
    const { name,slots }=this.store.definitions.require<Group>(input.ref,'group')
    const result:GroupReview={ ref:input.ref,name,slots:[] }
    for (const slot of slots) {
      const item={ slotId:slot.id,alias:slot.alias }
      try { result.slots.push({ ...item,resolved:await this.participant(input,slot) }) }
      catch (error) { result.slots.push({ ...item,issue:publicIssue(error,'identity') }) }
    }
    return result
  }
  group(ref:VersionRef) { return this.store.definitions.require<Group>(ref,'group') }
  async ready(input:GroupCheck) {
    const policy=this.store.policy(input.conversationId)
    const result=await this.review(input)
    check(result.slots.length>=2 && policy===this.store.policy(input.conversationId),'identity')
    const group=this.group(input.ref)
    return result.slots.map(({ resolved,issue },i)=>{
      check(resolved && !issue && !resolved.missing.length,issue ?? 'identity')
      const slot=group.slots[i]!
      this.store.definitions.resolve(input,slot.agent,slot,input.defaults,slot.alias)
      return resolved
    })
  }
  card(input:z.infer<typeof agentCard>) {
    check(agentCard.safeParse(input).success,'identity')
    const { ref,conversationId:chat,expected,box }=input
    const agent=this.store.definitions.require<Agent>(ref,'agent')
    const profile=this.connections.profiles().find(p=>p.id===agent.profileId)
    const target=agent.profileId ? profile?.label ?? 'Missing connection':'Inherit connection'
    const body=[target+' · '+(agent.model ?? 'Inherit model'),'Memory · '+agent.memory,
      agent.tools.length+' requested tools','Review availability before use'].join('\n')
    return this.store.graph.insert(chat,expected,{ kind:'agent',identity:versionOf(ref),title:agent.name,body,sources:[] },box)
  }
}

interface Pair {
  requests:TurnRequest[];previews:Preview[];expires:number;cancelled:Set<number>
  active?:{ index:number;attempt:AttemptRef }
}
const content=(preview:Preview)=>preview.messages.map(({ role,content })=>({ role,content }))
const proof=(p:Preview)=>fingerprint([p.agent,p.route,content(p),p.recall,p.estimate])

// Two independent attempts use the normal reply machinery. The second is
// an answer to the newly persisted prompt and never sees its sibling.
export class Comparisons {
  private readonly pending=new Map<string,Pair>()
  private readonly running=new Map<string,Pair>()
  constructor(private readonly participants:Participants,private readonly turns:Turns) {}
  async preview({ request,agents,settings }:CompareRequest) {
    const requests=agents.map(use=>this.participants.resolve(request,use,settings))
    const previews:Preview[]=[]
    for (const r of requests) {
      const preview=await this.turns.preview(r,true)
      check(!preview.summaryRequests,'summaryIncomplete')
      previews.push(preview)
    }
    const materials=previews.map(p=>fingerprint(content(p).filter(m=>m.role!=='system')))
    check(materials[0]===materials[1],'comparison')
    const stamp=randomUUID()
    for (const [key,pair] of this.pending) if (pair.expires<Date.now()) this.pending.delete(key)
    if (this.pending.size>=16) this.pending.delete(this.pending.keys().next().value!)
    this.pending.set(stamp,{ requests,previews,expires:Date.now()+600000,cancelled:new Set() })
    return { stamp,previews }
  }
  async run(stamp:string,confirmed:true) {
    const pair=this.pending.get(stamp)
    check(confirmed && pair && pair.expires>Date.now(),'consent')
    this.pending.delete(stamp)
    this.running.set(stamp,pair)
    const results:CompareResult[]=[]
    let prompt:string|undefined
    try {
      for (const [index,request] of pair.requests.entries()) {
        const approved=pair.previews[index]!
        const alias=approved.agent!.alias
        if (pair.cancelled.has(index)) { results.push({ alias,status:'cancelled' });continue }
        try {
          const next=prompt ? { ...request,action:'answer' as const,targetId:prompt,text:'' }:request
          const actual=await this.turns.preview(next,true)
          check(proof(actual)===proof(approved),'changed')
          const done=Promise.withResolvers<CompareResult>()
          const operationId=randomUUID()
          const attempt=await this.turns.start({ ...next,operationId,stamp:actual.stamp,confirmed:true,
            ...(actual.recall?.review && { shared:true }) },{
            guard:()=>check(!pair.cancelled.has(index) && pair.expires>Date.now(),'changed'),
            done:(status,failure)=>done.resolve({ alias,status,issue:failure ?? undefined })
          })
          pair.active={ index,attempt }
          prompt=this.participants.store.byOperation(operationId)!.promptId
          results.push({ ...await done.promise,answerId:attempt.answerId })
          pair.active=undefined
        } catch (error) { results.push({ alias,status:pair.cancelled.has(index)?'cancelled':'failed',issue:publicIssue(error) }) }
      }
      return results
    } finally { this.running.delete(stamp) }
  }
  cancel(stamp:string,index:number) {
    const pair=this.running.get(stamp)
    check(pair,'changed')
    pair.cancelled.add(index)
    if (pair.active?.index===index) this.turns.cancel(pair.active.attempt)
  }
  clear() {
    this.pending.clear()
    for (const pair of this.running.values()) { pair.cancelled.add(0);pair.cancelled.add(1) }
  }
}
