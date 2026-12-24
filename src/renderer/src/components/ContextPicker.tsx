import { memo, useMemo, useState } from 'react'
import { GitBranch, GitFork, ListChecks, ListCollapse, MessageSquarePlus, PencilLine, Pin, PinOff, Sparkles, X } from 'lucide-react'
import type { Message, SummaryMode, TurnRequest } from '../../../core/contracts'
import { EmptyChat } from './Brand'

export interface Selection {
  ids: ReadonlySet<string>
  summaries: ReadonlySet<string>
  pinned: ReadonlySet<string>
  auto: boolean
  setAuto: (enabled: boolean) => void
  summaryMode: SummaryMode
  setSummaryMode: (mode: SummaryMode) => void
  pin: (id: string) => void
  promptId: string | null
  disabled: boolean
  change: (ids: Set<string> | null, summaries?: Set<string>) => void
}

export function selectable(message: Message, selection: Selection) {
  return !message.restricted && message.contentKind!=='attachment' && message.status === 'completed' && message.id !== selection.promptId && !selection.pinned.has(message.id)
}

export function setChecked(selection: Selection, messages: Message[], checked: boolean, summarize?: boolean) {
  const ids = new Set(selection.ids)
  const summaries = new Set(selection.summaries)
  for (const m of messages) {
    if (!selectable(m, selection)) continue
    if (checked) ids.add(m.id)
    else ids.delete(m.id)
    if (!checked || summarize === false) summaries.delete(m.id)
    else if (summarize) summaries.add(m.id)
  }
  selection.change(ids, summaries)
}

export function PinButton({ message, selection, inPicker = false }: {
  message: Message; selection: Selection; inPicker?: boolean
}) {
  if (message.status !== 'completed'||message.contentKind==='attachment') return null
  const pinned = selection.pinned.has(message.id)
  return <button className="pin-message nodrag nopan" aria-pressed={pinned} disabled={selection.disabled}
    aria-label={(pinned ? 'Unpin' : 'Pin') + (inPicker ? ' context message ' : ' message ') + message.ordinal}
    title={pinned ? 'Unpin from context' : 'Always include this message in full in this conversation'}
    onClick={() => selection.pin(message.id)}>
    <Pin className="pin" fill={pinned ? 'currentColor' : 'none'}/>{pinned && <PinOff className="unpin"/>}
  </button>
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
  const rows: { message: Message; depth: number; size: number; total: number; checked: number; summarized: number }[] = []
  const pending = (children.get(null) ?? []).map(message => ({ message, depth: 0 })).reverse()
  const byId = new Map<string, typeof rows[number]>()
  while (pending.length) {
    const { message, depth } = pending.pop()!
    const eligible = selectable(message, selection)
    const row = { message, depth, size: 1, total: Number(eligible),
      checked: Number(eligible && selection.ids.has(message.id)),
      summarized: Number(selection.summaries.has(message.id)) }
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
    parent.summarized += row.summarized
  }
  return rows
}

export function ContextPicker({ messages, selection }: { messages: Message[]; selection: Selection }) {
  const rows = useMemo(() => contextRows(messages, selection), [messages, selection])
  const ai = selection.summaryMode === 'model'
  return <section className="context-picker" aria-label="Choose context">
    <div className="context-presets">
      <button disabled={selection.disabled} onClick={() => selection.change(null)}><GitBranch/>Current path</button>
      <button disabled={selection.disabled} onClick={() => setChecked(selection, messages, true, false)}><GitFork/>Whole tree</button>
      <button disabled={selection.disabled} onClick={() => setChecked(selection, messages, true, true)}><ListCollapse/>Summarize tree</button>
      <button disabled={selection.disabled} onClick={() => selection.change(new Set())}>Clear</button>
    </div>
    <div className="summary-method">
      <div role="group" aria-label="Summary method">
        <button aria-pressed={!ai} disabled={selection.disabled} onClick={() => selection.setSummaryMode('extract')}>
          <ListCollapse/>Quick excerpts</button>
        <button aria-pressed={ai} disabled={selection.disabled} onClick={() => selection.setSummaryMode('model')}>
          <Sparkles/>AI summary</button>
      </div>
      <span>{ai ? 'Review sources before your selected model summarizes them.' : 'Picks sentences by keyword and position on this device.'}</span>
    </div>
    <div className="context-options">
      <label title="Above 85% of the input budget, shorten older messages with the selected method. Pins stay in full.">
        <input type="checkbox" checked={selection.auto} disabled={selection.disabled}
          onChange={e => selection.setAuto(e.target.checked)}/>Auto-summarize older messages
      </label>
      <span>{selection.promptId ? 'Prompt always sent last' : 'Pins always sent in full'}</span>
    </div>
    <div className="context-rows">
      {rows.map(({ message: m, depth, size, checked, total, summarized }, index) => {
        const fixed = m.id === selection.promptId
        const complete = m.status === 'completed'
        const pinned = selection.pinned.has(m.id)
        const branch = () => rows.slice(index, index + size).map(r => r.message)
        const condensed = summarized === total
        const text = m.text.slice(0, 240).replace(/\s+/g, ' ').trim()
        const name = m.role === 'user' ? 'You' : 'Assistant'
        return <div key={m.id} className="context-row" style={{ marginLeft: Math.min(depth, 5) * 14 }}>
          <label className="context-message">
            <input type="checkbox" aria-label={`Include message ${m.ordinal} · ${name}`}
              checked={fixed || selection.ids.has(m.id)} disabled={selection.disabled || !selectable(m, selection)}
              onChange={e => setChecked(selection, [m], e.target.checked)}/>
            <span><strong>#{m.ordinal} · {name}</strong>
              {fixed ? ' · Prompt' : !complete ? ' · Excluded' : pinned ? ' · Pinned' :
                selection.summaries.has(m.id) ? ' · Summary' : m.generation && ' · ' + m.generation.model}
              <span title={text}>{text || 'No visible text'}</span>
            </span>
          </label>
          <PinButton message={m} selection={selection} inPicker/>
          {size > 1 && total > 0 && <label className="context-branch" title="This message and all its descendants">
            <input type="checkbox" aria-label={'Include branch from message ' + m.ordinal}
              disabled={selection.disabled} checked={checked === total}
              ref={el => { if (el) el.indeterminate = checked > 0 && checked < total }}
              onChange={e => setChecked(selection, branch(), e.target.checked)}/>
            <GitBranch size={13}/>Branch <span>{checked}/{total}</span>
          </label>}
          {total > 0 && <button className="summary-toggle" disabled={selection.disabled}
            aria-pressed={condensed || (summarized ? 'mixed' : false)}
            aria-label={(condensed ? 'Restore branch from message ' : 'Summarize branch from message ') + m.ordinal}
            title={condensed ? 'Turn off the branch summary' : 'Summarize this message and its descendants'}
            onClick={() => setChecked(selection, branch(), true, !condensed)}>
            <ListCollapse/>{condensed ? 'Summary' : 'Summarize'}
          </button>}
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
