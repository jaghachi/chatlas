import {useState} from 'react'
import {BrainCircuit,Folder,Globe2,Shield,UserRound} from 'lucide-react'
import {unassigned,type Project} from '../../../core/library'
import {issues} from '../../../core/contracts'
import {inherited,initialPolicy,type MemoryBinding,type MemoryDefaults,type Visibility,type WorkspacePolicy} from '../../../core/memory'
import {customSelection,locationName,policyModel,reconcileSelection,sourceName} from '../../../core/memoryPolicy'
import type {MemoryProps} from './MemorySettings'

export const providers={native:'Chatlas Native',gbrain:'GBrain',disabled:'Disabled'}
export const accessLabels={own:'Project memory only',personal:'Project and Personal',all:'All shared memories',
  custom:'Custom selection',isolated:'Isolated',disabled:'Disabled'}
export const captureLabels={off:'Disabled',prompts:'User prompts only',complete:'Complete exchanges'}
export const notice='GBrain may send queries and saved content to its embedding, reranking and language services. Other clients with source access may read saved knowledge.'
const captureOptions=<><option value="off">Disabled</option><option value="complete">Complete exchanges (recommended)</option><option value="prompts">User prompts only</option></>
const providerOptions=Object.entries(providers).map(([key,name])=><option key={key} value={key}>{name}</option>)
const modes=Object.entries(accessLabels).map(([key,name])=><option key={key} value={key}>{name}</option>)
const toggle=(list:string[],id:string)=>list.includes(id)?list.filter(i=>i!==id):[...list,id]

function Checklist({items,selected,change,title,readers=false}:{items:Project[];selected:string[];change:(v:string[])=>void;title:string;readers?:boolean}){
  return <fieldset className="mp-checklist"><legend>{title}</legend><div className="memory-checks">
    {items.map(p=><label key={p.id} className="check"><input type="checkbox" checked={selected.includes(p.id)}
      onChange={()=>change(toggle(selected,p.id))}/>{readers?locationName(p):sourceName(p)}</label>)}
    {!items.length&&<p>No other projects yet.</p>}
  </div></fieldset>
}

