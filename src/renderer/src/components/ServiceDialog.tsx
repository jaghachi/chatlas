import { validateResources,type Resources } from '../../../core/hosted'
import { useContext,useState } from 'react'
import { Settings2,Wrench,X } from 'lucide-react'
import { chooseService,families,familyNames,permissionNames,priority,providerKey,providers,
  type Choice,type ProviderKey,type RunScope,type ToolChoices,type ToolPermission } from '../../../core/routing'
import type { Profile,Route } from '../../../core/contracts'
import type { RuntimeOverrides } from '../../../core/runtime'
import type { Workspace } from '../workspace'
import { Modal } from './Controls'
import { RunContext,type Pick } from './RuntimePicker'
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
export function GlobalServices({workspace:w}:{workspace:Workspace}){
  const [open,show]=useState(false)
  const runs=useContext(RunContext)
  const chat=w.snapshot?.conversation.id
  if(!chat || !runs?.preferences.active)return null
  const run=runs.forPrompt({action:'continue',targetId:null,text:'',model:'',profileId:w.profileId,conversationId:chat})
  const profile=w.profiles.find(p=>p.id===w.profileId)
  return <section className="settings-row">
    <div><h3><Settings2/>Tool services</h3><p>Choose a service for all models or set a provider default.</p></div>
    <button className="secondary" onClick={()=>{run.preferences.refresh();show(true)}}>Configure tools</button>
    {open && <ServiceDialog run={run} provider={profile?providerKey(profile):'openai'} global close={()=>show(false)}/>}
  </section>
}
type Tab='node'|'global'|'provider'|'codex'|'resources'|'web'
function ServiceDialog({run,provider,global,initial,close}:{run:Pick;provider:ProviderKey;global?:boolean;initial?:'node'|'codex';close:()=>void}){
  const [tab,select]=useState<Tab>(global?'global':initial ?? 'node')
  const [target,change]=useState(provider)
  const [level,scope]=useState<RunScope|'prompt'>('prompt')
  const [dirty,mark]=useState(false)
  const [busy,lock]=useState(false)
  const [error,report]=useState(false)
  const {prefs,update,project,chat}=run.preferences
  const [scopeId,switchAccount]=useState('')
  const account=prefs.accounts.find(a=>a.scope===scopeId) ?? prefs.accounts[0]
  const [webKey,writeKey]=useState('')
  const [resource,configure]=useState<Resources>({})
  const data=dirty?resource:account?.value ?? {}
  const edit=(patch:Resources)=>{configure({...data,...patch});mark(true)}
  const [draft,set]=useState<ToolChoices>({})
  const [tuning,tune]=useState<RuntimeOverrides>({})
  const stored=tab==='global'?prefs.global:tab==='provider'?prefs.providers[target]:run.scoped.node?.choices
  const choices=dirty?draft:stored ?? {}
  const current=dirty?tuning:run.scoped.levels[level]
  const tabs:Tab[]=global?['global','provider']:['node','global','provider',...(run.enabled && run.known?['codex' as const]:[])]
  if(prefs.accounts.length)tabs.push('resources')
  if(prefs.web)tabs.push('web')
  const labels={web:'Ollama web',resources:'Hosted tools',node:'This node',global:'Global override',provider:'Provider global',codex:'Codex run'}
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
    if(tab==='web')success=await update({op:'web',chat,revision:prefs.revision,key:webKey||null})
    else if(tab==='resources')success=!!account && validateResources(account.profile,data) &&
      await update({op:'resources',scope:account.scope,chat,revision:prefs.revision,value:data})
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
      {tab==='web'?<>
        <h3>Ollama web search and URL reading</h3>
        <p>These online services use an Ollama account at ollama.com. Local inference works without an account. Saving a key makes the services available to choose under Web search and Read a URL.</p>
        <label>Ollama API key<input type="password" value={webKey} autoComplete="off" spellCheck={false}
          onChange={e=>{writeKey(e.target.value.trim());mark(!!e.target.value.trim())}}
          placeholder={prefs.web?.connected?'Enter a replacement key':'Paste a key'}/></label>
        <p>{prefs.web?.connected?'Key saved · ':''}{prefs.web?.mode==='protected'?'Protected on this device':'Session only'} · No test query will be sent.</p>
        {dirty && !webKey && <p role="alert">Saving removes the key. Any choices that use it will be unavailable.</p>}
      </>:tab==='resources' && account?<>
        <label>API connection<select value={account.scope} disabled={dirty} onChange={e=>switchAccount(e.target.value)}>
          {prefs.accounts.map(a=><option key={a.scope} value={a.scope}>{a.profile.label}</option>)}
        </select></label>
        <p>{account.profile.destination} · {account.profile.usage}</p>
        {account.profile.provider!=='claude' && <>
          <label>File stores<input value={data.stores?.join(',') ?? ''}
            placeholder={account.profile.provider==='openai'?'vs_…':account.profile.provider==='gemini'?'fileSearchStores/…':'Collection ID'}
            onChange={e=>edit({stores:e.target.value?e.target.value.split(',').map(v=>v.trim()):undefined})}/></label>
          <p>Use existing store IDs from this account, separated by commas. Chatlas sends these IDs to models with native file search. No local files are uploaded.</p>
        </>}
        {account.profile.provider==='openai' && <>
          <label>Hosted shell skills<input value={data.skills?.join(',') ?? ''} placeholder="skill_abc@2,openai-spreadsheets@latest"
            onChange={e=>edit({skills:e.target.value?e.target.value.split(',').map(v=>v.trim()):undefined})}/></label>
          <p>Only attach skills you trust. Use an existing skill ID and version separated by @. The API loads them in its hosted terminal. Choosing latest follows updates.</p>
        </>}
        {account.profile.provider!=='gemini' && <>
          <label>Public MCP URL<input value={data.endpoint ?? ''} placeholder="https://example.org/mcp"
            onChange={e=>edit({endpoint:e.target.value || undefined})}/></label>
          <label>Allowed tool names<input value={data.names?.join(',') ?? ''} placeholder="lookup,search"
            onChange={e=>edit({names:e.target.value?e.target.value.split(',').map(v=>v.trim()):undefined})}/></label>
          <p>Only enter a public HTTPS address without credentials, keys or query parameters. The API provider contacts this server when hosted MCP is enabled. Separate names with commas.</p>
          <p>{account.profile.provider==='openai'?'Leave names blank to list all tools. Chatlas will ask before each call.':
            'List the read-only tools you trust. This provider requires approval for the whole turn. Use a project connector for writes.'}</p>
        </>}
        {dirty && !validateResources(account.profile,data) && <p role="alert">Check the store IDs, skills, public URL and allowed tool names.</p>}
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
    <footer><button className="secondary" disabled={busy || (tab==='web' && !prefs.web?.connected)}
      onClick={()=>{set({});tune({});configure({});writeKey('');mark(true)}}>{tab==='web'?'Remove key':tab==='resources'?'Clear hosted settings':'Reset to inherit'}</button>
      <button disabled={busy} onClick={close}>Cancel</button>
      <button className="primary" disabled={!dirty || busy} onClick={()=>void save()}>Save choices</button></footer>
  </Modal>
}
