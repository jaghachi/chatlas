import { createContext, memo, useContext, useEffect, useMemo, useState } from 'react'
import { Check, ChevronRight, Eye, EyeOff, GitBranch, GitFork, ListChecks, ListCollapse, MessageSquarePlus, Minus, PencilLine, Pin, PinOff, Sparkles, X } from 'lucide-react'
import type { ContextInput, Message, SummaryMode, TurnRequest } from '../../../core/contracts'
import { EmptyChat } from './Brand'

// Use the same plan as the meter, including messages shortened automatically.
export const ContextSummaries = createContext<{ planned?: ReadonlyMap<string, ContextInput>; canRead: boolean }>({ canRead: false })

// Read only while Context is open. Returning from review picks up generated
// summaries and applied edits even if the underlying messages didn't change.
function useSavedSummaries(messages: Message[], enabled: boolean) {
  const token = useMemo(() => Symbol(), [messages, enabled])
  const [result, setResult] = useState<{ token: symbol; texts?: Map<string, string> }>()
  useEffect(() => {
    const chat = messages[0]?.conversationId
    if (!enabled || !chat) return
    let current = true
    window.chatlas.savedSummaries(chat).then(response => {
      if (current) setResult({ token, texts: response.ok ?
        new Map(response.value.map(row => [row.messageId, row.text])) : undefined })
    }, () => { if (current) setResult({ token }) })
    return () => { current = false }
  }, [token, messages, enabled])
  return result?.token === token ? result : undefined
}

export type SummaryChoice = 'auto' | 'full' | 'summary'

export interface Selection {
  ids: ReadonlySet<string>
  summaries: ReadonlySet<string>
  fullText: ReadonlySet<string>
  currentPath: boolean
  pinned: ReadonlySet<string>
  auto: boolean
  setAuto: (enabled: boolean) => void
  summaryMode: SummaryMode
  setSummaryMode: (mode: SummaryMode) => void
  pin: (id: string) => void
  promptId: string | null
  disabled: boolean
  change: (ids: Set<string> | null, summaries?: Set<string>, fullText?: ReadonlySet<string>) => void
}

function available(message: Message) {
  return !message.restricted && message.contentKind !== 'attachment' && message.contentKind !== 'omitted' && message.status === 'completed'
}

export function selectable(message: Message, selection: Selection) {
  return available(message) && message.id !== selection.promptId && !selection.pinned.has(message.id)
}

export function setChecked(selection: Selection, messages: Message[], checked: boolean, choice?: SummaryChoice) {
  const ids = new Set(selection.ids)
  const summaries = new Set(selection.summaries)
  const fullText = new Set(selection.fullText)
  for (const m of messages) {
    if (!selectable(m, selection)) continue
    if (checked) ids.add(m.id)
    else ids.delete(m.id)
    if (checked && !choice) continue
    if (checked && choice === 'summary') summaries.add(m.id)
    else summaries.delete(m.id)
    if (checked && choice === 'full') fullText.add(m.id)
    else fullText.delete(m.id)
  }
  selection.change(ids, summaries, fullText)
}

