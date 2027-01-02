import type { RoutingPlan,ServiceSession } from './routing'
import { ResultBuffer } from './resultBuffer'
import { runtimeEstimate,type AgentRuntime,type RuntimePlan,type RuntimePreview } from './runtime'
import { byIdentity } from './agents'
import { toolCost,toolReply,type FunctionTools,type ToolPlan } from './toolLoop'
import { createHash, randomUUID } from 'node:crypto'
import { buildContext, measureContext } from './conversations'
import { planContext, recallQuery, withEvidence } from './contextPlan'
import { accessDenied, configuredRoute, inputBudget, positive } from './capabilities'
import type { ContextBudget, Route, View } from './contracts'
import { fillSummaries, generateBatch, summaryBatch } from './modelSummaries'
import { type Connections, type StreamEvent } from './connections'
import { check, Fault,publicIssue } from './errors'
import { isLocal, isOpen, previewLifetimeMs, type AttemptRef, type Change, type Input, type Preview,
  type Snapshot, type StartRequest, type TurnRequest } from './contracts'
import { summaryKey, type Attempt, type Progress, type Repository } from './repository'
import type { MemoryReview, PreparedMemory } from './memory'

type End = Extract<StreamEvent, { kind: 'end' }>
interface ReplayHooks {
  prior?:string
  guard:() => void
  done:(status:Progress['status'], failure:Progress['failure']) => void
}
interface Live {
  results:ResultBuffer
  grounding?:boolean
  restricted?:true
  queued?:boolean
  activity?:string
  replay?:ReplayHooks
  profileId: string
  model: string
  catalogAt?: number
  progress: Progress
  controller: AbortController
  uiTimer?: ReturnType<typeof setTimeout>
  checkpoint?: ReturnType<typeof setTimeout>
  savedLength: number
  saveFailed: boolean
}

interface Preparation {
  frozen?:MemoryReview
  replay?:boolean
  inspectOnly?:boolean
  limits?:MemoryLimits
  reviewing?: boolean
  noTools?: boolean
  regenerate?: string
  // Validate the complete proposed preview before committing any replacements.
  candidate?: ReadonlyMap<string, string>
}
interface MemoryLimits { room:number; projectOnly:boolean; disabled:boolean }
interface Review {
  digest:string;expires:number;profileId:string;request?:TurnRequest;regenerate?:string
  frozen?:MemoryReview;limits?:MemoryLimits
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const contextSettings = (view: View) => hash([view.pinned ?? [], view.autoSummary !== false, view.summaryMode === 'model'])
const usageKey = (r: Route) => hash([r.profile.id, r.model, r.digest, r.context, r.overhead])
const identity = ({ conversationId, attemptId, answerId }: AttemptRef): AttemptRef =>
  ({ conversationId, attemptId, answerId })

function fingerprint(r: TurnRequest) {
  return hash([r.conversationId, r.action, r.targetId, r.text, r.profileId, r.model, r.tuning,
    ...(r.placement || r.draftSources || r.sourceOrder ? [{placement:r.placement,draftSources:r.draftSources,sourceOrder:r.sourceOrder}] : []),
    ...(r.runtime ? [r.runtime]:[]),
    ...(r.nodeSettings ? [r.nodeSettings]:[]),
    ...(r.agent ? [{ agent:r.agent }] : []),
    ...(r.recall ? [{ recall:r.recall }] : []),
    ...(r.materials ? [{ materials: r.materials }] : []),
    ...(r.contextIds === undefined ? [] : [r.contextIds]),
    ...(r.summaryIds === undefined ? [] : [{ summaryIds: r.summaryIds }]),
    ...(r.fullTextIds === undefined ? [] : [{ fullTextIds: r.fullTextIds }])])
}

export class Turns {
  private readonly usage = new Map<string, NonNullable<ContextBudget['measured']>>()
  private readonly active = new Map<string, Live>()
  // A direct send and an optional preview both bind a single-use receipt
  // to the actual history, account, catalog version and model.
  private readonly reviews = new Map<string,Review>()
  private readonly pendingMemory=new Set<AbortController>()
  private summarizing?: { stamp: string; conversationId: string; profileId: string; controller: AbortController }
  private sequence = 0
  private closing = false

  constructor(
    private readonly store: Repository,
    private readonly connections: Connections,
    private readonly publish: (change: Change) => void,
    private readonly tools?:FunctionTools,
    private readonly runtime?:AgentRuntime,
    private readonly router?:import('./routing').RoutingEngine
  ) {}

