import { useEffect, useRef, useState } from 'react'
import { BrainCircuit, LockKeyhole, Plus, RefreshCw } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unassigned, type Project } from '../../../core/library'
import { features, inherited, type ConnectionInfo, type ConnectionInput, type MemoryAdmin, type MemoryBinding,
  type MemoryDefaults, type MemorySettings as Configuration } from '../../../core/memory'
import { unwrap } from '../workspace'
import type { LibraryPanel } from './useLibrary'
import { MemoryTransfer } from './MemoryTransfer'
import './MemorySettings.css'

export type Admin=(action:MemoryAdmin)=>Promise<boolean>
interface Props {config:Configuration;admin:Admin;busy:boolean;projects:Project[]}
const providers={native:'Chatlas Native',gbrain:'GBrain',disabled:'Disabled'}
const accessNotice='GBrain may send data to its configured embedding, language and reranking services. Other clients with access to this source can read saved knowledge.'
const labels=(c:ConnectionInfo)=>c.name+' · '+c.sourceId

function Defaults({config,admin,busy}:Props){
  const [d,set]=useState<MemoryDefaults>(config.defaults)
  return <section className="memory-form">
    <h3><BrainCircuit/> Workspace defaults</h3>
    <p>These settings follow you across models and conversations. Unassigned history stays local.</p>
    <div className="tuning-grid"><label>Default memory provider
      <select value={d.provider} onChange={e=>set({...d,provider:e.target.value as MemoryDefaults['provider']})}>
        {Object.entries(providers).map(([key,name])=><option key={key} value={key}>{name}</option>)}
      </select></label>
      <label className="check"><input type="checkbox" checked={d.automatic} onChange={()=>set({...d,automatic:!d.automatic})}/>Automatic recall in opted-in projects</label>
    </div>
    {d.provider==='native' && <p>Native uses local SQLite, full-text search and approved sources. External jobs wait while their project uses Native.</p>}
    {d.provider==='gbrain' && <p>Each project needs its own authorized connection. Projects without one can continue without recall.</p>}
    <details open={d.provider==='gbrain'}><summary>GBrain disclosure preferences</summary>
      <div className="memory-form">
        <label>Send to the authorized GBrain sources on preview or submit
          <select value={d.query} onChange={e=>set({...d,query:e.target.value as MemoryDefaults['query']})}>
            <option value="prompt">Current prompt</option>
            <option value="recent">Prompt and recent context</option>
            <option value="manual">Only explicit searches and selections</option>
          </select></label>
        <label>Review before sending retrieved evidence to a model
          <select value={d.review} onChange={e=>set({...d,review:e.target.value as MemoryDefaults['review']})}>
            <option value="always">Every time</option><option value="changes">New disclosures or changed permissions</option>
          </select></label>
        <p>Source checks may send identifiers and excerpts back to the same server. {accessNotice}</p>
      </div>
    </details>
    <button className="primary" disabled={busy||JSON.stringify(d)===JSON.stringify(config.defaults)}
      onClick={()=>void admin({op:'defaults',settings:d,confirmed:true})}>Apply defaults</button>
  </section>
}

