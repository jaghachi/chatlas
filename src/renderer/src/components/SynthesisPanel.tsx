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
  const [ids,setIds] = useState(c.synthesisIds)
  const [operation,setOp] = useState(c.operation)
  const [method,setMethod] = useState<SynthesisInput['method']>(operation === 'Review now' ? 'model' : 'extract')
  const [model,setModel] = useState(org.model)
  const [prompt,setPrompt] = useState('')
  const [review,setReview] = useState<SynthesisReview>()
  const [confirmed,confirm]=useState(false)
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
    const next = [...ids]
    next.splice(n,0,...next.splice(i,1))
    setIds(next)
  }
  function clear() {
    confirm(false)
    if (stamp.current) void api.cancelCard(stamp.current)
    stamp.current = ''
    setReview(undefined); setError(''); setRetry(false); setParts(0); setText('')
  }
  const removing=c.destructive!==undefined
  const deletable=ids.filter(id=>c.graph?.cards[id] || c.drafts.prompt(id))
  const cards=deletable.filter(id=>c.graph?.cards[id])
  const drafts=ids.flatMap((id,index)=>{
    const item=c.drafts.prompt(id)
    return item?[{id,text:item.text,index}]:[]
  })
  const sources=ids.filter(c.eligible)
  async function run(step: 'Planning'|'Generating'|'Saving') {
    if (state) return
    setState(step); setError('')
    try {
      if (step === 'Saving' && review) {
        if (removing && (!confirmed || !deletable.length || c.destructive!==(c.graph?.revision ?? 0) ||
          JSON.stringify(review.input.drafts ?? [])!==JSON.stringify(drafts))) {setError(issues.changed);return}
        const graph = unwrap(await api.saveCard({ stamp:review.stamp, title:title.trim(), text, box:c.box(),
          ...(removing && {remove:{ids:cards,...(drafts.length && {draftIds:drafts.map(d=>d.id)}),
            expected:c.destructive!,confirmed:true as const}}) }))
        if(removing) {c.drafts.batch(deletable,'delete',graph);c.pick([])}
        stamp.current = ''
        c.created(graph)
        return
      }
      const result = step === 'Generating' && review ? unwrap(await api.generateCard({ stamp:review.stamp,confirmed:true })) :
        unwrap(await api.synthesis({
          conversationId:c.chat, sources:ids.flatMap(id => c.items.has(id)?[refOf(c.items.get(id)!)]:[]), operation,
          ...(drafts.length && {drafts}),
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
  const cost = (content:string) => inputCost({ role:'user',content })
  const total=sources.reduce((sum,id)=>{
    const item=c.items.get(id)
    return sum+cost(item?('body' in item?item.body:item.text):c.drafts.prompt(id)!.text)
  },0)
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
        <select aria-label="Add source" value={extra} onChange={e => { setIds([...ids,e.target.value]); setExtra('') }}>
          <option value="" disabled>Add source…</option>
          {[...c.items].filter(([id,item]) => usable(item) && !ids.includes(id)).map(([id,item]) =>
            <option key={id} value={id}>{nameOf(item)}</option>)}</select></div>
      <p>Only listed sources enter this job, in the order shown. {removing?'Review the originals before removal. Protected messages stay.':'Originals stay on the canvas.'} Decisions remain proposals.</p>
      {!!drafts.length && <p>Unsent prompts supply their current text. Only the reviewed result and source labels are saved for these inputs.</p>}
      <div className="source-list">{ids.map((id,i) => {
        const item = c.items.get(id)
        return <div key={id}><details><summary>{c.label(id)}{item && 'parentId' in item &&
          ' · ' + (item.parentId ? 'After #' + (c.items.get(item.parentId) as { ordinal:number })?.ordinal : 'Root')}
          {c.selection.pinned.has(id) && ' · Pinned'}</summary>
          <pre>{item?('body' in item ? item.body : item.text):c.drafts.prompt(id)?.text}</pre></details>
          <button aria-label={'Move source ' + (i+1) + ' up'} disabled={!i} onClick={() => move(i,i-1)}><ArrowUp/></button>
          <button aria-label={'Move source ' + (i+1) + ' down'} disabled={i === ids.length-1} onClick={() => move(i,i+1)}><ArrowDown/></button>
          <button aria-label={'Exclude source ' + (i+1)} onClick={() => setIds(ids.filter(key=>key!==id))}><X/></button></div>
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
        {removing && <div className="merge-removal">
          <strong>Remove after saving</strong>
          {deletable.map(id=><p key={id}>{c.label(id)}</p>)}
          <p>{ids.length-deletable.length} protected messages stay. Undo restores the originals and removes the merged card.</p>
          <label><input type="checkbox" checked={confirmed} onChange={e=>confirm(e.target.checked)}/>Confirm removal of these {deletable.length} originals</label>
        </div>}
        <p>Estimated input · {total.toLocaleString()} before → {cost(text).toLocaleString()} after, plus framing and applicable pins.
          Review decisions and missing details. Saving makes no request.</p>
      </>}
    </>}
    {error && <div role="alert">{error}</div>}
  </div>
  <footer><span role="status">{state || c.notice}{state === 'Generating' && ' · ' + parts + ' / ' + batches}</span>
    {review && state !== 'Generating' && <button disabled={!!state} onClick={clear}>Change sources</button>}
    {!review ? <button className="primary" disabled={!sources.length || (removing && !deletable.length) || sources.length !== ids.length || !!state ||
      (operation === 'Custom prompt' && !prompt.trim()) || (method === 'model' && (!model || !w.catalog?.models.includes(model)))}
      onClick={() => void run('Planning')}>Review inputs</button> :
      state === 'Generating' ? <button onClick={clear}>Stop</button> :
      review.result ? <button className="primary" disabled={!text.trim() || !title.trim() || !!state || text.length > 200000 || removing && !confirmed}
        onClick={() => void run('Saving')}>{removing?'Save and remove originals':'Save as summary node'}</button> :
      <button className="primary" disabled={!!state} onClick={() => void run('Generating')}>
        {retry ? 'Retry remaining work' : 'Approve and generate'}</button>}
  </footer></>
}