  open(id: string): Snapshot {
    const pending=this.active.get(id)
    if (pending) this.revalidate(pending)
    const archive = this.store.read(id)
    if(this.router)this.store.displayAnswers?.(id,archive)
    this.store.activate(id)
    const live = this.active.get(id)
    return { ...archive, graph: this.store.graphState(id), sequence: this.sequence, live: live ? this.change(live) : null }
  }

  budget(route: Route): ContextBudget {
    const { context, reserve, overhead, maxInput } = route
    return { context, reserve, overhead, maxInput, measured: this.usage.get(usageKey(route)) }
  }

  private async prepare(request: TurnRequest, { reviewing = false, noTools = false, regenerate, candidate,
    frozen,replay,inspectOnly,limits }: Preparation = {}) {
    if(request.runtime)check(this.runtime && !request.agent && !noTools,'runtimeUnavailable')
    const policy = this.store.policy(request.conversationId)
    const identity=this.store.identity?.(request)
    check(!request.agent || identity,'identity')
    const effective=identity ? byIdentity(request,identity) : request
    const { messages, conversation, view } = this.store.read(request.conversationId)
    // Validate locally before even asking for model metadata.
    const evidence = this.store.materials(request.conversationId, request.materials ?? [])
    const context = buildContext(messages, effective, view, reviewing && view.summaryMode === 'model', evidence)
    const projectOnly=!!limits?.projectOnly||!!identity&&identity.memory!=='personal'
    let recheckInputs:(()=>boolean)|undefined
    if(this.store.contextAccess){
      const off=!!limits?.disabled||identity?.memory==='off'
      const permitted=(ids:string[])=>this.store.contextAccess!(request.conversationId,ids,projectOnly,off,
        !!effective.recall?.skipExternal||!!effective.recall?.disabled)
      const ids=context.history.map(m=>m.id)
      if(!permitted(ids)){
        for(const item of context.history)if(!permitted([item.id])){
          const index=context.history.indexOf(item)
          const text='[Earlier response omitted because memory access changed.]'
          context.history[index]={...item,text}
          context.inputs[index]={...context.inputs[index]!,content:text,memoryOmitted:true}
          context.summaries.delete(item.id)
          context.fullText.add(item.id)
        }
      }
      const materials=(request.materials??[]).map(s=>s.id)
      check(permitted(materials),'restricted')
      // A denied grant or partial outage discovered during retrieval must
      // invalidate earlier replies using that source before dispatch.
      const included=ids.filter((_,i)=>!context.inputs[i]?.memoryOmitted).concat(materials)
      if(included.length)recheckInputs=()=>permitted(included)
    }
    const defaults = request.runtime ? this.runtime!.resolve(request):await this.connections.resolve(request.profileId, request.model, { context: request.tuning?.context })
    if(request.nodeSettings)check(this.router && !noTools && !identity,'toolAccess')
    const routing=!noTools && !identity ? this.router?.prepare(request,defaults,messages,context.parentId):undefined
    const run=routing?.routing.run
    const route = configuredRoute(defaults, {...request.tuning,...(run?.context && {context:run.context}),
      ...(run?.effort && {effort:run.effort})})
    if(routing)route.routing=routing.routing
    // A runtime check may finish after an edit to the pinned set or summary policy.
    // Selection and geometry stay independent of authorization.
    const materialDigest=evidence.length ? hash(evidence) : undefined
    const settings=contextSettings(view)
    const guard=()=>{
      check(!this.closing,'restarted')
      routing?.guard()
      check(policy === this.store.policy(request.conversationId),'changed')
      if(recheckInputs)check(recheckInputs(),'changed')
      check(settings===contextSettings(this.store.view(request.conversationId)),'changed')
      if (identity) check(hash(this.store.identity?.(request))===hash(identity),'changed')
      if (materialDigest) check(materialDigest===hash(this.store.materials(request.conversationId,request.materials!)),'changed')
    }
    guard()
    const budget = this.budget(route)
    const plan = planContext(context, budget)
    const slots = plan.messages.filter(m => m.modelSummary)
    if (request.runtime && slots.length) throw new Fault('runtimeSummary')
    const toolPlan = !routing && !request.runtime && !noTools && this.connections.supportsFunctions(route) ? this.tools?.model(request.conversationId,route,identity?.tools) : undefined
    const tools=routing?.tools ?? toolPlan?.tools ?? []
    // Durable text belongs to an exact source in this editor's conversation.
    // Permission to send it is checked separately for each destination and turn.
    const originals = slots.length ? new Map(context.history.map(m => [m.id, m])) : undefined
    const sources = slots.map(slot => {
      check(slot.summaryOf?.length === 1, 'history')
      const m = originals!.get(slot.summaryOf[0]!)!
      return { id: m.id, key: summaryKey(m.id, m.role, m.text) }
    })
    const saved = sources.length ? this.store.readSummaries(request.conversationId, sources.map(s => s.key)) : new Map<string,string>()
    const texts = sources.map(s => s.id === regenerate ? undefined : candidate?.get(s.key) ?? saved.get(s.key))
    const missing = sources.filter((_, i) => texts[i] === undefined)
    const batch = missing.length ? summaryBatch(slots.filter((_, i) => texts[i] === undefined), context.history, defaults) : undefined
    const prepared = slots.length ? fillSummaries(plan.messages, texts) : plan.messages
    const key = slots.length ? hash([policy,settings,request.conversationId,request.materials,request.recall,identity,
      toolPlan,routing?.fingerprint,route,defaults,sources]) : undefined
    const version = key && hash(sources.map(s => saved.get(s.key)))
    const query=recallQuery(effective,context,prepared,budget)
    query.room-=toolCost(tools)
    if (identity && identity.memory!=='personal') query.projectOnly=true
    if(limits){
      query.room=Math.min(query.room,limits.room)
      if(limits.projectOnly)query.projectOnly=true
      if(limits.disabled)query.options={disabled:true}
    }
    let memory:PreparedMemory
    if(inspectOnly)memory={plan:{included:[],omitted:[],policy}}
    else if(this.store.prepareMemory){
      const controller=new AbortController()
      this.pendingMemory.add(controller)
      try{
        guard()
        memory=await this.store.prepareMemory({query,route,prompt:context.inputs.at(-1)?.content??'',
          historyIds:prepared.flatMap(m=>m.memoryOmitted?[]:m.summaryOf??(m.source?[m.source.id]:m.id?[m.id]:[])),
          summarizing:!!batch,
          representedText:prepared.map(m=>m.content),frozen,guard,signal:controller.signal,
          mode:replay?'replay':reviewing?'preview':'dispatch'})
        guard()
      }finally{this.pendingMemory.delete(controller)}
    }else memory={plan:this.store.recall(query,route)}
    const recall=memory.plan
    const input = withEvidence(prepared,recall)
    const estimate = (request.runtime ? runtimeEstimate(input,budget) : measureContext(input,budget)) + toolCost(tools)
    check(context.inputs.at(-1)!.content.trim() || (reviewing && slots.length), 'draft')
    // Permit edits to an oversized generated summary. Sending always verifies
    // the exact final size and refuses unfinished placeholders.
    if (!reviewing) check(!missing.length, 'changed')
    if (!reviewing || !slots.length) check(estimate <= inputBudget(route), 'budget')
    // Before spending a request, even a partial cache hit must leave room
    // for the draft, pins and tools with the summary text stripped out.
    else if (batch) check(plan.estimate + toolCost(tools) <= inputBudget(route), 'budget')
    const search=routing?.routing.choices.find(s=>s.family==='search')
    const runtimePlan:RuntimePlan|undefined=request.runtime ? {
      request,settings:run,messages:input,tools,
      searchLabel:!search||search.state==='native'?undefined:search.state==='service'?search.service?.name:search.state,
      grant:hash([request.conversationId,policy,settings,request.runtime,route.model,route.digest,route.routing,routing?.fingerprint,
        ...(memory.review?[recall.included,memory.review.grants]:[])])
    }:undefined
    const runtime=runtimePlan && this.runtime!.plan(runtimePlan)
    const stamp = hash([fingerprint(request),input,route,estimate,context.auto,key,policy,recall,toolPlan,identity,routing?.fingerprint,
      ...(batch ? [batch,missing,regenerate,regenerate && version] : []),...(runtime?[runtime]:[])])
    const preview: Preview = { messages: input, route, estimate, stamp,...(runtime && {runtime}) }
    if (tools.length) preview.tools=tools
    if (identity) {
      const authorized=toolPlan?.tools.map(t=>t.name) ?? []
      preview.agent={ ...identity,authorized,missing:identity.tools.filter(t=>!authorized.includes(t)),
        instructions:input.filter(m=>m.role==='system').map(m=>m.content).join('\n\n') }
    }
    if (recall.provider || recall.included.length || recall.omitted.length) preview.recall = recall
    if (batch) {
      preview.summaryRequests = batch.groups.reduce((n, group) => n + group.length, 0)
      preview.summarySources = missing.map(s => s.id)
      if (regenerate) preview.regenerate = true
    }
    return { preview, query, frozen:memory.review,context, runtimePlan,toolPlan,routing, selectionAtStart: conversation.selectedId, batch, key, version, sources, missing, guard }
  }

