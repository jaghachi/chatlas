import { memo, useLayoutEffect, useRef } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { CornerDownRight, Pencil, RefreshCw, RotateCcw, Sparkle, UserRound } from 'lucide-react'
import { isOpen, issues, type Message } from '../../../core/contracts'
import { EmptyChat } from './Brand'

const renderers = {
  a: ({ children }: { children?: React.ReactNode }) => <span className="inert-link">{children}</span>,
  img: ({ alt }: { alt?: string }) => <span>[Image{alt ? ' · ' + alt : ''}]</span>
}
const plugins = [remarkGfm]

export const RichText = memo(function RichText({ text }: { text: string }) {
  return <div className="markdown">
    <Markdown remarkPlugins={plugins} skipHtml components={renderers}>{text}</Markdown>
  </div>
})

export const statusLabels = {
  pending: 'Waiting', streaming: 'Writing', completed: 'Complete', cancelled: 'Stopped',
  interrupted: 'Interrupted', incomplete: 'Incomplete', failed: 'Failed'
}

interface Props {
  path: Message[]
  busy: boolean
  select: (id: string) => void
  edit: (m: Message) => void
  answer: (id: string) => void
  hasChildren: boolean
  focusInput: () => void
}

const Entry = memo(function Entry({ message: m, selected, busy, select, edit, answer, hasChildren, focusInput }:
  Omit<Props, 'path'> & { message: Message; selected: boolean }) {
  const user = m.role === 'user'
  const g = m.generation
  return <article className={user ? 'user message' : 'assistant message'} data-message-id={m.id} data-status={m.status}>
    <div className="byline">
      <span className="avatar">{user ? <UserRound size={15} /> : <Sparkle size={15} fill="currentColor" />}</span>
      <strong>{user ? 'You' : 'Assistant'}</strong>
      {g && <span className="message-model" title={g.reportedModel && g.reportedModel !== g.model ?
        'Reported model · ' + g.reportedModel : g.label + ' · ' + g.model}>
        {g.usage} · {g.provider !== 'ollama' && (g.account ?? g.label) + ' · '}{g.model}
      </span>}
      {m.status !== 'completed' && <span className={isOpen(m.status) ? 'status writing' : 'status'}>
        {statusLabels[m.status]}
      </span>}
    </div>
    {m.text ? <RichText text={m.text} /> : isOpen(m.status) && <div className="typing" aria-label="Waiting for reply"><i/><i/><i/></div>}
    {g?.failure && <p className="failure">{issues[g.failure]}</p>}
    <div className="message-actions">
      {user ? <>
        <button disabled={busy} onClick={() => answer(m.id)}><RefreshCw/>Answer again</button>
        <button onClick={() => edit(m)}><Pencil/>Edit and send</button>
      </> : m.status === 'completed' ? <>
        {(!selected || hasChildren) && <button onClick={() => {
          select(m.id)
          requestAnimationFrame(focusInput)
        }}><CornerDownRight/>Continue here</button>}
        <button disabled={busy} onClick={() => answer(m.parentId!)}><RefreshCw/>Regenerate</button>
      </> : !isOpen(m.status) && <button disabled={busy} onClick={() => answer(m.parentId!)}><RotateCcw/>Retry</button>}
    </div>
  </article>
})

export default function Transcript({ path, ...actions }: Props) {
  const scroller = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const last = path.at(-1)
  useLayoutEffect(() => {
    pinned.current = true
  }, [last?.id])
  useLayoutEffect(() => {
    if (scroller.current && pinned.current) scroller.current.scrollTop = scroller.current.scrollHeight
  }, [last])
  return <div className="transcript" ref={scroller} role="region" aria-label="Selected conversation path"
    onScroll={e => {
      const { scrollHeight, clientHeight, scrollTop } = e.currentTarget
      pinned.current = scrollHeight - clientHeight - scrollTop < 70
    }}>
    {path.length ? <div className="reading-column">
      {path.map(m => <Entry key={m.id} message={m} selected={m === last} {...actions} />)}
    </div> : <EmptyChat/>}
  </div>
}
