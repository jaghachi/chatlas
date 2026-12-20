import { useEffect, useRef } from 'react'
import { ArrowUp, ShieldCheck, X } from 'lucide-react'
import type { Preview } from '../../../core/contracts'

export function PreviewDialog({ preview, send, close, disabled }: {
  preview: Preview; send: () => void; close: () => void; disabled: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    return () => modal.close()
  }, [])
  const { route, messages, estimate } = preview
  const remote = route.profile.authorization !== 'none'
  return <dialog ref={dialog} aria-labelledby="preview-title" onCancel={close}>
    <header><h2 id="preview-title">Preview context</h2>
      <button className="icon" onClick={close} aria-label="Close preview"><X /></button>
    </header>
    <div className="preview-meta">
      <strong><ShieldCheck size={17}/> {route.profile.usage} · {route.profile.account ?? route.profile.label}</strong>
      <span>{route.model} · {route.profile.destination}</span>
      {route.tuning && <span>{Object.entries(route.tuning).map(([k,v]) => k + ' ' + v).join(' / ')}</span>}
      {route.profile.authorization === 'oauth' && <span>Saved in Chatvas only. Uses your ChatGPT plan.</span>}
      {remote && <span>Only the messages below will be sent to OpenAI.</span>}
      <span>Estimated input ≤ {estimate.toLocaleString()} tokens · {route.reserve.toLocaleString()} reserved for reply · {route.context.toLocaleString()} context</span>
    </div>
    <div className="preview-list" tabIndex={0}>
      {messages.map((m, i) => <section key={m.id ?? 'draft'}>
        <h3>{m.role === 'system' ? 'Instructions' : <>
          {messages[0]?.role === 'system' ? i : i + 1} · {m.role === 'assistant' ? 'Assistant' : 'User'}{!m.id && ' · Draft'}
        </>}</h3>
        <pre>{m.content}</pre>
      </section>)}
    </div>
    <footer><span>{messages.length} {messages.length === 1 ? 'message' : 'messages'}</span>
      <button className="secondary" onClick={close}>Cancel</button>
      <button className="primary" onClick={send} disabled={disabled}><ArrowUp/>Send</button>
    </footer>
  </dialog>
}