  async preview(request: TurnRequest,noTools = false,mode?:'replay') {
    const reuse=request.recall?.reuse
    const last=reuse && !noTools ? this.reviews.get(reuse):undefined
    if(reuse)check(last?.frozen && last.expires>Date.now(),'changed')
    const { preview, sources,frozen } = await this.prepare(request, { reviewing: true, noTools,frozen:last?.frozen,replay:mode==='replay' })
    if(reuse){
      check(this.reviews.get(reuse)===last,'changed')
      this.reviews.delete(reuse)
    }
    return this.issueReview(preview, sources.length ? request : undefined,undefined,frozen)
  }

  // Compare the same evidence under the intersection of both agents' grants
  // and the smaller budget. Only the first preview performs a ranked search.
  async comparePreviews(requests:TurnRequest[]) {
    const inspection=await Promise.all(requests.map(r=>this.prepare(r,{reviewing:true,noTools:true,inspectOnly:true})))
    const limits={room:Math.min(...inspection.map(p=>p.query.room)),projectOnly:inspection.some(p=>!!p.query.projectOnly),
      disabled:inspection.some(p=>!!p.query.options?.disabled)}
    let frozen:MemoryReview|undefined
    const previews:Preview[]=[]
    for(const request of requests){
      const ready=await this.prepare(request,{reviewing:true,noTools:true,limits,frozen})
      check(!ready.preview.summaryRequests,'summaryIncomplete')
      frozen=ready.frozen
      previews.push(this.issueReview(ready.preview,undefined,undefined,frozen,limits))
    }
    return previews
  }

