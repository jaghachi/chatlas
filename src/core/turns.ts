import { createHash, randomUUID } from 'node:crypto'
import { buildContext, measureContext } from './conversations'
import { planContext } from './contextPlan'
import { accessDenied, configuredRoute, inputBudget, positive } from './capabilities'
import type { ContextBudget, Route } from './contracts'
import { fillSummaries, generateBatch, summaryBatch } from './modelSummaries'
import { type Connections, type StreamEvent } from './connections'
import { check, publicIssue } from './errors'
import { isLocal, isOpen, type AttemptRef, type Change, type Input, type Preview,
  type Snapshot, type StartRequest, type TurnRequest } from './contracts'
import type { Attempt, Progress, Repository } from './repository'

type End = Extract<StreamEvent, { kind: 'end' }>
interface Live {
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

interface SavedSummaries {
  key: string
  texts: string[]
  profileId: string
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const usageKey = (r: Route) => hash([r.profile.id, r.model, r.digest, r.context, r.overhead])
const identity = ({ conversationId, attemptId, answerId }: AttemptRef): AttemptRef =>
  ({ conversationId, attemptId, answerId })

function fingerprint(r: TurnRequest) {
  return hash([r.conversationId, r.action, r.targetId, r.text, r.profileId, r.model, r.tuning,
    ...(r.contextIds === undefined ? [] : [r.contextIds]),
    ...(r.summaryIds === undefined ? [] : [{ summaryIds: r.summaryIds }])])
}

export class Turns {
  private readonly usage = new Map<string, NonNullable<ContextBudget['measured']>>()
  private readonly active = new Map<string, Live>()
  // A direct send and an optional preview both bind a single-use receipt
  // to the actual history, account, catalog version and model.
  private review?: { stamp: string; digest: string; expires: number; request?: TurnRequest }
  private summarizing?: { stamp: string; conversationId: string; profileId: string; controller: AbortController }
  // Keep only the last reviewed set in memory. Its key covers the ordered
  // source IDs, full source texts, model, account and resolved model version.
  private summaries?: SavedSummaries
  private sequence = 0
  private closing = false

  constructor(
    private readonly store: Repository,
    private readonly connections: Connections,
    private readonly publish: (change: Change) => void
  ) {}

  open(id: string): Snapshot {
    const archive = this.store.read(id)
    this.store.activate(id)
    const live = this.active.get(id)
    return { ...archive, sequence: this.sequence, live: live ? this.change(live) : null }
  }

  budget(route: Route): ContextBudget {
    const { context, reserve, overhead, maxInput } = route
    return { context, reserve, overhead, maxInput, measured: this.usage.get(usageKey(route)) }
  }

  private async prepare(request: TurnRequest, reviewing = false, summaries = this.summaries) {
    const { messages, conversation, view } = this.store.read(request.conversationId)
    // Validate locally before even asking for model metadata.
    const context = buildContext(messages, request, view, reviewing && view.summaryMode === 'model')
    const defaults = await this.connections.resolve(request.profileId, request.model, { context: request.tuning?.context })
    const route = configuredRoute(defaults, request.tuning)
    const budget = this.budget(route)
    const plan = planContext(context, budget)
    const batch = summaryBatch(plan.messages, context.history, defaults)
    const key = batch && hash([plan.messages.filter(m => m.modelSummary).map(m => m.summaryOf), batch])
    const texts = key && summaries?.key === key ? summaries.texts : undefined
    const input = texts ? fillSummaries(plan.messages, texts) : plan.messages
    const estimate = texts ? measureContext(input, budget) : plan.estimate
    check(context.inputs.at(-1)!.content.trim() || (reviewing && batch), 'draft')
    // Permit edits to an oversized generated summary. Sending always verifies
    // the exact final size and refuses unfinished placeholders.
    if (!reviewing) check(!batch || texts, 'changed')
    if (!reviewing || !texts) check(estimate <= inputBudget(route), 'budget')
    const stamp = hash([fingerprint(request), input, route, estimate, context.auto, key])
    const preview: Preview = { messages: input, route, estimate, stamp }
    if (batch && !texts) preview.summaryRequests = batch.groups.reduce((n, group) => n + group.length, 0)
    return { preview, context, selectionAtStart: conversation.selectedId, batch, key }
  }

