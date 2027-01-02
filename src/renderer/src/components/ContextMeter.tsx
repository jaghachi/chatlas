import { useMemo } from 'react'
import { ListCollapse, Pin, Sparkles } from 'lucide-react'
import { inputCost, measureContext, measuredPrefix } from '../../../core/conversations'
import { inputBudget, framing } from '../../../core/capabilities'
import { runtimeEstimate } from '../../../core/runtime'
import { withEvidence } from '../../../core/contextPlan'
import type { RecallPlan } from '../../../core/library'
import type { RecallInputs, useDraftPlan } from './useDraftPlan'
import type { useInlinePreview } from './useInlinePreview'

export function ContextMeter({ snapshot, request, budget, draft, review, disabled, recalled, inline, showMemory }: Pick<RecallInputs, 'snapshot' | 'request' | 'budget'> & {
  draft: ReturnType<typeof useDraftPlan>; review: () => void; disabled: boolean; recalled?: RecallPlan
  inline: ReturnType<typeof useInlinePreview>; showMemory: () => void
}) {
  const { view, live } = snapshot
  const available = budget ? inputBudget(budget) : 0
  const plan = useMemo(() => {
    if (!budget || !draft) return
    try {
      const combined = inline.data?.messages ?? withEvidence(draft.messages, recalled)
      const prefix = measuredPrefix(combined, budget)
      const parts = { Instructions: 0, History: 0, 'Selected context': 0, Draft: 0,
        'Formatting and safety': framing.safety + (prefix ? 0 : budget.overhead) }
      if (prefix) parts[request.contextIds ? 'Selected context' : 'History'] = prefix.tokens
      combined.forEach((m, i) => {
        if (i < (prefix?.ids.length ?? 0)) return
        const group = m.role === 'system' ? 'Instructions' : i === combined.length - 1 ? 'Draft' :
          m.source || m.evidence || m.pinned || request.contextIds || m.summaryOf ? 'Selected context' : 'History'
        parts[group] += inputCost(m) - framing.message
        parts['Formatting and safety'] += framing.message
      })
      const total = inline.data ? measureContext(combined, budget) :
        draft.estimate + (recalled?.included.reduce((sum, m) => sum + m.estimate, 0) ?? 0)
      const estimate = inline.data?.estimate ?? (request.runtime ? runtimeEstimate(combined, budget) : total)
      parts['Formatting and safety'] += estimate - total
      return { estimate, parts, prefix }
    } catch {
      // A partial draft may be invalid. Send always verifies independently.
      return
    }
  }, [draft, request, budget, recalled, inline.data])
  if (!plan || !budget || !draft) return <div className="context-meter">
    {live ? 'Reply in progress…' : budget === undefined ? 'Checking context limit…' :
      budget && available <= 0 ? 'Reply limit exceeds the context window. Lower it in model settings.' : 'Context estimate unavailable'}
  </div>
  const { estimate } = plan
  const left = available - estimate
  const summarized = draft.summaries?.size ?? 0
  const ai = draft.messages.some(m => m.modelSummary)
  const pending = draft.pending.size
  const remaining = pending ? `+ ${pending} pending ${pending === 1 ? 'summary' : 'summaries'}` :
    `${Math.abs(left).toLocaleString()} ${left < 0 ? 'over' : 'left'}`
  const pins = view.pinned?.length ?? 0
  const detail = [
    `Estimated input ${estimate.toLocaleString()} of ${available.toLocaleString()} tokens · ${remaining}`,
    pending && 'The estimate excludes pending AI summary text.',
    ...Object.entries(plan.parts).map(([label, tokens]) => label + ' · ' + tokens.toLocaleString()),
    plan.prefix && `Input includes ${plan.prefix.tokens.toLocaleString()} provider-counted tokens with framing`,
    `${budget.reserve.toLocaleString()} reserved for the reply · ${budget.context.toLocaleString()} total`,
    budget.maxInput && `Provider input allowance · ${budget.maxInput.toLocaleString()}`
  ].filter(Boolean).join('\n')
  return <div className={'context-meter' + (left < 0 ? ' over' : '')} title={detail}>
    <div className="token-track" role="meter" aria-label="Estimated context usage" aria-valuemin={0}
      aria-valuenow={Math.min(available, estimate)} aria-valuemax={available}
      aria-valuetext={detail}>
      <span style={{ width: Math.min(100, estimate / available * 100) + '%' }}/>
    </div>
    <span>Est. {estimate.toLocaleString()} tokens{!pending && ' used ·'} <strong>{remaining}</strong></span>
    {ai ?
      <button className="context-stat review-summary" onClick={review} disabled={disabled} aria-label="Review AI summary">
        <Sparkles/>Review AI summary · {summarized}</button>
      : !!summarized && <span className="context-stat" title="Messages represented by local excerpts. Preview to read them.">
        <ListCollapse/>{summarized} summarized</span>}
    {inline.loading ? <span role="status">Checking GBrain…</span> :
      inline.data ? <button className="context-stat" onClick={showMemory} disabled={disabled}
        aria-label="Show GBrain evidence">{recalled?.included.length ?? 0} recalled</button> :
      recalled?.pending || inline.available ? <button className="context-stat" onClick={showMemory} disabled={disabled || !inline.available}
        title="Check GBrain for this draft. Typing stays local.">{inline.available ? 'Load memory' : 'Memory on send'}</button> :
      !!recalled?.included.length && <button className="context-stat" onClick={review} disabled={disabled}
        aria-label="Review project evidence">{recalled.included.length} recalled</button>}
    {!!pins && <span className="context-stat" title="Pinned messages always sent in full"><Pin/>{pins} pinned</span>}
  </div>
}
