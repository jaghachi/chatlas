import { createContext,useContext,useEffect,useMemo,useState } from 'react'
import { MessagesSquare } from 'lucide-react'
import type { Debate } from '../../../core/debate'
import type { VersionRef } from '../../../core/agents'
import type { LibraryPanel } from './useLibrary'

export interface SetupDraft { origin?:string;ids?:string[];group?:VersionRef;previous?:Debate }
export type DiscussionView={ tab:'list' } | { tab:'setup';draft:SetupDraft } | { tab:'run';id:string }
export function useDiscussion(l:LibraryPanel) {
  const [view,set]=useState<DiscussionView>()
  const chat=l.canvas.chat
  useEffect(()=>set(undefined),[chat])
  const actions=useMemo(()=>({
    list(){ l.canvas.close();set({ tab:'list' }) },
    start(draft:SetupDraft){ l.canvas.close();set({ tab:'setup',draft }) },
    show(id:string){ l.canvas.close();set({ tab:'run',id }) },
    close(){ set(undefined) }
  }),[chat])
  return { view,actions }
}
export type Discussion=ReturnType<typeof useDiscussion>['actions']
export const DiscussionContext=createContext<Discussion|undefined>(undefined)
export function Discuss({ origin,ids,group,label='Start debate',compact,disabled,close }:
  SetupDraft & { label?:string;compact?:boolean;disabled?:boolean;close?:()=>void }) {
  const actions=useContext(DiscussionContext)
  if (!actions) return null
  return <button disabled={disabled} aria-label={label} title={label} onClick={()=>{
    close?.()
    actions.start({ origin,ids,group })
  }}>{compact?<MessagesSquare/>:label}</button>
}
export function OpenDiscussion({ id,close }:{ id:string;close?:()=>void }) {
  const actions=useContext(DiscussionContext)
  if (!actions) return null
  return <button onClick={()=>{ close?.();actions.show(id) }}>Open debate</button>
}