function Binding({config,admin,busy,projects,project}:Props & {project:Project}){
  const {id}=project
  const current=config.bindings[id]??inherited
  const [b,set]=useState<MemoryBinding>(current)
  const [recall,automatic]=useState(project.recall)
  const [personal,optIn]=useState(project.personal)
  const selected=b.provider==='inherit'?config.defaults.provider:b.provider
  const connection=config.connections.find(c=>c.id===b.connection)
  const shares=config.connections.filter(c=>c.owner!==id && c.owner!=='personal' &&
    (config.bindings[c.owner]?.connection===c.id||b.shared.includes(c.id)))
  const changed=JSON.stringify(current)!==JSON.stringify(b)||project.recall!==recall||project.personal!==personal
  function options(owner:string){return config.connections.filter(c=>c.owner===owner).map(c=><option key={c.id} value={c.id}>{labels(c)}</option>)}
  function choose(key:'personal'|'connection',value:string) {
    set({...b,[key]:value||null,...(key==='connection' && {capture:false,captureSummaries:false,hubEditors:false})})
  }
  return <section className="memory-form">
    <h3>Permissions for {project.name}</h3>
    <label>Project override<select value={b.provider} onChange={e=>set({...b,provider:e.target.value as MemoryBinding['provider']})}>
      <option value="inherit">Use default · {providers[config.defaults.provider]}</option>
      {Object.entries(providers).map(([key,name])=><option key={key} value={key}>{name}</option>)}
    </select></label>
    <label className="check"><input type="checkbox" checked={recall} onChange={()=>automatic(!recall)}/>Allow automatic recall in this project</label>
    <label className="check"><input type="checkbox" checked={personal} onChange={()=>optIn(!personal)}/>Include approved personal memory</label>
    <label>Project GBrain connection<select value={b.connection??''} onChange={e=>choose('connection',e.target.value)}>
      <option value="">None</option>{options(id)}</select></label>
    {selected==='gbrain'&&!connection && <p>First add a scoped grant under Connections. No external memory will be available here until you assign it.</p>}
    {personal && <label>Personal GBrain source<select value={b.personal??''} onChange={e=>choose('personal',e.target.value)}>
      <option value="">None</option>{options('personal')}</select></label>}
    {connection && <>
      <p>{connection.endpoint} · {connection.sourceId} · {connection.state}. {accessNotice}</p>
      <label className="check"><input type="checkbox" checked={b.capture} onChange={()=>set({...b,capture:!b.capture})}/>
        Automatically send new user prompts after completed main-path replies</label>
      <label className="check"><input type="checkbox" checked={!!b.captureSummaries} onChange={()=>set({...b,captureSummaries:!b.captureSummaries})}/>
        Send newly reviewed main-path summaries and their saved revisions</label>
      <p>Chatlas sends quoted evidence and source identifiers. Moving or deleting sources can queue withdrawals. Use Transfer for older messages, imported material and verified memories.</p>
      <label className="check"><input type="checkbox" checked={b.hubEditors} onChange={()=>set({...b,hubEditors:!b.hubEditors})}/>
        Allow authorized hub editors to use this project’s recall and capture</label>
    </>}
    {!!shares.length && <details><summary>Explicit cross-project access · {b.shared.length}</summary>
      <p>Selected sources receive queries from this project. Their evidence can reach its models. Read access requires the other project to use that connection too.</p>
      {shares.map(c=><label key={c.id} className="check"><input type="checkbox" checked={b.shared.includes(c.id)}
        onChange={()=>set({...b,shared:b.shared.includes(c.id)?b.shared.filter(v=>v!==c.id):[...b.shared,c.id]})}/>
        {projects.find(p=>p.id===c.owner)?.name} · {labels(c)}</label>)}</details>}
    {selected!=='gbrain'&&connection && <p>The connection, capture and sharing settings stay dormant until this project uses GBrain again.</p>}
    <button className="primary" disabled={busy||!changed||b.provider==='gbrain'&&!b.connection}
      onClick={()=>void admin({op:'bind',project:id,binding:b,permissions:{revision:project.revision,recall,personal},confirmed:true})}>Apply project settings</button>
  </section>
}

