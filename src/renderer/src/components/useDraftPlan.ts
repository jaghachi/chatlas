import { useContext, useEffect, useMemo, useState } from 'react'
import type { Catalog, ContextBudget, ContextInput, Result, Snapshot, TurnRequest, Tuning } from '../../../core/contracts'
import { buildContext, measureContext } from '../../../core/conversations'
import { inputBudget } from '../../../core/capabilities'
import { quotedMaterial, type CardRevision } from '../../../core/graph'
import type { RecallPlan } from '../../../core/library'
import { planContext, recallQuery } from '../../../core/contextPlan'
import { fillSummaries } from '../../../core/modelSummaries'
import { MaterialContent } from './canvasContexts'

// Fetch model metadata only on model/catalog changes. This budget lookup
// doesn't need draft text or consume a preview receipt.
export function useBudget(catalog: Catalog | undefined, model: string, revision?: number, tuning: Tuning = {}) {
  const { limit, context } = tuning
  const [result, setResult] = useState<{ catalog: Catalog; model: string; response: Result<ContextBudget>;
    revision?: number; limit?: number; context?: number }>()
  useEffect(() => {
    if (revision === -1 || !catalog?.profile.available || !catalog.models.includes(model) ||
        (catalog.studio && catalog.studio.active !== model)) return
    let active = true
    const update = (response: Result<ContextBudget>) => { if (active) setResult({ catalog, model, response, revision, limit, context }) }
    window.chatlas.budget({ profileId: catalog.profile.id, model, ...(limit && { limit }), ...(context && { context }) })
      .then(update, () => update({ ok: false, issue: 'unknownBudget' }))
    return () => { active = false }
  }, [catalog, model, revision, limit, context])
  return result && result.catalog === catalog && result.model === model && result.revision === revision &&
    result.limit === limit && result.context === context ? result.response : undefined
}

export interface RecallInputs {
  snapshot: Snapshot; request: TurnRequest; budget: ContextBudget | null | undefined
  projectOnly?: boolean; recallActive?: number; materials?: CardRevision[]
  saved?: ReadonlyMap<string, string> | null
}
type RecallEstimate = { plan?: RecallPlan; status: 'off' | 'unavailable' | 'loading' | 'ready' | 'error' }

export function draftContext(messages: Snapshot['messages'], request: TurnRequest, view: Snapshot['view'], materials?: CardRevision[]) {
  const evidence = request.materials?.map(ref => {
    const card = materials?.find(c => c.id === ref.id && c.revision === ref.revision)
    if (!card) throw new Error('Revision changed')
    return quotedMaterial(card, ref)
  })
  return buildContext(messages, request, view, true, evidence)
}

// Match Turns.prepare: decide which sources to shorten first, then fill each
// AI slot with the editor's saved text. Missing bodies have no known cost yet.
export function planDraft(context: ReturnType<typeof draftContext>, budget: ContextBudget, saved?: RecallInputs['saved']) {
  const plan = planContext(context, budget)
  const pending = new Set<string>()
  const texts = plan.messages.filter(m => m.modelSummary).map(m => {
    const id = m.summaryOf![0]!
    const text = saved?.get(id)
    if (text === undefined) pending.add(id)
    return text
  })
  if (texts.length === pending.size) return { ...plan, pending }
  const messages = fillSummaries(plan.messages, texts)
  return { messages, estimate: measureContext(messages, budget), pending }
}

// Both the meter and the map estimate recall against the local owner. Only
// Preview and Send can confirm the final plan, including any generated summaries.
export function useRecallEstimate({ snapshot, request, budget, recallActive, projectOnly, saved,
  materials = snapshot.graph?.materials }: RecallInputs): RecallEstimate {
  const { messages, view, live } = snapshot
  const off = (request.recall?.disabled || (!request.recall && request.placement)) ||
    (!recallActive && !request.recall?.include?.length && !request.recall?.external?.length)
  const key = !off && !live && budget && inputBudget(budget) > 0 && request.conversationId === snapshot.conversation.id ?
    JSON.stringify([request, view.pinned, view.autoSummary, view.summaryMode, snapshot.graph?.revision,
      snapshot.sequence, snapshot.conversation.projectId, budget, recallActive, projectOnly]) : ''
  // Keep large immutable histories and loaded card revisions out of JSON. A
  // fresh token prevents an old result flashing when a user restores a draft.
  const token = useMemo(() => Symbol(), [key, messages, saved, request.materials?.length ? materials : undefined])
  const [local, setLocal] = useState<{ token: symbol; plan?: RecallPlan }>()
  useEffect(() => {
    if (!key || !budget) return
    let active = true
    const timer = setTimeout(async () => {
      try {
        const context = draftContext(messages, request, view, materials)
        const { messages: prepared } = planDraft(context, budget, saved)
        const result = await window.chatlas.estimateRecall({ ...recallQuery(request, context, prepared, budget), projectOnly })
        if (active) setLocal({ token, plan: result.ok ? result.value : undefined })
      } catch {
        if (active) setLocal({ token })
      }
    }, 180)
    return () => { active = false; clearTimeout(timer) }
  }, [token])
  if (off) return { status: 'off' }
  if (!key) return { status: 'unavailable' }
  if (local?.token !== token) return { status: 'loading' }
  return local.plan ? { status: 'ready', plan: local.plan } : { status: 'error' }
}

export function useDraftPlan(snapshot: Snapshot | null | undefined, request: TurnRequest, budget?: ContextBudget | null,
  saved?: RecallInputs['saved']) {
  const materials = useContext(MaterialContent)?.versions ?? snapshot?.graph?.materials
  return useMemo(() => {
    if (!snapshot || snapshot.live || !budget || inputBudget(budget) <= 0) return
    try {
      const context = draftContext(snapshot.messages, request, snapshot.view, materials)
      const plan = planDraft(context, budget, saved)
      // The picker shows the exact excerpt from the plan, including any
      // adjacent messages grouped together by automatic shortening.
      const summaries = new Map<string, ContextInput>()
      for (const m of plan.messages) for (const id of m.summaryOf ?? []) summaries.set(id, m)
      return { ...plan, summaries: summaries.size ? summaries : undefined }
    } catch {
      // A partial draft may be invalid. Send always verifies independently.
      return
    }
  }, [snapshot, request, budget, materials, saved])
}
