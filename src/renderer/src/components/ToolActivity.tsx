import { createContext,useContext,useEffect,useState } from 'react'
import { Wrench } from 'lucide-react'
import { unwrap } from '../workspace'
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
