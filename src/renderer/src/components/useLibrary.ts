import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { unassigned, type Citation, type LibraryInfo, type Project } from '../../../core/library'
import type { ImportReview } from '../../../core/importMemory'
import { useTransfers } from './useTransfers'
import { filing } from '../organization'
import { unwrap, type Workspace } from '../workspace'
import type { Canvas } from './useCanvas'

export type DataTab = 'Projects'|'Search'|'Memory'|'Import'|'Transfers'|'Export'|'Archive'|'Trash'|'Delete'
export type MapView = { tab:'Project'|'Draft'|'Reply'|'Preview'|'Knowledge'; answer?:string
  browse?:import('../../../core/memoryExplore').MemorySelection&{chat?:string;message?:string;query?:string} }
type Location = Citation | (Pick<Citation,'id'|'conversationId'> & {kind?:never})
export function useLibrary(w:Workspace,c:Canvas,model:string,settingsOpen=false) {
  const [info,setInfo] = useState<LibraryInfo>()
  const [tab,setTab] = useState<DataTab>()
  const [deleting,reviewDelete] = useState<Project[]>()
  const transfers=useTransfers(w.host?.mode==='standalone',tab,settingsOpen)
  const [review,setReview] = useState<(Pick<ImportReview,'progress'|'options'> & {project?:string})>()
  const [map,showMap] = useState<MapView>()
  const [knowledge,requestKnowledge]=useState<import('../../../core/memoryExplore').MemorySelection>()
  const [source,target] = useState<Citation>()
  const [pending,navigate] = useState<Location>()
  const chat = w.snapshot?.conversation.id
  const active = w.snapshot?.conversation.projectId ?? unassigned
  const trash = useMemo(() => w.allConversations.filter(c =>
    c.projectId === active && w.organizer.chats[c.id]?.state === 'trash'), [w.allConversations, w.organizer, active])
  useEffect(() => { showMap(undefined) },[chat,active])
  const generation=useRef(0)
  const version=info?.version
  const delivery=transfers.status?.moves?.delivery.complete
  const recovered=transfers.status?.repair?.restored
  const refresh = useCallback(async () => {
    if (!chat) return
    const token=++generation.current
    try {
      const next=unwrap(await window.chatlas.library(chat))
      if(token===generation.current)setInfo(next)
    }catch(e){if(token===generation.current)w.report(e)}
  },[chat,w.report])
  useEffect(() => {
    void refresh()
    return ()=>{generation.current++}
  },[refresh,active,delivery,recovered,w.libraryRevision])
  const last=useRef<{chat?:string;version?:string}>({})
  useEffect(()=>{
    const prior=last.current
    last.current={chat,version}
    if(!prior.version || prior.version===version || chat!==prior.chat)return
    target(undefined);navigate(undefined);requestKnowledge(undefined)
    showMap(current=>current?.tab==='Preview'?undefined:current&&{tab:current.tab})
    w.setMemoryFailure(undefined)
    if(w.preview)w.closePreview()
  },[version,chat])
  useEffect(()=>{
    if(!info?.activeMemory?.provisioning)return
    const timer=setTimeout(()=>void refresh(),1200)
    return ()=>clearTimeout(timer)
  },[info,refresh])
  useEffect(() => {
    if (!pending || chat!==pending.conversationId) return
    if (pending.kind === 'archive' || pending.kind === 'memory') {
      target(pending)
      setTab(pending.kind === 'archive' ? 'Archive' : 'Memory')
    } else c.locate(pending.id)
    navigate(undefined)
  },[pending,chat])
  async function reload() {
    generation.current++
    transfers.refresh()
    await w.reload()
    await refresh()
  }
  function open(next:DataTab,ref?:Citation) {
    w.setIssue(null)
    c.close()
    setReview(undefined)
    requestKnowledge(undefined)
    target(ref)
    setTab(next)
    void refresh()
  }
  function openReview({progress,options}:ImportReview,project?:string) {
    open('Import')
    setReview({progress,options,project})
  }
  function close() { setTab(undefined);requestKnowledge(undefined) }
  function locate(ref:Location) {
    // Memory and Recovery results open another Data page in this same window.
    if (ref.kind !== 'memory' && ref.kind !== 'archive') close()
    navigate(ref)
    if (chat!==ref.conversationId) void w.open(ref.conversationId)
  }
  function searchKnowledge(project:string,folder?:string){
    open('Memory')
    requestKnowledge({project,folder})
  }
  async function switchProject(id:string) {
    const selected = w.conversations.find(chat => chat.projectId===id && !filing(w.organizer,chat).state)
    close()
    await w.open(selected?.id, id)
  }
  return { active,info,version,model,transfers,knowledge,searchKnowledge,refresh,reload,open,review,openReview,deleting,reviewDelete,source,locate,close,tab,switchProject,workspace:w,canvas:c,map,showMap,trash }
}
export type LibraryPanel = ReturnType<typeof useLibrary>
