import { memo, useMemo, useState } from 'react'
import { GitBranch, GitFork, ListChecks, MessageSquarePlus, PencilLine, X } from 'lucide-react'
import type { Message, TurnRequest } from '../../../core/contracts'
import { EmptyChat } from './Brand'

export interface Selection {
  ids: ReadonlySet<string>
  promptId: string | null
  disabled: boolean
  change: (ids: Set<string> | null) => void
}

export function selectable(message: Message, selection: Selection) {
  return message.status === 'completed' && message.id !== selection.promptId
}

export function setChecked(selection: Selection, messages: Message[], checked: boolean) {
  const ids = new Set(selection.ids)
  for (const m of messages) {
    if (!selectable(m, selection)) continue
    if (checked) ids.add(m.id)
    else ids.delete(m.id)
  }
  selection.change(ids)
}

// A depth-first list makes every subtree a contiguous range, even when the
// user has gone back and added a sibling much later. Include folded branches.
export function contextRows(messages: Message[], selection: Selection) {
  const children = new Map<string | null, Message[]>()
  for (const m of messages) {
    const list = children.get(m.parentId) ?? []
    list.push(m)
    children.set(m.parentId, list)
  }
  const rows: { message: Message; depth: number; size: number; total: number; checked: number }[] = []
  const pending = (children.get(null) ?? []).map(message => ({ message, depth: 0 })).reverse()
  const byId = new Map<string, typeof rows[number]>()
  while (pending.length) {
    const { message, depth } = pending.pop()!
    const row = { message, depth, size: 1, total: Number(selectable(message, selection)),
      checked: Number(selection.ids.has(message.id)) }
    rows.push(row)
    byId.set(message.id, row)
    const list = children.get(message.id) ?? []
    for (let i = list.length - 1; i >= 0; i--) {
      pending.push({ message: list[i]!, depth: depth + Number(list.length > 1) })
    }
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (!row.message.parentId) continue
    const parent = byId.get(row.message.parentId)!
    parent.size += row.size
    parent.checked += row.checked
    parent.total += row.total
  }
  return rows
}

function ContextPicker({ messages, selection }: { messages: Message[]; selection: Selection }) {
  const rows = useMemo(() => contextRows(messages, selection), [messages, selection])
  return <section className="context-picker" aria-label="Choose context">
    <div className="context-presets">
      <button disabled={selection.disabled} onClick={() => selection.change(null)}><GitBranch/>Current path</button>
      <button disabled={selection.disabled} onClick={() => setChecked(selection, messages, true)}><GitFork/>Whole tree</button>
      <button disabled={selection.disabled} onClick={() => selection.change(new Set())}>Clear</button>
    </div>
    <p>Check messages or entire branches to include with your prompt.
      {selection.promptId && ' The original prompt is always sent last.'}</p>
    <div className="context-rows">
      {rows.map(({ message: m, depth, size, checked, total }, index) => {
        const fixed = m.id === selection.promptId
        const complete = m.status === 'completed'
        const text = m.text.slice(0, 240).replace(/\s+/g, ' ').trim()
        const name = m.role === 'user' ? 'You' : 'Assistant'
        return <div key={m.id} className="context-row" style={{ marginLeft: Math.min(depth, 5) * 14 }}>
          <label className="context-message">
            <input type="checkbox" aria-label={`Include message ${m.ordinal} · ${name}`}
              checked={fixed || selection.ids.has(m.id)} disabled={selection.disabled || fixed || !complete}
              onChange={e => setChecked(selection, [m], e.target.checked)}/>
            <span><strong>#{m.ordinal} · {name}</strong>
              {fixed ? ' · Prompt' : !complete ? ' · Excluded' : m.generation && ' · ' + m.generation.model}
              <span title={text}>{text || 'No visible text'}</span>
            </span>
          </label>
          {size > 1 && total > 0 && <label className="context-branch" title="This message and all its descendants">
            <input type="checkbox" aria-label={'Include branch from message ' + m.ordinal}
              disabled={selection.disabled} checked={checked === total}
              ref={el => { if (el) el.indeterminate = checked > 0 && checked < total }}
              onChange={e => setChecked(selection, rows.slice(index, index + size).map(r => r.message), e.target.checked)}/>
            <GitBranch size={13}/>Branch <span>{checked}/{total}</span>
          </label>}
        </div>
      })}
    </div>
  </section>
}

export const DraftBody = memo(function DraftBody({ messages, selection, parent, action, instructions }: {
  messages: Message[]; selection: Selection; parent?: Message; action: TurnRequest['action']
  instructions: boolean
}) {
  const [open, setOpen] = useState(false)
  if (!messages.length) return <>
    <EmptyChat/>
    {instructions && <span className="instruction-indicator">Includes system instructions</span>}
  </>
  const label = action === 'edit' ? 'Edit prompt' : action === 'answer' ? 'New answer' : 'New message'
  return <>
    <div className="draft-heading">
      <span className="draft-symbol">{action === 'edit' ? <PencilLine/> : <MessageSquarePlus/>}</span>
      <h2>{label}</h2>
      {parent && <span className="draft-parent">from #{parent.ordinal}</span>}
      {instructions && <span className="instruction-indicator" title="Includes system instructions from your settings or folder">+ Instructions</span>}
      <button className="context-toggle" aria-expanded={open} onClick={() => setOpen(!open)}
        aria-label="Choose context" title="Choose messages and branches for this prompt">
        {open ? <X/> : <ListChecks/>}Context <strong>{selection.ids.size}</strong>
      </button>
    </div>
    {open && <ContextPicker messages={messages} selection={selection}/>}
  </>
})
