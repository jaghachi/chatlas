import { chooseService,families,providerKey } from '../../../core/routing'
import { useToolPreferences } from '../toolPreferences'
import { createContext,useEffect,useRef,useState,type RefObject } from 'react'
import { Bot,FolderOpen,ListChecks,RefreshCw,Unplug } from 'lucide-react'
import type { TurnRequest,Tuning } from '../../../core/contracts'
import { contextCeiling,modelBudget,inputBudget,minimumInput } from '../../../core/capabilities'
import { describePolicy,runtimeRequest,type RuntimeAction,type RuntimeStatus } from '../../../core/runtime'
import { unwrap,type Workspace } from '../workspace'
import type { Organization } from '../organization'
import './RuntimePicker.css'

type Choice={owner?:string;model?:string;effort?:string;context?:number;plan?:boolean}
const keyFor=(base:TurnRequest)=>base.placement?.id ?? base.conversationId
const help:Record<RuntimeStatus['state'],string>={
  idle:'Choose a local project to check the Codex CLI. Runs can send input to OpenAI.',
  missing:'Codex was not found. Install the official CLI locally, then recheck.',
  incompatible:'This CLI does not support the required App Server protocol. Update Codex and recheck.',
  signin:'Sign in to the Codex CLI with ChatGPT, then recheck. API keys are not used.',
  empty:'Codex reported no visible text models. Check your account access, then recheck.',
  blocked:'Codex could not verify this project or service. Choose another folder or recheck the local installation.',
  offline:'Codex disconnected. Check the local installation and recheck to start a fresh session.',
  hub:'Codex runs are available only on the standalone desktop. This workspace uses a hub.',
  project:'Choose an accessible local project directory.',
  ready:''
}

// Runtime choices are window-local, independently keyed for every composer.
// A manual capacity is stored through the existing scoped preferences.
export function useRunPicker(w:Workspace,org:Organization) {
  const [status,show]=useState<RuntimeStatus>({state:'idle'})
  const [picks,set]=useState<Record<string,Choice>>({})
  const [busy,lock]=useState(false)
  const token=useRef(0)
  const hub=w.host?.mode==='hub'
  const current:RuntimeStatus=hub?{state:'hub'}:status
  const {catalog}=current
  const preferences=useToolPreferences(w,current)
  const tuningScope='@runtime/'+(w.snapshot?.conversation.projectId ?? '')
  const live=w.snapshot?.live
  const previous=useRef(live?.attemptId)
  useEffect(()=>{
    if(previous.current && !live && status.state==='ready')void refresh('status')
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
    if(hub)return
    const ticket=++token.current
    if(action!=='status')lock(true)
    try {
      const next=unwrap(await window.chatlas.runtime(action))
      if(ticket!==token.current)return
      show(next)
      if(key && next.catalog)set(all=>{
        const pick=all[key]
        if(!pick || pick.owner || pick.model)return all
        return {...all,[key]:{...defaults(next),plan:pick.plan}}
      })
      if(action!=='status')w.setIssue(null)
    }catch(error){w.report(error)}
    finally{if(ticket===token.current)lock(false)}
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
      enable:()=>{set(prev=>({...prev,[key]:defaults(current)}));w.setIssue(null);if(!catalog)void refresh('status',key)},
      direct:()=>{set(prev=>{const next={...prev};delete next[key];return next});w.setIssue(null)},
      plan,canPlan,setPlan,status:current,busy,action:(action:RuntimeAction)=>void refresh(action,key)}
  }
  return {forPrompt,preferences}
}
export const RunContext=createContext<ReturnType<typeof useRunPicker>|null>(null)
export type Pick=ReturnType<ReturnType<typeof useRunPicker>['forPrompt']>

