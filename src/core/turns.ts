import { createHash, randomUUID } from 'node:crypto'
import { buildContext } from './conversations'
import { planContext } from './contextPlan'
import { type Connections, type StreamEvent } from './connections'
import { check, publicIssue } from './errors'
import { isLocal, isOpen, type AttemptRef, type Change, type Input, type Preview,
  type Snapshot, type StartRequest, type TurnRequest } from './contracts'
import type { Attempt, Progress, Repository } from './repository'

type End = Extract<StreamEvent, { kind: 'end' }>
interface Live {
  profileId: string
  progress: Progress
  controller: AbortController
  uiTimer?: ReturnType<typeof setTimeout>
  checkpoint?: ReturnType<typeof setTimeout>
  savedLength: number
  saveFailed: boolean
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const identity = ({ conversationId, attemptId, answerId }: AttemptRef): AttemptRef =>
  ({ conversationId, attemptId, answerId })

function fingerprint(r: TurnRequest) {
  return hash([r.conversationId, r.action, r.targetId, r.text, r.profileId, r.model, r.tuning,
    ...(r.contextIds === undefined ? [] : [r.contextIds]),
    ...(r.summaryIds === undefined ? [] : [{ summaryIds: r.summaryIds }])])
}

export class Turns {
  private readonly active = new Map<string, Live>()
  // A direct send and an optional preview both bind a single-use receipt
  // to the actual history, account, catalog version and model.
  private review?: { stamp: string; digest: string; expires: number }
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

  private async prepare(request: TurnRequest) {
    const { messages, conversation, view } = this.store.read(request.conversationId)
    // Validate locally before even asking for model metadata.
    const context = buildContext(messages, request, view)
    const route = await this.connections.resolve(request.profileId, request.model)
    if (request.tuning) {
      const { instructions: _instructions, ...settings } = request.tuning
      const local = isLocal(route.profile.id)
      check(route.profile.id !== 'unsloth' || (settings.topK ?? 0) <= 100, 'tuning')
      check(!settings.effort || route.efforts?.includes(settings.effort), 'tuning')
      check(local || settings.topK === undefined, 'tuning')
      check(local || route.model.startsWith('gpt-4') ||
        (settings.temperature === undefined && settings.topP === undefined), 'tuning')
      if (settings.limit) {
        check(settings.limit < route.context, 'budget')
        route.reserve = settings.limit
      }
      route.tuning = settings
    }
    const plan = planContext(context, route)
    check(plan.estimate + route.reserve <= route.context, 'budget')
    const stamp = hash([fingerprint(request), plan.messages, route, plan.estimate, context.auto])
    const preview: Preview = { ...plan, route, stamp }
    return { preview, context, selectionAtStart: conversation.selectedId }
  }

  async preview(request: TurnRequest) {
    const { preview } = await this.prepare(request)
    this.review = undefined
    if (isLocal(preview.route.profile.id)) return preview
    const stamp = hash(randomUUID())
    this.review = { stamp, digest: preview.stamp, expires: Date.now() + 10 * 60_000 }
    return { ...preview, stamp }
  }

  decline(stamp: string) {
    if (this.review?.stamp === stamp) this.review = undefined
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
    check(!this.active.has(id) && !this.store.hasOpen(id), 'busy')
  }

  async start(request: StartRequest): Promise<AttemptRef> {
    const duplicate = this.existing(request)
    if (duplicate) return duplicate
    this.available(request.conversationId)
    const { preview, context, selectionAtStart } = await this.prepare(request)
    // Metadata lookup is asynchronous. Recheck the operation and slot at the
    // commit boundary. No await is permitted between this check and the claim.
    const raced = this.existing(request)
    if (raced) return raced
    this.available(request.conversationId)
    if (isLocal(preview.route.profile.id)) {
      check(preview.stamp === request.stamp, 'changed')
    } else {
      check(request.confirmed && this.review?.stamp === request.stamp, 'consent')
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
      progress: { ...ref, status: 'pending', text: '', failure: null, reportedModel: null },
      controller: new AbortController(), savedLength: 0, saveFailed: false
    }
    this.active.set(ref.conversationId, live)
    this.emit(live)
    // Strip all database identifiers at the provider boundary.
    const input = preview.messages.map(({ role, content }) => ({ role, content }))
    void this.dispatch(live, attempt, input)
    return ref
  }

  private owns(live: Live) {
    return this.active.get(live.progress.conversationId) === live && isOpen(live.progress.status)
  }

  private async dispatch(live: Live, attempt: Attempt, input: Input[]) {
    try {
      const events = this.connections.stream(attempt.route, input, live.controller.signal)
      for await (const event of events) {
        if (!this.owns(live)) return
        if (event.kind === 'end') {
          this.finish(live, event)
          return
        }
        if (event.reportedModel) live.progress.reportedModel = event.reportedModel
        if (event.text) this.append(live, event.text)
      }
      this.finish(live, { kind: 'end', status: 'interrupted', failure: 'disconnected' })
    } catch (error) {
      const failure = publicIssue(error, 'disconnected')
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
    return { ...live.progress, sequence: this.sequence, saveFailed: live.saveFailed }
  }

  private emit(live: Live) {
    this.sequence++
    this.publish(this.change(live))
  }

  shutdown() {
    this.closing = true
    for (const live of this.active.values()) {
      live.controller.abort()
      this.finish(live, { kind: 'end', status: 'interrupted', failure: 'restarted' })
    }
  }
}
