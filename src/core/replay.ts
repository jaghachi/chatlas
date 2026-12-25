import { randomUUID } from 'node:crypto'
import type { Connections } from './connections'
import type { AttemptRef, TurnRequest } from './contracts'
import { check, Fault, publicIssue } from './errors'
import { dependencyOrder, refOf, type Geometry, type ReplayInput, type ReplayPlan, type ReplayResult,
  type SentInput, type SourceRef, type SynthesisInput, type SynthesisReview } from './graph'
import type { Repository } from './repository'
import { Synthesis, type SynthesisStore } from './synthesis'
import type { Turns } from './turns'

interface Store extends Pick<Repository,'read'|'graphState'> {
  graph: SynthesisStore & { sent(chat:string,id:string):SentInput|null }
}
type Job = { recipe:SynthesisInput; box:Geometry } | { answer:TurnRequest }
type Step = ReplayPlan['steps'][number] & { job:Job }
type Scope = { chat:string; steps:Step[]; expires:number; pins:string; versions:Map<string,number>; running:boolean;
  abort:AbortController; current?:string; answer?:AttemptRef }
const size = (r:SynthesisReview) => r.result ? 0 : r.batches.length + Number(r.batches.length > 1)
const same = (a:unknown,b:unknown) => JSON.stringify(a) === JSON.stringify(b)

// A refresh runs only immutable recipes and ordinary answer siblings. Each step
// is authorized separately against the single scope displayed for approval.
export class Replay {
  private readonly synthesis:Synthesis
  private readonly pending = new Map<string,Scope>()
  private readonly failed = new Map<string,{ title:string; text:string; box:Geometry; expires:number; chat:string }>()
  constructor(private readonly store:Store, connections:Connections, private readonly turns:Turns,
              private readonly authorize:(chat:string) => void = () => {}) {
    this.synthesis = new Synthesis(store.graph,connections)
  }

  private pins(chat:string) {
    const { pinned,summaryMode,autoSummary } = this.store.read(chat).view
    return JSON.stringify([pinned,summaryMode,autoSummary,this.store.graph.policy(chat)])
  }
  private current(scope:Scope) {
    const { chat } = scope
    this.authorize(chat)
    check(!scope.abort.signal.aborted && scope.expires > Date.now() && scope.pins === this.pins(chat),'changed')
    const graph = this.store.graphState(chat)
    for (const [id,version] of scope.versions) check(graph.cards[id]?.revision === version,'changed')
    return graph
  }

  private updated<T extends SourceRef>(scope:Scope,ref:T,outputs:Map<string,SourceRef>) {
    if (ref.fixed) return ref
    const latest = outputs.get(ref.id)
    if (latest) return { ...ref,...latest }
    if (!ref.revision) return ref
    const revision = scope.versions.get(ref.id)
    check(revision,'unavailable')
    return { ...ref,revision }
  }

  private async prepare(scope:Scope,step:Step,outputs:Map<string,SourceRef>) {
    this.current(scope)
    const update = <T extends SourceRef>(ref:T) => this.updated(scope,ref,outputs)
    if ('recipe' in step.job) {
      const { recipe } = step.job
      const review = await this.synthesis.preview({ ...recipe,sources:recipe.sources.map(update), ...(recipe.reviewer && { reviewer:update(recipe.reviewer) }) },() => { this.current(scope) })
      return { review,route:review.route, requests:size(review) }
    }
    const { answer } = step.job
    const id = (key:string) => outputs.get(key)?.id ?? key
    const request = { ...answer,materials:answer.materials?.map(update), contextIds:answer.contextIds?.map(id),
      summaryIds:answer.summaryIds?.map(id), fullTextIds:answer.fullTextIds?.map(id), sourceOrder:answer.sourceOrder?.map(id) }
    const preview = await this.turns.preview(request,true,'replay')
    if (preview.recall?.review) {
      this.turns.decline(preview.stamp)
      throw new Fault('consent')
    }
    if (preview.messages.some(m => m.modelSummary)) {
      this.turns.decline(preview.stamp)
      throw new Fault('summaryBudget')
    }
    return { request,preview, route:preview.route, requests:1 }
  }

