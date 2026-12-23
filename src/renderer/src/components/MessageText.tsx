import { AnswerResults } from './ToolActivity'
import { memo, useLayoutEffect, useRef } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { isVendor,vendors } from '../../../core/developer'
import { isOpen, issues, type Message,type Issue } from '../../../core/contracts'

function describeFailure(issue:Issue,provider:string) {
  const name=provider==='openai'?'OpenAI':isVendor(provider)?vendors[provider]:undefined
  return name ? issues[issue].replace(/^[Tt]he provider/,name).replace(' the provider',' '+name) : issues[issue]
}

const renderers = {
  a: ({ children }: { children?: React.ReactNode }) => <span className="inert-link">{children}</span>,
  img: ({ alt }: { alt?: string }) => <span>[Image{alt ? ' · ' + alt : ''}]</span>
}
const plugins = [remarkGfm]

const RichText = memo(function RichText({ text }: { text: string }) {
  return <div className="markdown">
    <Markdown remarkPlugins={plugins} skipHtml components={renderers}>{text}</Markdown>
  </div>
})

export const statusLabels = {
  pending: 'Waiting', streaming: 'Writing', cancelled: 'Stopped',
  interrupted: 'Interrupted', incomplete: 'Incomplete', failed: 'Failed'
}

export const MessageText = memo(function MessageText({ message: m }: { message: Message }) {
  const scroll = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const open = isOpen(m.status)
  useLayoutEffect(() => {
    const element = scroll.current
    if (element && open && pinned.current) element.scrollTop = element.scrollHeight
  }, [m.text, open])
  return <div ref={scroll} className={'message-text nodrag nopan nowheel' + (open ? ' streaming' : '')}
    tabIndex={0} onScroll={e => {
      const { scrollHeight, clientHeight, scrollTop } = e.currentTarget
      pinned.current = scrollHeight - clientHeight - scrollTop < 40
    }}>
    {m.text ? <RichText text={m.text}/> : open && <div className="typing" aria-label="Waiting for reply"><i/><i/><i/></div>}
    {m.results && !m.restricted && <AnswerResults message={m} result={m.results}/>}
    {m.generation?.failure && <p className="failure">{describeFailure(m.generation.failure,m.generation.provider)}</p>}
  </div>
})
