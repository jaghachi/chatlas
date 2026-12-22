import { createContext,useContext,useEffect,useState } from 'react'
import { Users } from 'lucide-react'
import { byIdentity,type AgentUse,type Definition,type Identity,type GroupCheck,type SlotSettings,type VersionRef } from '../../../core/agents'
import type { TurnRequest } from '../../../core/contracts'
import { unwrap } from '../workspace'
import type { Organization } from '../organization'
import type { LibraryPanel } from './useLibrary'

interface Selection { use:AgentUse; identity:Identity }
export function useAgents(l:LibraryPanel,scope:string,base:TurnRequest,org:Organization) {
  const [drafts,change]=useState<Record<string,Selection>>({})
  const [show,open]=useState(false)
  const [kind,switchTo]=useState<Definition['kind']>('agent')
  const [initial,focus]=useState<VersionRef>()
  const active=drafts[scope]
  const w=l.workspace
  function close() { open(false);focus(undefined) }
  function clear() {
    change(current=>{ const copy={ ...current };delete copy[scope];return copy })
  }
  async function choose(use:AgentUse) {
    try {
      const { conversationId,profileId,model }=base
      const identity=unwrap(await window.chatlas.resolveIdentity({ conversationId,agent:use,profileId,model }))
      // Pin the effective target to this one draft. A later default change
      // cannot retarget a reviewed choice or update a saved identity.
      const pinned={ ...use,override:{ ...use.override,profileId:identity.profileId,model:identity.model } }
      change(current=>({ ...current,[scope]:{ use:pinned,identity } }))
      if (!w.catalogs[identity.profileId]) void w.fetchModels(identity.profileId)
      l.canvas.close()
      close()
    } catch (e) { w.report(e) }
  }
  function launch(ref?:VersionRef,k:Definition['kind']='agent') { switchTo(k);focus(ref);open(true) }
  async function settingsFor(slots:(SlotSettings & { agent?:VersionRef })[],ids?:string[]) {
    const targets=await Promise.all(slots.map(async slot=>{
      const saved=slot.agent && unwrap(await window.chatlas.definition(slot.agent)).data
      const agent=saved?.kind==='agent'?saved:undefined
      const profileId=slot.profileId ?? agent?.profileId ?? base.profileId
      const model=slot.model ?? agent?.model ?? (ids?org.modelAt(ids):base.model)
      return { profileId,model,tuning:org.tuningFor(profileId,model,ids) }
    }))
    return targets.filter((s,index)=>s.model && index===targets.findIndex(p=>p.profileId===s.profileId && p.model===s.model))
  }
  async function group(ref:VersionRef,ids?:string[]):Promise<GroupCheck> {
    const { data }=unwrap(await window.chatlas.definition(ref))
    const settings=data.kind==='group'?await settingsFor(data.slots,ids):[]
    const { conversationId,profileId,model }=base
    return { conversationId,ref,profileId,model:ids?org.modelAt(ids):model,settings }
  }
  const { tuning:_old,...rest }=base
  const request:TurnRequest=active ? { ...rest,profileId:active.identity.profileId,model:active.identity.model,agent:active.use,
    tuning:org.tuningFor(active.identity.profileId,active.identity.model) } :base
  return { kind,catalogs:w.catalogs,active,request,group,settingsFor,estimate:active?byIdentity(request,active.identity):request,base,show,initial,launch,choose,close,clear }
}
export type AgentPicker=ReturnType<typeof useAgents>
export const AgentContext=createContext<AgentPicker|undefined>(undefined)
export function UseAgentButton() {
  const a=useContext(AgentContext)
  if (!a) return null
  return <button className="icon" aria-label="Use agent" title="Use agent" onClick={()=>a.launch(a.active?.use.ref)}><Users/></button>
}
export function AgentBadge() {
  const a=useContext(AgentContext)
  if (!a?.active) return null
  const { use,identity }=a.active
  return <div className="agent-badge"><button onClick={()=>a.launch(use.ref)}>
    {identity.alias} · v{use.ref.revision} · {identity.role} · {identity.style ?? 'Model default'} · {identity.model}</button>
    <button onClick={a.clear}>Model default</button></div>
}
export function AgentReadiness({ source }: { source:VersionRef }) {
  const a=useContext(AgentContext)
  const [identity,show]=useState<Identity | null>()
  const { conversationId,profileId,model }=a?.base ?? {}
  useEffect(()=>{
    if (!conversationId || !profileId || model===undefined) return
    let active=true
    void window.chatlas.resolveIdentity({ conversationId,profileId,model,agent:{ ref:source,role:'answer' } })
      .then(r=>{ if (active) show(r.ok?r.value:null) })
    return ()=>{ active=false }
  },[conversationId,profileId,model,source.id,source.revision,a?.show])
  if (!identity) return <span>{identity===null?'Unresolved · check revision':'Checking saved revision…'}</span>
  const catalog=a?.catalogs[identity.profileId]
  const available=catalog?.profile.available && catalog.models.includes(identity.model)
  const capabilities=catalog?.capabilities?.[identity.model]
  return <span>{catalog?.profile.label ?? 'Check connection'} · {identity.model} · {available?'Listed':'Unresolved'}
    {available && capabilities?.tools && ' · Tool capable'} · {identity.memory} memory</span>
}

export function AssignCard({ source }: { source:VersionRef }) {
  const a=useContext(AgentContext)
  if (!a) return null
  return <div className="time-buttons"><button onClick={()=>void a.choose({ ref:source,role:'answer' })}>Use for this draft</button>
    <button onClick={()=>void a.choose({ ref:source,role:'review' })}>Use as reviewer</button>
    <button onClick={()=>a.launch(source)}>Inspect agent revision</button></div>
}