  async remapComparison(request:TurnRequest,stamp:string) {
    const last=this.reviews.get(stamp)
    check(last?.limits && last.expires>Date.now(),'consent')
    const ready=await this.prepare(request,{reviewing:true,noTools:true,frozen:last.frozen,limits:last.limits})
    check(this.reviews.get(stamp)===last && last.expires>Date.now(),'consent')
    this.reviews.delete(stamp)
    return this.issueReview(ready.preview,undefined,undefined,ready.frozen,last.limits)
  }

  private issueReview(preview: Preview, request?: TurnRequest, regenerate?: string,frozen?:MemoryReview,limits?:MemoryLimits) {
    const now = Date.now()
    for (const [id, row] of this.reviews) if (row.expires <= now && id !== this.summarizing?.stamp) this.reviews.delete(id)
    if (this.reviews.size >= 64) this.reviews.delete(this.reviews.keys().next().value!)
    const stamp = hash(randomUUID())
    this.reviews.set(stamp, { digest: preview.stamp, expires: now + previewLifetimeMs, profileId: preview.route.profile.id, request, regenerate,
      frozen:frozen && structuredClone(frozen),limits })
    return { ...preview, stamp }
  }

  async reviewedSummary(stamp:string) {
    const review=this.reviews.get(stamp)
    check(review?.request && review.expires>Date.now(),'consent')
    const { preview }=await this.prepare(review.request,{reviewing:true,frozen:review.frozen})
    check(this.reviews.get(stamp)===review && review.expires>Date.now() && preview.stamp===review.digest,'changed')
    return { ...preview,stamp }
  }

  async reviewRegeneration(stamp: string, messageId: string) {
    const review = this.reviews.get(stamp)
    check(review?.request && !review.regenerate && review.expires > Date.now(), 'consent')
    const current = await this.prepare(review.request, { reviewing: true,frozen:review.frozen })
    check(current.preview.stamp === review.digest && !current.batch && current.sources.some(s => s.id === messageId), 'changed')
    const next = await this.prepare(review.request, { reviewing: true, regenerate: messageId,frozen:review.frozen })
    check(this.reviews.get(stamp) === review && review.expires > Date.now() && next.key === current.key &&
      next.version === current.version && next.batch, 'changed')
    this.reviews.delete(stamp)
    return this.issueReview(next.preview, review.request, messageId,next.frozen)
  }

  async generateSummaries(stamp: string, confirmed: true) {
    check(confirmed === true, 'consent')
    return this.updateSummaries(stamp)
  }