export function PinButton({ message, selection, inPicker = false }: {
  message: Message; selection: Selection; inPicker?: boolean
}) {
  if (!available(message)) return null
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
  const rows: { message: Message; depth: number; size: number; total: number; checked: number }[] = []
  const pending = (children.get(null) ?? []).map(message => ({ message, depth: 0 })).reverse()
  const byId = new Map<string, typeof rows[number]>()
  while (pending.length) {
    const { message, depth } = pending.pop()!
    const eligible = selectable(message, selection)
    const row = { message, depth, size: 1, total: Number(eligible),
      checked: Number(eligible && selection.ids.has(message.id)) }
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

export function ContextPicker({ messages, selection }: { messages: Message[]; selection: Selection }) {
  const rows = useMemo(() => contextRows(messages, selection), [messages, selection])
  const { planned, canRead } = useContext(ContextSummaries)
  const isSummarized = (id: string) => selection.summaries.has(id) || !!planned?.has(id)
  const eligible = messages.filter(m => selectable(m, selection))
  const count = eligible.reduce((n, m) => n + Number(isSummarized(m.id)), 0)
  const all = count > 0 && count === eligible.length
  const whole = eligible.length > 0 && eligible.every(m => selection.ids.has(m.id))
  const summarizedTree = whole && selection.summaries.size === eligible.length
  const wholeTree = whole && !selection.currentPath && !selection.summaries.size && !selection.fullText.size
  const custom = !selection.currentPath && !wholeTree && !summarizedTree
  const ai = selection.summaryMode === 'model'
  const saved = useSavedSummaries(messages, ai && canRead)
  const [expanded, setExpanded] = useState(new Set<string>())
  const summaries = useMemo(() => {
    const list = new Map<string, { text: string; group?: string }>()
    if (ai) {
      saved?.texts?.forEach((text, id) => list.set(id, { text }))
      return list
    }
    if (!planned) return list
    const ordinals = new Map(messages.map(m => [m.id, m.ordinal]))
    for (const [id, entry] of planned) {
      const ids = entry.summaryOf
      if (entry.modelSummary || ids?.[0] !== id) continue
      const group = ids.length > 1 ? ids.slice(0, 6).map(key => '#' + ordinals.get(key)).join(', ') +
        (ids.length > 6 ? ' and ' + (ids.length - 6) + ' more' : '') : undefined
      list.set(id, { text: entry.content.slice(entry.content.indexOf('\n') + 1), group })
    }
    return list
  }, [ai, messages, planned, saved])
  const showAll = summaries.size > 0 && [...summaries.keys()].every(id => expanded.has(id))
  return <section className="context-picker" aria-label="Choose context">
    <div className="context-presets" role="group" aria-label="Context presets">
      <button disabled={selection.disabled} aria-pressed={selection.currentPath} onClick={() => selection.change(null)}>
        {selection.currentPath ? <Check/> : <GitBranch/>}Current path</button>
      <button disabled={selection.disabled || !eligible.length} aria-pressed={wholeTree} onClick={() => setChecked(selection, messages, true, 'auto')}>
        {wholeTree ? <Check/> : <GitFork/>}Whole tree</button>
      <button disabled={selection.disabled || !eligible.length} aria-pressed={summarizedTree} onClick={() => setChecked(selection, messages, true, 'summary')}>
        {summarizedTree ? <Check/> : <ListCollapse/>}Summarize tree</button>
      <button disabled={selection.disabled} onClick={() => selection.change(new Set())}>Clear</button>
    </div>
    <div className="summary-method">
      <strong>Summary type</strong>
      <div role="group" aria-label="Summary type">
        <button aria-pressed={!ai} disabled={selection.disabled} onClick={() => selection.setSummaryMode('extract')}>
          <ListCollapse/>Quick excerpts</button>
        <button aria-pressed={ai} disabled={selection.disabled} onClick={() => selection.setSummaryMode('model')}>
          <Sparkles/>AI summary</button>
      </div>
      <span>{ai ? 'Reuses saved summaries. Review new sources before sending.' : 'Picks key sentences on this device.'}</span>
    </div>
    <div className="context-options">
      {summaries.size > 1 && <button className="show-summaries" aria-expanded={showAll}
        onClick={() => setExpanded(showAll ? new Set() : new Set(summaries.keys()))}>
        {showAll ? <EyeOff/> : <Eye/>}{showAll ? 'Hide' : 'Show'} summaries
      </button>}
      {saved && !saved.texts && <span role="alert">Couldn’t load saved summaries.</span>}
      {selection.promptId && <span>Prompt always sent last</span>}
      <label title="Above 85% of the input budget, shorten older messages unless pinned or explicitly kept in full.">
        <input type="checkbox" checked={selection.auto} disabled={selection.disabled} aria-label="Auto-summarize older messages"
          onChange={e => selection.setAuto(e.target.checked)}/>Auto-summarize older messages <span>above 85% of budget</span>
      </label>
    </div>
    <div className="context-rows">
      <div className="context-columns">
        <span>{custom ? 'Custom selection' : 'Messages'}</span>
        <span title="Include a message and its descendants">Branch</span>
        <span title="Pinned messages are always sent in full">Pins</span>
        <button className="summary-toggle" disabled={selection.disabled || !eligible.length}
          aria-pressed={all || (count ? 'mixed' : false)}
          title={all ? 'Keep all messages in full for this draft' : 'Include and summarize every eligible message in the list'}
          onClick={() => setChecked(selection, messages, true, all ? 'full' : 'summary')}>
          {all ? <Check/> : count ? <Minus/> : <ListCollapse/>}Summarize all
        </button>
      </div>
      {rows.map(({ message: m, depth, size, checked, total }, index) => {
        const fixed = m.id === selection.promptId
        const pinned = selection.pinned.has(m.id)
        const branch = () => rows.slice(index, index + size).map(r => r.message)
        const summarized = isSummarized(m.id)
        const summary = available(m) && summaries.get(m.id)
        const open = expanded.has(m.id)
        const text = m.text.slice(0, 240).replace(/\s+/g, ' ').trim()
        const name = m.role === 'user' ? 'You' : 'Assistant'
        return <div key={m.id} className="context-row" style={{ marginLeft: Math.min(depth, 5) * 14 }}>
          <label className="context-message">
            <input type="checkbox" aria-label={`Include message ${m.ordinal} · ${name}`}
              checked={fixed || selection.ids.has(m.id)} disabled={selection.disabled || !selectable(m, selection)}
              onChange={e => setChecked(selection, [m], e.target.checked)}/>
            <span><strong>#{m.ordinal} · {name}</strong>
              {fixed ? ' · Prompt' : !available(m) ? ' · Excluded' : pinned ? ' · Pinned' :
                summarized ? (selection.summaries.has(m.id) ? ' · Summary' : ' · Auto summary') +
                  (ai && saved?.texts && !summary ? ' pending' : '') :
                selection.fullText.has(m.id) ? ' · Full text' : m.generation && ' · ' + m.generation.model}
              <span title={text}>{text || 'No visible text'}</span>
            </span>
          </label>
          {size > 1 && total > 0 && <label className="context-branch" title="This message and all its descendants">
            <input type="checkbox" aria-label={'Include branch from message ' + m.ordinal}
              disabled={selection.disabled} checked={checked === total}
              ref={el => { if (el) el.indeterminate = checked > 0 && checked < total }}
              onChange={e => setChecked(selection, branch(), e.target.checked)}/>
            <span>{checked}/{total}</span>
          </label>}
          <PinButton message={m} selection={selection} inPicker/>
          {selectable(m, selection) && <button className="summary-toggle" disabled={selection.disabled}
            aria-pressed={summarized} aria-label={'Summarize message ' + m.ordinal}
            title={summarized ? 'Keep this message in full for this draft' : 'Include and summarize only this message'}
            onClick={() => setChecked(selection, [m], true, summarized ? 'full' : 'summary')}>
            {summarized ? <Check/> : <ListCollapse/>}Summarize
          </button>}
          {summary && <div className="context-summary">
            <button aria-expanded={open} aria-label={(open ? 'Hide' : 'View') + (ai ? ' AI summary' : ' quick excerpt') + ' for message ' + m.ordinal}
              onClick={() => setExpanded(previous => {
                const next = new Set(previous)
                if (open) next.delete(m.id)
                else next.add(m.id)
                return next
              })}>
              <ChevronRight/>{ai ? 'Saved AI summary' : 'Quick excerpt'}{summary.group && ' · ' + summary.group}
            </button>
            {open && <div className="context-summary-text">{summary.text}</div>}
          </div>}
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
