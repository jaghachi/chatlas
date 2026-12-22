import { useEffect, useState } from 'react'
import { issues } from '../../../core/contracts'
import type { ReplayPlan, ReplayResult } from '../../../core/graph'
import { unwrap, type Workspace } from '../workspace'
import { nameOf, type Canvas } from './useCanvas'

export function RefreshPanel({ canvas:c, workspace:w }: { canvas:Canvas; workspace:Workspace }) {
  const [plan,show] = useState<ReplayPlan>()
  const [results,display] = useState<ReplayResult[]>()
  const [busy,setBusy] = useState(false)
  const api = window.chatlas
  const refreshed = [...c.items.values()].filter(m => 'kind' in m ? !!m.recipe : m.role === 'assistant' && m.status === 'completed')
  const ids = refreshed.filter(m => c.picked.includes(m.id)).map(m => m.id)
  useEffect(() => () => { if (plan) void api.cancelRefresh(plan.stamp) },[plan])
  async function run() {
    setBusy(true)
    w.setIssue(null)
    try {
      if (!plan) { show(unwrap(await api.planRefresh({ conversationId:c.chat,ids }))); return }
      display(unwrap(await api.runRefresh({ stamp:plan.stamp,confirmed:true })))
      await w.open(c.chat)
    } catch (e) { w.report(e) }
    finally { setBusy(false) }
  }
  return <><div className="work-body">
    <p>Refresh only the checked items, once each in dependency order. Unchecked sources keep their saved wording.
      New revisions and answer siblings keep the original results. No tool actions or debates run.</p>
    {!plan ? <div className="source-list">{refreshed.map(m => <div key={m.id}>
      <label><input type="checkbox" checked={ids.includes(m.id)} onChange={() => c.toggle(m.id)}/>{nameOf(m)}</label>
      {c.graph?.stale[m.id] && <strong>Out of date</strong>}</div>)}</div> :
      <div className="source-list">{plan.steps.map((step,i) => {
        const row = results?.[i]
        return <div key={step.id}><details><summary>{i+1}. {step.title} · {step.requests} requests · {step.route ?
          step.route.profile.label + ' · ' + step.route.model + ' · ' + step.route.profile.destination + ' · ' + step.route.profile.usage :
          'Offline'}</summary>
          {step.sources.map(ref => <p key={ref.id}>{nameOf(c.items.get(ref.id))} · {ref.fixed ? 'Fixed' : 'Follow selected refresh'}</p>)}
        </details>
          {row?.blocked ? 'Blocked' : row?.issue ? issues[row.issue] : row?.output ? 'Saved' : ''}
          {row?.recovery && <button onClick={() => void api.recoverRefresh(row.recovery!).then(unwrap).then(graph => {
            w.applyGraph(c.chat,graph)
            display(results!.map(s => s !== row ? s : { id:s.id, output:{ id:s.id,revision:graph.cards[s.id]!.revision } }))
          }).catch(c.report)}>Retry save only</button>}
        </div>
      })}</div>}
    {plan && <p>Maximum {plan.steps.reduce((n,s) => n+s.requests,0)} model requests. A changed route or larger batch needs a new preview.
      Model output can change even when you use the same settings.</p>}
  </div>
  <footer>
    {plan && !busy && <button onClick={() => { show(undefined); display(undefined) }}>Change selection</button>}
    {busy && plan && <button onClick={() => void api.cancelRefresh(plan.stamp)}>Stop refresh</button>}
    {results ? <button onClick={c.close}>Done</button> :
      <button disabled={busy || !ids.length || !!w.snapshot?.live} className="primary" onClick={() => void run()}>
        {busy ? 'Working…' : plan ? 'Approve refresh' : 'Preview refresh'}</button>}
  </footer></>
}
