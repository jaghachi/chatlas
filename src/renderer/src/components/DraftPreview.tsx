import { useContext, useId, useState } from 'react'
import { ChevronDown, Eye, Maximize2 } from 'lucide-react'
import { withEvidence } from '../../../core/contextPlan'
import type { ContextInput } from '../../../core/contracts'
import { MaterialContent } from './canvasContexts'
import { ContextMeter } from './ContextMeter'
import { useRecallEstimate, type RecallInputs, type useDraftPlan } from './useDraftPlan'

function label(message: ContextInput, last: boolean) {
  if (message.role === 'system') return 'Instructions'
  if (last) return message.id ? 'Original prompt' : 'Draft'
  if (message.draftSource) return 'Linked prompt'
  if (message.source) return 'Attached material · v' + message.source.revision
  if (message.evidence) return 'Recalled · ' + message.evidence.label
  if (message.summaryOf) return message.modelSummary ? 'AI summary' : 'Quick excerpt'
  return message.role === 'user' ? 'You' : 'Assistant'
}

type Props = Omit<RecallInputs, 'materials'> & {
  draft: ReturnType<typeof useDraftPlan>
  missing: boolean
  working: boolean
  previewBlocked: boolean
  review: () => void
}

// The disclosure follows edits using the same local plan as the meter. Only
// the full preview or a send should resolve external memory and issue a receipt.
export function DraftPreview({ snapshot, request, budget, draft, recallActive, projectOnly, saved, missing, working, previewBlocked, review }: Props) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const materials = useContext(MaterialContent)?.versions ?? snapshot.graph?.materials
  const { plan: recalled, status } = useRecallEstimate({ snapshot, request, budget, recallActive, projectOnly, materials, saved })
  const messages = open && draft && withEvidence(draft.messages, recalled)
  return <div className="draft-preview">
    <div className="preview-bar">
      <button className="preview-toggle" type="button" aria-expanded={!!messages} aria-controls={id}
        disabled={!draft} onClick={() => setOpen(!open)}><Eye/>Preview<ChevronDown/></button>
      {!missing && <ContextMeter snapshot={snapshot} request={request} budget={budget} draft={draft}
        recalled={recalled} review={review} disabled={working}/>}
      <button className="preview-full" type="button" title="Open full context preview" aria-label={messages ? 'Full preview' : 'Preview context'}
        aria-haspopup="dialog" disabled={previewBlocked} onClick={review}><Maximize2/>{messages && 'Full preview'}</button>
    </div>
    <section id={id} aria-label="Draft preview" hidden={!messages} tabIndex={0}>
      {messages && <>
        {request.runtime && <p>Full preview shows what Codex retains and the exact new input.</p>}
        {status === 'loading' && <p>Checking project memory…</p>}
        {status === 'error' && <p>Memory estimate unavailable. Open the full preview to check.</p>}
        {recalled?.pending && <p>External memory is retrieved on full preview or send.</p>}
        {messages.map((message, index) => <div key={message.id ?? index}>
          <strong>{label(message, index === messages.length - 1)}{message.pinned && ' · Pinned'}</strong>
          {message.modelSummary && draft.pending.has(message.summaryOf![0]!) ? <p>{saved === null ? 'Saved summaries unavailable.' :
            saved ? 'Summary pending. Review the source to generate it.' : 'Checking saved summaries…'}</p> :
            message.content ? <pre>{message.content}</pre> : <p>Your message will appear here as you type.</p>}
        </div>)}
      </>}
    </section>
  </div>
}