  async plan({ conversationId:chat, ids }:ReplayInput):Promise<ReplayPlan> {
    for (const [stamp,scope] of this.pending) if (scope.expires <= Date.now()) this.cancel(stamp)
    for (const [stamp,item] of this.failed) if (item.expires <= Date.now()) this.failed.delete(stamp)
    check(this.pending.size < 8 && ids.length && ids.length <= 50,'busy')
    this.authorize(chat)
    const graph = this.store.graphState(chat)
    const messages = new Map(this.store.read(chat).messages.map(m => [m.id,m]))
    const selected = new Set(ids)
    const entries = new Map<string,Step>()
    const stamp = randomUUID()
    const scope:Scope = { chat,steps:[],expires:Date.now()+600000,abort:new AbortController(),running:false,
      pins:this.pins(chat),versions:new Map() }
    const edges:[string,string][] = []
    for (const id of selected) {
      const card = graph.materials.find(m => m.id === id)
      let job:Job, title:string, sources:SourceRef[]
      if (card) {
        check(card.kind === 'summary' && card.recipe && card.recipe.conversationId === chat && card.template === 1,'denied')
        job = { recipe:{ ...card.recipe,replace:refOf(card) },box:graph.cards[id]!.box }
        title = card.title
        sources = card.recipe.reviewer ? [...card.sources,card.recipe.reviewer] : card.sources
        scope.versions.set(id,card.revision)
      } else {
        const answer = messages.get(id)
        const record = this.store.graph.sent(chat,id)
        check(record && answer?.role === 'assistant' && answer.parentId && answer.status === 'completed','unavailable')
        check(!record.recall?.provider && !record.request.recall?.external?.length,'consent')
        const history = record.messages.slice(0,-1)
        // Never reproduce a generated/edited compression implicitly. The
        // regular preview owns the separate consent for that workflow.
        check(!history.some(m => m.modelSummary),'denied')
        // Replay is text-only. Never carry a one-prompt grant, selected
        // service or named browser profile from the historical node.
        const {nodeSettings:_node,...request}=record.request
        job = { answer:{ ...request,action:'answer',targetId:answer.parentId,text:'',
          contextIds:history.flatMap(m => m.summaryOf ?? (m.id ? [m.id] : [])) } }
        title = 'New answer beside #' + answer.ordinal
        sources = record.sources
      }
      entries.set(id,{ id,job,sources,title,requests:0 })
      for (const ref of sources) {
        if (!ref.fixed) edges.push([ref.id,id])
        if (ref.revision) {
          const active = graph.cards[ref.id]
          check(active,'unavailable')
          if (!ref.fixed) scope.versions.set(ref.id,active.revision)
        }
      }
    }
    for (const id of dependencyOrder(edges,selected)) {
      const step = entries.get(id)!
      const prepared = await this.prepare(scope,step,new Map())
      if (prepared.review) this.synthesis.cancel(prepared.review.stamp)
      else this.turns.decline(prepared.preview.stamp)
      scope.steps.push({ ...step,route:prepared.route,requests:prepared.requests })
    }
    this.current(scope)
    this.pending.set(stamp,scope)
    return structuredClone({ stamp,steps:scope.steps.map(({ job:_,...entry }) => entry) })
  }

  async run(stamp:string,confirmed:true):Promise<ReplayResult[]> {
    const scope = this.pending.get(stamp)
    check(scope && !scope.running && confirmed === true,'consent')
    this.current(scope)
    scope.running = true
    const output = new Map<string,SourceRef>()
    const failures = new Set<string>()
    const results:ReplayResult[] = []
    try {
      for (const step of scope.steps) {
        const { id,job } = step
        if (scope.abort.signal.aborted || step.sources.some(s => !s.fixed && failures.has(s.id))) {
          failures.add(id); results.push({ id,blocked:true }); continue
        }
        let recovery:string|undefined
        try {
          const prepared = await this.prepare(scope,step,output)
          if (prepared.review) scope.current = prepared.review.stamp
          this.current(scope)
          check(same(prepared.route,step.route) && prepared.requests <= step.requests,'changed')
          if (prepared.review && 'recipe' in job) {
            const result = prepared.review.result ? prepared.review : await this.synthesis.generate(prepared.review.stamp,true)
            this.current(scope)
            try {
              const graph = this.synthesis.save(result.stamp,step.title,result.result!,job.box)
              const revision = graph.cards[id]!.revision
              output.set(id,{ id,revision })
              scope.versions.set(id,revision)
            } catch (e) {
              if (publicIssue(e) === 'storage') {
                this.failed.set(result.stamp,{ title:step.title,text:result.result!,box:job.box,expires:result.expires,chat:scope.chat })
                recovery = result.stamp
              }
              throw e
            }
          } else if (prepared.preview) {
            const done = Promise.withResolvers<ProgressResult>()
            const ref = await this.turns.start({ ...prepared.request,stamp:prepared.preview.stamp,operationId:randomUUID(),confirmed:true },
              { prior:id,guard:() => { this.current(scope) },done:(status,failure) => done.resolve({ status,failure }) })
            scope.answer = ref
            const end = await done.promise
            scope.answer = undefined
            check(!end.failure && end.status === 'completed',end.failure ?? 'unfinished')
            output.set(id,{ id:ref.answerId,revision:0 })
          }
          results.push({ id,output:output.get(id) })
        } catch (e) {
          failures.add(id)
          results.push({ id,issue:publicIssue(e),recovery })
        } finally {
          if (scope.current && !recovery) this.synthesis.cancel(scope.current)
          scope.current = undefined
        }
      }
      return results
    } finally { this.pending.delete(stamp) }
  }

  recover(stamp:string) {
    const job = this.failed.get(stamp)
    check(job,'unavailable')
    this.authorize(job.chat)
    const result = this.synthesis.save(stamp,job.title,job.text,job.box)
    this.failed.delete(stamp)
    return result
  }

  cancel(stamp:string) {
    const scope = this.pending.get(stamp)
    if (!scope) return
    scope.abort.abort()
    if (scope.current) this.synthesis.cancel(scope.current)
    if (scope.answer) {
      try { this.turns.cancel(scope.answer) } catch { /* Already finalized. */ }
    }
    this.pending.delete(stamp)
  }

  clear() {
    for (const id of this.pending.keys()) this.cancel(id)
    this.failed.clear()
    this.synthesis.clear()
  }
}

type ProgressResult = Pick<import('./repository').Progress,'status'|'failure'>