  async preview(request: TurnRequest) {
    const { preview, batch } = await this.prepare(request, true)
    return this.issueReview(preview, batch ? request : undefined)
  }

  private issueReview(preview: Preview, request?: TurnRequest) {
    this.review = undefined
    if (!request && isLocal(preview.route.profile.id)) return preview
    const stamp = hash(randomUUID())
    this.review = { stamp, digest: preview.stamp, expires: Date.now() + 10 * 60_000, request }
    return { ...preview, stamp }
  }

  async generateSummaries(stamp: string, confirmed: true) {
    check(confirmed === true, 'consent')
    return this.updateSummaries(stamp)
  }

  async reviseSummaries(stamp: string, texts: string[]) {
    return this.updateSummaries(stamp, texts)
  }

  private async updateSummaries(stamp: string, edits?: string[]) {
    const review = this.review
    check(review?.request && review.stamp === stamp && review.expires > Date.now(), 'consent')
    const { request } = review
    this.available(request.conversationId)
    check(!this.summarizing, 'busy')
    const controller = new AbortController()
    const { conversationId, profileId } = request
    this.summarizing = { stamp, conversationId, profileId, controller }
    try {
      const { preview, key, batch } = await this.prepare(request, true)
      check(this.review === review && preview.stamp === review.digest && key && batch, 'changed')
      check(edits ? !preview.summaryRequests : preview.summaryRequests, 'changed')
      const texts = edits ?? await generateBatch(batch, this.connections, controller.signal)
      check(!controller.signal.aborted && this.review === review, 'changed')
      const candidate = { key, texts, profileId }
      const ready = await this.prepare(request, true, candidate)
      check(!controller.signal.aborted && this.review === review && ready.key === key && !ready.preview.summaryRequests, 'changed')
      this.summaries = candidate
      return this.issueReview(ready.preview, request)
    } finally {
      this.summarizing = undefined
    }
  }

  decline(stamp: string) {
    if (this.review?.stamp === stamp) this.review = undefined
    if (this.summarizing?.stamp === stamp) this.summarizing.controller.abort()
  }

  private existing(request: StartRequest) {
    const attempt = this.store.byOperation(request.operationId)
    if (!attempt) return null
    check(attempt.requestHash === fingerprint(request), 'conflict')
    return identity(attempt)
  }

  private available(id: string) {
    check(!this.closing, 'restarted')
    check(!this.active.get(id)?.saveFailed, 'recovery')
    check(!this.active.has(id) && !this.store.hasOpen(id) && this.summarizing?.conversationId !== id, 'busy')
  }

  async start(request: StartRequest): Promise<AttemptRef> {
    const duplicate = this.existing(request)
    if (duplicate) return duplicate
    this.available(request.conversationId)
    const { preview, context, selectionAtStart, batch } = await this.prepare(request)
    // Metadata lookup is asynchronous. Recheck the operation and slot at the
    // commit boundary. No await is permitted between this check and the claim.
    const raced = this.existing(request)
    if (raced) return raced
    this.available(request.conversationId)
    const local = isLocal(preview.route.profile.id)
    if (local && !batch) {
      check(preview.stamp === request.stamp, 'changed')
    } else {
      check((local || request.confirmed) && this.review?.stamp === request.stamp, 'consent')
      const receipt = this.review
      this.review = undefined
      check(receipt.expires > Date.now() && receipt.digest === preview.stamp, 'changed')
    }
    const promptId = context.existingPrompt ?? randomUUID()
    const now = Date.now()
    const attempt: Attempt = {
      conversationId: request.conversationId, attemptId: randomUUID(), answerId: randomUUID(),
      operationId: request.operationId, requestHash: fingerprint(request), promptId,
      inputIds: preview.messages.filter(m => m.role !== 'system').flatMap(m => m.summaryOf ?? [m.id ?? promptId]),
      route: preview.route,
      status: 'pending', failure: null, reportedModel: null, createdAt: now, updatedAt: now
    }
    this.store.commit({
      attempt, selectionAtStart,
      newPrompt: context.existingPrompt ? null : { parentId: context.parentId, text: request.text }
    })
    const ref = identity(attempt)
    const live: Live = {
      profileId: request.profileId,
      model: request.model,
      catalogAt: attempt.route.catalogAt,
      progress: { ...ref, status: 'pending', text: '', failure: null, reportedModel: null },
      controller: new AbortController(), savedLength: 0, saveFailed: false
    }
    this.active.set(ref.conversationId, live)
    this.emit(live)
    // Strip all database identifiers at the provider boundary.
    const input = preview.messages.map(({ role, content }) => ({ role, content }))
    void this.dispatch(live, attempt, input, preview.messages.every(m => !m.summaryOf && m.role !== 'system'))
    return ref
  }

