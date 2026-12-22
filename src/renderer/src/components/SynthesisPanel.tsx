import { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { inputCost } from '../../../core/conversations'
import { publicIssue } from '../../../core/errors'
import { operations, refOf, type SynthesisInput, type SynthesisReview } from '../../../core/graph'
import { unwrap, type Workspace } from '../workspace'
import type { Organization } from '../organization'
import { nameOf, usable, type Canvas } from './useCanvas'

export function SynthesisPanel({ canvas:c, org, workspace:w }: { canvas:Canvas; org:Organization; workspace:Workspace }) {
  const api = window.chatlas
  const [operation,setOp] = useState(c.operation)
  const [method,setMethod] = useState<SynthesisInput['method']>(operation === 'Review now' ? 'model' : 'extract')
  const [model,setModel] = useState(org.model)
  const [prompt,setPrompt] = useState('')
  const [review,setReview] = useState<SynthesisReview>()
  const [title,setTitle] = useState('')
  const [text,setText] = useState('')
  const [error,setError] = useState('')
  const [state,setState] = useState('')
  const [parts,setParts] = useState(0)
  const [retry,setRetry] = useState(false)
  const [extra,setExtra] = useState('')
  const mounted = useRef(true)
  const stamp = useRef('')
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (stamp.current) void api.cancelCard(stamp.current)
    }
  },[])
  useEffect(() => {
    if (state !== 'Generating' || !review) return
    const timer = setInterval(async () => {
      const n = await api.cardProgress(review.stamp)
      if (n.ok) setParts(n.value)
    },400)
    return () => clearInterval(timer)
  },[state,review])
  function move(i: number, n: number) {
    const next = [...c.picked]
    next.splice(n,0,...next.splice(i,1))
    c.pick(next)
  }
  function clear() {
    if (stamp.current) void api.cancelCard(stamp.current)
    stamp.current = ''
    setReview(undefined); setError(''); setRetry(false); setParts(0); setText('')
  }
  async function run(step: 'Planning'|'Generating'|'Saving') {
    if (state) return
    setState(step); setError('')
    try {
      if (step === 'Saving' && review) {
        const graph = unwrap(await api.saveCard({ stamp:review.stamp, title:title.trim(), text, box:c.box() }))
        stamp.current = ''
        c.created(graph)
        return
      }
      const result = step === 'Generating' && review ? unwrap(await api.generateCard({ stamp:review.stamp,confirmed:true })) :
        unwrap(await api.synthesis({
          conversationId:c.chat, sources:c.picked.map(id => refOf(c.items.get(id)!)), operation,
          ...(operation === 'Review now' && c.inspect && c.graph?.materials.find(m => m.id === c.inspect)?.kind === 'reviewer' &&
            { reviewer:refOf(c.items.get(c.inspect)!) }),
          ...(operation === 'Custom prompt' && { custom:prompt }), profileId:w.profileId, model:model || 'offline',
          ...(model === org.model && org.tuning.context && { context:org.tuning.context }), method
        }))
      if (!mounted.current) { void api.cancelCard(result.stamp); return }
      stamp.current = result.stamp
      setReview(result)
      if (result.result) {
        setTitle(operation === operations[0] ? 'Summary' : operation)
        setText(result.result)
      }
    } catch (e) {
      if (step === 'Generating' && !stamp.current) return
      setError(issues[publicIssue(e)])
      if (step === 'Generating') setRetry(true)
    } finally { setState('') }
  }
  const sources = c.picked.map(id => c.items.get(id)).filter(i => !!i && usable(i))
  const cost = (content:string) => inputCost({ role:'user',content })
  const total = sources.reduce((sum,item) => sum + (item ? cost('body' in item ? item.body : item.text) : 0),0)
  const profile = review?.route?.profile ?? w.profile
  const batches = review?.batches.length ?? 0
  return <><div className="work-body">
    {!review ? <>
      <div className="time-buttons"><select aria-label="Operation" value={operation} onChange={e => setOp(e.target.value as typeof operation)}>
        {operations.map(label => <option key={label}>{label}</option>)}</select>
        <select aria-label="Summary method" value={method} onChange={e => setMethod(e.target.value as typeof method)}>
          <option value="extract">Local excerpts · Offline</option><option value="model">Model generation</option></select>
        {method === 'model' && <select aria-label="Generation model" value={model} onChange={e => setModel(e.target.value)}>
          {w.catalog?.models.map(m => <option key={m}>{m}</option>)}</select>}</div>
      {operation === 'Custom prompt' && <textarea aria-label="Custom prompt" value={prompt} onChange={e => setPrompt(e.target.value)} maxLength={4000}/>}
      <div className="time-buttons"><strong>{sources.length} sources · ~{total.toLocaleString()} input tokens</strong>
        <select aria-label="Add source" value={extra} onChange={e => { c.toggle(e.target.value); setExtra('') }}>
          <option value="" disabled>Add source…</option>
          {[...c.items].filter(([id,item]) => usable(item) && !c.picked.includes(id)).map(([id,item]) =>
            <option key={id} value={id}>{nameOf(item)}</option>)}</select></div>
      <p>Only listed sources enter this job, in the order shown. Originals stay on the canvas. Decisions remain proposals.</p>
      <div className="source-list">{c.picked.map((id,i) => {
        const item = c.items.get(id)
        return <div key={id}><details><summary>{nameOf(item)}{item && 'parentId' in item &&
          ' · ' + (item.parentId ? 'After #' + (c.items.get(item.parentId) as { ordinal:number })?.ordinal : 'Root')}
          {c.selection.pinned.has(id) && ' · Pinned'}</summary>
          {item && <pre>{'body' in item ? item.body : item.text}</pre>}</details>
          <button aria-label={'Move source ' + (i+1) + ' up'} disabled={!i} onClick={() => move(i,i-1)}><ArrowUp/></button>
          <button aria-label={'Move source ' + (i+1) + ' down'} disabled={i === c.picked.length-1} onClick={() => move(i,i+1)}><ArrowDown/></button>
          <button aria-label={'Exclude source ' + (i+1)} onClick={() => c.toggle(id)}><X/></button></div>
      })}</div>
      {method === 'extract' && <p>Local excerpts retain up to 540 characters per source. Choose model generation for analysis.</p>}
    </> : <>
      <strong>{operation} · Template 1 · {review.originals.length} sources</strong>
      {review.route ? <><p>{profile?.label} · {profile?.account} · {review.route.model} · {profile?.destination} · {profile?.usage}</p>
        <p>{batches} batch{batches === 1 ? '' : 'es'}{batches > 1 && ' plus one final reduction if the results fit'} ·
          ~{review.batches.reduce((n,s) => n + cost(s) + cost(review.instructions),0).toLocaleString()} input tokens before reduction.
          Estimates exclude generated text and do not establish billing.</p>
        <details><summary>Exact generation input</summary><pre>{review.instructions}</pre>
          {review.batches.map((s,i) => <pre key={i}>{s}</pre>)}</details></> :
        <details><summary>Originals · Local excerpts only</summary>
          {review.originals.map((s,i) => <pre key={i}>{s.label + '\n' + s.text}</pre>)}</details>}
      {review.result && <>
        <input aria-label="Summary title" value={title} onChange={e => setTitle(e.target.value)} maxLength={160}/>
        <textarea aria-label="Reviewed summary" rows={9} value={text} onChange={e => setText(e.target.value)} maxLength={200000}/>
        <p>Estimated input · {total.toLocaleString()} before → {cost(text).toLocaleString()} after, plus framing and applicable pins.
          Review decisions and missing details. Saving makes no request.</p>
      </>}
    </>}
    {error && <div role="alert">{error}</div>}
  </div>
  <footer><span role="status">{state || c.notice}{state === 'Generating' && ' · ' + parts + ' / ' + batches}</span>
    {review && state !== 'Generating' && <button disabled={!!state} onClick={clear}>Change sources</button>}
    {!review ? <button className="primary" disabled={!sources.length || sources.length !== c.picked.length || !!state ||
      (operation === 'Custom prompt' && !prompt.trim()) || (method === 'model' && (!model || !w.catalog?.models.includes(model)))}
      onClick={() => void run('Planning')}>Review inputs</button> :
      state === 'Generating' ? <button onClick={clear}>Stop</button> :
      review.result ? <button className="primary" disabled={!text.trim() || !title.trim() || !!state || text.length > 200000}
        onClick={() => void run('Saving')}>Save as summary node</button> :
      <button className="primary" disabled={!!state} onClick={() => void run('Generating')}>
        {retry ? 'Retry remaining work' : 'Approve and generate'}</button>}
  </footer></>
}
