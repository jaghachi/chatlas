import { hostedKindsFor,type HostedSettings } from '../../../core/hosted'
import { useState } from 'react'
import { Settings2,Wrench,X } from 'lucide-react'
import { chooseService,families,familyNames,permissionNames,priority,providerKey,providers,
  type Choice,type ProviderKey,type RunScope,type ToolChoices,type ToolPermission } from '../../../core/routing'
import type { Profile,Route } from '../../../core/contracts'
import type { RuntimeOverrides } from '../../../core/runtime'
import type { Workspace } from '../workspace'
import { Modal } from './Controls'
import type { Pick } from './useRunPicker'
import './ServiceDialog.css'

export function ToolSelections({route}:{route:Route}){
  const routing=route.routing!
  const extra=routing.choices.some(c=>c.source!=='native' || c.state==='service')
  return <details className="service-summary" open={extra}>
    <summary>Tool services · {routing.choices.filter(c=>c.state==='native'||c.state==='service').length} available</summary>
    {routing.choices.map(({family,source,service,permission,state,reason,native})=>
      <div key={family}>
        <strong>{familyNames[family]}</strong> · {priority[source]} · {state==='native'?'Native':state==='disabled'?'Disabled':
          state==='unavailable'?'Unavailable':service?.name}
        {state==='native' && !service && <span>{route.profile.destination} · {route.profile.account ?? route.profile.label} · {route.profile.usage} · Native permissions</span>}
        {state==='native' && family==='shell' && !!routing.resources?.skills?.length &&
          <span>Shell skills · {routing.resources.skills.join(', ')}</span>}
        {state==='native' && family==='files' && <span>{routing.resources?.stores?.join(', ')}</span>}
        {state==='native' && family==='connectors' && <span>{routing.resources?.endpoint} · {routing.resources?.names?.join(', ') || 'All tools with individual approval'}</span>}
        {service && <span>{service.name} · {service.destination} · {service.account} · {service.usage} · {permissionNames[permission!]}</span>}
        {reason && <span>{reason} {state==='unavailable' && native?'Chatlas will ask before using native for this turn.':''}</span>}
      </div>)}
  </details>
}

