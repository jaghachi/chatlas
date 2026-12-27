import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { LockKeyhole, Plus, RefreshCw } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unassigned, type Project } from '../../../core/library'
import { features, type ConnectionInfo, type ConnectionInput, type MemoryAdmin, type MemorySettings as Configuration } from '../../../core/memory'
import { unwrap } from '../workspace'
import type { LibraryPanel } from './useLibrary'
import { Binding,Defaults } from './MemoryPreferences'
import { Provisioning } from './MemoryProvisioning'
import { PermissionMap } from './PermissionMap'
import { MemoryTransfer } from './MemoryTransfer'
import './MemorySettings.css'

export type Admin=(action:MemoryAdmin,done?:(result:Configuration)=>void)=>Promise<boolean>
export interface MemoryProps {config:Configuration;admin:Admin;busy:boolean;projects:Project[];integrated?:boolean}
type Props=MemoryProps
const labels=(c:ConnectionInfo)=>c.name+' · '+c.sourceId

export function SemanticFields({slug,expect,question,ask,busy,run}:{
  slug:string;expect:(s:string)=>void;question:string;ask:(s:string)=>void;busy:boolean;run:()=>void
}){
  return <div className="memory-form">
    <p>Use a known page and a paraphrase with no distinctive words in common. This sends the question to this connection only. A pass requires vector search to rank the page first and keyword search to miss it.</p>
    <label>Expected page slug<input value={slug} maxLength={1024} onChange={e=>expect(e.target.value)}/></label>
    <label>Paraphrased question<input value={question} maxLength={1000} onChange={e=>ask(e.target.value)}/></label>
    <button disabled={busy||!slug.trim()||!question.trim()} onClick={run}>Run read-only check</button>
  </div>
}

function Grant({config,admin,busy,projects,connection:c,integrated}:Props & {connection:ConnectionInfo}){
  const [secret,write]=useState('')
  const [question,ask]=useState(''),[slug,expect]=useState('')
  const name=projects.find(p=>p.id===c.owner)?.name??'Personal'
  return <article className="memory-form">
    <div className="settings-row"><strong>{labels(c)}</strong><span className="source-tag">{c.state}</span></div>
    <p>{name} · {c.endpoint}<br/>{c.auth==='oauth'?'OAuth client credentials':'Bearer token'}
      {c.serverVersion && ' · GBrain '+c.serverVersion}{c.verifiedAt && ' · Checked '+new Date(c.verifiedAt).toLocaleString()}</p>
    <p>Read grant · {c.readSources.join(', ')}. Sharing still requires a direct permission in Chatlas.</p>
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
      <SemanticFields {...{slug,expect,question,ask,busy}} run={()=>void admin({op:'diagnose',id:c.id,slug,question,confirmed:true})}/></details>}
    <details open={c.state==='locked'}><summary>Manage access</summary>
      <div className="memory-form">
        {!integrated&&<label>New {c.auth==='oauth'?'client secret':'token'}<input type="password" autoComplete="off" value={secret} maxLength={8192} onChange={e=>write(e.target.value)}/></label>}
        <button disabled={!integrated&&!secret.trim()||busy} onClick={()=>{write('');void admin({op:'unlock',id:c.id,secret,confirmed:true})}}>{integrated?'Choose secret file and unlock':'Check and unlock'}</button>
        <p>Locking clears the secret and keeps source history. Only unused connections can be removed. Revoke grants on GBrain separately.</p>
        <button disabled={busy||c.state!=='locked'||config.defaults.policy?.server===c.id||config.defaults.policy?.personal===c.id||Object.values(config.bindings).some(b=>b.connection===c.id||b.personal===c.id||b.shared.includes(c.id))}
          onClick={()=>void admin({op:'remove',id:c.id,confirmed:true})}>Remove unused connection</button>
      </div></details>
  </article>
}

