import { useContext, useEffect, useMemo, useState } from 'react'
import { MaterialContent } from './MaterialNode'
import { ListCollapse, Pin, Sparkles } from 'lucide-react'
import type { Catalog, ContextBudget, Result, Snapshot, TurnRequest, Tuning } from '../../../core/contracts'
import { buildContext, inputCost, measuredPrefix } from '../../../core/conversations'
import { inputBudget, framing } from '../../../core/capabilities'
import { runtimeEstimate } from '../../../core/runtime'
import { quotedMaterial } from '../../../core/graph'
import type { RecallPlan } from '../../../core/library'
import { planContext,recallQuery,withEvidence } from '../../../core/contextPlan'

// Fetch model metadata only on model/catalog changes. Draft text never crosses
// the bridge for the meter, and a measurement cannot consume a preview receipt.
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

export function ContextMeter({ snapshot, request, budget, review, disabled, recallActive,projectOnly }: {
  projectOnly?:boolean
  recallActive?:number
  snapshot: Snapshot; request: TurnRequest; budget: ContextBudget | null | undefined
  review: () => void; disabled: boolean
}) {
  const { messages, view, live } = snapshot
  const materials=useContext(MaterialContent)?.versions ?? snapshot.graph?.materials
  const [local,setLocal] = useState<{ key:string; plan:RecallPlan }>()
  const recallKey = !live && budget && (recallActive || request.recall?.include?.length) && !request.recall?.disabled ?
    JSON.stringify([request,view.pinned,view.autoSummary,view.summaryMode,snapshot.graph?.revision,budget,recallActive]) : ''
  useEffect(() => {
    if (!recallKey || !budget) return
    let active = true
    // Debounce this local-only lookup. There is no provider access here.
    const timer = setTimeout(() => {
      try {
        const evidence = request.materials?.map(ref => quotedMaterial(materials?.find(m => m.id===ref.id &&
          m.revision===ref.revision)!,ref))
        const context = buildContext(messages,request,view,true,evidence)
        const { messages:prepared } = planContext(context,budget)
        void window.chatlas.estimateRecall({ ...recallQuery(request,context,prepared,budget),projectOnly }).then(result => {
          if (active && result.ok) setLocal({ key:recallKey,plan:result.value })
        })
      } catch { /* The send-time checks show any validation failure. */ }
    },180)
    return () => { active=false; clearTimeout(timer) }
  },[recallKey,materials])
  const recalled = local?.key === recallKey ? local.plan : undefined
  const available = budget ? inputBudget(budget) : 0
  const plan = useMemo(() => {
    if (!budget || available <= 0 || live) return
    try {
      const evidence = request.materials?.map(ref => {
        const card = materials?.find(c => c.id === ref.id && c.revision === ref.revision)
        if (!card) throw new Error('Revision changed')
        return quotedMaterial(card, ref)
      })
      const context = buildContext(messages, request, view, true, evidence)
      const plan = planContext(context, budget)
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
  }, [messages, view, request, budget, available, live, materials,recalled])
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
    {!!recalled?.included.length && <button className="context-stat" onClick={review} disabled={disabled}
      aria-label="Review project evidence">{recalled.included.length} recalled</button>}
    {!!pins && <span className="context-stat" title="Pinned messages always sent in full"><Pin/>{pins} pinned</span>}
  </div>
}