export function ServiceButton({run,disabled,profile,open,show}:{run:Pick;disabled:boolean;profile?:Profile;
    open?:'node'|'codex';show:(tab?:'node'|'codex')=>void}){
  const provider=run.enabled?'codex':profile?providerKey(profile):'openai'
  return <>
    <button className="icon service-trigger" data-selected={!!run.scoped.node || run.external}
      title="Tool services and permissions" aria-label="Tool services" disabled={disabled}
      onClick={()=>{run.preferences.refresh();show('node')}}><Wrench size={16}/></button>
    {open && <ServiceDialog run={run} provider={provider} initial={open} close={()=>show()}/>}
  </>
}
export function GlobalServices({workspace:w,run}:{workspace:Workspace;run:Pick}){
  const [open,show]=useState(false)
  if(!run.preferences.active)return null
  const profile=w.profile
  return <section className="settings-row">
    <div><h3><Settings2/>Tool services</h3><p>Choose a service for all models or set a provider default.</p></div>
    <button className="secondary" onClick={()=>{run.preferences.refresh();show(true)}}>Configure tools</button>
    {open && <ServiceDialog run={run} provider={run.enabled?'codex':profile?providerKey(profile):'openai'} global close={()=>show(false)}/>}
  </section>
}
type Tab='node'|'global'|'provider'|'codex'|'resources'
function ServiceDialog({run,provider,global,initial,close}:{run:Pick;provider:ProviderKey;global?:boolean;initial?:'node'|'codex';close:()=>void}){
  const [tab,select]=useState<Tab>(global?'global':initial ?? 'node')
  const [target,change]=useState(provider)
  const [level,scope]=useState<RunScope|'prompt'>('prompt')
  const [dirty,mark]=useState(false)
  const [busy,lock]=useState(false)
  const [error,report]=useState(false)
  const {prefs,update,project,chat}=run.preferences
  const [scopeId,switchAccount]=useState('')
  const account=scopeId?prefs.accounts.find(a=>a.scope===scopeId):prefs.accounts[0]
  const [selection,configure]=useState<HostedSettings['selected']>({})
  const selectedResources=dirty?selection:account?.selected ?? {}
  function editResources(next:HostedSettings['selected']){
    if(!account)return
    switchAccount(account.scope)
    configure(next)
    mark(true)
  }
  const [draft,set]=useState<ToolChoices>({})
  const [tuning,tune]=useState<RuntimeOverrides>({})
  const stored=tab==='global'?prefs.global:tab==='provider'?prefs.providers[target]:run.scoped.node?.choices
  const choices=dirty?draft:stored ?? {}
  const current=dirty?tuning:run.scoped.levels[level]
  const tabs:Tab[]=global?['global','provider']:['node','global','provider',...(run.enabled && run.known?['codex' as const]:[])]
  if(prefs.accounts.length)tabs.push('resources')
  const labels={resources:'Hosted tools',node:'This node',global:'Global override',provider:'Provider global',codex:'Codex run'}
  function changeChoice(f:typeof families[number],value?:Choice){
    const next={...choices}
    if(value)next[f]=value
    else delete next[f]
    set(next);mark(true)
  }
  function patch(value:RuntimeOverrides){
    tune(Object.fromEntries(Object.entries({...current,...value}).filter(([,v])=>v!==undefined)))
    mark(true)
  }
  async function save(){
    if(!dirty||!chat||busy)return
    lock(true)
    let success=true
    if(tab==='resources')success=!!account &&
      await update({op:'resources',scope:account.scope,chat,revision:prefs.revision,selected:selection})
    else if(tab==='node')run.scoped.modify({...run.scoped.node,choices,
      browserProfile:prefs.services.some(s=>s.execution==='desktop' && choices.browser?.kind==='service' && s.id===choices.browser.id)
        ?run.scoped.node?.browserProfile:undefined})
    else if(tab==='codex'){
      if(level==='prompt')run.scoped.modify({...run.scoped.node,run:current})
      else success=await update({op:'codex',chat,project:project!,owner:run.status.catalog!.scope!,model:run.model,
        revision:prefs.revision,scope:level,...(level==='branch' && {branch:run.scoped.branch}),value:current})
    }else success=await update({op:'tools',chat,provider:tab==='global'?null:target,revision:prefs.revision,choices})
    lock(false)
    if(success)close()
    else report(true)
  }
  return <Modal className="service-dialog" label="Tool services" close={busy?undefined:close}>
    <header><h2>Tool services</h2><button className="icon" disabled={busy} aria-label="Close tool services" onClick={close}><X/></button></header>
    <div className="service-tabs">{tabs.map(t=><button key={t} disabled={busy || (dirty && t!==tab)}
      aria-pressed={t===tab} onClick={()=>select(t)}>{labels[t]}</button>)}</div>
    <div className="services-body">
      {tab==='resources'?<>
        <p>Choose saved connections for this API account. These choices apply across chats that use its hosted tools.</p>
        <label>API connection<select value={account?.scope ?? ''} disabled={dirty} onChange={e=>switchAccount(e.target.value)}>
          {!account && <option value="" disabled>Connection unavailable</option>}
          {prefs.accounts.map(a=><option key={a.scope} value={a.scope}>{a.profile.label}</option>)}
        </select></label>
        {account && <>
          <p>{account.profile.destination} · {account.profile.usage}</p>
          {hostedKindsFor(account.profile).map(kind=>{
            const options=account.connections.filter(c=>c.kind===kind)
            const id=selectedResources[kind]
            const item=options.find(c=>c.id===id)
            return <section className="service-option" key={kind}>
              <label>{familyNames[kind]} connection<select value={id ?? ''} onChange={e=>{
                const next={...selectedResources}
                if(e.target.value)next[kind]=e.target.value
                else delete next[kind]
                editResources(next)
              }}>
                <option value="">{options.length?'None':'No saved connections'}</option>
                {id && !item && <option value={id} disabled>Connection unavailable</option>}
                {options.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}
              </select></label>
              {item && <p>{item.value.endpoint ?? item.value.stores?.join(', ') ?? item.value.skills?.join(', ')}
                {item.value.endpoint && ' · '+(item.value.names?.join(', ') || 'All tools with individual approval')}</p>}
            </section>
          })}
        </>}
        <p>Manage these connections under Settings → Connections → Hosted tools. Changing a destination can make previous tool overrides unavailable.</p>
      </>:tab==='codex'?<>
        <p>{run.model} · {run.status.workspace}</p>
        <label>Apply to<select disabled={dirty} value={level} onChange={e=>scope(e.target.value as typeof level)}>
          <option value="prompt">Only this prompt</option>
          <option value="branch" disabled={!run.scoped.branch}>Branch from the selected message</option>
          <option value="conversation">This conversation</option>
          <option value="project">This project and folder</option>
        </select></label>
        <p>Each setting inherits from the nearest branch, conversation, project and folder, then Codex. Reasoning and context limits apply to the selected model. Your Codex files stay unchanged.</p>
        {([['sandbox','File access',['read-only','workspace-write','danger-full-access']],
          ['approval','When to ask',['on-request','untrusted','never']],['reviewer','Reviewer',['user','auto_review','guardian_subagent']],
          ['search','Native search',['live','cached','disabled']],['effort','Reasoning',run.caps.efforts ?? []]] as const).map(([name,title,values])=>
          <label key={name}>{title}<select value={current[name] ?? ''} disabled={!values.length}
            onChange={e=>patch({[name]:e.target.value||undefined})}>
            <option value="">Inherit</option>{values.map(v=><option key={v} value={v}>{v.replaceAll('_',' ')}</option>)}
          </select></label>)}
        <label>Context planning limit<input type="number" min={257} max={100_000_000} value={current.context ?? ''}
          placeholder="Inherit" onChange={e=>patch({context:e.target.value?e.target.valueAsNumber:undefined})}/></label>
        {(current.approval==='never'||current.sandbox==='danger-full-access') && <p role="alert">This choice can let Codex take actions without prompting or outside the project. Review the effective permissions before sending.</p>}
      </>:<>
        <p>Node → Global override → Provider global → Native</p>
        <p>Add accounts, web services and MCP servers in Settings → Connections.</p>
        <p>{tab==='node'?'Changes apply to this prompt only. Choose Native to bypass both globals.':
          tab==='global'?'Applies across all providers, including Codex. A node choice takes priority.':
          'Applies to this provider wherever the global override is unset.'} Choose Inherit to remove a setting.</p>
        {tab==='provider' && <label>Provider<select aria-label="Provider" disabled={dirty} value={target} onChange={e=>change(e.target.value as ProviderKey)}>
          {Object.entries(providers).map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>}
        {families.map(f=>{
          const c=choices[f]
          const id=c?.kind==='service'?c.id:c?.kind ?? ''
          const services=prefs.services.filter(s=>s.family===f)
          const selected=services.find(s=>s.id===id)
          const effective=chooseService(f,{global:tab==='global'?choices:prefs.global,
            providers:tab==='provider'?{...prefs.providers,[target]:choices}:prefs.providers},target,tab==='node'?choices:undefined)
          return <section className="service-option" key={f}>
            <label>{familyNames[f]}<select aria-label={familyNames[f]+' service'} value={id} onChange={e=>{
              const v=e.target.value
              changeChoice(f,!v?undefined:v==='native'||v==='disabled'?{kind:v}:{kind:'service',id:v,permission:'ask'})
            }}>
              <option value="">Inherit</option><option value="native">Native</option>
              {c?.kind==='service' && !selected && <option value={id} disabled>Service unavailable</option>}
              {services.map(s=><option value={s.id} key={s.id} disabled={!!s.unavailable}>{s.name}{s.unavailable?' · Unavailable':''}</option>)}
              <option value="disabled">Disabled</option>
            </select></label>
            {c?.kind==='service' && <>
              <label>Permission<select value={c.permission} aria-label={familyNames[f]+' permission'}
                onChange={e=>changeChoice(f,{...c,permission:e.target.value as ToolPermission})}>
                {Object.entries(permissionNames).map(([v,name])=><option key={v} value={v}>{name}</option>)}</select></label>
              {selected && <p>{selected.destination} · {selected.account} · {selected.usage} {selected.unavailable}</p>}
            </>}
            {effective.source!==tab && c && <p>{priority[effective.source]} takes priority.</p>}
          </section>
        })}
        <p>Automatic can send tool inputs to the selected service without another prompt. Session access starts with a review and ends on disconnect. External writes and sharing project results still require separate approval.</p>
        <button className="secondary" disabled={busy} onClick={()=>void update({op:'revoke',chat:chat!}).then(ok=>{if(ok)close()})}>Revoke session permissions</button>
      </>}
      {error && <p role="alert">These settings could not be saved. Check the values and reopen the latest settings.</p>}
    </div>
    <footer><button className="secondary" disabled={busy}
      onClick={()=>{if(tab==='resources')editResources({});else {set({});tune({});mark(true)}}}>
      {tab==='resources'?'Clear selections':'Reset to inherit'}</button>
      <button disabled={busy} onClick={close}>Cancel</button>
      <button className="primary" disabled={!dirty || busy} onClick={()=>void save()}>Save choices</button></footer>
  </Modal>
}