function Connections(props:Props & {project:string}) {
  const {busy,config,admin,project,projects,integrated}=props
  const servers=config.connections.filter((c,i,all)=>all.findIndex(other=>other.endpoint===c.endpoint)===i)
  const preferred=config.connections.find(c=>c.id===config.defaults.policy?.server)??servers[0]
  const initial:ConnectionInput={owner:project===unassigned?'personal':project,name:'',endpoint:preferred?.endpoint??'',sourceId:'',auth:preferred?.auth??'oauth',clientId:''}
  const [multi,allowMulti]=useState(false)
  const [c,edit]=useState(initial),[secret,write]=useState('')
  const [show,toggle]=useState(!config.connections.some(c=>c.owner===initial.owner))
  return <section className="memory-form">
    <p className="mp-note" hidden={!integrated}>Choose a local file containing only the scoped bearer token, OAuth client secret or provisioning token on one line. Chatlas reads it privately on this device. Never select an administrator credential or your conversation export.</p>
    <div className="settings-row"><h3>GBrain connections</h3><button onClick={()=>toggle(!show)}>{show?'Cancel':<><Plus/>Add connection</>}</button></div>
    {show && <form className="memory-form" onSubmit={async e=>{
      e.preventDefault()
      write('')
      if(await admin({op:'connect',connection:c,secret,multi,confirmed:true})){edit(initial);toggle(false);allowMulti(false)}
    }}>
      <p>Use an existing non-federated source and a scoped grant. HTTPS is required for remote and Tailscale hosts. Local HTTP is limited to loopback.</p>
      {!!servers.length&&<label>Reuse server<select value={servers.find(s=>s.endpoint===c.endpoint)?.id??''} onChange={e=>{
        const chosen=servers.find(s=>s.id===e.target.value)
        write('');edit({...c,endpoint:chosen?.endpoint??'',auth:chosen?.auth??c.auth,clientId:''})
      }}><option value="">Another server</option>{servers.map(s=><option key={s.id} value={s.id}>{s.endpoint}</option>)}</select></label>}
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
        {!integrated&&<label>{c.auth==='oauth'?'Client secret':'Bearer token'}<input required type="password" autoComplete="off" maxLength={8192} value={secret} onChange={e=>write(e.target.value)}/></label>}
      </div>
      <label className="check"><input type="checkbox" checked={multi} onChange={()=>allowMulti(!multi)}/>Allow a grant with multiple named read sources</label>
      {multi && <p>Chatlas checks the full read list, then queries only permitted sources. Writes always target this connection’s own source. Use a single-source grant for an isolated project.</p>}
      <p>{config.vault==='protected'?'Your device protects the secret.':'Secrets are available only for this session.'} Connecting checks authentication and capabilities. Conversation history stays here until you authorize a transfer.</p>
      <button className="primary" disabled={busy||!integrated&&!secret.trim()}>{integrated?'Choose secret file and test connection':'Test and save connection'}</button>
    </form>}
    <Provisioning {...props} key={config.provisioning?.id??'new'}/>
    <details className="mp-note"><summary>Set up a dedicated project source manually</summary>
      <p>On the GBrain host, create a non-federated source with its own stable ID. Issue a scoped credential that reads and writes that source. Keep administrator credentials on the server.</p>
      <p>Choose the saved server above and enter the new ID and grant. Then assign it in Preferences. A project without a dedicated source waits for setup.</p>
      {project!==unassigned&&<p>Suggested source ID · <code>{'project-'+project.replaceAll('-','').slice(0,20)}</code></p>}
    </details>
    {config.connections.map(c=><Grant key={c.id} {...props} connection={c}/>)}
  </section>
}