  async reviseSummaries(stamp: string, texts: string[]) {
    return this.updateSummaries(stamp, texts)
  }

  private async updateSummaries(stamp: string, edits?: string[]) {
    const review = this.reviews.get(stamp)
    check(review?.request && review.expires > Date.now(), 'consent')
    const { request } = review
    this.available(request.conversationId)
    check(!this.summarizing, 'busy')
    const controller = new AbortController()
    const { conversationId, profileId } = request
    this.summarizing = { stamp, conversationId, profileId, controller }
    try {
      const { preview, key, version, batch, sources, missing, guard } =
        await this.prepare(request, { reviewing: true, regenerate: review.regenerate,frozen:review.frozen })
      check(this.reviews.get(stamp) === review && review.expires > Date.now() && preview.stamp === review.digest && key, 'changed')
      check(edits ? !batch : batch, 'changed')
      // Authorize every outbound request, including chunks that waited for
      // quota. A completed response can still be saved if the clock ran out.
      const { texts, issue } = edits ? { texts: edits, issue: undefined } : await generateBatch(batch!, this.connections, controller.signal,()=>{
        check(this.reviews.get(stamp)===review && review.expires>Date.now(),'consent')
        guard()
      })
      check(!controller.signal.aborted && this.reviews.get(stamp) === review, 'changed')
      const targets = edits ? sources : issue ? missing.slice(0, texts.length) : missing
      check(texts.length === targets.length, 'changed')
      const entries = targets.map(({ id, key }, i) => ({ key, text: texts[i]!, messageId: id }))
      const candidate = new Map(entries.map(entry => [entry.key, entry.text]))
      const ready = await this.prepare(request, { reviewing: true, candidate,frozen:review.frozen })
      check(!controller.signal.aborted && this.reviews.get(stamp) === review &&
        ready.key === key && ready.version === version && !!ready.batch === !!issue, 'changed')
      ready.guard()
      this.store.saveSummaries(conversationId, entries)
      this.reviews.delete(stamp)
      if (issue) ready.preview.summaryIssue = issue
      return this.issueReview(ready.preview, request,undefined,ready.frozen)
    } finally {
      this.summarizing = undefined
    }
  }

  decline(stamp: string) {
    this.reviews.delete(stamp)
    if (this.summarizing?.stamp === stamp) this.summarizing.controller.abort()
  }

  private existing(request: StartRequest) {
    const attempt = this.store.byOperation(request.operationId)
    if (!attempt) return null
    const [version, digest] = attempt.requestHash.split('.')
    check(attempt.requestHash === (version === 'v2' ? this.operation(request, digest!) : fingerprint(request)), 'conflict')
    check(this.store.canRetry(attempt.conversationId,attempt.answerId),'restricted')
    if(request.runtime) {
      check(this.runtime && attempt.route.profile.provider==='codex' &&
        this.runtime.resolve(request).digest===attempt.route.digest,'runtimeUnavailable')
    } else check(this.connections.profiles().some(p => p.id === request.profileId && (isLocal(p) || p.available)), 'profile')
    return identity(attempt)
  }

  // Retried deliveries must supply the same receipt and action. Persist the
  // effective input digest in the same immutable row as the operation claim.
  private operation(request: StartRequest, digest: string) {
    return 'v2.' + digest + '.' + hash([fingerprint(request), digest, request.stamp, request.confirmed,...(request.shared ? [true] : [])])
  }

  private available(id: string) {
    check(!this.closing, 'restarted')
    check(!this.active.get(id)?.saveFailed, 'recovery')
    check(!this.active.has(id) && !this.store.hasOpen(id) && this.summarizing?.conversationId !== id, 'busy')
  }

