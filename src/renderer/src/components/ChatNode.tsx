import { memo } from 'react'
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { ChevronDown, ChevronRight, Sparkle, UserRound } from 'lucide-react'
import { isOpen, type Message } from '../../../core/contracts'
import { statusLabels } from './Transcript'
import './ChatNode.css'

export type CardNode = Node<{
  message: Message
  active: boolean
  current: boolean
  count: number
  collapsed: boolean
  toggle: (id: string) => void
  choose: (id: string) => void
}, 'message'>

export default memo(function ChatNode({ id, data }: NodeProps<CardNode>) {
  const { message: m, active, current, count, collapsed, toggle, choose } = data
  const user = m.role === 'user'
  const preview = m.text.slice(0, 160).trim().replace(/\s+/g, ' ')
  return <div className={`tree-card ${active ? 'ancestor' : ''} ${current ? 'current' : ''}`} data-status={m.status}>
    <Handle type="target" position={Position.Top}/>
    <div className="card-target" role="button" tabIndex={0} aria-pressed={current}
      onClick={() => choose(id)} onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); choose(id) }
      }}>
      <div className="card-heading">
        <span className={user ? 'user-icon' : 'assistant-icon'}>
          {user ? <UserRound size={13}/> : <Sparkle size={13} fill="currentColor"/>}
        </span>
        {user ? 'You' : 'Assistant'}
        <span className={isOpen(m.status) ? 'writing' : ''}>{statusLabels[m.status]}</span>
      </div>
      <p className={isOpen(m.status) ? 'fixed-preview' : ''}>
        {preview || (isOpen(m.status) ? '…' : 'No visible text')}
      </p>
      {m.generation && <div className="card-model"
        title={[m.generation.usage, m.generation.label, m.generation.model].join(' · ')}>
        <span>{m.generation.provider === 'ollama' ? m.generation.usage :
          m.generation.account ? m.generation.label : 'API · ' + m.generation.label}</span>
        <span>· {m.generation.model}</span>
      </div>}
    </div>
    {count > 0 && <button className="fold nodrag nopan"
      onClick={() => toggle(id)} title={collapsed ? 'Expand branch' : 'Collapse branch'}
      aria-label={collapsed ? 'Expand branch' : 'Collapse branch'} aria-expanded={!collapsed}>
      {collapsed ? <><ChevronRight/>{count}</> : <ChevronDown/>}
    </button>}
    <Handle type="source" position={Position.Bottom}/>
  </div>
})
