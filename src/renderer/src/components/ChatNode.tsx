import { memo } from 'react'
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { ChevronDown, ChevronRight, GitBranchPlus, Pencil, RefreshCw, RotateCcw, Sparkle, UserRound } from 'lucide-react'
import { isOpen, type Message } from '../../../core/contracts'
import { MessageText, statusLabels } from './MessageText'
import { PinButton, selectable, setChecked, type Selection } from './ContextPicker'
import { Handles, MoveGrip, type CardControls } from './CardControls'
import './ChatNode.css'

export type NodeActions = {
  busy: boolean
  edit: (message: Message) => void
  answer: (id: string) => void
  focusInput: () => void
}

export type CardNode = Node<NodeActions & CardControls & {
  message: Message
  active: boolean
  current: boolean
  selection: Selection
  count: number
  collapsed: boolean
  toggle: (id: string) => void
  choose: (id: string) => void
}, 'message'>

export default memo(function ChatNode({ id, data }: NodeProps<CardNode>) {
  const { message: m, active, current, count, collapsed, toggle, choose, selection, busy, answer, edit, focusInput } = data
  const user = m.role === 'user'
  const prompt = selection.promptId === id
  const included = prompt || selection.ids.has(id)
  const g = m.generation
  const open = isOpen(m.status)
  return <article className={`tree-card message nopan ${m.role} ${active ? 'ancestor' : ''} ${current ? 'current' : ''}`}
    data-status={m.status} data-message-id={id}>
    <Handle type="target" position={Position.Top}/>
    <div className="byline">
      <MoveGrip label={'message ' + m.ordinal}/>
      <div className="card-target" role="button" tabIndex={0} aria-pressed={current}
        aria-label={`Select message ${m.ordinal}`} onClick={() => choose(id)}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); choose(id) }
        }}>
        <span className="avatar">{user ? <UserRound size={15}/> : <Sparkle size={15} fill="currentColor"/>}</span>
        <strong>{user ? 'You' : 'Assistant'}</strong>
        <span className="node-number">#{m.ordinal}</span>
        {g && <span className="message-model" title={g.reportedModel && g.reportedModel !== g.model ?
          'Reported model · ' + g.reportedModel : g.label + ' · ' + g.model}>
          {g.usage} · {g.provider !== 'ollama' && (g.account ?? g.label) + ' · '}{g.model}
        </span>}
        {m.status !== 'completed' && <span className={open ? 'status writing' : 'status'}>{statusLabels[m.status]}</span>}
      </div>
      <PinButton message={m} selection={selection}/>
      <label className="card-check nodrag nopan" title={prompt ? 'Original prompt' : selection.pinned.has(id)
        ? 'Unpin to exclude this message' : m.status !== 'completed'
        ? 'Only complete messages can be included' : 'Include this message in context'}>
        <input type="checkbox" aria-label={'Include node ' + m.ordinal} checked={included}
          disabled={selection.disabled || !selectable(m, selection)}
          onChange={e => setChecked(selection, [m], e.target.checked)}/>
        {prompt ? 'Prompt' : selection.pinned.has(id) ? 'Pinned' : selection.summaries.has(id) ? 'Summary' : 'Context'}
      </label>
    </div>
    <MessageText message={m}/>
    <div className="message-actions nodrag nopan">
      {user ? <>
        <button onClick={() => edit(m)}><Pencil/>Edit</button>
        <button disabled={busy} onClick={() => answer(id)}><RefreshCw/>Answer again</button>
      </> : m.status === 'completed' ? <>
        <button className="branch-here" onClick={() => { choose(id); focusInput() }}><GitBranchPlus/>Branch here</button>
        <button disabled={busy} onClick={() => answer(m.parentId!)}><RefreshCw/>Regenerate</button>
      </> : !open && <button disabled={busy} onClick={() => answer(m.parentId!)}><RotateCcw/>Retry</button>}
      {count > 0 && <button className="fold" onClick={() => toggle(id)}
        title={collapsed ? 'Expand branch' : 'Collapse branch'}
        aria-label={collapsed ? 'Expand branch' : 'Collapse branch'} aria-expanded={!collapsed}>
        {collapsed ? <ChevronRight/> : <ChevronDown/>}{count} {count === 1 ? 'branch' : 'branches'}
      </button>}
    </div>
    <Handle type="source" position={Position.Bottom}/>
    <Handles id={id} custom={data.custom} reset={data.reset}/>
  </article>
})
