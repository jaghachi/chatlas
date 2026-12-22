import { useEffect, useMemo, useState } from 'react'
import { ListCollapse, Pin, Sparkles } from 'lucide-react'
import type { Catalog, ContextBudget, Snapshot, TurnRequest } from '../../../core/contracts'
import { buildContext } from '../../../core/conversations'
import { planContext } from '../../../core/contextPlan'

// Fetch model metadata only on model/catalog changes. Draft text never crosses
// the bridge for the meter, and a measurement cannot consume a preview receipt.
export function useBudget(catalog: Catalog | undefined, model: string) {
  const [result, setResult] = useState<{ catalog: Catalog; model: string; budget: ContextBudget | null }>()
  useEffect(() => {
    if (!catalog?.models.includes(model) || (catalog.studio && catalog.studio.active !== model)) return
    let active = true
    const update = (budget: ContextBudget | null) => { if (active) setResult({ catalog, model, budget }) }
    window.chatlas.budget({ profileId: catalog.profile.id, model })
      .then(response => update(response.ok ? response.value : null), () => update(null))
    return () => { active = false }
  }, [catalog, model])
  return result && result.catalog === catalog && result.model === model ? result.budget : undefined
}

export function ContextMeter({ snapshot, request, budget, review, disabled }: {
  snapshot: Snapshot; request: TurnRequest; budget: ContextBudget | null | undefined
  review: () => void; disabled: boolean
}) {
  const { messages, view, live } = snapshot
  const reserve = request.tuning?.limit ?? budget?.reserve ?? 0
  const available = (budget?.context ?? 0) - reserve
  const plan = useMemo(() => {
    if (!budget || available <= 0 || live) return
    try {
      const context = buildContext(messages, request, view, true)
      const limits = { ...budget, reserve }
      const plan = planContext(context, limits)
      const ai = plan.messages.some(m => m.modelSummary)
      const estimate = ai ? planContext({ ...context, auto: false, summaries: new Set() }, limits).estimate : plan.estimate
      return { ...plan, ai, estimate }
    } catch {
      // A partial draft may be invalid. Send always verifies independently.
      return
    }
  }, [messages, view, request, budget, reserve, available, live])
  if (!plan || !budget) return <div className="context-meter">
    {live ? 'Reply in progress…' : budget === undefined ? 'Checking context limit…' :
      budget && available <= 0 ? 'Reply limit exceeds the context window. Lower it in model settings.' : 'Context estimate unavailable'}
  </div>
  const { estimate, ai } = plan
  const left = available - estimate
  const summarized = plan.messages.reduce((n, m) => n + (m.summaryOf?.length ?? 0), 0)
  const pins = view.pinned?.length ?? 0
  const detail = `Conservative estimate including formatting and instructions. ${available.toLocaleString()} input tokens available · ` +
    `${reserve.toLocaleString()} reserved for the reply · ${budget.context.toLocaleString()} total`
  return <div className={'context-meter' + (left < 0 && !ai ? ' over' : '')} title={detail}>
    <div className="token-track" role="meter" aria-label="Estimated context usage" aria-valuemin={0}
      aria-valuenow={Math.min(available, estimate)} aria-valuemax={available}
      aria-valuetext={`Estimated ${estimate} tokens ${ai ? 'before AI summary' : 'used'}, ${Math.abs(left)} ${left < 0 ? 'over budget' : 'left'}. ${detail}`}>
      <span style={{ width: Math.min(100, estimate / available * 100) + '%' }}/>
    </div>
    {ai ? <>
      <span>≤ {estimate.toLocaleString()} tokens before summary</span>
      <button className="context-stat review-summary" onClick={review} disabled={disabled} aria-label="Review AI summary">
        <Sparkles/>Review AI summary · {summarized}</button>
    </> : <>
      <span>≤ {estimate.toLocaleString()} tokens used · <strong>{Math.abs(left).toLocaleString()} {left < 0 ? 'over' : 'left'}</strong></span>
      {!!summarized && <span className="context-stat" title="Messages represented by local excerpts. Preview to read them.">
        <ListCollapse/>{summarized} summarized</span>}
    </>}
    {!!pins && <span className="context-stat" title="Pinned messages always sent in full"><Pin/>{pins} pinned</span>}
  </div>
}
