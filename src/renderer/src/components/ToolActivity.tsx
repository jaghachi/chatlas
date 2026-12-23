import { createContext,useContext,useEffect,useState } from 'react'
import { Download,ExternalLink,Wrench } from 'lucide-react'
import { unwrap } from '../workspace'
import type { Message } from '../../../core/contracts'
import type { Attachment,ResultMeta } from '../../../core/results'
import type { ToolState } from '../../../core/tools'
import type { LibraryPanel } from './useLibrary'

export type ToolView={ tab:'Access'|'Servers'|'Clients'|'Share branch'|'Activity'|'Audit';attempt?:string }
export function useTools(l:LibraryPanel) {
  const [view,open]=useState<ToolView>()
  const [data,set]=useState<ToolState>()
  const [version,bump]=useState(0)
  const chat=l.canvas.chat
  const project=l.active
  useEffect(()=>{
    set(undefined)
    open(undefined)
    if (!chat) return
    let seq=0
    const refresh=async (changed=false)=>{
      const now=++seq
      try {
        const state=unwrap(await window.chatlas.toolState({ projectId:project,conversationId:chat }))
        if (now!==seq) return
        set(state)
        if (changed) {
          bump(v=>v+1)
          const graph=unwrap(await window.chatlas.activityGraph(chat))
          if (now===seq) l.workspace.applyGraph(chat,graph)
        }
      } catch (e) { if (now===seq) l.workspace.report(e) }
    }
    void refresh()
    const stop=window.chatlas.subscribeTools(()=>void refresh(true))
    return ()=>{ seq++;stop() }
  },[chat,project])
  return { view,open,data,version }
}
type Activity=ReturnType<typeof useTools>
export const ActivityContext=createContext<Activity|undefined>(undefined)
export function ToolButton({ tools }: { tools:Activity }) {
  if (!tools.data?.enabled && !tools.data?.approvals.length) return null
  return <button className="tree-switch" aria-label="Tool activity" title="Tool activity and approvals"
    onClick={()=>tools.open({ tab:'Activity' })}><Wrench/>{!!tools.data.approvals.length &&
      <span className="count">{tools.data.approvals.length} to review</span>}</button>
}
export function ToolActivity({ attempt }: { attempt:string }) {
  const state=useContext(ActivityContext)
  const calls=state?.data?.audit.filter(r=>r.attempt===attempt)
  if (!calls?.length) return null
  return <button className="nodrag nopan tool-attempt" onClick={()=>state?.open({ tab:'Activity',attempt })}>
    <Wrench/>{calls.length} tool {calls.length===1?'call':'calls'} · {calls[0]!.status}</button>
}
function FilePreview({file,message}:{file:Attachment;message:Message}){
  const [url,image]=useState<string>()
  const [status,show]=useState('')
  const ref={id:file.id,answerId:message.id,conversationId:message.conversationId}
  useEffect(()=>{
    let active=true
    if(file.mime.startsWith('image/'))window.chatlas.resultResource({...ref,op:'image'}).then(unwrap).then(v=>{
      if(active && v?.startsWith('data:image/'))image(v)
    }).catch(()=>{if(active)show('Preview unavailable')})
    return ()=>{active=false}
  },[file.id,message.id])
  async function save(){
    try{
      const result=unwrap(await window.chatlas.resultResource({...ref,op:'save'}))
      show(result?'Saved':'')
    }catch{show('Could not save the file. Choose a new filename.')}
  }
  return <div className="answer-file">
    {url && <img src={url} alt={file.name} loading="lazy" onError={()=>show('Preview unavailable')}/>}
    <button onClick={()=>void save()} title={file.origin+' · '+file.mime+' · '+file.size.toLocaleString()+' bytes'}>
      <Download size={15}/>{file.name} · {Math.ceil(file.size/1024)} KB</button>
    {status && <span role="status">{status}</span>}
  </div>
}
export function AnswerResults({message:m,result:r}:{message:Message;result:ResultMeta}){
  const [error,show]=useState(false)
  const u=r.usage
  async function open(index:number){
    try{
      unwrap(await window.chatlas.resultResource({op:'source',index,conversationId:m.conversationId,answerId:m.id}))
      show(false)
    }catch{show(true)}
  }
  return <div className="answer-results">
    {r.files.map(file=><FilePreview key={file.id} file={file} message={m}/>)}
    {r.attribution?.map((line,i)=><span key={i}>{line}</span>)}
    {!!r.sources.length && <div aria-label="Web sources" className="answer-sources">
      {r.sources.map((s,index)=>{
        const expired=!!s.expires && Date.now()>=s.expires
        const quote=s.start!=null && s.end!=null?m.text.slice(s.start,s.end).slice(0,250):''
        return <button key={index} title={[s.url,quote].filter(Boolean).join('\n')} disabled={expired} onClick={()=>void open(index)}>
          <ExternalLink size={13}/><span>{index+1}. {s.title} · {new URL(s.url).hostname}
          {expired?' · Expired':s.temporary?' · Temporary':''}</span></button>
      })}
    </div>}
    {error && <span role="alert">Source unavailable or expired.</span>}
    {(!!r.activity.length || u) && <details>
      <summary>{r.activity.length?'Run activity':'Usage'}{u?.input!=null?' · '+u.input.toLocaleString()+' in':''}
        {u?.output!=null?' · '+u.output.toLocaleString()+' out':''}</summary>
      {r.activity.map((label,i)=><div key={i}>{label}</div>)}
      {u && <div>{[u.requests && u.requests+' requests',u.window && u.window+' token window',
        u.cached && u.cached+' cached',u.reasoning && u.reasoning+' reasoning'].filter(Boolean).join(' · ')}</div>}
    </details>}
  </div>
}
