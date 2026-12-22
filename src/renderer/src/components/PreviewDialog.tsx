import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, LoaderCircle, PencilLine, ShieldCheck, Sparkles, X } from 'lucide-react'
import { isLocal, issues, type Message, type Preview } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { summaryInstruction } from '../../../core/modelSummaries'
import { unwrap } from '../workspace'

export function PreviewDialog({ preview, messages: archive, send, close, update, disabled }: {
  preview: Preview; messages: Message[]; send: () => void; close: () => void; disabled: boolean
  update: (preview: Preview) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [edits, setEdits] = useState<string[]>()
  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    return () => modal.close()
  }, [])
  const { route, messages, estimate, summaryRequests, stamp } = preview
  const byId = useMemo(() => new Map(archive.map(m => [m.id, m])), [archive])
  const remote = !isLocal(route.profile.id)
  const slots = useMemo(() => messages.filter(m => m.modelSummary), [messages])
  const slotIndex = useMemo(() => new Map(slots.map((m, i) => [m, i])), [slots])
  const sources = slots.reduce((n, m) => n + m.summaryOf!.length, 0)
  const over = estimate + route.reserve - route.context
  const empty = !messages.at(-1)?.content.trim()
  const original = (ids: string[]) => ids.map(id => {
    const m = byId.get(id)!
    return <div className="summary-source" key={id}>
      <strong>#{m.ordinal} · {m.role === 'user' ? 'You' : 'Assistant'}</strong>
      <pre>{m.text}</pre>
    </div>
  })
  async function apply() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = edits
        ? await window.chatvas.reviseSummaries({ stamp, texts: edits })
        : await window.chatvas.generateSummaries({ stamp, confirmed: true })
      update(unwrap(result))
    } catch (e) {
      setBusy(false)
      setError(issues[publicIssue(e)])
    }
  }
  return <dialog ref={dialog} aria-labelledby="preview-title" onCancel={close}>
    <header><h2 id="preview-title">{summaryRequests ? 'Review summary sources' : 'Preview context'}</h2>
      <button className="icon" onClick={close} aria-label="Close preview"><X/></button>
    </header>
    <div className="preview-meta">
      <strong><ShieldCheck size={17}/> {route.profile.usage} · {route.profile.account ?? route.profile.label}</strong>
      <span>{route.modelLabel ?? route.model} · {route.profile.destination}</span>
      {summaryRequests ? <>
        <span>Generating sends the {sources} original {sources === 1 ? 'message' : 'messages'} below
          {' '}and the summary instructions to {remote ? 'OpenAI' : 'your local model'}.
          {' '}Your draft and pins stay out of this step.</span>
        <b>{summaryRequests} extra model {summaryRequests === 1 ? 'request' : 'requests'}
          {remote && (route.profile.authorization === 'oauth' ? ' · Uses your ChatGPT plan' : ' · API charges apply')}</b>
      </> : <>
        {route.tuning && <span>{Object.entries(route.tuning).map(([k,v]) => k + ' ' + v).join(' / ')}</span>}
        {route.profile.authorization === 'oauth' && <span>Saved in Chatvas only. Uses your ChatGPT plan.</span>}
        {remote && <span>{slots.length ? 'OpenAI receives the summaries in place of the originals in this request.' :
          'Only the messages below will be sent to OpenAI.'}</span>}
        {!edits && <span>Estimated input ≤ {estimate.toLocaleString()} tokens · {route.reserve.toLocaleString()} reserved for reply · {route.context.toLocaleString()} context</span>}
      </>}
    </div>
    {!summaryRequests && slots.length > 0 && <div className="summary-review">
      <Sparkles/>
      <span>{edits ? 'Apply edits to check the final wording and size.' : 'AI summaries can miss details. Compare with the originals before sending.'}</span>
      {edits ? <button className="secondary" onClick={() => setEdits(undefined)} disabled={busy}>Discard edits</button> :
        <button className="secondary" onClick={() => setEdits(slots.map(m => m.content.slice(m.content.indexOf('\n') + 1)))}>
          <PencilLine/>Edit summaries</button>}
    </div>}
    <div className="preview-list" tabIndex={0}>
      {summaryRequests ? <>
        <details className="summary-instructions"><summary>Summary instructions</summary><pre>{summaryInstruction}</pre></details>
        {slots.map((m, i) => <section key={i}>
          <h3>{m.content.trim()} {i + 1}</h3>{original(m.summaryOf!)}
        </section>)}
      </> : messages.map((m, i) => <section key={m.id ?? i}>
        <h3>{m.role === 'system' ? 'Instructions' : <>
          {messages[0]?.role === 'system' ? i : i + 1} · {m.role === 'assistant' ? 'Assistant' : 'User'}
          {m.summaryOf ? (m.modelSummary ? ' · AI summary of ' : ' · Local summary of ') +
            m.summaryOf.slice(0, 8).map(id => '#' + byId.get(id)?.ordinal).join(', ') +
            (m.summaryOf.length > 8 ? ' and ' + (m.summaryOf.length - 8) + ' more' : '') : !m.id && ' · Draft'}
          {m.pinned && ' · Pinned'}
        </>}</h3>
        {edits && m.modelSummary ? <textarea className="summary-edit" aria-label={'Edit summary ' + (slotIndex.get(m)! + 1)}
          value={edits[slotIndex.get(m)!]} maxLength={200000} disabled={busy} onChange={e => {
            const next = [...edits]
            next[slotIndex.get(m)!] = e.target.value
            setEdits(next)
          }}/> : <pre>{m.content}</pre>}
        {m.modelSummary && <details><summary>Compare with original messages</summary>{original(m.summaryOf!)}</details>}
      </section>)}
    </div>
    {error && <div className="summary-warning" role="alert">{error}</div>}
    {!summaryRequests && !edits && over > 0 && <div className="summary-warning" role="alert">
      {over.toLocaleString()} tokens over budget. Shorten the summaries or change the selection.</div>}
    <footer><span role="status">{busy ? edits ? 'Applying edits…' : 'Summarizing…' :
      summaryRequests ? 'Review and edit before sending.' : empty ? 'Return to your draft to add a prompt.' :
      messages.length + (messages.length === 1 ? ' message' : ' messages')}</span>
      <button className="secondary" onClick={close}>{busy ? 'Stop' : !summaryRequests && slots.length ? 'Back to draft' : 'Cancel'}</button>
      {summaryRequests || edits ?
        <button className="primary" onClick={apply} disabled={disabled || busy || edits?.some(text => !text.trim())}>
          {busy ? <LoaderCircle className="spin"/> : !edits && <Sparkles/>}{edits ? 'Apply edits' : 'Generate summary'}</button>
        : !empty && <button className="primary" onClick={send} disabled={disabled || over > 0}><ArrowUp/>Send</button>}
    </footer>
  </dialog>
}
