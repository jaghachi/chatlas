import { useContext, useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, Eye, Maximize2 } from 'lucide-react'
import { withEvidence } from '../../../core/contextPlan'
import type { ContextInput } from '../../../core/contracts'
import type { useInlinePreview } from './useInlinePreview'
import { MaterialContent } from './canvasContexts'
import { ContextMeter } from './ContextMeter'
import { useRecallEstimate, type RecallInputs, type useDraftPlan } from './useDraftPlan'

function label(message: ContextInput, last: boolean) {
  if (message.role === 'system') return 'Instructions'
  if (last) return message.id ? 'Original prompt' : 'Draft'
  if (message.draftSource) return 'Linked prompt'
  if (message.source) return 'Attached material · v' + message.source.revision
  if (message.evidence) return message.evidence.source.kind === 'external' ? message.evidence.label : 'Recalled · ' + message.evidence.label
  if (message.summaryOf) return message.modelSummary ? 'AI summary' : 'Quick excerpt'
  return message.role === 'user' ? 'You' : 'Assistant'
}

type Props = Omit<RecallInputs, 'materials'> & {
  draft: ReturnType<typeof useDraftPlan>
  missing: boolean
  working: boolean
  previewBlocked: boolean
  inline: ReturnType<typeof useInlinePreview>
  review: () => void
}

export function DraftPreview({ snapshot, request, budget, draft, recallActive, projectOnly, saved, missing, working, previewBlocked, inline, review }: Props) {
  const [open, setOpen] = useState(false)
  const section = useRef<HTMLElement>(null)
  const jumpToMemory = useRef(false)
  const id = useId()
  const materials = useContext(MaterialContent)?.versions ?? snapshot.graph?.materials
  const { plan, status } = useRecallEstimate({ snapshot, request, budget, recallActive, projectOnly, materials, saved })
  const { data } = inline
  const recalled = data ? data.recall : plan
  const messages = open && draft && (data?.messages ?? withEvidence(draft.messages, recalled))
  function scrollToMemory() {
    const box = section.current
    if (!box) return
    const first = box.querySelector<HTMLElement>('[data-recalled]')
    box.scrollTop = first && first.offsetTop > box.clientHeight / 2 ? first.offsetTop : 0
  }
  useLayoutEffect(() => {
    if (!open || !section.current) return
    section.current.scrollTop = 0
    if (data && jumpToMemory.current) scrollToMemory()
    if (data || inline.error) jumpToMemory.current = false
  }, [open, data, inline.error])
  function showMemory() {
    if (data && open) return scrollToMemory()
    jumpToMemory.current = true
    setOpen(true)
    void inline.load()
  }
  function toggle() {
    jumpToMemory.current = false
    if (open) inline.cancelLoading()
    else void inline.load()
    setOpen(!open)
  }
  return <div className="draft-preview">
    <div className="preview-bar">
      <button className="preview-toggle" type="button" aria-expanded={!!messages} aria-controls={id}
        title={inline.available && !open ? 'Preview this draft with GBrain matches' : undefined}
        disabled={!draft} onClick={toggle}><Eye/>Preview<ChevronDown/></button>
      {!missing && <ContextMeter snapshot={snapshot} request={request} budget={budget} draft={draft}
        recalled={recalled} review={review} disabled={working || inline.loading} inline={inline} showMemory={showMemory}/>}
      <button className="preview-full" type="button" title="Open full context preview" aria-label={messages ? 'Full preview' : 'Preview context'}
        aria-haspopup="dialog" disabled={previewBlocked} onClick={review}><Maximize2/>{messages && <span>Full preview</span>}</button>
    </div>
    <section ref={section} id={id} aria-label="Draft preview" hidden={!messages} tabIndex={0}>
      {messages && <>
        {data ? <div className="draft-recipients">
          <p><strong>{data.route.profile.label} · {data.route.modelLabel ?? data.route.model}</strong> · {data.route.profile.destination}</p>
          {recalled && <p>GBrain · {recalled.included.length} included · {recalled.omitted.length} omitted
            {recalled.degraded && ' · Limited retrieval'}{recalled.review && ' · Review required'}</p>}
          {!!recalled?.unavailable?.length && <p role="alert">Unavailable · {recalled.unavailable.join(', ')}</p>}
          {!!recalled?.omitted.length && <details><summary>Why omitted</summary>
            {recalled.omitted.map((r,i) => <p key={i}>{r.id.slice(0,8)} · {r.reason}</p>)}
          </details>}
          {data.runtime && <details><summary>Exact new text supplied to Codex</summary><pre>{data.runtime.supplied}</pre></details>}
        </div> : <>
          {request.runtime && <p>Full preview shows what Codex retains and the exact new input.</p>}
          {inline.error ? <p role="alert">{inline.error}</p> : inline.loading ? <p>Retrieving GBrain matches for this draft…</p> :
            inline.available ? <p>Use Load memory to check GBrain for this draft. Typing stays local.</p> :
            status === 'loading' ? <p>Checking project memory…</p> :
            status === 'error' ? <p>Memory estimate unavailable. Open the full preview to check.</p> :
            recalled?.pending && <p>Type a message to preview GBrain matches.</p>}
        </>}
        {messages.map((message, index) => <div key={message.id ?? index} data-recalled={message.evidence ? '' : undefined}>
          <strong>{label(message, index === messages.length - 1)}{message.pinned && ' · Pinned'}</strong>
          {message.evidence?.source.kind === 'external' ? <>
            <div className="draft-excerpt">{message.evidence.text}</div>
            <details><summary>Exact text sent as reference</summary><pre>{message.content}</pre></details>
          </> : message.modelSummary && draft.pending.has(message.summaryOf![0]!) ? <p>{saved === null ? 'Saved summaries unavailable.' :
            saved ? 'Summary pending. Review the source to generate it.' : 'Checking saved summaries…'}</p> :
            message.content ? <pre>{message.content}</pre> : <p>Your message will appear here as you type.</p>}
        </div>)}
      </>}
    </section>
  </div>
}
