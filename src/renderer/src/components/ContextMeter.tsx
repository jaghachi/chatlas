import { useMemo } from 'react'
import { ListCollapse, Pin, Sparkles } from 'lucide-react'
import { inputCost, measuredPrefix } from '../../../core/conversations'
import { inputBudget, framing } from '../../../core/capabilities'
import { runtimeEstimate } from '../../../core/runtime'
import { planContext, withEvidence } from '../../../core/contextPlan'
import type { RecallPlan } from '../../../core/library'
import type { RecallInputs, useDraftPlan } from './useDraftPlan'

export function ContextMeter({ snapshot, request, budget, draft, review, disabled, recalled }: Pick<RecallInputs, 'snapshot' | 'request' | 'budget'> & {
  draft: ReturnType<typeof useDraftPlan>; review: () => void; disabled: boolean; recalled?: RecallPlan
}) {
  const { view, live } = snapshot
  const available = budget ? inputBudget(budget) : 0
  const plan = useMemo(() => {
    if (!budget || !draft) return
    try {
      const { context, plan } = draft
      const ai = plan.messages.some(m => m.modelSummary)
      const measured = ai ? planContext({ ...context, auto: false, summaries: new Set() }, budget) : plan
      const combined = withEvidence(measured.messages,recalled)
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
      const estimate = measured.estimate + (recalled?.included.reduce((n,m) => n+m.estimate,0) ?? 0)
      if(request.runtime) {
        const total=runtimeEstimate(combined,budget)
        parts['Formatting and safety']+=Math.max(0,total-estimate)
        return {...plan,ai,estimate:total,parts,prefix}
      }
      return { ...plan, ai, estimate, parts, prefix }
    } catch {
      // A partial draft may be invalid. Send always verifies independently.
      return
    }
  }, [draft, request, budget, recalled])
  if (!plan || !budget) return <div className="context-meter">
    {live ? 'Reply in progress…' : budget === undefined ? 'Checking context limit…' :
      budget && available <= 0 ? 'Reply limit exceeds the context window. Lower it in model settings.' : 'Context estimate unavailable'}
  </div>
  const { estimate, ai } = plan
  const left = available - estimate
  const summarized = plan.messages.reduce((n, m) => n + (m.summaryOf?.length ?? 0), 0)
  const pins = view.pinned?.length ?? 0
  const detail = [
    `Estimated input ${estimate.toLocaleString()} of ${available.toLocaleString()} tokens · ${Math.max(0, left).toLocaleString()} left`,
    ...Object.entries(plan.parts).map(([label, tokens]) => label + ' · ' + tokens.toLocaleString()),
    plan.prefix && `Input includes ${plan.prefix.tokens.toLocaleString()} provider-counted tokens with framing`,
    `${budget.reserve.toLocaleString()} reserved for the reply · ${budget.context.toLocaleString()} total`,
    budget.maxInput && `Provider input allowance · ${budget.maxInput.toLocaleString()}`
  ].filter(Boolean).join('\n')
  return <div className={'context-meter' + (left < 0 && !ai ? ' over' : '')} title={detail}>
    <div className="token-track" role="meter" aria-label="Estimated context usage" aria-valuemin={0}
      aria-valuenow={Math.min(available, estimate)} aria-valuemax={available}
      aria-valuetext={`Estimated ${estimate} tokens ${ai ? 'before AI summary' : 'used'}, ${Math.abs(left)} ${left < 0 ? 'over budget' : 'left'}. ${detail}`}>
      <span style={{ width: Math.min(100, estimate / available * 100) + '%' }}/>
    </div>
    {ai ? <>
      <span>Est. {estimate.toLocaleString()} tokens before summary</span>
      <button className="context-stat review-summary" onClick={review} disabled={disabled} aria-label="Review AI summary">
        <Sparkles/>Review AI summary · {summarized}</button>
    </> : <>
      <span>Est. {estimate.toLocaleString()} tokens used · <strong>{Math.abs(left).toLocaleString()} {left < 0 ? 'over' : 'left'}</strong></span>
      {!!summarized && <span className="context-stat" title="Messages represented by local excerpts. Preview to read them.">
        <ListCollapse/>{summarized} summarized</span>}
    </>}
    {recalled?.pending && <button className="context-stat" onClick={review} disabled={disabled}
      title="No drafts are sent while typing. Retrieve memory on preview or send.">Memory pending</button>}
    {!!recalled?.included.length && <button className="context-stat" onClick={review} disabled={disabled}
      aria-label="Review project evidence">{recalled.included.length} recalled</button>}
    {!!pins && <span className="context-stat" title="Pinned messages always sent in full"><Pin/>{pins} pinned</span>}
  </div>
}
