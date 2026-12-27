import { useEffect,useState } from 'react'
import { X } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { unassigned } from '../../../core/library'
import type { Audit,ToolAdmin,ToolState } from '../../../core/tools'
import { unwrap } from '../workspace'
import { Modal } from './Controls'
import type { LibraryPanel } from './useLibrary'
import type { ToolView } from './ToolActivity'
import { Access,Clients,Share } from './ToolAccess'
import { caller,when,type Panel } from './toolPanel'
import { Servers } from './ToolServers'
import './Tools.css'

function Manual({ l,data }:Panel) {
  const [binding,select]=useState('')
  const [args,set]=useState('{}')
  const [pending,wait]=useState(false)
  const row=data.bindings.find(b=>b.name===binding)
  const grants=data.grants.filter(g=>g.enabled && g.subject==='owner' && g.expires>Date.now())
  if (!grants.length) return null
  return <details><summary>Run an approved desktop tool</summary>
    <select aria-label="Desktop tool" value={binding} onChange={e=>select(e.target.value)}>
      <option value="">Choose a tool</option>{grants.map(g=><option key={g.id}>{g.binding}</option>)}</select>
    {row && <><pre>{row.description} · {row.resource}{'\n'}{JSON.stringify(row.inputSchema,null,2)}</pre>
      <textarea aria-label="Tool arguments" rows={4} value={args} onChange={e=>set(e.target.value)}/>
      <button disabled={pending} onClick={async ()=>{
        wait(true)
        try {
          unwrap(await window.chatlas.toolCall({ name:binding,args:JSON.parse(args),conversationId:l.canvas.chat,operation:crypto.randomUUID() }))
        } catch (error) { if (error instanceof SyntaxError) l.workspace.setIssue('toolSchema'); else l.workspace.report(error) }
        finally { wait(false) }
      }}>Run tool</button></>}
  </details>
}
function Activity({ panel,audit }:{ panel:Panel;audit:boolean }) {
  const { data,l,apply }=panel
  async function use(row:Audit) {
    const c=l.canvas
    try {
      const next=unwrap(await window.chatlas.toolCard({ conversationId:c.chat,expected:c.graph?.revision ?? 0,id:row.id,box:c.box() }))
      const card=next.materials.find(m=>m.id===next.activity[0]?.affected[0])!
      l.workspace.applyGraph(c.chat,next)
      c.attach(card,true,card.revision)
      c.say('Attached a frozen tool result to the draft')
    } catch (e) { l.workspace.report(e) }
  }
  return <>
    {data.approvals.map(a=><section className="tool-approval" key={a.stamp}>
      <strong>{a.reason}</strong>
      <p>{caller(data,a.subject)} · {a.name} · {a.destination} · {a.resource} · until {when(a.expires)}</p>
      <pre>{a.args}{a.output && '\n'+a.output}</pre>
      <div className="time-buttons">{[false,true].map(allow=><button key={String(allow)} className={allow?'primary':''}
        onClick={()=>void apply({ op:'approve',id:a.id,stamp:a.stamp,allow })}>{allow?'Approve once':'Deny'}</button>)}</div>
    </section>)}
    {!audit && <Manual {...panel}/>}
    <span>{audit?'Project audit · no arguments or results':'This conversation · screened results are untrusted data'}</span>
    {data.audit.map(row=><details key={row.id} className="run-details">
      <summary><b>{row.name}</b> · {row.status==='unknown'?'Outcome unknown':row.status} · {row.decision}</summary>
      <p>{caller(data,row.subject)} → {row.destination} · {row.resource} · v{row.revision}</p>
      <span>{when(row.start)} · {row.end ? row.end-row.start+' ms':'In progress'} · {row.id}</span>
      {row.text && !audit && <><pre>{row.text}</pre>
        <button disabled={!l.canvas.editable || l.canvas.selection.disabled} onClick={()=>void use(row)}>Use result as context</button></>}
      {row.status==='unknown' && <details><summary>Reconcile externally verified outcome</summary>
        <p>Verify at the destination first. This updates the ledger and never sends the operation again.</p>
        {(['applied','not-applied'] as const).map(outcome=><button key={outcome} onClick={()=>void apply({ op:'reconcile',id:row.id,outcome })}>
          Mark {outcome}</button>)}</details>}
    </details>)}
    {!data.audit.length && <span>No matching calls.</span>}
  </>
}
const tabs:ToolView['tab'][]=['Access','Servers','Clients','Share branch','Activity','Audit']
export function ToolsDialog({ library:l,view,open,version }:{ library:LibraryPanel;view:ToolView;open:(view?:ToolView)=>void;version:number }) {
  const [data,set]=useState<ToolState>()
  const [filter,find]=useState('')
  const [offset,page]=useState(0)
  const [status,say]=useState('')
  const w=l.workspace
  const tab=view.tab
  const project=l.info?.projects.find(p=>p.id===l.active)
  useEffect(()=>{
    let current=true
    void window.chatlas.toolState({ projectId:l.active,conversationId:tab==='Activity'?l.canvas.chat:undefined,
      attempt:view.attempt,filter:filter.trim()||undefined,offset }).then(unwrap).then(value=>{ if (current) set(value) }).catch(w.report)
    return ()=>{ current=false }
  },[version,view,l.active,l.canvas.chat,filter,offset])
  async function apply(input:ToolAdmin) {
    say('')
    w.setIssue(null)
    try {
      const result=unwrap(await window.chatlas.toolAdmin(input))
      say(input.op==='inspect'?'Definitions refreshed.':input.op==='approve'?'Decision recorded.':'Access updated.')
      return result
    } catch (error) { w.report(error) }
  }
  const panel=data && { data,l,apply }
  const close=()=>open()
  return <Modal className="work-dialog materials data-dialog tools-dialog" label="Tools and permissions" close={close}>
    <header><h2>Tools</h2>{tabs.map(name=><button key={name} aria-pressed={tab===name} onClick={()=>{
      find('');page(0);say('');open({ tab:name })
    }}>{name}{name==='Activity' && !!data?.approvals.length && ' ('+data.approvals.length+')'}</button>)}
      <button className="icon" aria-label="Close tools" onClick={close}><X/></button></header>
    <div className="work-bar"><strong>{project?.name}</strong><span>{data?.enabled?'Tools enabled':'Tools off'}</span>
      {(tab==='Audit'||tab==='Activity') && <><input type="search" placeholder="Filter calls…" aria-label="Filter calls"
        value={filter} maxLength={120} onChange={e=>{ find(e.target.value);page(0) }}/>
        {offset>0 && <button onClick={()=>page(offset-80)}>Previous</button>}
        {data?.audit.length===80 && <button onClick={()=>page(offset+80)}>Next</button>}</>}
      <span role="status">{status}</span></div>
    {w.issue && <button role="alert" onClick={()=>w.setIssue(null)}>{issues[w.issue]}<X/></button>}
    <div className="work-body" key={tab}>{l.active===unassigned ? <><strong>Choose a project to use tools</strong>
      <p>Unassigned is private. Move this conversation to a project before pairing clients or granting access.</p>
      <button onClick={()=>{ close();l.open('Projects') }}>Open projects</button></> :
      panel && (tab==='Access'?<Access {...panel}/>:tab==='Clients'?<Clients {...panel}/>:tab==='Servers'?<Servers {...panel}/>:
        tab==='Share branch'?<Share {...panel}/>:<Activity panel={panel} audit={tab==='Audit'}/>)}</div>
  </Modal>
}