function Grant({config,admin,busy,projects,connection:c}:Props & {connection:ConnectionInfo}){
  const [secret,write]=useState('')
  const [question,ask]=useState(''),[slug,expect]=useState('')
  const name=projects.find(p=>p.id===c.owner)?.name??'Personal'
  return <article className="memory-form">
    <div className="settings-row"><strong>{labels(c)}</strong><span className="source-tag">{c.state}</span></div>
    <p>{name} · {c.endpoint}<br/>{c.auth==='oauth'?'OAuth client credentials':'Bearer token'}
      {c.serverVersion && ' · GBrain '+c.serverVersion}{c.verifiedAt && ' · Checked '+new Date(c.verifiedAt).toLocaleString()}</p>
    {c.issue && <p className="settings-error">{issues[c.issue]}</p>}
    <div className="settings-actions">
      <button disabled={busy||c.state==='locked'} onClick={()=>void admin({op:'test',id:c.id})}><RefreshCw/>Test connection</button>
      {c.state!=='locked' && <button disabled={busy} onClick={()=>void admin({op:'lock',id:c.id})}><LockKeyhole/>Lock and clear secret</button>}
    </div>
    {c.capabilities && <details className="discovery"><summary>Available capabilities</summary>
      <dl>{features.map(name=><div className="capability" key={name}><dt>{name}</dt><dd>{c.capabilities![name]}</dd></div>)}</dl>
      <p>Enabled reflects server configuration. Only a successful check verifies a feature. Maintenance runs on GBrain.</p>
    </details>}
    {c.state==='ready' && <details><summary>Verify semantic retrieval</summary>
      <div className="memory-form"><p>Use a known page and a paraphrase with no distinctive words in common. This sends the question to this connection only. A pass requires vector search to rank the page first and keyword search to miss it.</p>
        <label>Expected page slug<input value={slug} maxLength={1024} onChange={e=>expect(e.target.value)}/></label>
        <label>Paraphrased question<input value={question} maxLength={1000} onChange={e=>ask(e.target.value)}/></label>
        <button disabled={busy||!slug.trim()||!question.trim()} onClick={()=>void admin({op:'diagnose',id:c.id,slug,question,confirmed:true})}>Run read-only check</button>
      </div></details>}
    <details open={c.state==='locked'}><summary>Manage access</summary>
      <div className="memory-form">
        <label>New {c.auth==='oauth'?'client secret':'token'}<input type="password" autoComplete="off" value={secret} maxLength={8192} onChange={e=>write(e.target.value)}/></label>
        <button disabled={!secret.trim()||busy} onClick={()=>{write('');void admin({op:'unlock',id:c.id,secret,confirmed:true})}}>Check and unlock</button>
        <p>Locking clears the secret and keeps source history. Only unused connections can be removed. Revoke grants on GBrain separately.</p>
        <button disabled={busy||c.state!=='locked'||Object.values(config.bindings).some(b=>b.connection===c.id||b.personal===c.id||b.shared.includes(c.id))}
          onClick={()=>void admin({op:'remove',id:c.id,confirmed:true})}>Remove unused connection</button>
      </div></details>
  </article>
}

function Connections(props:Props & {project:string}) {
  const {busy,config,admin,project,projects}=props
  const initial:ConnectionInput={owner:project||'personal',name:'',endpoint:'',sourceId:'',auth:'oauth',clientId:''}
  const [c,edit]=useState(initial),[secret,write]=useState('')
  const [show,toggle]=useState(!config.connections.length)
  return <section className="memory-form">
    <div className="settings-row"><h3>GBrain connections</h3><button onClick={()=>toggle(!show)}>{show?'Cancel':<><Plus/>Add connection</>}</button></div>
    {show && <form className="memory-form" onSubmit={async e=>{
      e.preventDefault()
      write('')
      if(await admin({op:'connect',connection:c,secret,confirmed:true})){edit(initial);toggle(false)}
    }}>
      <p>Use a grant restricted to one non-federated GBrain source. Give each project its own source and credentials. Local HTTP is limited to loopback. Use HTTPS for remote and Tailscale hosts.</p>
      <div className="tuning-grid">
        <label>Connection name<input required value={c.name} maxLength={160} onChange={e=>edit({...c,name:e.target.value})}/></label>
        <label>Source owner<select value={c.owner} onChange={e=>edit({...c,owner:e.target.value})}>
          <option value="personal">Personal</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      </div>
      <label>MCP endpoint<input required type="url" maxLength={2048} placeholder="https://host.example/mcp" value={c.endpoint} onChange={e=>edit({...c,endpoint:e.target.value})}/></label>
      <div className="tuning-grid">
        <label>GBrain source ID<input required maxLength={127} value={c.sourceId} onChange={e=>edit({...c,sourceId:e.target.value})}/></label>
        <label>Authentication<select value={c.auth} onChange={e=>{write('');edit({...c,auth:e.target.value as ConnectionInput['auth'],clientId:''})}}>
          <option value="oauth">OAuth client credentials</option><option value="bearer">Scoped bearer token</option></select></label>
        {c.auth==='oauth' && <label>Client ID<input required maxLength={512} value={c.clientId} onChange={e=>edit({...c,clientId:e.target.value})}/></label>}
        <label>{c.auth==='oauth'?'Client secret':'Bearer token'}<input required type="password" autoComplete="off" maxLength={8192} value={secret} onChange={e=>write(e.target.value)}/></label>
      </div>
      <p>{config.vault==='protected'?'Your device protects the secret.':'Secrets are available only for this session.'} Connecting checks authentication and capabilities. Conversation history stays here until you authorize a transfer.</p>
      <button className="primary" disabled={busy||!secret.trim()}>Test and save connection</button>
    </form>}
    {config.connections.map(c=><Grant key={c.id} {...props} connection={c}/>)}
  </section>
}