  private owns(live: Live) {
    return this.active.get(live.progress.conversationId) === live && isOpen(live.progress.status)
  }

  private async dispatch(live: Live, attempt: Attempt, input: Input[], reusable: boolean) {
    try {
      const events = this.connections.stream(attempt.route, input, live.controller.signal)
      for await (const event of events) {
        if (!this.owns(live)) return
        if (event.kind === 'end') {
          if (event.failure === 'reasoningRejected' && isLocal(live.profileId)) this.store.rejectEffort(attempt.route)
          const tokens = positive(event.inputTokens)
          if (tokens && event.status === 'completed' && tokens <= inputBudget(attempt.route)) {
            // IDs refer to the exact wire inputs only without summaries or
            // extra system guidance. Keep a bounded, session-only sample.
            if (reusable && attempt.inputIds.length === input.length) {
              if (this.usage.size >= 16) this.usage.delete(this.usage.keys().next().value!)
              this.usage.set(usageKey(attempt.route), { ids: attempt.inputIds, tokens })
            }
          }
          this.finish(live, event)
          return
        }
        if (event.reportedModel) live.progress.reportedModel = event.reportedModel
        if (event.text) this.append(live, event.text)
      }
      this.finish(live, { kind: 'end', status: 'interrupted', failure: 'disconnected' })
    } catch (error) {
      const failure = publicIssue(error, 'disconnected')
      if (failure === 'reasoningRejected' && isLocal(live.profileId) && this.owns(live)) this.store.rejectEffort(attempt.route)
      const lost = failure === 'disconnected' || failure === 'cloudOffline'
      this.finish(live, { kind: 'end', status: lost ? 'interrupted' : 'failed', failure })
    }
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
    if (live.progress.text.length - live.savedLength >= 4096) this.checkpoint(live)
    else live.checkpoint ??= setTimeout(() => this.checkpoint(live), 250)
  }

  private checkpoint(live: Live) {
    clearTimeout(live.checkpoint)
    live.checkpoint = undefined
    if (!this.owns(live)) return
    try {
      check(this.store.save(live.progress), 'storage')
      live.savedLength = live.progress.text.length
    } catch {
      this.finish(live, { kind: 'end', status: 'interrupted', failure: 'storage' })
      live.controller.abort()
    }
  }

  private finish(live: Live, end: End) {
    if (!this.owns(live)) return
    clearTimeout(live.uiTimer)
    clearTimeout(live.checkpoint)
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
    if (this.summarizing?.profileId === id) this.decline(this.summarizing.stamp)
    if (this.summaries?.profileId === id) this.summaries = undefined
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
    return { ...live.progress, sequence: this.sequence, saveFailed: live.saveFailed,
      ...(live.progress.failure && { catalogAt: live.catalogAt }),
      ...(live.progress.failure === 'reasoningRejected' && { reasoningRejected: { profileId: live.profileId, model: live.model } }),
      ...(live.progress.failure && accessDenied(live.progress.failure) && { invalidated: live.profileId }),
      ...(live.progress.failure === 'cloudModel' && { unavailable: { profileId: live.profileId, model: live.model } }) }
  }

  private emit(live: Live) {
    this.sequence++
    this.publish(this.change(live))
  }

  shutdown() {
    this.usage.clear()
    this.closing = true
    this.review = undefined
    this.summarizing?.controller.abort()
    this.summaries = undefined
    for (const live of this.active.values()) {
      live.controller.abort()
      this.finish(live, { kind: 'end', status: 'interrupted', failure: 'restarted' })
    }
  }
}
