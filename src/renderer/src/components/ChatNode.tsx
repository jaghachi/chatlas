import { Discuss } from './Discussion'
import { ToolActivity } from './ToolActivity'
import { createContext, memo, useContext } from 'react'
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { ChevronDown, ChevronRight, GitBranchPlus, Pencil, RefreshCw, RotateCcw, Sparkle, UserRound } from 'lucide-react'
import { isOpen, type Message } from '../../../core/contracts'
import { MessageText, statusLabels } from './MessageText'
import { PinButton, selectable, setChecked, type Selection } from './ContextPicker'
import { Handles, MoveGrip, type CardControls } from './CardControls'
import { MaterialContent } from './MaterialNode'
import { NodeTrash } from './NodeTrash'
import type { MessageGroup } from './importGroups'
import './ChatNode.css'

export type NodeActions = {
  busy: boolean
  edit: (message: Message) => void
  answer: (id: string) => void
  focusInput: () => void
}

// Streamed text and the draft checklist change much more frequently than
// geometry. Only mounted cards need a fresh copy of these values.
export const MessageContent = createContext<(NodeActions & {
  messages: ReadonlyMap<string,Message>
  path: ReadonlySet<string>
  selectedId: string | null
  selection: Selection
}) | null>(null)

export type CardNode = Node<CardControls & {
  group?:MessageGroup
  toggleGroup:(id:string)=>void
  inspect: (id:string) => void
  landmark?:string
  stale: boolean
  count: number
  collapsed: boolean
  toggle: (id: string) => void
  choose: (id: string) => void
}, 'message'>

export default memo(function ChatNode({ id, data }: NodeProps<CardNode>) {
  const { count, collapsed, toggle, choose } = data
  const { messages, path, selectedId, selection, busy, answer, edit, focusInput } = useContext(MessageContent)!
  const canvas = useContext(MaterialContent)!
  const m = messages.get(id)
  if (!m) return null
  const active = path.has(id), current = selectedId === id
  const user = m.role === 'user'
  const prompt = selection.promptId === id
  const included = prompt || selection.ids.has(id)
  const g = m.generation
  const open = isOpen(m.status)
  const group=data.group
  const parent=m.parentId?messages.get(m.parentId):undefined
  const author=m.sourceSpeaker&&m.sourceSpeaker!==m.role?m.sourceSpeaker:user?'You':'Assistant'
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
        <strong>{author}</strong>
        <span className="node-number">#{m.ordinal}</span>
        {g && <span className="message-model" title={g.reportedModel && g.reportedModel !== g.model ?
          'Reported model · ' + g.reportedModel : g.label + ' · ' + g.model}>
          {[g.provider === 'ollama' ? 'Local' : g.usage,(g.provider !== 'ollama' || g.label !== 'Ollama') && (g.account ?? g.label),
            (!m.imported || g.model!==g.label && g.model!=='Imported') && g.model].filter(Boolean).join(' · ')}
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
      <NodeTrash label={'Remove message ' + m.ordinal + ' from canvas'} action="Remove"
        description="This message stays in the conversation history. Replies and context selections stay intact. You can restore the node from Cards."
        disabled={open || canvas.workspace.working} onDelete={() => canvas.deleteNode(id)}/>
    </div>
    {group&&<button className="message-group nodrag nopan" aria-expanded={group.expanded}
      aria-label={(group.expanded?'Collapse ':'Expand ')+group.members.length+' messages by '+author}
      onClick={()=>data.toggleGroup(id)}>
      {group.expanded?<ChevronDown/>:<ChevronRight/>}
      <span>{group.members.length} messages by {author}</span>
      {!group.expanded&&<small>{messages.get(group.members[0]!)?.text.slice(0,72)||'Attachment'}</small>}
    </button>}
    <MessageText message={m}/>
    {g?.attemptId && <ToolActivity attempt={g.attemptId}/>}
    <div className="topic-preview" aria-hidden="true">{data.landmark && <strong>{data.landmark} · </strong>}{m.text.slice(0,180)}</div>
    <div className="message-actions nodrag nopan">
      {user ? <>
        {parent?.role!=='user'&&<button onClick={() => edit(m)}><Pencil/>Edit</button>}
        {m.contentKind!=='attachment'&&<button disabled={busy} onClick={() => answer(id)}><RefreshCw/>Answer again</button>}
      </> : m.status === 'completed' ? <>
        <button className="branch-here" onClick={() => { choose(id); focusInput() }}><GitBranchPlus/>Branch here</button>
        {parent?.role==='user'&&parent.contentKind!=='attachment'&&<button disabled={busy} onClick={() => answer(parent.id)}><RefreshCw/>Regenerate</button>}
      </> : !open && <button disabled={busy} onClick={() => answer(m.parentId!)}><RotateCcw/>Retry</button>}
      <button aria-label={'Inspect message ' + m.ordinal} title="Inspect inputs and links" onClick={() => data.inspect(id)}>
        {data.stale ? 'Out of date' : 'Inspect'}</button>
      {m.status==='completed' && !m.restricted && <Discuss compact origin={id} label={'Start debate at message '+m.ordinal}/>}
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
