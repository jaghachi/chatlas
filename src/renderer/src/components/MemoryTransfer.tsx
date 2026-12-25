import { useEffect, useMemo, useState } from 'react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import type { Project } from '../../../core/library'
import type { HistoryScope, MemorySettings, PathTip, SyncRun, TransferPage } from '../../../core/memory'
import type { LibraryPanel } from './useLibrary'
import type { Admin } from './MemorySettings'
import { unwrap } from '../workspace'

interface Props {
  project?:Project;library:LibraryPanel;config:MemorySettings;admin:Admin;busy:boolean
}
type Details=Props & {project:Project;title:(id:string)=>string}
const describe=(data:Record<string,number>)=>Object.entries(data).filter(([,n])=>n).map(([s,n])=>n.toLocaleString()+' '+s).join(' · ')
const initial={messages:true,memories:false,summaries:false,assistants:false,unambiguous:false}

function PathChoice({chat,project,title,chosen,pick}:{
  chat:string;project:string;title:string;chosen?:string;pick:(id:string)=>void
}) {
  const [tips,list]=useState<PathTip[]>()
  const [error,fail]=useState('')
  return <div className="memory-form">
    <div className="settings-row"><span>{title}</span><button onClick={()=>void window.chatlas.memoryPaths({project,chat})
      .then(unwrap).then(list).catch(e=>fail(issues[publicIssue(e)]))}>Inspect paths</button></div>
    {error && <p className="settings-error">{error}</p>}
    {tips && (tips.length ? <label>Main path for this transfer only
      <select value={chosen??''} onChange={e=>pick(e.target.value)}><option value="">Skip</option>
        {tips.map(t=><option key={t.id} value={t.id} disabled={!t.messages}>#{t.ordinal} · {t.messages} messages · {t.excerpt}</option>)}
      </select></label> : <p>No completed replies available.</p>)}
  </div>
}

function Records({project,admin,config,busy,run,title}:Details & {run?:string}){
  const [page,show]=useState<TransferPage>()
  const [offset,move]=useState(0)
  const [error,fail]=useState('')
  const [rev,refresh]=useState(0)
  const [confirm,choose]=useState<string>()
  useEffect(()=>{
    let stale=false
    fail('');show(undefined)
    void window.chatlas.memoryRecords({project:project.id,run,offset}).then(unwrap).then(result=>{if(!stale)show(result)})
      .catch(e=>{if(!stale)fail(issues[publicIssue(e)])})
    return ()=>{stale=true}
  },[project.id,run,offset,rev])
  return <div className="memory-records memory-form">
    {error && <p role="alert" className="settings-error">{error}</p>}
    {page && !page.records.length && <p>No records on this page.</p>}
    {page?.records.map(item=>{
      const key=item.connection+item.id
      return <details key={key}>
        <summary>{title(item.chat)} · {item.kind} · {item.state}</summary>
        <p>{config.connections.find(c=>c.id===item.connection)?.name} · {item.remoteId??item.id}</p>
        {item.payload && <pre>{item.payload}</pre>}
        {item.canWithdraw && (key===confirm?<><p>This suppresses the record here and requests withdrawal from GBrain. The original chat remains. Other applications may retain copies.</p>
          <div className="settings-actions"><button disabled={busy} onClick={async()=>{
            if(await admin({op:'withdraw',id:item.id,connection:item.connection,confirmed:true})){choose(undefined);refresh(v=>v+1)}
          }}>Confirm withdrawal</button><button onClick={()=>choose(undefined)}>Keep</button></div></>:
          <button onClick={()=>choose(key)}>Withdraw from GBrain…</button>)}
      </details>
    })}
    <div className="settings-actions">
      <button disabled={!offset} onClick={()=>move(offset-10)}>Previous records</button>
      <button disabled={!page?.more} onClick={()=>move(offset+10)}>Next records</button>
    </div>
  </div>
}

function Run(props:Details & {run:SyncRun}){
  const {run:r,config,admin,busy}=props
  const [view,toggle]=useState(false),[approve,check]=useState(false)
  const s=r.summary,c=r.counts
  const todo=(c.pending??0)+(c.writing??0)+(c.verify??0)
  const count=s.messages+s.memories+s.summaries
  const dest=config.connections.find(i=>i.id===r.connection)
  const action=(action:'start'|'pause'|'resume'|'retry'|'cancel')=>void admin({op:'run',id:r.id,action,confirmed:true})
  const allowed=!!dest && dest.state!=='locked' && dest.state!=='denied'
  return <article className="memory-form">
    <div className="settings-row"><strong>{dest?.name} · {dest?.sourceId}</strong><span className="source-tag">{r.state}</span></div>
    <p>{new Date(r.createdAt).toLocaleString()} · {dest?.endpoint}</p>
    <div className="window-stats">
      <span><strong>{s.eligible} / {s.selected}</strong>chats eligible</span>
      <span><strong>{s.messages}</strong>messages</span><span><strong>{s.summaries}</strong>summaries</span>
      <span><strong>{s.memories}</strong>memories</span><span><strong>{(s.bytes/1024).toLocaleString(undefined,{maximumFractionDigits:1})}</strong>KiB estimated</span>
    </div>
    <p>{s.unchanged} unchanged or already handled · {s.proposed} single paths proposed</p>
    {!!Object.keys(s.skipped).length && <p>Skipped · {describe(s.skipped)}</p>}
    {r.state==='preview' ? <>
      {!!count && <><button onClick={()=>toggle(!view)}>{view?'Hide':'Inspect'} outgoing records</button>
        {view && <Records {...props} run={r.id}/>}
        <label className="check"><input type="checkbox" checked={approve} onChange={()=>check(!approve)}/>
          I approve sending these paths, text and source IDs to {dest?.name}. {s.memories>0 && 'GBrain will own transferred memories. Native records become read-only after confirmation.'}</label></>}
      <div className="settings-actions">
        <button className="primary" disabled={busy||!count||!approve||!allowed} onClick={()=>action('start')}>Start transfer</button>
        <button disabled={busy} onClick={()=>action('cancel')}>Discard preview</button>
      </div>
    </>:<>
      {!!count && <progress aria-label="Transfer progress" max={count} value={Math.max(0,count-todo)}/>}
      <p>{describe(c)}</p>
      <div className="settings-actions">
        {r.state==='running' && <button disabled={busy} onClick={()=>action('pause')}>Pause</button>}
        {r.state==='paused' && <button disabled={busy||!allowed} onClick={()=>action('resume')}>Resume</button>}
        {['paused','running'].includes(r.state) && <button disabled={busy} onClick={()=>action('cancel')}>Cancel remaining</button>}
        {!!c.failed && r.state!=='cancelled' && <button disabled={busy||!allowed} onClick={()=>action('retry')}>Retry failed records</button>}
      </div>
    </>}
  </article>
}

function Selection({project,library,config,admin,busy,title}:Details) {
  const id=project.id
  const [options,set]=useState(initial),[all,every]=useState(true)
  const [query,filter]=useState(''),[selected,select]=useState<string[]>([])
  const [offset,move]=useState(0),[start,from]=useState(''),[end,to]=useState('')
  const [paths,choose]=useState<Record<string,string>>({}),[index,page]=useState(0)
  const preview=config.runs.find(r=>r.project===id && r.state==='preview')
  const ambiguous=preview?.summary.ambiguous??[]
  const chats=useMemo(()=>library.workspace.conversations.filter(c=>c.projectId===id &&
    c.title.toLowerCase().includes(query.toLowerCase())),[library.workspace.conversations,query,id])
  function analyze(){
    const date=new Date(end+'T00:00')
    date.setDate(date.getDate()+1)
    const scope:HistoryScope={...options,project:id,chats:all?[]:selected,paths,
      ...(start && {since:+new Date(start+'T00:00')}),...(end && {until:+date})}
    page(0)
    void admin({op:'analyze',scope})
  }
  return <div className="memory-form">
    <label>Conversation selection<select value={all?'all':'selected'} onChange={e=>every(e.target.value==='all')}>
      <option value="all">All eligible chats in {project.name}</option>
      <option value="selected">Choose conversations · {selected.length} selected</option>
    </select></label>
    {!all && <><input type="search" aria-label="Filter conversations to transfer" placeholder="Filter by title" value={query} onChange={e=>{filter(e.target.value);move(0)}}/>
      <div className="memory-checks">{chats.slice(offset,offset+25).map(c=><label key={c.id} className="check">
        <input type="checkbox" checked={selected.includes(c.id)}
          onChange={()=>select(selected.includes(c.id)?selected.filter(i=>i!==c.id):[...selected,c.id])}/>{c.title}</label>)}</div>
      <div className="settings-actions">
        <button disabled={!offset} onClick={()=>move(offset-25)}>Previous chats</button>
        <span>{chats.length} matches</span><button disabled={chats.length<=offset+25} onClick={()=>move(offset+25)}>Next chats</button>
      </div></>}
    <div className="tuning-grid"><label>From<input type="date" value={start} onChange={e=>from(e.target.value)}/></label>
      <label>Through<input type="date" value={end} onChange={e=>to(e.target.value)}/></label></div>
    <label className="check"><input type="checkbox" checked={options.messages} onChange={()=>set({...options,messages:!options.messages,assistants:false})}/>User messages on completed main paths</label>
    {options.messages && <label className="check"><input type="checkbox" checked={options.assistants} onChange={()=>set({...options,assistants:!options.assistants})}/>Include eligible assistant replies as quoted, unverified evidence</label>}
    <label className="check"><input type="checkbox" checked={options.summaries} onChange={()=>set({...options,summaries:!options.summaries})}/>Eligible main-path summaries as quoted evidence</label>
    <label className="check"><input type="checkbox" checked={options.memories} onChange={()=>set({...options,memories:!options.memories})}/>Transfer ownership of approved project facts, decisions and preferences</label>
    <label className="check"><input type="checkbox" checked={options.unambiguous} onChange={()=>set({...options,unambiguous:!options.unambiguous})}/>Propose completed single paths for chats without a main tip</label>
    {!!ambiguous.length && <details className="discovery"><summary>{ambiguous.length} chats need a path · {Object.keys(paths).length} selected</summary>
      <p>Skipped until you choose a path and rebuild the preview. All branches stay in Chatlas.</p>
      {ambiguous.slice(index,index+10).map(chat=><PathChoice key={chat} project={id} chat={chat} title={title(chat)} chosen={paths[chat]}
        pick={tip=>choose(old=>{const next={...old};if(tip)next[chat]=tip;else delete next[chat];return next})}/>)}
      <div className="settings-actions">
        <button disabled={!index} onClick={()=>page(index-10)}>Previous</button>
        <button disabled={index+10>=ambiguous.length} onClick={()=>page(index+10)}>Next</button>
      </div></details>}
    <button disabled={busy || !all && !selected.length || !options.messages&&!options.summaries&&!options.memories || !!start&&!!end&&end<start}
      onClick={analyze}>{preview?'Rebuild local preview':'Preview locally'}</button>
    {preview && <p>Changing filters above requires rebuilding. Start applies only to the saved preview below.</p>}
  </div>
}

export function MemoryTransfer(props:Props){
  const {project,library,config,admin,busy}=props
  const [tracked,show]=useState(false)
  const titles=useMemo(()=>new Map(library.workspace.allConversations.filter(c=>c.projectId===project?.id).map(c=>[c.id,c.title])),
    [library.workspace.allConversations,project?.id])
  const title=(id:string)=>titles.get(id)??'Unavailable conversation'
  const rule=project&&config.bindings[project.id]
  const provider=!rule||rule.provider==='inherit'?config.defaults.provider:rule.provider
  const c=config.connections.find(c=>c.id===rule?.connection)
  const details=project&&{...props,project,title}
  return <section className="memory-form">
    <h3>Archive transfer</h3>
    <p>Preview reads your Chatlas archive locally. Only starting a transfer sends records. GBrain and its configured services may process them. Pausing or cancelling leaves completed or in-flight writes intact.</p>
    {details && (provider==='gbrain'&&c?<><p>{c.name} · {c.sourceId} · {c.endpoint} · {c.state}</p><Selection {...details}/></>:
      <p>Assign GBrain to this project in Preferences to enable transfer. Jobs for inactive sources wait.</p>)}
    {config.analyzing && <div className="settings-row"><p>{config.analyzing.scanned.toLocaleString()} conversations scanned locally</p>
      <button onClick={()=>void admin({op:'stopAnalysis'})}>Stop preview</button></div>}
    {details && config.runs.filter(r=>r.project===project?.id).map(r=><Run key={r.id} {...details} run={r}/>)}
    {details && <><button onClick={()=>show(!tracked)}>{tracked?'Hide records':'Review synchronized records'}</button>
      {tracked && <Records {...details}/>}</>}
    <div className="settings-row"><h3>Workspace activity</h3><button disabled={busy} onClick={()=>void admin({op:'status'})}>Refresh status</button></div>
    <p>{describe(config.activity)||'No transfers yet.'}</p>
    <p>Committed means the server accepted a write. Indexing may still be pending. Verify means the outcome is being checked. Conflicts require review at the source.</p>
    {config.issues.map(item=><div className="settings-row" key={item.id}>
      <p>{config.connections.find(c=>c.id===item.connection)?.name} · {title(item.chat)} · {item.kind} · {item.state} · {issues[item.issue]}</p>
      {['verify','conflict','failed'].includes(item.state)&&<button disabled={busy} onClick={()=>void admin({op:'retry',id:item.id})}>Retry check</button>}
    </div>)}
  </section>
}
