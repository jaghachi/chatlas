import { createContext,useEffect,useRef,useState } from 'react'
import { chooseService,families,providerKey } from '../../../core/routing'
import type { TurnRequest,Tuning } from '../../../core/contracts'
import { modelBudget,inputBudget,minimumInput } from '../../../core/capabilities'
import { runtimeRequest,type RuntimeAction,type RuntimeStatus } from '../../../core/runtime'
import { useToolPreferences } from '../toolPreferences'
import { unwrap,type Workspace } from '../workspace'
import type { Organization } from '../organization'
import type { Prompt } from './useDraftBoard'

type Choice={owner?:string;model?:string;effort?:string;context?:number;plan?:boolean}
const keyFor=(base:TurnRequest)=>base.placement?.id ?? base.conversationId

// Composers keep independent model choices. The desktop owns the folder
// shared by the composers in one conversation, and the single live CLI.
export function useRunPicker(w:Workspace,org:Organization,prompts:Prompt[]) {
  const chat=w.snapshot?.conversation.id
  const [session,show]=useState<{chat:string;status:RuntimeStatus}>()
  const [picks,set]=useState<Record<string,Choice>>({})
  const [busy,lock]=useState(false)
  const token=useRef(0)
  const pending=useRef<Promise<unknown>|undefined>(undefined)
  const hub=w.host?.mode==='hub'
  const current:RuntimeStatus=hub?{state:'hub'}:session && session.chat===chat?session.status:{state:'idle'}
  const {catalog}=current
  const preferences=useToolPreferences(w,current)
  const tuningScope='@runtime/'+(w.snapshot?.conversation.projectId ?? '')
  const live=w.snapshot?.live
  const previous=useRef(live?.attemptId)
  useEffect(()=>{
    if(!chat || hub)return
    // A closed or already-sent floating draft must not reconnect the CLI.
    const key=picks[chat]?chat:prompts.find(p=>p.kind==='chat' && !p.archived && !p.sending && picks[p.id])?.id
    void refresh(key?'restore':'status',key)
    return ()=>{token.current++}
  },[chat,hub])
  useEffect(()=>{
    if(previous.current && !live && current.state==='ready' && !busy)void refresh('status')
    previous.current=live?.attemptId
  },[live?.attemptId])
  function defaults(next:RuntimeStatus,model=next.primary) {
    const owner=next.catalog?.profile.id
    const cap=model && next.catalog?.capabilities?.[model]
    if(!owner || !cap || !model)return {}
    const prefs=org.get(tuningScope,owner,model)
    return {owner,model,effort:prefs.effort ?? cap.defaultEffort,context:prefs.context}
  }
  async function refresh(action:RuntimeAction,key?:string) {
    if(hub || !chat)return
    const ticket=++token.current
    lock(action!=='status')
    try {
      // Let an in-flight folder change finish before reusing the CLI. Skip
      // intermediate conversations when navigating during discovery.
      if(pending.current)await pending.current.catch(()=>{})
      if(ticket!==token.current)return
      const call=window.chatlas.runtime({action,conversationId:chat})
      pending.current=call
      const next=unwrap(await call)
      if(ticket!==token.current)return
      show({chat,status:next})
      if(key && next.catalog)set(all=>{
        const pick=all[key]
        if(!pick || pick.owner || pick.model)return all
        return {...all,[key]:{...defaults(next),plan:pick.plan}}
      })
      if(action!=='status' && action!=='restore')w.setIssue(null)
    }catch(error){if(ticket===token.current)w.report(error)}
    finally{if(ticket===token.current){pending.current=undefined;lock(false)}}
  }
  function forPrompt(base:TurnRequest){
    const key=keyFor(base)
    const choice=picks[key]
    const enabled=!!choice
    const owner=catalog?.profile.id
    const changed=!!choice?.owner && !!owner && owner!==choice.owner
    const model=changed?'':choice?.model ?? ''
    const caps=catalog?.capabilities?.[model] ?? {}
    const target=enabled && owner?{...base,profileId:owner,model}:base
    const scoped=preferences.scoped(target)
    const run=scoped.levels.effective
    const effort=changed?undefined:run.effort ?? choice?.effort
    const invalidEffort=!!effort && !caps.efforts?.includes(effort) && effort!==caps.defaultEffort
    const context=changed?undefined:run.context ?? choice?.context
    const budget={...modelBudget(caps,false,context),overhead:256}
    const known=!!catalog?.models.includes(model)
    const plan=!!choice?.plan
    const canPlan=current.native?.capabilities.plan===true
    const ready=enabled && !busy && current.state==='ready' && known && !invalidEffort && (!plan || canPlan) &&
      (!caps.efforts?.length || !!effort) && inputBudget(budget)>=minimumInput
    const options:Tuning={...(context && {context}),...(effort && caps.efforts?.includes(effort) && {effort}),
      ...(!base.agent && base.tuning?.instructions && {instructions:base.tuning.instructions})}
    const request=ready?runtimeRequest(scoped.request,current,model,options,plan):undefined
    function setPlan(value:boolean){
      set(prev=>({...prev,[key]:{...prev[key],plan:value}}))
      w.setIssue(null)
    }
    function select(name:string) {
      set(prev=>({...prev,[key]:{...defaults(current,name),plan}}))
      w.setIssue(null)
    }
    function tune(patch:Tuning) {
      if((Object.hasOwn(patch,'effort') && run.effort!==undefined) ||
         (Object.hasOwn(patch,'context') && run.context!==undefined)){
        const adjusted={...scoped.node?.run,...patch}
        if(!adjusted.context)delete adjusted.context
        if(!adjusted.effort)delete adjusted.effort
        scoped.modify({...scoped.node,run:adjusted})
        return
      }
      const updated={...choice,...patch}
      set(prev=>({...prev,[key]:updated}))
      if(owner && known)org.update(tuningScope,{effort:updated.effort,context:updated.context},owner,model)
    }
    const profile=enabled?catalog?.profile:w.profiles.find(p=>p.id===base.profileId)
    const external=!!profile && !base.agent && families.some(f=>{
      const c=chooseService(f,preferences.prefs,providerKey(profile),scoped.node?.choices).choice
      return c.kind==='service' && c.permission!=='disabled'
    })
    const search=chooseService('search',preferences.prefs,'codex',scoped.node?.choices).choice
    const searchLabel=search.kind==='native'?undefined:
      search.kind==='disabled'||search.permission==='disabled'?'disabled':
      preferences.prefs.services.find(s=>s.id===search.id)?.name ?? 'service unavailable'
    const customPolicy=!!(run.sandbox||run.reviewer||run.approval)
    return {external,customPolicy,searchLabel,preferences,scoped,target,enabled,ready,model,caps,changed,known,invalidEffort,effort,context,budget,request,select,tune,
      enable:()=>{set(prev=>({...prev,[key]:defaults(current)}));w.setIssue(null);if(!catalog)void refresh('restore',key)},
      direct:()=>{set(prev=>{const next={...prev};delete next[key];return next});w.setIssue(null)},
      plan,canPlan,setPlan,status:current,busy,action:(action:RuntimeAction)=>void refresh(action,key)}
  }
  return {forPrompt,preferences}
}
export const RunContext=createContext<ReturnType<typeof useRunPicker>|null>(null)
export type Pick=ReturnType<ReturnType<typeof useRunPicker>['forPrompt']>