export function RuntimePicker({run,locked,panel}:{run:Pick;locked:boolean;panel:RefObject<HTMLElement|null>}) {
  const {status,caps,model,budget,context,known,effort,invalidEffort}=run
  const {catalog,workspace,state}=status
  const busy=run.busy || locked
  const description=state!=='ready'?status.detail ?? help[state]:run.changed?'The account or project changed. Select a model again.':
    model && !known?'Model removed. Select another Codex model.':
    run.plan && !run.canPlan?'Plan mode is unavailable. Recheck Codex or turn off Plan mode.':
    invalidEffort?'Reasoning effort unavailable. Review the current runtime options.':status.detail ?? help[state]
  const ceiling=contextCeiling(caps)
  const maximum=caps.maxContext && caps.maxContext>budget.context ? caps.maxContext : undefined
  return <section ref={panel} className="runtime-picker" aria-label="Codex runtime">
    <div className="run-top"><Bot/><strong>Codex</strong>{status.version && <span>{status.version}</span>}
      {(run.canPlan || run.plan) && <button type="button" className="run-mode" aria-label="Plan mode" aria-pressed={run.plan}
        title={run.plan?'Return to default mode (/default)':'Use Codex Plan mode (/plan)'} disabled={busy}
        onClick={()=>run.setPlan(!run.plan)}><ListChecks/>{run.plan?'Plan on':'Plan'}</button>}
      <span className="run-spacer"/>
      {state!=='hub' && <>
        <button aria-label={workspace?'Change project':'Choose project'} disabled={busy} onClick={()=>run.action('choose')}>
          <FolderOpen/>{workspace?'Change project':'Choose project'}</button>
        <button aria-label="Recheck Codex" disabled={busy} onClick={()=>run.action('recheck')}><RefreshCw className={run.busy?'spin':''}/>Recheck</button>
        {catalog && <button aria-label="Disconnect Codex" title="End the local Codex session" disabled={busy}
          onClick={()=>run.action('disconnect')}><Unplug/></button>}
      </>}
    </div>
    {workspace && <details className="run-path" title={workspace}><summary>{workspace.split(/[\\/]/).at(-1)}</summary>{workspace}</details>}
    {(run.busy || description) && <p role="status">{run.busy?'Checking local Codex…':description}</p>}
    {known && invalidEffort && !caps.efforts?.length && <button disabled={busy}
      onClick={()=>run.tune({effort:caps.defaultEffort})}>Use runtime default</button>}
    {status.native && <details className="run-policy">
      <summary title="Native Codex settings">{describePolicy(status.native,run.scoped.levels.effective,run.searchLabel)}</summary>
      {known && <div>{model} · {run.plan?'Plan mode':'Default mode'} · {effort ?? 'Default effort'}</div>}
      {!!maximum && <div>Catalog maximum · {maximum.toLocaleString()} tokens. Codex controls the active window.</div>}
      <div>Codex enforces the effective permissions for this folder. A stricter system policy can limit these settings.</div>
      {status.native.servers.map((s,i)=><div key={i}>MCP · {s.name} · {s.status ?? 'Configured'}{s.required?' · Required':''}</div>)}
      {Object.entries(status.native.features).map(([name,active])=><div key={name}>{name.replaceAll('_',' ')} · {active?'Enabled':'Off in Codex'}</div>)}
      {status.native.capabilities.webSearch===false && <div>Web search unavailable from this Codex provider</div>}
      {status.native.capabilities.imageGeneration===false && <div>Image generation unavailable from this Codex provider</div>}
    </details>}
    {status.native?.servers.filter(s=>s.status==='failed').map((s,i)=><p role="status" key={i}>{s.name} failed to start. Check this MCP connection and recheck Codex.</p>)}
    {catalog && <div className="run-fields">
      <label>Codex model<select data-setting="model" aria-label="Codex model" disabled={busy} value={model} onChange={e=>run.select(e.target.value)}>
        {!known && <option value={model} disabled>{model?model+' (unavailable)':'Select a model'}</option>}
        {catalog.models.map(id=><option key={id} value={id}>{catalog.names?.[id] || id}</option>)}
      </select></label>
      <label>Reasoning effort<select data-setting="effort" aria-label="Reasoning effort" disabled={busy || !caps.efforts?.length} value={effort ?? ''} onChange={e=>run.tune({effort:e.target.value})}>
        {(!effort || invalidEffort || !caps.efforts?.length) && <option disabled value={effort ?? ''}>{invalidEffort?'Unavailable':effort ?? (caps.efforts?.length?'Select effort':'Runtime default')}</option>}
        {caps.efforts?.map(e=><option key={e} value={e}>{e}{e===caps.defaultEffort?' · Default':''}</option>)}
      </select></label>
      <label>Context window<input data-setting="context" aria-label="Context window" type="number" min={minimumInput+1} max={ceiling} disabled={!known || busy} placeholder={caps.runtimeContext?.toLocaleString() ?? 'Codex managed'}
        value={context ?? ''} onChange={e=>run.tune({context:e.target.value?Number(e.target.value):undefined})}/></label>
    </div>}
    {catalog && known && <p>{!budget.context ? ceiling?'Clear the manual limit or enter up to '+ceiling.toLocaleString()+' tokens.':'Set a verified window in tokens for this account, project and model.' :
      (context?'Manual window':caps.runtimeContext?'Codex window':'Codex managed · Chatlas planning cap')+' · '+budget.context.toLocaleString()+' tokens'+
      (budget.maxInput?' · '+inputBudget(budget).toLocaleString()+' for input':'')}</p>}
  </section>
}
