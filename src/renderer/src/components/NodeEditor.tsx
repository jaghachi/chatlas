import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useReactFlow } from '@xyflow/react'
import { FileUp } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unwrap } from '../workspace'
import { draftId } from './layout'
import { MaterialContent } from './canvasContexts'
import { MoveGrip } from './CardControls'
import { NodeTrash } from './NodeTrash'
import type { NodeKind } from './useDraftBoard'
import './NodeEditor.css'

const names = {
  chat:'Chatbox', note:'Note', text:'Text', instruction:'Instruction',
  link:'Link', reviewer:'Reviewer', frame:'Frame', document:'File input'
} satisfies Record<NodeKind, string>
const kinds = Object.keys(names) as NodeKind[]

// All new cards start as local editors. Only Save, choosing a file or sending
// the chat writes anything. The branch composer and floating nodes share the UI.
export function NodeEditor({ id, children }: { id:string; children:ReactNode }) {
  const c = useContext(MaterialContent)!
  const { drafts } = c
  const main = id === draftId
  const { kind, text, title } = main ? drafts.primary : drafts.prompt(id)!
  const { getNode } = useReactFlow()
  const body = useRef<HTMLDivElement>(null)
  const [saving, lock] = useState(false)
  const [error, report] = useState('')
  const busy = saving || c.workspace.working || (main && !!c.workspace.snapshot?.live)
  const members = kind === 'frame' ? c.picked.filter(key => c.graph?.cards[key] && !drafts.owners.has(key)) : []
  const linked = drafts.linked.has(id)
  const limit = kind === 'reviewer' ? 4000 : 200000
  const canSave = text.length <= limit && (kind === 'frame' ? !!title.trim() : !!text.trim())
  const changed = useRef(false)
  useLayoutEffect(() => {
    if (!changed.current && drafts.arrival !== id) return
    changed.current = false
    const selector = kind === 'chat' ? '.composer textarea' : kind === 'note' ? 'textarea' : 'input,button'
    body.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll:true })
    if (drafts.arrival === id) drafts.arrive('')
  }, [kind, id, drafts.arrival])

  async function save() {
    if (busy || kind === 'chat' || (kind !== 'document' && !canSave)) return
    const node = getNode(id)
    if (!node) return
    const box = { ...node.position, width:node.measured?.width ?? 500, height:node.measured?.height ?? 244 }
    lock(true)
    report('')
    try {
      const graph = kind === 'document'
        ? unwrap(await window.chatlas.readDocument({ conversationId:c.chat, expected:c.graph?.revision ?? 0, box }))
        : await c.editGraph({ op:'create', kind, box,
          title:title.trim() || text.trim().split(/\r?\n/)[0]!.slice(0,52).toWellFormed(),
          ...(text.trim() && {body:text}), ...(kind === 'frame' && {members}) })
      if (!graph) return
      if (kind === 'document') c.workspace.applyGraph(c.chat,graph)
      drafts.discard(id,graph)
      c.clear()
      const saved = graph.activity[0]?.affected[0]
      if (main && saved) c.reveal(saved)
      c.say(names[kind] + ' saved')
    } catch (err) { report(issues[publicIssue(err)]) }
    finally { lock(false) }
  }

  return <>
    <div className="node-heading">
      <MoveGrip label={main ? 'draft' : 'prompt'}/>
      <div role="group" aria-label="Node type" className="node-types">
        {kinds.map(type => <button type="button" key={type} aria-pressed={kind === type}
          disabled={busy} onClick={() => {
            if (type === kind) return
            report('')
            changed.current = true
            drafts.changeEntry(id,{kind:type})
          }}>{names[type]}</button>)}
      </div>
      <NodeTrash label={main && kind === 'chat' ? 'Delete chat node' : 'Delete node'} disabled={busy}
        description="This deletes the draft and detaches its connections. Undo will restore both."
        immediate={!text && !title && !linked} onDelete={() => c.deleteNode(id)}/>
    </div>
    <div className="draft-scroll" ref={body}>
      {kind === 'chat' ? children :
        <form className="node-form" onSubmit={e => { e.preventDefault(); void save() }}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              e.currentTarget.requestSubmit()
            }
          }}>
          {kind === 'document' ? <div className="file-input">
            <FileUp aria-hidden="true"/>
            <strong>PDF, plain text or Markdown</strong>
            <p>Up to 16 MiB. Text stays local until attached.</p>
            {c.workspace.host?.mode === 'hub' ? <p>Open the standalone desktop to read a local file.</p> :
              <button className="primary" type="submit" disabled={busy}>{saving ? 'Reading…' : 'Read local document…'}</button>}
            {(title || text) && <p>Choosing a file replaces this draft. Undo brings it back.</p>}
          </div> : <>
            <input aria-label="Card title" placeholder={kind === 'frame' ? 'Frame title' : 'Title (optional)'}
              maxLength={160} value={title} disabled={saving} onChange={e => drafts.changeEntry(id,{title:e.target.value})}/>
            <textarea aria-label={kind === 'note' ? 'Note text' : 'Card body'} rows={4} value={text}
              placeholder={kind === 'frame' ? 'Optional description' : kind === 'link' ? 'Paste a link or reference…' :
                kind === 'reviewer' ? 'Review criteria' : 'Write here…'}
              disabled={saving} onChange={e => drafts.changeEntry(id,{text:e.target.value})}/>
            <div className="node-save">
              <span>{text.length > limit ? 'Limit of '+limit.toLocaleString()+' characters' :
                kind === 'frame' ? members.length ? 'Selected cards to group · '+members.length : 'Select material cards to group them.' :
                kind === 'reviewer' ? text.length.toLocaleString()+' / 4,000 characters' :
                kind === 'instruction' ? 'Enable this instruction when attaching it to a draft.' :
                kind === 'link' ? 'Reference only. No page will be fetched.' : 'Unattached cards use no context.'}</span>
              <button className="primary" type="submit" disabled={busy || !canSave}>
                {kind === 'note' ? 'Add note' : kind === 'frame' ? 'Create frame' : 'Create card'}
              </button>
            </div>
          </>}
          {linked && <p>Saving detaches chat connections. Switch back to Chatbox to keep them.</p>}
          {error && <p role="alert">{error}</p>}
        </form>}
    </div>
  </>
}