export type MemoryTarget={tab:'Preferences'|'Connections'|'Transfer';project:string}
export function MemorySettings({library:l,target}:{library:LibraryPanel;target?:MemoryTarget}){
  const [tab,select]=useState<'Preferences'|'Connections'|'Memory Map'|'Transfer'>(target?.tab??'Preferences')
  const [config,update]=useState<Configuration>()
  const [choice,choose]=useState(target?.project??l.active)
  const [busy,working]=useState(false),[error,fail]=useState(''),[notice,tell]=useState('')
  const serial=useRef(0)
  const panel=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{panel.current?.closest('.settings-content')?.scrollTo(0,0)},[tab])
  const hub=l.workspace.host?.mode==='hub'
  const projects=(config?.projects??l.info?.projects??[]).filter(p=>p.id!==unassigned)
  const project=config?.projects.find(p=>p.id===choice)??config?.projects[0]
  const admin:Admin=async (action,done)=>{
    const poll=action.op==='status',stop=action.op==='stopAnalysis',layout=action.op==='layout'
    const seq=poll||stop?serial.current:++serial.current
    if(!poll&&!stop&&!layout){working(true);fail('');tell('')}
    try {
      let response:Configuration|null
      if(target&&'secret' in action){
        const {secret:_,...input}=action
        response=unwrap(await window.chatlas.memoryCredential(input))
      }else response=unwrap(await window.chatlas.memoryAdmin(action))
      if(!response||seq!==serial.current)return false
      update(response)
      done?.(response)
      if(!poll&&!stop&&!layout){
        if(['connect','unlock','remove','bind','link','defaults','lock','withdraw','provision'].includes(action.op))await l.refresh()
        tell(action.op==='diagnose'?response.connections.find(c=>c.id===action.id)?.capabilities?.semantic==='verified'?
          'Semantic retrieval verified.':'Inconclusive. Check the expected page, indexing and embedding configuration.':
          action.op==='connect'?'Connection saved. Assign the source under Preferences.':
          action.op==='provisioner'?'Provisioning service verified.':action.op==='provision'?'Project sources assigned.':
          action.op==='test'?'Connection and source verified.':action.op==='analyze'||action.op==='batch'?'Local preview ready. Nothing sent.':'Saved.')
      }
      return true
    }catch(e){
      if(seq===serial.current){fail(issues[publicIssue(e)]);if(!poll)void admin({op:'status'})}
      return false
    }finally{if(!poll&&!stop&&!layout&&seq===serial.current)working(false)}
  }
  useEffect(()=>{if(!hub)void admin({op:'status'})},[hub])
  const watch=!!config?.provisioning?.running.length || tab==='Transfer' && (busy || !!config?.analyzing || !!config?.runs.some(r=>r.state==='running') ||
    !!config?.activity.pending || !!config?.activity.writing || !!config?.activity.verify)
  useEffect(()=>{
    if(!watch)return
    const timer=setInterval(()=>void admin({op:'status'}),1500)
    return ()=>clearInterval(timer)
  },[watch])
  if(hub)return <section><h3>Workspace memory</h3><p>Manage connections, transfers and grants on the workspace owner. Hub editors need explicit permission for external recall.</p></section>
  const props=config && {config,admin,busy,projects,integrated:!!target}
  return <div className="memory-settings" aria-label="Memory settings" ref={panel}>
    <div className="memory-toolbar">
      <div className="settings-actions">{(['Preferences','Connections','Memory Map','Transfer'] as const).map(name=>
        <button key={name} aria-pressed={tab===name} disabled={busy} onClick={()=>{select(name);fail('');tell('')}}>{name}</button>)}</div>
      {error && <p role="alert" className="settings-error">{error}</p>}
      {(notice||busy) && <p role="status" className="settings-status">{busy?'Working…':notice}</p>}
    </div>
    {!props||!config||!project ? !error && <p>Loading settings…</p> : <>
      {tab==='Preferences' && <div className="mp-preferences">
        <Defaults {...props} key={'defaults'+JSON.stringify(config.defaults)} connections={()=>{choose(unassigned);select('Connections')}}/>
        <div className="memory-form mp-project">
          <label>Configure a source<select aria-label="Configure a source" disabled={busy} value={project.id} onChange={e=>choose(e.target.value)}>
            {config.projects.map(p=><option key={p.id} value={p.id}>{p.id===unassigned?'Personal · Global conversations':p.name}</option>)}</select></label>
          <Binding {...props} key={project.id+JSON.stringify([config.bindings[project.id],project.personal,project.recall])}
            project={project} connections={()=>select('Connections')}/>
        </div>
      </div>}
      {tab==='Connections'&&<Connections {...props} project={project.id}/>}
      {tab==='Memory Map'&&<PermissionMap {...props} initial={project.id} edit={id=>{choose(id);select('Preferences')}}/>}
      {tab==='Transfer'&&<MemoryTransfer {...props} library={l} project={project} key={project.id}/>}
    </>}
  </div>
}
