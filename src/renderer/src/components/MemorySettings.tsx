import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unassigned, type Project } from '../../../core/library'
import type { MemoryAdmin, MemorySettings as Configuration } from '../../../core/memory'
import { unwrap } from '../workspace'
import type { LibraryPanel } from './useLibrary'
import { Binding,Defaults } from './MemoryPreferences'
import { GBrainConnections } from './GBrainConnections'
import { PermissionMap } from './PermissionMap'
import { MemoryTransfer } from './MemoryTransfer'
import './MemorySettings.css'

export type Admin=(action:MemoryAdmin,done?:(result:Configuration)=>void)=>Promise<boolean>
export interface MemoryProps {config:Configuration;admin:Admin;busy:boolean;projects:Project[];integrated?:boolean}
export type MemoryTarget={tab:'Preferences'|'Connections';project:string}
export function MemorySettings({library:l,manage,connections,target,inactive=false,leave}:{
  library:LibraryPanel;manage?:string;connections:(project:string)=>void;target?:MemoryTarget;inactive?:boolean;leave?:()=>void
}){
  const [tab,select]=useState<'Preferences'|'Memory Map'|'Transfer'>('Preferences')
  const [config,update]=useState<Configuration>()
  const [choice,choose]=useState(target?.project??l.active)
  const [busy,working]=useState(false),[error,fail]=useState(''),[notice,tell]=useState('')
  const serial=useRef(0)
  const panel=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    panel.current?.closest('.settings-content,.import-settings')?.scrollTo(0,0)
    fail('');tell('')
  },[tab,manage,inactive])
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
          action.op==='connect'?'Connection saved. Choose it in Memory → Preferences.':
          action.op==='testProvisioner'?'Provisioning access verified. No project source was created.':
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
  const watch=!!config?.provisioning?.running.length || !inactive && !manage && tab==='Transfer' && (busy || !!config?.analyzing || !!config?.runs.some(r=>r.state==='running') ||
    !!config?.activity.pending || !!config?.activity.writing || !!config?.activity.verify)
  useEffect(()=>{
    if(!watch)return
    const timer=setInterval(()=>void admin({op:'status'}),1500)
    return ()=>clearInterval(timer)
  },[watch])
  if(hub)return inactive?null:<section><h3>Workspace memory</h3><p>Manage connections, transfers and grants on the workspace owner. Hub editors need explicit permission for external recall.</p></section>
  const props=config && {config,admin,busy,projects,integrated:!!target}
  return <div className={inactive?undefined:'memory-settings'} hidden={inactive} aria-label={manage?'GBrain connections':'Memory settings'} ref={panel}>
    {(!manage||error||notice||busy) && <div className="memory-toolbar">
      {!manage && <div className="settings-actions">{(['Preferences','Memory Map','Transfer'] as const).map(name=>
        <button key={name} aria-pressed={tab===name} disabled={busy} onClick={()=>select(name)}>{name}</button>)}</div>}
      {error && <p role="alert" className="settings-error">{error}</p>}
      {(notice||busy) && <p role="status" className="settings-status">{busy?'Working…':notice}</p>}
    </div>}
    {!props||!config||!project ? !error && <p>Loading settings…</p> : <>
      {manage && <GBrainConnections {...props} project={manage}/>}
      {/* Only preference drafts stay mounted while visiting Connections. */}
      {tab==='Preferences' && <div hidden={!!manage} className={manage||inactive?undefined:'mp-preferences'}>
        <Defaults {...props} key={'defaults'+JSON.stringify(config.defaults)} connections={()=>connections(unassigned)}/>
        <div className="memory-form mp-project">
          <label>Configure a source<select aria-label="Configure a source" disabled={busy} value={project.id} onChange={e=>choose(e.target.value)}>
            {config.projects.map(p=><option key={p.id} value={p.id}>{p.id===unassigned?'Personal · Global conversations':p.name}</option>)}</select></label>
          <Binding {...props} key={project.id+JSON.stringify([config.bindings[project.id],project.personal,project.recall])}
            project={project} connections={()=>connections(project.id)}/>
        </div>
      </div>}
      {!inactive && !manage && tab==='Memory Map'&&<PermissionMap {...props} initial={project.id} edit={id=>{choose(id);select('Preferences')}}/>}
      {!inactive && !manage && tab==='Transfer'&&<MemoryTransfer {...props} leave={leave} library={l} project={project} key={project.id}/>}
    </>}
  </div>
}
