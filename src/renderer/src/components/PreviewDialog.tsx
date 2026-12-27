import { isVendor,vendors } from '../../../core/developer'
import { useMemo, useState } from 'react'
import { ArrowUp, LoaderCircle, PencilLine, RefreshCw, ShieldCheck, Sparkles, X } from 'lucide-react'
import { isLocal, issues, type Message, type Preview } from '../../../core/contracts'
import type { Citation, RecallOptions } from '../../../core/library'
import { publicIssue } from '../../../core/errors'
import { inputBudget } from '../../../core/capabilities'
import { summaryInstruction } from '../../../core/modelSummaries'
import { unwrap } from '../workspace'
import { ToolSelections } from './ServiceDialog'
import { Modal } from './Controls'

interface PreviewCommands {
  map: () => void
  options?:RecallOptions; locate:(source:Citation)=>void; correct:(source:Citation)=>void; revise:(options:RecallOptions)=>void
  send: () => void; disabled: boolean
  update: (preview: Preview) => void
}
type PreviewProps={preview:Preview;messages:Message[];close:()=>void} & (
  {inspectOnly:true} | ({inspectOnly?:false}&PreviewCommands)
)
export function PreviewDialog(props:PreviewProps) {
  const {preview,messages:archive,close,inspectOnly}=props
  const disabled=inspectOnly||props.disabled
  const [progress, setProgress] = useState('')
  const busy = !!progress
  const [error, setError] = useState('')
  const [edits, setEdits] = useState<string[]>()
  const { route, messages, estimate, summaryRequests, summarySources = [], stamp } = preview
  const adjust=(e:NonNullable<Preview['recall']>['included'][number],exclude=false)=>{
    if(props.inspectOnly)return
    const {options,revise}=props
    const {source}=e
    const include=options?.include?.filter(r=>r.id!==source.id) ?? []
    const external=options?.external?.filter(r=>r.id!==source.id) ?? []
    if(!exclude && !e.required) {
      if(source.kind==='external')external.push({id:source.id,revision:source.revision})
      else include.push(source)
    }
    revise({...options,include,external,...(preview.recall?.provider && {reuse:stamp}),
      ...(exclude && {exclude:[...new Set([...(options?.exclude ?? []),source.id])]})})
  }
  const byId = useMemo(() => new Map(archive.map(m => [m.id, m])), [archive])
  const remote = !isLocal(route.profile)
  const provider=isVendor(route.profile.provider)?vendors[route.profile.provider]:'OpenAI'
  const slots = useMemo(() => messages.filter(m => m.modelSummary), [messages])
  const slotIndex = useMemo(() => new Map(slots.map((m, i) => [m, i])), [slots])
  const reused = slots.length - summarySources.length
  const over = estimate - inputBudget(route)
  const empty = !messages.at(-1)?.content.trim()
  const original = (id: string) => {
    const m = byId.get(id)
    if (!m || m.restricted) return <span key={id}>Source unavailable</span>
    return <div className="summary-source" key={id}>
      <strong>#{m.ordinal} · {m.role === 'user' ? 'You' : 'Assistant'}</strong>
      <pre>{m.text}</pre>
    </div>
  }
  const missingSource = !!summaryRequests && (!summarySources.length || summarySources.some(id => !byId.has(id) || byId.get(id)?.restricted))
  async function apply(messageId?: string) {
    if (busy||props.inspectOnly) return
    setProgress(messageId ? 'Preparing source review…' : edits ? 'Applying edits…' : 'Summarizing…')
    setError('')
    try {
      const result = messageId ? await window.chatlas.reviewRegeneration({ stamp, messageId })
        : edits ? await window.chatlas.reviseSummaries({ stamp, texts: edits })
        : await window.chatlas.generateSummaries({ stamp, confirmed: true })
      props.update(unwrap(result))
    } catch (e) {
      setProgress('')
      setError(issues[publicIssue(e)])
    }
  }
  return <Modal labelledBy="preview-title" close={close}>
    <header><h2 id="preview-title">{summaryRequests ? 'Review summary sources' : 'Preview context'}</h2>
      <button className="icon" onClick={close} aria-label="Close preview"><X/></button>
    </header>
    <div className="preview-meta">
      <strong><ShieldCheck size={17}/> {route.profile.usage} · {remote && provider+' · '}{route.profile.label}{route.profile.account && ' · '+route.profile.account}</strong>
      <span>{route.modelLabel ?? route.model} · {route.profile.destination}</span>
      {preview.agent && <span>{preview.agent.alias} · v{preview.agent.agent?.revision} · {preview.agent.role} · {preview.agent.style ?? 'Model default'} · Memory {preview.agent.memory}
        {!!preview.agent.missing.length && ' · Unavailable tools '+preview.agent.missing.join(', ')}</span>}
      {inspectOnly?<strong>Read-only verification · No reply will be requested.</strong>:summaryRequests ? <>
        <span>Generating sends {summarySources.length === 1 ? 'the original message' : 'the ' + summarySources.length + ' original messages'} below
          {' '}and the summary instructions to {remote ? provider : 'your local model'}.
          {' '}Your draft and pins stay out of this step.</span>
        {reused > 0 && <span>Reusing {reused} saved {reused === 1 ? 'summary' : 'summaries'} without resending the original {reused === 1 ? 'message' : 'messages'}.</span>}
        <b>{summaryRequests} extra model {summaryRequests === 1 ? 'request' : 'requests'}
          {remote && (route.profile.authorization === 'oauth' ? ' · Uses your ChatGPT plan' : ' · API charges apply')}</b>
      </> : <>
        {route.tuning && <span>{Object.entries(route.tuning).map(([k,v]) => k + ' ' + v).join(' / ')}</span>}
        {preview.runtime && <>
          <strong>Codex · {preview.runtime.plan && 'Plan mode · '}{preview.runtime.mode==='fresh'?'Fresh thread':preview.runtime.mode==='resume'?'Resume thread':'Fork through the selected turn'}</strong>
          {preview.runtime.plan && <span>Codex will explore the task and propose a plan. The permissions below still apply.</span>}
          <span className="runtime-detail">Project · {preview.runtime.workspace}</span>
          <span>{preview.runtime.policy}</span>
          <span>Codex can store local session history and send the new input to OpenAI. Its own instructions and tool usage can add tokens.</span>
        </>}
        {!preview.runtime && route.profile.authorization === 'oauth' && <span>Saved in Chatlas only. Uses your ChatGPT plan.</span>}
        {remote && !preview.runtime && <span>{slots.length ? provider+' receives the summaries in place of the originals in this request.' :
          'The reviewed inputs below will be sent to '+provider+'.'}</span>}
        {!edits && <span>Estimated input ≤ {estimate.toLocaleString()} tokens · {inputBudget(route).toLocaleString()} input budget · {route.reserve.toLocaleString()} reserved for reply · {route.context.toLocaleString()} context</span>}
      </>}
    </div>
    {preview.summaryIssue && <div className="summary-warning" role="alert">
      {preview.summaryIssue === 'consent' ? 'The previous approval expired.' : issues[preview.summaryIssue]}
      {' '}Completed summaries are saved. Review the remaining messages to continue.
    </div>}
    {preview.regenerate && <div className="summary-warning" role="alert">
      If generation succeeds, Chatlas will replace the saved summary for this message, including any edits.
    </div>}
    {!inspectOnly && !summaryRequests && slots.length > 0 && <div className="summary-review">
      <Sparkles/>
      <span>{edits ? 'Apply edits to save your changes for future prompts in this conversation.' :
        <>{slots.length} saved {slots.length === 1 ? 'summary' : 'summaries'} for this conversation. Compare with the originals before sending.</>}</span>
      {edits ? <button className="secondary" onClick={() => setEdits(undefined)} disabled={busy}>Discard edits</button> :
        <button className="secondary" disabled={busy || disabled} onClick={() => setEdits(slots.map(m => m.content.slice(m.content.indexOf('\n') + 1)))}>
          <PencilLine/>Edit summaries</button>}
    </div>}
    {!inspectOnly && !!preview.tools?.length && !summaryRequests && <details className="evidence-review">
      <summary>{preview.tools.length} permitted tools · definitions sent with this request</summary>
      {preview.tools.map(tool=><pre key={tool.name}>{JSON.stringify(tool,null,2)}</pre>)}
      Cloud results require approval before delivery. External changes always require approval.
    </details>}
    {!!preview.recall && !summaryRequests && <div className="evidence-review">
      <strong>{preview.recall.review ? 'Review new sharing with this connection' : 'Project evidence'}</strong>
      <span>{preview.recall.included.length} included · {preview.recall.omitted.length} omitted</span>
      {preview.recall.destinations?.length ? <span>{preview.recall.provider} · {preview.recall.destinations.join(', ')}</span> : null}
      {preview.recall.degraded && <span>Limited retrieval. Semantic results may be unavailable.</span>}
      {!!preview.recall.unavailable?.length && <span role="alert">These sources could not be queried · {preview.recall.unavailable.join(', ')}. Review the remaining evidence before sending.</span>}
      {!inspectOnly&&<button disabled={busy || disabled} onClick={() => props.revise({ disabled:true })}>Disable recall for this turn</button>}
      {!!preview.recall.omitted.length && <details><summary>Why omitted</summary>
        {preview.recall.omitted.map((r,i) => <div key={i}>{r.id.slice(0,8)} · {r.reason}</div>)}
      </details>}
    </div>}
    <div className="preview-list" tabIndex={0}>
      {route.routing && <ToolSelections route={route}/>}
      {preview.runtime && <details className="summary-instructions"><summary>Exact new text supplied to Codex</summary>
        <code style={{display:'block',whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{preview.runtime.supplied}</code></details>}
      {summaryRequests ? <>
        <details className="summary-instructions"><summary>Summary instructions</summary><pre>{summaryInstruction}</pre></details>
        {summarySources.map(id => <section key={id}>{original(id)}</section>)}
      </> : messages.map((m, i) => <section key={m.id ?? i}>
        {preview.runtime && i===0 && preview.runtime.retained>0 && <h4 className="runtime-split">Retained in Codex · {preview.runtime.retained} messages</h4>}
        {preview.runtime?.retained===i && <h4 className="runtime-split">New input · {messages.length-i} {messages.length-i===1?'message':'messages'}</h4>}
        <h3>{m.role === 'system' ? 'Instructions' : <span>
          {messages[0]?.role === 'system' ? i : i + 1} · {m.role === 'assistant' ? 'Assistant' : 'User'}
          {m.summaryOf ? (m.modelSummary ? ' · AI summary of ' : ' · Local summary of ') +
            m.summaryOf.slice(0, 8).map(id => '#' + byId.get(id)?.ordinal).join(', ') +
            (m.summaryOf.length > 8 ? ' and ' + (m.summaryOf.length - 8) + ' more' : '') : m.evidence ? ' · ' + m.evidence.reason : m.source ? ' · Material v' + m.source.revision : !m.id && ' · Draft'}
          {m.pinned && ' · Pinned'}
        </span>}
          {!inspectOnly && m.modelSummary && !edits && <button className="regenerate-summary" disabled={busy || disabled}
            aria-label={'Regenerate summary for message ' + byId.get(m.summaryOf![0]!)?.ordinal}
            title="Review the original message before generating a replacement"
            onClick={() => void apply(m.summaryOf![0]!)}>
            <RefreshCw/>Regenerate
          </button>}
        </h3>
        {edits && m.modelSummary ? <textarea className="summary-edit" aria-label={'Edit summary ' + (slotIndex.get(m)! + 1)}
          value={edits[slotIndex.get(m)!]} maxLength={200000} disabled={busy} onChange={e => {
            const next = [...edits]
            next[slotIndex.get(m)!] = e.target.value
            setEdits(next)
          }}/> : <pre>{m.content}</pre>}
        {m.evidence && <div className="evidence-review">
          <span>{m.evidence.label} · ~{m.evidence.estimate} tokens</span>
          {m.evidence.source.kind==='external' ?
            <span>{[m.evidence.source.provenance,m.evidence.source.trust,m.evidence.source.validity].filter(Boolean).join(' · ')}</span> :
            !inspectOnly&&<button onClick={() => { const s=m.evidence!.source; if(s.kind!=='external')props.locate(s) }}>Open source</button>}
          {!inspectOnly&&<>{m.evidence.source.kind==='memory' && <button onClick={() => { const s=m.evidence!.source; if(s.kind==='memory')props.correct(s) }}>Correct</button>}
          <button disabled={busy || disabled} onClick={() => adjust(m.evidence!,true)}>Exclude</button>
          <button disabled={busy || disabled} onClick={() => adjust(m.evidence!)}>
            {m.evidence.required ? 'Unpin' : 'Pin for this turn'}</button></>}
        </div>}
        {m.modelSummary && <details><summary>Compare with original messages</summary>{m.summaryOf!.map(original)}</details>}
      </section>)}
    </div>
    {error && <div className="summary-warning" role="alert">{error}</div>}
    {!summaryRequests && !edits && over > 0 && <div className="summary-warning" role="alert">
      {over.toLocaleString()} tokens over budget. Shorten the summaries or change the selection.</div>}
    {inspectOnly?<footer><span role="status">{messages.filter(m=>m.evidence?.source.kind==='external').length} GBrain records included</span>
      <button className="primary" onClick={close}>Return to import</button></footer>:<footer><span role="status">{progress || (
      summaryRequests ? 'Review and edit before sending.' : empty ? 'Return to your draft to add a prompt.' :
      messages.length + (messages.length === 1 ? ' message' : ' messages'))}</span>
      {!summaryRequests && !edits && <button className="secondary" onClick={props.map} disabled={busy}>Map inputs</button>}
      <button className="secondary" onClick={close}>{busy ? 'Stop' : !summaryRequests && slots.length ? 'Back to draft' : 'Cancel'}</button>
      {summaryRequests || edits ?
        <button className="primary" onClick={() => void apply()} disabled={disabled || busy || missingSource || edits?.some(text => !text.trim())}>
          {busy ? <LoaderCircle className="spin"/> : !edits && <Sparkles/>}{edits ? 'Apply edits' : 'Generate summary'}</button>
        : !empty && <button className="primary" onClick={props.send} disabled={disabled || busy || over > 0}><ArrowUp/>{preview.runtime?'Run Codex':'Send'}</button>}
    </footer>}
  </Modal>
}
