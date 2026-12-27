import { useEffect,useMemo,useRef,useState } from 'react'
import type { TurnRequest } from '../../core/contracts'
import { emptyPreferences,runSettings,type NodeSettings,type SettingsAction,type Preferences } from '../../core/routing'
import type { RuntimeStatus } from '../../core/runtime'
import { unwrap,type Workspace } from './workspace'
import { replyPath } from './organization'

function key(r:TurnRequest){
  return [r.conversationId,r.placement?.id ?? r.targetId ?? '',r.action].join('/')
}
export function useToolPreferences(w:Workspace,status:RuntimeStatus){
  const chat=w.snapshot?.conversation.id,project=w.snapshot?.conversation.projectId
  const [state,set]=useState<{chat:string;data:Preferences}>()
  const [nodes,edit]=useState<Record<string,NodeSettings & {runtimeKey?:string}>>({})
  const messages=w.snapshot?.messages
  const byId=useMemo(()=>new Map(messages?.map(m=>[m.id,m])),[messages])
  const latest=useRef(0)
  const active=w.host?.mode==='standalone' && !!chat
  const prefs=state && state.chat===chat?state.data:emptyPreferences()
  async function update(action:SettingsAction){
    const ticket=++latest.current
    if(action.op!=='read')w.setIssue(null)
    try{
      const data=unwrap(await window.chatlas.toolSettings(action))
      if(ticket===latest.current)set({chat:action.chat,data})
      return true
    }catch(e){if(ticket===latest.current)w.report(e);return false}
  }
  function refresh(){
    if(active)void update({op:'read',chat:chat!})
  }
  useEffect(()=>{
    if(!active)return
    refresh()
    return window.chatlas.subscribeTools(refresh)
  },[chat,project,status.discovery,active,w.catalogs])
  function scoped(r:TurnRequest){
    const id=key(r)
    const saved=nodes[id]
    const owner=status.catalog?.scope ?? ''
    const runtimeKey=owner && status.catalog?.profile.id===r.profileId?[project,owner,r.model].join('/'):undefined
    const node:NodeSettings|undefined=saved && {
      ...(saved.choices && {choices:saved.choices}),
      ...(saved.browserProfile && {browserProfile:saved.browserProfile}),
      ...(runtimeKey && runtimeKey===saved.runtimeKey && saved.run && {run:saved.run})}
    const path=runtimeKey?replyPath(messages ?? [],r,byId):[]
    const levels=runSettings(prefs.runs,owner,r.model,project ?? '',r.conversationId,path,node?.run)
    const modify=(value?:NodeSettings)=>edit(prev=>{
      const copy={...prev}
      if(value && (value.browserProfile||Object.keys(value.choices ?? {}).length||Object.keys(value.run ?? {}).length))copy[id]={...value,runtimeKey}
      else delete copy[id]
      return copy
    })
    return {node,levels,branch:path.at(-1),modify,request:node && Object.keys(node).length && !r.agent?{...r,nodeSettings:node}:r}
  }
  return {prefs,scoped,project,chat,status,active,update,refresh,used:(r:TurnRequest)=>{
    if(nodes[key(r)])scoped(r).modify()
  }}
}
export type ToolPreferences=ReturnType<typeof useToolPreferences>