export function Defaults({config,admin,busy,connections}:MemoryProps & {connections:()=>void}){
  const [d,set]=useState<MemoryDefaults>({...config.defaults,policy:config.defaults.policy??initialPolicy})
  const [selectionEdited,enableSelection]=useState(false)
  const w=d.policy!
  const update=(value:Partial<WorkspacePolicy>)=>set({...d,policy:{...w,...value}})
  const personal=config.connections.filter(c=>c.owner==='personal')
  const server=config.connections.find(c=>c.id===w.server)
  const servers=config.connections.filter((c,i,all)=>server?.endpoint===c.endpoint?c.id===server.id:
    all.findIndex(other=>other.endpoint===c.endpoint)===i)
  const current=personal.find(c=>c.id===w.personal)
  const external=d.provider==='gbrain'
  const global=config.bindings[unassigned]
  const editGlobalSelection=w.global==='custom'&&selectionEdited
  const unsaved=editGlobalSelection || JSON.stringify(d)!==JSON.stringify(config.defaults)
  const bindings=editGlobalSelection&&global?
    {...config.bindings,[unassigned]:reconcileSelection(w.globalSources,global)}:config.bindings
  const planned=policyModel({...config,bindings,defaults:!w.future&&config.defaults.policy?.future!==false?
    {...d,policy:{...w,members:config.projects.map(p=>p.id)}}:d})
  const globalCount=planned.read(unassigned).length
  const nodes=[...planned.nodes.values()]
  const pending=nodes.filter(n=>n.pending)
  const active=nodes.filter(n=>n.provider==='gbrain'&&!n.pending && (n.capture!=='off'||n.summaries))
  return <section className="memory-form mp-card">
    <h3><BrainCircuit/> Workspace defaults</h3>
    <label>Default memory provider
      <select value={d.provider} onChange={e=>set({...d,provider:e.target.value as MemoryDefaults['provider']})}>{providerOptions}</select>
    </label>
    {external?<>
    <label>Personal memory connection<select value={w.personal??''} onChange={e=>{
      const item=personal.find(c=>c.id===e.target.value)
      update({personal:item?.id??null,server:item?.id??w.server})
    }}>
      <option value="">{personal.length?'No source assigned':'No Personal connections saved'}</option>
      {personal.map(c=><option key={c.id} value={c.id}>{c.name} · {c.sourceId} · {c.state}</option>)}
    </select></label>
    <div className="mp-note">
      {current?<p>Global conversations write to {current.sourceId} · {current.endpoint}</p>:
        <p>Global conversations need a Personal source. Each project uses its own connection.</p>}
      <button disabled={busy} onClick={connections}>Manage Personal connections</button>
    </div>
    {!current && !!servers.length && <details open={!!server}><summary>Project provisioning without Personal memory</summary>
      <label>Preferred GBrain server<select value={server?.id??''} onChange={e=>update({server:e.target.value||null})}>
        <option value="">Choose a saved server</option>
        {servers.map(c=><option key={c.id} value={c.id}>{c.endpoint}</option>)}
      </select></label>
    </details>}
    </>:<p>{d.provider==='native'?'Native uses the local SQLite archive. GBrain jobs wait for an explicit switch.':
      'Memory stays off for inheriting projects. Earlier conversations and memories remain available locally.'}</p>}
    <label className="check"><input type="checkbox" checked={d.automatic} onChange={()=>set({...d,automatic:!d.automatic})}/>Automatic recall</label>
    <div className="mp-divider"><h3><Globe2/> Reading and sharing</h3>
      <button className="mp-link" onClick={()=>update({global:'all',projects:'all',shareGlobal:true,shareProjects:true,sharePersonal:true,future:true})}>
        Select workspace-wide sharing</button></div>
    <label>Global conversation memory access<select value={w.global} onChange={e=>update({global:e.target.value as WorkspacePolicy['global']})}>
      <option value="all">All permitted memories</option><option value="personal">Personal memory only</option>
      <option value="custom">Custom selection</option><option value="disabled">Disabled</option>
    </select></label>
    {w.global==='custom' && <Checklist title="Global sources" items={config.projects}
      selected={customSelection(w.globalSources,bindings[unassigned])}
      change={globalSources=>{enableSelection(true);update({globalSources})}}/>}
    {!!(global?.requested?.length||global?.excluded?.length)&&!editGlobalSelection&&
      <p>Individual Global requests and exclusions still apply. Review them under Configure a source → Personal.</p>}
    <label>Default project memory access<select value={w.projects} onChange={e=>update({projects:e.target.value as WorkspacePolicy['projects']})}>
      {modes}</select></label>
    {w.projects==='custom' && <Checklist title="Additional sources for inheriting projects" items={config.projects} selected={w.projectSources}
      change={projectSources=>update({projectSources})}/>}
    <details className="mp-visibility" open={w.global==='all'||w.projects==='all'||w.projects==='personal'||w.projects==='custom'||w.global==='custom'}>
      <summary>Default source visibility</summary>
      {([['shareGlobal','Let Global conversations read project sources'],['shareProjects','Let projects read other project sources'],
        ['sharePersonal','Let projects read Personal memory'],['future','Include future eligible projects in all-shared policies']] as const)
        .map(([field,label])=><label key={field} className="check"><input type="checkbox" checked={w[field]} onChange={()=>update({[field]:!w[field]})}/>{label}</label>)}
      <p>Readers also need to request the source. Explicit exclusions, isolation and provider limits still apply.</p>
    </details>
    <div className="mp-divider"><h3><Shield/> Capture and disclosure</h3></div>
    <label>Conversational capture<select value={w.capture} onChange={e=>update({capture:e.target.value as WorkspacePolicy['capture']})}>
      {captureOptions}</select></label>
    <label className="check"><input type="checkbox" checked={w.summaries} onChange={()=>update({summaries:!w.summaries})}/>Automatically send reviewed main-path summaries</label>
    <p>For GBrain projects and Global chats only. New main-path exchanges are quoted evidence. Assistant replies are unverified. Older conversations require a transfer.</p>
    <details><summary>Query and evidence review</summary><div className="memory-form">
      <label>Send to GBrain on preview or submit
        <select value={d.query} onChange={e=>set({...d,query:e.target.value as MemoryDefaults['query']})}>
          <option value="prompt">Current prompt</option>
          <option value="recent">Prompt and eligible recent context</option>
          <option value="manual">Only explicit searches and selections</option>
        </select></label>
      <label>Review GBrain evidence before sending
        <select value={d.review} onChange={e=>set({...d,review:e.target.value as MemoryDefaults['review']})}>
          <option value="inline">Inline preview · send directly</option>
          <option value="always">Every time</option><option value="changes">New disclosures or changed permissions</option>
        </select></label>
      {d.review==='inline'&&<p>Send or Enter shares matching GBrain excerpts with the selected model, including new excerpts and cloud connections. Use Preview above the message box to read them first. Typing stays local.</p>}
      <p>Source checks can send identifiers and excerpts to the same server. {notice}</p>
    </div></details>
    <div className="mp-note"><strong>{unsaved?'After applying':'Current access'} · {globalCount} Global {globalCount===1?'source':'sources'}</strong>
      {!!pending.length && <p>{pending.length} {pending.length===1?'assignment':'assignments'} pending</p>}
      {!!active.length && <p>Automatic capture · {active.map(n=>locationName(n.project)).join(', ')}</p>}
      {external && <p>{notice}</p>}
      {!config.defaults.policy && <p>Applying enables these rules for unassigned conversations and inheriting projects. Earlier prompt-only permissions stay in place.</p>}
    </div>
    <button className="primary" disabled={busy||!unsaved}
      onClick={()=>void admin({op:'defaults',settings:d,stamp:config.stamp,editGlobalSelection,confirmed:true},
        ()=>enableSelection(false))}>Apply defaults</button>
  </section>
}