  async start(request: StartRequest, replay?:ReplayHooks): Promise<AttemptRef> {
    const duplicate = this.existing(request)
    if (duplicate) return duplicate
    this.available(request.conversationId)
    const original=this.reviews.get(request.stamp)
    if(original?.frozen)check(original.expires>Date.now(),'changed')
    const { preview, context, selectionAtStart, sources, toolPlan, guard,runtimePlan,routing,query } =
      await this.prepare(request,{noTools:!!replay,frozen:original?.frozen,limits:original?.limits})
    // Metadata lookup is asynchronous. Recheck the operation and slot at the
    // commit boundary. No await is permitted between this check and the claim.
    const raced = this.existing(request)
    if (raced) return raced
    this.available(request.conversationId)
    const local = isLocal(preview.route.profile)
    const receipt = this.reviews.get(request.stamp)
    check(receipt && (local || request.confirmed), local && !sources.length ? 'changed' : 'consent')
    check(receipt.expires > Date.now() && receipt.digest === preview.stamp, 'changed')
    check(!preview.recall?.review || request.shared === true,'consent')
    guard()
    replay?.guard()
    this.reviews.delete(request.stamp)
    const promptId = context.existingPrompt ?? randomUUID()
    const now = Date.now()
    const attempt: Attempt = {
      conversationId: request.conversationId, attemptId: randomUUID(), answerId: randomUUID(),
      operationId: request.operationId, requestHash: this.operation(request, preview.stamp), promptId,
      inputIds: preview.messages.filter(m => m.role !== 'system' && !m.source && !m.draftSource && !m.evidence).flatMap(m => m.summaryOf ?? [m.id ?? promptId]),
      route: preview.route,
      status: 'pending', failure: null, reportedModel: null, createdAt: now, updatedAt: now
    }
    this.store.commit({
      attempt, selectionAtStart,
      sent: {
        agent:preview.agent,tools:preview.tools,recall:preview.recall,messages: preview.messages, estimate: preview.estimate, digest: preview.stamp, route: preview.route,
        sources: [...(request.materials ?? []), ...attempt.inputIds.map(id => ({ id,revision:0 }))], policy: 1,
        ...(replay?.prior && { replayOf:replay.prior }),
        ...(replay || context.existingPrompt || query.options?.disabled || query.options?.skipExternal ? {skipCapture:true as const}:{}),
        request: { nodeSettings:request.nodeSettings,runtime:request.runtime,agent:request.agent,conversationId: request.conversationId, action: request.action, targetId: request.targetId,
          profileId: request.profileId, model: request.model, text: request.text, tuning: request.tuning,
          draftSources:request.draftSources, sourceOrder:request.sourceOrder,
          contextIds: request.contextIds, summaryIds: request.summaryIds, fullTextIds: request.fullTextIds,
          materials: request.materials, recall:request.recall },
        reasons: preview.messages.map((m,i) => m.role === 'system' ? 'Instructions' : m.evidence ? m.evidence.reason : m.draftSource ? 'Quoted prompt' : m.source ? 'Attached material'
          : i === preview.messages.length - 1 ? 'Prompt' : m.pinned ? 'Pinned' : m.summaryOf ? 'Summary'
          : context.offPath.has(m.id!) ? 'Selected' : 'Current path')
      },
      newPrompt: context.existingPrompt ? null : { parentId: context.parentId, text: request.text,placement:request.placement }
    })
    const ref = identity(attempt)
    const live: Live = {
      results:new ResultBuffer(),
      grounding:preview.route.profile.provider==='gemini' && preview.route.routing?.choices.some(
        s=>s.native && s.state!=='disabled' && (s.family==='search'||s.family==='maps')),
      replay, profileId: request.profileId,
      model: request.model,
      catalogAt: attempt.route.catalogAt,
      progress: { ...ref, status: 'pending', text: '', failure: null, reportedModel: null },
      controller: new AbortController(), savedLength: 0, saveFailed: false
    }
    this.active.set(ref.conversationId, live)
    this.emit(live)
    // Strip all database identifiers at the provider boundary.
    const input = preview.messages.map(({ role, content }) => ({ role, content }))
    const authorize=()=>{
      check(this.owns(live) && receipt.expires>Date.now(),'changed')
      guard()
      replay?.guard()
      check(this.store.canRetry(attempt.conversationId,attempt.answerId),'restricted')
    }
    const reusable=preview.messages.every(m => !m.summaryOf && !m.source && !m.draftSource && !m.evidence && m.role !== 'system')
    void this.dispatch(live,attempt,input,reusable,authorize,toolPlan,runtimePlan,preview.runtime,routing)
    return ref
  }

  private owns(live: Live) {
    return this.active.get(live.progress.conversationId) === live && isOpen(live.progress.status)
  }

