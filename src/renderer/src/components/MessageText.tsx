import { AnswerResults } from './ToolActivity'
import { memo, useLayoutEffect, useRef, useState } from 'react'
import { canPreviewFile,type ImportedFile } from '../../../core/archives'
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

function Attachment({message,file}:{message:Message;file:ImportedFile}) {
  const [src,view]=useState('')
  const [notice,tell]=useState('')
  const [busy,pending]=useState(false)
  const label=file.state==='missing'?'Missing from export':file.state==='skipped'?'Skipped by choice':'Could not verify'
  const family=file.mime?.split('/')[0]
  async function open(op:'view'|'save') {
    if(op==='view'&&src){view('');return}
    pending(true);tell('')
    try {
      const r=await window.chatlas.importResource({op,id:file.id,conversationId:message.conversationId,messageId:message.id})
      if(!r.ok)tell(issues[r.issue])
      else if(r.value&&op==='view')view(r.value)
      else if(r.value)tell('File saved')
    } finally {pending(false)}
  }
  return <div className="imported-file">
    <span>{file.name}</span>
    {file.state==='available'?<div>
      {canPreviewFile(file.size,file.mime)&&
        <button disabled={busy} onClick={()=>void open('view')}>{src?'Close':'Preview'}</button>}
      <button disabled={busy} onClick={()=>void open('save')}>Save file</button>
    </div>:<small>{label}</small>}
    {notice&&<small role="status">{notice}</small>}
    {src&&(family==='image'?<img src={src} alt={file.name}/>:family==='audio'?
      <audio controls src={src}/>:<video controls src={src}/>)}
  </div>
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
    {m.imported&&!m.restricted&&<small className="import-meta">{[
      !m.generation && m.sourceProvider,m.contentKind==='transcripts' && 'Voice transcript',
      !m.unknownTime && new Date(m.createdAt).toLocaleString()
    ].filter(Boolean).join(' · ')}</small>}
    {m.text ? m.imported&&m.text.length>100000?<pre className="long-history">{m.text}</pre>:<RichText text={m.text}/> :
      open&&<div className="typing" aria-label="Waiting for reply"><i/><i/><i/></div>}
    {!m.restricted&&m.attachments?.map(file=><Attachment key={file.id} message={m} file={file}/>)}
    {m.results && !m.restricted && <AnswerResults message={m} result={m.results}/>}
    {m.generation?.failure && <p className="failure">{describeFailure(m.generation.failure,m.generation.provider)}</p>}
  </div>
})