export function Binding({config,admin,busy,project,connections}:MemoryProps & {project:Project;connections:()=>void}){
  const {id}=project
  const current=config.bindings[id]
  const base=policyModel(config).nodes.get(id)!
  const global=id===unassigned
  const oldSelection=[...config.connections.filter(c=>current?.shared.includes(c.id)).map(c=>c.owner),
    ...(project.personal?[unassigned]:[])]
  const original:MemoryBinding=current??{...inherited,mode:oldSelection.length?undefined:'inherit',captureMode:'inherit',summaries:'inherit'}
  const [b,set]=useState(original)
  const [recall,automatic]=useState(project.recall)
  const preview=policyModel({...config,bindings:{...config.bindings,[id]:b}})
  const node=preview.nodes.get(id)!
  const allowed=preview.read(id)
  const receiving=config.projects.filter(p=>p.id!==id && preview.decide(p.id,id).effective)
  const others=config.projects.filter(p=>p.id!==id)
  const named=others.filter(p=>p.id!==unassigned)
  const grants=config.connections.filter(c=>c.owner===id)
  const connection=config.connections.find(c=>c.id===node.primary)
  const policy=config.defaults.policy??initialPolicy
  const mode=b.mode??(oldSelection.length||b.personal?'custom':'inherit')
  const selected=customSelection(b.selected??oldSelection,b)
  const changed=JSON.stringify(b)!==JSON.stringify(original)||recall!==project.recall
  const v=b.visibility
  // A one-click graph approval is also a source permission. Include it in
  // the editable list so changing one checkbox keeps the other readers.
  const projectGrants=b.granted?.filter(reader=>reader!==unassigned)??[]
  const availableGlobally=!!v?.global||!!b.granted?.includes(unassigned)
  const audience=v?.projects==='none'&&projectGrants.length?'selected':v?.projects
  const permittedProjects=[...new Set([...(v?.projects==='selected'?v.selected:[]),...projectGrants])]
  const blocked=node.mode==='isolated'||node.provider==='disabled'
  const name=(id:string)=>sourceName(preview.nodes.get(id)!.project)
  const update=(value:Partial<MemoryBinding>)=>set({...b,...value})
  const setVisibility=(value:Partial<Visibility>)=>{
    const visibility={global:node.participates&&policy.shareGlobal,
      projects:node.participates&&(global?policy.sharePersonal:policy.shareProjects)?'all' as const:'none' as const,
      selected:[],...v,...value,...(value.projects==='selected'&&!value.selected&&{selected:permittedProjects})}
    const granted=b.granted?.filter(reader=>reader===unassigned?value.global===undefined:
      value.projects===undefined&&value.selected===undefined)
    update({visibility,granted})
  }
  return <section className="memory-form mp-card">
    <h3>{global?<UserRound/>:<Folder/>} {sourceName(project)} memory</h3>
    {!global && <>
      <label>Project override<select value={b.provider} onChange={e=>update({provider:e.target.value as MemoryBinding['provider']})}>
        <option value="inherit">Use default · {providers[config.defaults.provider]}</option>{providerOptions}
      </select></label>
      {(node.provider==='gbrain'||b.connection||grants.length>0) && <label>Project GBrain connection<select value={b.connection??''} onChange={e=>update({
        connection:e.target.value||null,hubEditors:false,capture:false,captureSummaries:false,
        captureMode:current?.connection?'off':'inherit',summaries:current?.connection?'off':'inherit'
      })}>
        <option value="">{grants.length?'None':'No connections saved for this project'}</option>
        {grants.map(c=><option key={c.id} value={c.id}>{c.name} · {c.sourceId} · {c.state}</option>)}
      </select></label>}
    </>}
    {node.provider==='gbrain'&&<div className="mp-note">
      {config.provisioning?.running.includes(id)?<strong>Setting up a dedicated project source…</strong>:node.pending?<><strong>Setup pending</strong><p>{node.pending}. No other source will receive this project’s conversations.</p>
        {config.provisioning?.errors[id]&&<p className="settings-error">{issues[config.provisioning.errors[id]]}</p>}
        </>:<p>{connection?.sourceId} · {connection?.state}<br/>{connection?.endpoint}</p>}
      {connection?.capabilities?.synchronization==='unavailable' && <p>This grant does not support conversation writes.</p>}
      {!global && <button disabled={busy} onClick={connections}>Manage project connections</button>}
    </div>}
    {global?<p>Global conversations use this source for their own exchanges. Choose the connection and Global reading policy under Workspace defaults.</p>:<>
      <div className="mp-divider"><h3>Memories this project can access</h3></div>
      <label>Project memory access<select value={mode} onChange={e=>update({mode:e.target.value as MemoryBinding['mode'],
        selected,requested:['own','personal'].includes(e.target.value)?[]:b.requested})}>
        <option value="inherit">Inherit workspace · {accessLabels[policy.projects]}</option>{modes}
      </select></label>
      {mode==='custom' && <Checklist items={others} title="Additional sources" selected={selected}
        change={ids=>set({...reconcileSelection(ids,b),mode:'custom',selected:ids})}/>}
      {mode==='isolated'&&<p>Only this project can use its memory. Incoming and outgoing sharing are suspended. Previously disclosed content may still exist outside Chatlas.</p>}
      {node.provider==='disabled' && <p>Earlier data stays intact. Automatic reads and writes stop. Review prior uploads in Transfer.</p>}
      <label className="check"><input type="checkbox" checked={recall} onChange={()=>automatic(!recall)}/>Allow automatic recall in this project</label>
    </>}
    {(b.requested?.length||b.excluded?.length)?<details open><summary>Individual access overrides</summary>
      <p>Also requested · {b.requested?.map(name).join(', ')||'None'}</p>
      <p>Excluded · {b.excluded?.map(name).join(', ')||'None'}</p>
      <button onClick={()=>update({requested:[],excluded:[]})}>Clear individual requests and exclusions</button></details>:null}
    <div className="mp-divider"><h3>Where this memory is available</h3></div>
    <label className="check"><input type="checkbox" disabled={blocked} checked={!v}
      onChange={()=>v?update({visibility:undefined}):setVisibility({})}/>Inherit source visibility</label>
    {v&&!blocked&&<>
      {!global&&<label className="check"><input type="checkbox" checked={availableGlobally} onChange={()=>setVisibility({global:!availableGlobally})}/>Available to Global conversations</label>}
      <label>Available to projects<select value={audience} onChange={e=>setVisibility({projects:e.target.value as Visibility['projects']})}>
        <option value="all">All permitted projects</option><option value="selected">Selected projects</option><option value="none">No projects</option>
      </select></label>
      {audience==='selected'&&<Checklist readers items={named} selected={permittedProjects} title="Permitted projects"
        change={selected=>setVisibility({projects:'selected',selected})}/>}
    </>}
    {!!b.granted?.length && <div className="mp-note"><p>Individual grants · {b.granted.map(id=>locationName(preview.nodes.get(id)!.project)).join(', ')}</p>
      <button onClick={()=>update({granted:[]})}>Clear individual grants</button></div>}
    {!global && (node.provider==='gbrain'||b.connection) && <>
      <div className="mp-divider"><h3>Future contributions</h3></div>
      <label>Project conversational capture<select value={b.captureMode??(b.capture?'prompts':'off')}
        onChange={e=>update({captureMode:e.target.value as MemoryBinding['captureMode'],capture:e.target.value==='prompts'||e.target.value==='complete'})}>
        <option value="inherit">Inherit · {captureLabels[policy.capture]}</option>{captureOptions}
      </select></label>
      <label>Reviewed summary capture<select value={b.summaries??(b.captureSummaries?'on':'off')}
        onChange={e=>update({summaries:e.target.value as MemoryBinding['summaries'],captureSummaries:e.target.value==='on'})}>
        <option value="inherit">Inherit · {policy.summaries?'On':'Off'}</option><option value="on">On</option><option value="off">Off</option>
      </select></label>
      <label className="check"><input type="checkbox" disabled={!b.connection} checked={b.hubEditors} onChange={()=>update({hubEditors:!b.hubEditors})}/>
        Allow authorized hub editors to use this project’s recall and capture</label>
    </>}
    <div className="mp-note">
      <strong>{changed?'After applying':'Effective access'} · {providers[node.provider]}</strong>
      <p>Reads · {allowed.map(d=>d.approvedOnly?d.reason:name(d.to)).join(', ')||'None'}</p>
      <p>Available to · {receiving.map(locationName).join(', ')||'No other readers'}</p>
      {others.filter(p=>{const d=preview.decide(id,p.id);return d.requested&&!d.effective}).map(p=>
        <p key={p.id}>{sourceName(p)} · {preview.decide(id,p.id).reason}</p>)}
      {node.provider==='gbrain' && <p>Capture · {captureLabels[node.capture]}. {notice}</p>}
      {base.primary && node.primary!==base.primary && <p>Earlier jobs and records stay at the original destination. Review them in Transfer.</p>}
    </div>
    <button className="primary" disabled={busy||!changed} onClick={()=>void admin({op:'bind',project:id,binding:b,
      stamp:config.stamp,permissions:{revision:project.revision,recall,personal:project.personal},confirmed:true})}>Apply project settings</button>
  </section>
}