export function MemorySettings({library:l}:{library:LibraryPanel}){
  const [tab,select]=useState<'Preferences'|'Connections'|'Transfer'>('Preferences')
  const [config,update]=useState<Configuration>()
  const [choice,choose]=useState(l.active)
  const [busy,working]=useState(false),[error,fail]=useState(''),[notice,tell]=useState('')
  const serial=useRef(0)
  const hub=l.workspace.host?.mode==='hub'
  const projects=l.info?.projects.filter(p=>p.id!==unassigned)??[]
  const project=projects.find(p=>p.id===choice)??projects[0]
  const admin:Admin=async action=>{
    const poll=action.op==='status',stop=action.op==='stopAnalysis'
    const seq=poll?serial.current:stop?serial.current:++serial.current
    if(!poll&&!stop){working(true);fail('');tell('')}
    try {
      const response=unwrap(await window.chatlas.memoryAdmin(action))
      if(seq!==serial.current)return false
      update(response)
      if(!poll&&!stop){
        if(['connect','unlock','remove','bind','defaults','lock','withdraw'].includes(action.op))await l.refresh()
        tell(action.op==='diagnose'?response.connections.find(c=>c.id===action.id)?.capabilities?.semantic==='verified'?
          'Semantic retrieval verified.':'Inconclusive. Check the expected page, indexing and embedding configuration.':
          action.op==='connect'?'Connection saved. Assign it to a project under Preferences.':
          action.op==='test'?'Connection and source verified.':action.op==='analyze'?'Local preview ready. Nothing sent.':'Saved.')
      }
      return true
    }catch(e){
      if(seq===serial.current){fail(issues[publicIssue(e)]);if(!poll)void admin({op:'status'})}
      return false
    }finally{if(!poll&&!stop&&seq===serial.current)working(false)}
  }
  useEffect(()=>{if(!hub)void admin({op:'status'})},[hub])
  const watch=tab==='Transfer' && (busy || !!config?.analyzing || !!config?.runs.some(r=>r.state==='running') ||
    !!config?.activity.pending || !!config?.activity.writing || !!config?.activity.verify)
  useEffect(()=>{
    if(!watch)return
    const timer=setInterval(()=>void admin({op:'status'}),1500)
    return ()=>clearInterval(timer)
  },[watch])
  if(hub)return <section><h3>Workspace memory</h3><p>Manage connections, transfers and grants on the workspace owner. Hub editors need explicit permission for external recall.</p></section>
  const props=config && {config,admin,busy,projects}
  return <div className="memory-settings" aria-label="Memory settings">
    <div className="memory-toolbar">
      <div className="settings-actions">{(['Preferences','Connections','Transfer'] as const).map(name=>
        <button key={name} aria-pressed={tab===name} disabled={busy} onClick={()=>{select(name);fail('');tell('')}}>{name}</button>)}</div>
      {error && <p role="alert" className="settings-error">{error}</p>}
      {(notice||busy) && <p role="status" className="settings-status">{busy?'Working…':notice}</p>}
    </div>
    {!props||!config ? !error && <p>Loading settings…</p> : <>
      {tab==='Preferences' && <Defaults {...props}/>}
      {tab==='Connections'?<Connections {...props} project={project?.id??''}/>:<>
        {project?<label>Project<select disabled={busy} value={project.id} onChange={e=>choose(e.target.value)}>
          {projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>:
          <p>Create a project in Data to set up scoped memory. Unassigned conversations are excluded.</p>}
        {project && tab==='Preferences' && <Binding {...props} key={project.id+'/'+project.revision} project={project}/>}
        {tab==='Transfer' && <MemoryTransfer {...props} library={l} project={project} key={project?.id}/>}
      </>}
    </>}
  </div>
}