  private async dispatch(live: Live, attempt: Attempt, input: Input[], reusable: boolean,guard:()=>void,toolPlan?:ToolPlan,
                         plan?:RuntimePlan,preview?:RuntimePreview,routing?:RoutingPlan) {
    let session:ServiceSession|undefined
    try {
      check(!plan || preview && this.runtime,'runtimeUnavailable')
      if(routing){
        session=await routing.activate(attempt,live.controller.signal,guard)
        guard()
        for(const note of session.activity)live.results.activity(note)
        if(plan)plan.services=session
      }
      const events = plan ? this.runtime!.stream(plan,preview!,attempt,live.controller.signal,guard)
        : (toolPlan || session?.tools.length) && this.tools
        ? toolReply(this.tools,toolPlan,this.connections,attempt,input,live.controller.signal,guard,session)
        : this.connections.stream(session?.route ?? attempt.route, input, live.controller.signal,undefined,guard)
      for await (const event of events) {
        if (!this.owns(live)) return
        if(event.kind==='thread'){
          check(this.store.bindRuntime,'storage')
          this.store.bindRuntime(event.binding)
          continue
        }
        if(event.kind==='activity'){
          live.activity=event.label
          live.results.activity(event.label)
          this.emit(live)
          continue
        }
        if(event.result){
          if(event.result.grounded)live.progress.grounded=true
          live.results.push(event.result)
          const activity=event.result.activity?.at(-1)
          if(activity){live.activity=activity;this.emit(live)}
        }
        if (event.kind === 'end') {
          if (event.failure === 'reasoningRejected' && isLocal(attempt.route.profile)) this.store.rejectEffort(attempt.route)
          const tokens = positive(event.inputTokens)
          if (tokens && event.status === 'completed' && tokens <= inputBudget(attempt.route)) {
            // IDs refer to the exact wire inputs only without summaries or
            // extra system guidance. Keep a bounded, session-only sample.
            if (!toolPlan && !routing?.tools.length && !session?.route.routing?.native.length && reusable && attempt.inputIds.length === input.length) {
              if (this.usage.size >= 16) this.usage.delete(this.usage.keys().next().value!)
              this.usage.set(usageKey(attempt.route), { ids: attempt.inputIds, tokens })
            }
          }
          this.finish(live, event)
          return
        }
        if (event.queued!==undefined && event.queued!==live.queued) {
          // Check while still queued, before resuming the provider iterator.
          if (!event.queued && !this.revalidate(live)) return
          live.queued=event.queued;this.emit(live)
        }
        if (event.reportedModel) live.progress.reportedModel = event.reportedModel
        if (event.text) this.append(live, event.text)
      }
      this.finish(live, { kind: 'end', status: 'interrupted', failure: 'disconnected' })
    } catch (error) {
      const failure = publicIssue(error, 'disconnected')
      if (failure === 'reasoningRejected' && isLocal(attempt.route.profile) && this.owns(live)) this.store.rejectEffort(attempt.route)
      const lost = failure === 'disconnected' || failure === 'cloudOffline'
      this.finish(live, { kind: 'end', status: lost ? 'interrupted' : 'failed', failure })
    } finally {session?.close?.()}
  }

  private append(live: Live, text: string) {
    const first = live.progress.status === 'pending'
    live.progress.status = 'streaming'
    live.progress.text += text
    if (first) this.emit(live)
    else if (!live.uiTimer) {
      live.uiTimer = setTimeout(() => {
        live.uiTimer = undefined
        if (this.owns(live)) this.emit(live)
      }, 48)
    }
    if (!this.owns(live)) return
    // Grounding can be disclosed only in the last stream event. Avoid a
    // durable text checkpoint until we know whether this answer is display-only.
    if(live.grounding)return
    if (live.progress.text.length - live.savedLength >= 4096) this.checkpoint(live)
    else live.checkpoint ??= setTimeout(() => this.checkpoint(live), 250)
  }

  // Scope changes can arrive after dispatch, even while the provider is
  // idle. Abort the affected reply and retain only its previous checkpoint.
  // Never send a hidden prefix back to a renderer or to a replayed cursor.
  revalidateSources() {
    for (const live of this.active.values()) this.revalidate(live)
  }

  private revalidate(live:Live) {
    if (live.restricted) return false
    const p=live.progress
    if (this.store.canRetry(p.conversationId,p.answerId)) return true
    // A permission check can reject a queued turn before the provider
    // receives it. Preserve that failure while still redacting the reply.
    const blocked=p.status==='pending'&&live.queued
    live.restricted=true
    live.queued=false
    live.controller.abort()
    p.text=p.text.slice(0,live.savedLength)
    if (this.owns(live)) this.complete(live,{kind:'end',status:blocked?'failed':'interrupted',failure:'restricted'})
    return false
  }

  private checkpoint(live: Live) {
    clearTimeout(live.checkpoint)
    live.checkpoint = undefined
    if (!this.owns(live) || !this.revalidate(live)) return
    try {
      check(this.store.save(live.progress), 'storage')
      live.savedLength = live.progress.text.length
    } catch {
      this.finish(live, { kind: 'end', status: 'interrupted', failure: 'storage' })
      live.controller.abort()
    }
  }

  private finish(live: Live, end: End) {
    if (this.owns(live) && this.revalidate(live)) this.complete(live,end)
  }

  private complete(live:Live,end:End) {
    clearTimeout(live.uiTimer)
    clearTimeout(live.checkpoint)
    if(!live.restricted){
      if(live.grounding && end.status!=='completed' && live.progress.text)live.progress.grounded=true
      if(live.progress.grounded)live.results.activity('Google grounding · For display in this chat only')
      const results=live.results.finish(live.progress.text)
      if(results){
        live.progress.results=results
        if(results.files.length){
          live.progress.fileBytes=live.results.bytes
          // Keep existing text-only archives and context builders compatible.
          // File bytes never become model input implicitly.
          if(!live.progress.text.trim())live.progress.text+='[Generated '+(results.files.length===1?'file':'files')+
            ' · '+results.files.map(f=>f.name).join(', ')+' · contents omitted from text context]'
        }
      }
    }
    const empty = end.status === 'completed' && !live.progress.text.trim()
    live.progress.status = empty ? 'incomplete' : end.status
    live.progress.failure = empty ? 'empty' : end.failure ?? null
    live.progress.reportedModel = end.reportedModel ?? live.progress.reportedModel
    this.persistFinal(live)
  }

  // A failed final save keeps the slot and exact text in memory. Only an explicit
  // recovery can retry the database transaction. It never runs the provider.
  private persistFinal(live: Live) {
    try {
      check(this.store.save(live.progress), 'storage')
      live.saveFailed = false
      this.active.delete(live.progress.conversationId)
    } catch {
      live.saveFailed = true
    }
    this.emit(live)
    live.replay?.done(live.progress.status,live.saveFailed ? 'storage' : live.progress.failure)
    live.replay = undefined
  }

  private match(ref: AttemptRef) {
    const live = this.active.get(ref.conversationId)
    check(live && live.progress.attemptId === ref.attemptId && live.progress.answerId === ref.answerId)
    return live
  }

  cancel(ref: AttemptRef) {
    const live = this.match(ref)
    check(!live.saveFailed, 'recovery')
    live.controller.abort()
    this.finish(live, { kind: 'end', status: 'cancelled' })
  }

  cancelProfile(id: string) {
    for (const [stamp, row] of this.reviews) if (row.profileId === id) this.reviews.delete(stamp)
    if (this.summarizing?.profileId === id) this.decline(this.summarizing.stamp)
    for (const live of this.active.values()) {
      if (live.profileId === id && this.owns(live)) this.cancel(live.progress)
    }
  }

  recover(ref: AttemptRef) {
    const live = this.match(ref)
    check(live.saveFailed)
    this.persistFinal(live)
    check(!live.saveFailed, 'storage')
  }

  private change(live: Live): Change {
    const {fileBytes:_bytes,grounded:_grounded,results,...progress}=live.progress
    return { ...progress,...(!live.restricted && !live.saveFailed && results && {results}),...(live.restricted && { restricted:true as const,text:'Source unavailable' }),
      ...(live.queued && { queued:true }),...(live.activity && {activity:live.activity}), sequence: this.sequence, saveFailed: live.saveFailed,
      ...(live.progress.failure && { catalogAt: live.catalogAt }),
      ...(live.progress.failure === 'reasoningRejected' && { reasoningRejected: { profileId: live.profileId, model: live.model } }),
      ...(live.progress.failure && accessDenied(live.progress.failure) && { invalidated: live.profileId }),
      ...(live.progress.failure === 'cloudModel' && { unavailable: { profileId: live.profileId, model: live.model } }) }
  }

  private emit(live: Live) {
    if (this.owns(live) && !this.revalidate(live)) return
    this.sequence++
    this.publish(this.change(live))
  }

  get busy() { return this.active.size>0 || !!this.summarizing }

  shutdown() {
    this.usage.clear()
    this.closing = true
    this.runtime?.close()
    this.reviews.clear()
    for(const controller of this.pendingMemory)controller.abort()
    this.summarizing?.controller.abort()
    for (const live of this.active.values()) {
      live.controller.abort()
      this.finish(live, { kind: 'end', status: 'interrupted', failure: 'restarted' })
    }
  }
}
