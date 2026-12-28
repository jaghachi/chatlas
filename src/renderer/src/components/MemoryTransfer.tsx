import {accepted,transferProgress} from '../../../core/transfers'
import {MissingMessages} from './MissingMessages'
import {TransferSearch} from './TransferSearch'
import {TransferTotals} from './TransferTotals'
import { useEffect, useMemo, useRef, useState } from 'react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unassigned,type Project } from '../../../core/library'
import { locationName,policyModel,sourceName } from '../../../core/memoryPolicy'
import type { HistoryScope, MemorySettings, PathTip, SyncRun, TransferPage } from '../../../core/memory'
import type { LibraryPanel } from './useLibrary'
import type { Admin } from './MemorySettings'
import { unwrap } from '../workspace'

interface Props {
  project:Project;library:LibraryPanel;config:MemorySettings;admin:Admin;busy:boolean
}
type Details=Props & {title:(id:string)=>string}
const describe=(data:Record<string,number>)=>Object.entries(data).filter(([,n])=>n).map(([s,n])=>n.toLocaleString()+' '+s).join(' · ')
const initial={allBranches:true,messages:true,memories:false,summaries:false,assistants:false,unambiguous:false}

export function PathChoice({chat,project,title,chosen,pick,disabled}:{
  chat:string;project:string;title:string;chosen?:string;pick:(id:string)=>void;disabled?:boolean
}) {
  const [tips,list]=useState<PathTip[]>()
  const [more,showMore]=useState(false)
  const [error,fail]=useState('')
  const load=(offset=0)=>void window.chatlas.memoryPaths({project,chat,offset}).then(unwrap).then(page=>{
    list(old=>offset?[...(old??[]),...page]:page)
    showMore(page.length===50)
  }).catch(e=>fail(issues[publicIssue(e)]))
  return <div className="memory-form">
    <div className="settings-row"><span>{title}</span><button onClick={()=>load()}>Inspect paths</button></div>
    {error && <p className="settings-error">{error}</p>}
    {tips && (tips.length ? <label>Main path for this transfer only
      <select disabled={disabled} value={chosen??''} onChange={e=>pick(e.target.value)}><option value="">Skip</option>
        {chosen&&!tips.some(t=>t.id===chosen)&&<option value={chosen}>Previously selected reply</option>}
        {tips.map(t=><option key={t.id} value={t.id} disabled={!t.messages}>#{t.ordinal} · {t.messages} messages · {t.excerpt}</option>)}
      </select></label> : <p>No completed replies available.</p>)}
    {more&&<button onClick={()=>load(tips?.length)}>Load more replies</button>}
  </div>
}

export function Records({project,admin,config,busy,run,title,verify}:{
  project:{id:string};admin?:Admin;config:{connections:{id:string;name:string}[]}
  busy:boolean;run?:string;title:(chat:string)=>string
  verify?:{connection:string;pick:(slug:string)=>void}
}){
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
        {verify&&verify.connection===item.connection&&item.state==='active'&&item.kind==='message'&&item.remoteId&&
          <button onClick={()=>verify.pick(item.remoteId!)}>Use this page for verification</button>}
        {admin&&item.canWithdraw && (key===confirm?<><p>This suppresses the record here and requests withdrawal from GBrain. The original chat remains. Other applications may retain copies.</p>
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
  const [view,toggle]=useState(false)
  const s=r.summary,c=r.counts
  const count=s.messages+s.memories+s.summaries
  const dest=config.connections.find(i=>i.id===r.connection)
  const action=(action:'start'|'pause'|'resume'|'retry'|'cancel')=>void admin({op:'run',id:r.id,action,confirmed:true})
  const owner=policyModel(config).nodes.get(r.project)!
  const allowed=owner.primary===r.connection && owner.provider==='gbrain' && !owner.pending &&
    !!dest && dest.state!=='locked' && dest.state!=='denied'
  return <article className="memory-form">
    <div className="settings-row"><strong>{sourceName(props.project)} → {dest?.name} · {dest?.sourceId}</strong><span className="source-tag">{r.state}</span></div>
    <p>{new Date(r.createdAt).toLocaleString()} · {dest?.endpoint}</p>
    <div className="window-stats">
      <span><strong>{s.eligible} / {s.selected}</strong>chats eligible</span>
      <span><strong>{s.messages}</strong>messages</span><span><strong>{s.summaries}</strong>summaries</span>
      <span><strong>{s.memories}</strong>memories</span><span><strong>{(s.bytes/1024).toLocaleString(undefined,{maximumFractionDigits:1})}</strong>KiB estimated</span>
    </div>
    <p>{s.unchanged} unchanged or already handled{!!s.proposed&&' · '+s.proposed+' single paths proposed'}</p>
    {!!Object.keys(s.skipped).length && <p>Skipped · {describe(s.skipped)}</p>}
    {r.state==='preview' ? <>
      {!!count && <><button onClick={()=>toggle(!view)}>{view?'Hide':'Inspect'} outgoing records</button>
        {view && <Records {...props} run={r.id}/>}
      </>}
      <div className="settings-actions">
        <button disabled={busy} onClick={()=>action('cancel')}>Discard preview</button>
      </div>
    </>:<>
      {!!count && <progress aria-label="Transfer progress" max={count} value={accepted(c)}/>}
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

function Selection({project,library,config,admin,busy,title,ids,ready}:Details & {
  ids:string[];ready:(result?:MemorySettings)=>void
}) {
  const id=project.id
  const version=useRef(0)
  const [options,set]=useState(initial),[all,every]=useState(true)
  const [query,filter]=useState(''),[selected,select]=useState<string[]>([])
  const [offset,move]=useState(0),[start,from]=useState(''),[end,to]=useState('')
  const [paths,choose]=useState<Record<string,string>>({}),[index,page]=useState(0)
  const previews=config.runs.filter(r=>ids.includes(r.project)&&r.state==='preview')
  const ambiguous=previews.flatMap(r=>r.summary.ambiguous.map(chat=>({chat,owner:r.project})))
  const chats=useMemo(()=>library.workspace.conversations.filter(c=>ids.includes(c.projectId??unassigned) &&
    c.title.toLowerCase().includes(query.toLowerCase())),[library.workspace.conversations,query,ids])
  function analyze(){
    const date=new Date(end+'T00:00')
    date.setDate(date.getDate()+1)
    const scope:HistoryScope={...options,project:id,chats:all?[]:selected,paths,
      ...(start && {since:+new Date(start+'T00:00')}),...(end && {until:+date})}
    page(0)
    ready()
    const request=++version.current
    void admin(ids.length===1?{op:'analyze',scope}:{op:'batch',scope,projects:ids},result=>{
      if(request===version.current)ready(result)
    })
  }
  return <div className="memory-form" onChange={()=>{version.current++;ready()}}>
    <label>Conversation selection<select value={all?'all':'selected'} onChange={e=>every(e.target.value==='all')}>
      <option value="all">All eligible chats in {ids.length===1?locationName(project):ids.length+' locations'}</option>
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
    <label className="check"><input type="checkbox" checked={options.messages} onChange={()=>set({...options,messages:!options.messages,assistants:false})}/>Eligible user messages</label>
    {options.messages && <label className="check"><input type="checkbox" checked={options.assistants} onChange={()=>set({...options,assistants:!options.assistants})}/>Complete exchanges · include eligible assistant replies as quoted, unverified evidence</label>}
    <label className="check"><input type="checkbox" checked={options.summaries} onChange={()=>set({...options,summaries:!options.summaries})}/>Eligible main-path summaries as quoted evidence</label>
    <label className="check"><input type="checkbox" checked={options.memories} onChange={()=>set({...options,memories:!options.memories})}/>Transfer ownership of eligible approved facts, decisions and preferences</label>
    {options.messages&&<label className="check"><input type="checkbox" checked={options.allBranches}
      onChange={()=>set({...options,allBranches:!options.allBranches})}/>Include all completed branches · shared messages count once</label>}
    {(!options.allBranches||options.summaries)&&<label className="check"><input type="checkbox" checked={options.unambiguous} onChange={()=>set({...options,unambiguous:!options.unambiguous})}/>Propose completed single paths for chats without a main tip</label>}
    {!!ambiguous.length && <details className="discovery"><summary>{ambiguous.length} chats need a path · {Object.keys(paths).length} selected</summary>
      <p>Skipped until you choose a path and rebuild the preview. All branches stay in Chatlas.</p>
      {ambiguous.slice(index,index+10).map(({chat,owner})=><PathChoice key={chat} project={owner} chat={chat} title={title(chat)} chosen={paths[chat]}
        pick={tip=>choose(old=>{const next={...old};if(tip)next[chat]=tip;else delete next[chat];return next})}/>)}
      <div className="settings-actions">
        <button disabled={!index} onClick={()=>page(index-10)}>Previous</button>
        <button disabled={index+10>=ambiguous.length} onClick={()=>page(index+10)}>Next</button>
      </div></details>}
    <button disabled={busy || !all && !selected.length || !options.messages&&!options.summaries&&!options.memories || !!start&&!!end&&end<start}
      onClick={analyze}>{previews.length?'Rebuild preview':'Preview locally'}</button>
    {!!previews.length && <p>After a change, rebuild the preview to review the new selection.</p>}
  </div>
}

function Batch({runs,admin,config,busy,invalidate}:Pick<Props,'config'|'busy'|'admin'> & {runs:SyncRun[];invalidate:()=>void}){
  const preview=useRef<HTMLDivElement>(null)
  useEffect(()=>{preview.current?.scrollIntoView({block:'nearest'})},[])
  const [ok,approve]=useState(false)
  const records=(r:SyncRun)=>r.summary.messages+r.summary.memories+r.summary.summaries
  const pending=runs.filter(r=>r.state==='preview'&&records(r))
  const total=pending.reduce((n,r)=>n+records(r),0)
  const selected=runs.filter(r=>r.state!=='preview')
  const change=async(action:'start'|'resume'|'pause'|'cancel',list:SyncRun[])=>{
    const ok=await admin({op:'runs',ids:list.map(r=>r.id),action,confirmed:true})
    if(!ok&&action==='start')invalidate()
  }
  const running=runs.filter(r=>r.state==='running'),paused=runs.filter(r=>r.state==='paused')
  const sum=(key:'messages'|'memories'|'summaries'|'unchanged'|'eligible')=>runs.reduce((n,r)=>n+r.summary[key],0)
  const skipped:Record<string,number>={}
  for(const r of runs)for(const [why,n] of Object.entries(r.summary.skipped))skipped[why]=(skipped[why]??0)+n
  return <div className="memory-form mp-note" ref={preview}>
    {selected.length>0?<><TransferTotals progress={transferProgress(selected.map(r=>({...r,...r.summary})))}/>
      {!running.length&&<TransferSearch runs={selected.map(r=>({id:r.id,messages:r.summary.messages,counts:r.counts,hasAcceptedMessage:r.hasAcceptedMessage,
        name:config.connections.find(c=>c.id===r.connection)?.name??'Original destination'}))}/>}</>:<>
      <strong>Review this batch</strong>
      <p>{pending.length} ready destinations · {sum('eligible').toLocaleString()} eligible chats · {sum('messages').toLocaleString()} messages
        {' · '}{sum('summaries')} summaries · {sum('memories')} memories · {sum('unchanged').toLocaleString()} already handled</p>
      {!!Object.keys(skipped).length&&<p>Excluded · {describe(skipped)}</p>}
      {!!pending.length?<><details className="discovery" open={pending.length<=3}>
        <summary>Review destinations ({pending.length})</summary>
        {pending.map(r=>{
          const c=config.connections.find(c=>c.id===r.connection)
          return <p key={r.id}>{sourceName(config.projects.find(p=>p.id===r.project)!)} → {c?.sourceId} · {c?.endpoint} · {records(r)} records</p>
        })}</details>
        <label className="check"><input type="checkbox" disabled={busy} checked={ok} onChange={()=>approve(!ok)}/>
          I approve sending these previews to their listed destinations ({total.toLocaleString()} records).
          {!!sum('memories')&&' Transferred Native memories become read-only.'}</label>
        <button className="primary" disabled={busy||!ok} onClick={()=>change('start',pending)}>Start transfer</button></>:
        <p>Nothing new is eligible for the selected destinations. No messages will be sent.</p>}
    </>}
    {runs.length>1&&<div className="settings-actions">
      {!!running.length&&<button disabled={busy} onClick={()=>change('pause',running)}>Pause batch</button>}
      {!!paused.length&&<button disabled={busy} onClick={()=>change('resume',paused)}>Resume batch</button>}
      {!!(running.length+paused.length)&&<button disabled={busy} onClick={()=>change('cancel',[...running,...paused])}>Cancel remaining batch</button>}
    </div>}
  </div>
}

export function MemoryTransfer(props:Props&{leave?:()=>void}){
  const {project,library,config,admin,busy}=props
  const [tracked,show]=useState(false)
  const [scope,choose]=useState(project.id),[selection,pick]=useState([project.id])
  const [reviewed,review]=useState<string[]>([])
  const [stamp,remember]=useState(''),[expired,expire]=useState(false)
  const [omissions,omit]=useState<MemorySettings['omissions']>()
  const ids=scope==='workspace'?config.projects.map(p=>p.id):scope==='multiple'?selection:[scope]
  const titles=useMemo(()=>new Map(library.workspace.allConversations.map(c=>[c.id,c.title])),[library.workspace.allConversations])
  const title=(id:string)=>titles.get(id)??'Unavailable conversation'
  const model=policyModel(config)
  const selected=config.projects.filter(p=>ids.includes(p.id))
  const details=(p:Project)=>({...props,project:p,title})
  const runs=config.runs.filter(r=>ids.includes(r.project))
  const batch=runs.filter(r=>reviewed.includes(r.id))
  const draft=batch.filter(r=>r.state==='preview')
  const expiry=draft.length?Math.min(...draft.map(r=>r.createdAt))+3600000:0
  useEffect(()=>{
    expire(false)
    if(!expiry)return
    const timer=setTimeout(()=>expire(true),Math.max(1,expiry-Date.now()))
    return ()=>clearTimeout(timer)
  },[expiry])
  const fresh=!!batch.length&&(!draft.length||!expired&&Date.now()<expiry&&stamp===config.stamp&&batch.length===reviewed.length&&draft.every(r=>
    (r.counts.preview??0)===r.summary.messages+r.summary.memories+r.summary.summaries&&
    config.connections.some(c=>c.id===r.connection&&!['locked','denied','offline'].includes(c.state))))
  const ready=(result?:MemorySettings)=>{
    remember(result?.stamp??'')
    omit(result?.omissions)
    review(result?result.runs.filter(r=>r.state==='preview' && ids.includes(r.project) &&
      !result.omissions?.some(o=>o.project===r.project)).map(r=>r.id):[])
  }
  const available=selected.filter(p=>{
    const n=model.nodes.get(p.id)!
    return n.provider==='gbrain'&&!n.pending&&!!n.primary
  })
  return <section className="memory-form">
    {props.leave&&<div className="settings-row"><h3>GBrain transfers</h3>
      <button onClick={()=>{props.leave!();library.open('Transfers')}}>View transfers</button></div>}
    {props.leave&&library.transfers.status?.hasImports&&<MissingMessages library={library} leave={props.leave} disabled={busy}/>}
    <h3>Archive transfer</h3>
    <p>Preview reads your Chatlas archive locally. Only starting a transfer sends records. GBrain and its configured services may process them. Pausing or cancelling leaves completed or in-flight writes intact.</p>
    <label>Transfer from<select disabled={busy} value={scope} onChange={e=>{ready();choose(e.target.value);show(false)}}>
      <option value="workspace">All eligible workspace conversations</option>
      <option value="multiple">Multiple locations</option>
      {config.projects.map(p=><option value={p.id} key={p.id}>{locationName(p)}</option>)}
    </select></label>
    {scope==='multiple'&&<div className="memory-checks">{config.projects.map(p=><label className="check" key={p.id}>
      <input type="checkbox" disabled={busy} checked={ids.includes(p.id)} onChange={()=>{
        ready();show(false);pick(ids.includes(p.id)?selection.filter(id=>id!==p.id):[...selection,p.id])
      }}/>{locationName(p)}</label>)}</div>}
    {selected.length>0 && <div className="mp-note">
      <strong>{available.length} of {selected.length} locations have dedicated destinations</strong>
      <details className="discovery" open={selected.length<=3}><summary>Selected locations</summary>{selected.map(p=>{
        const n=model.nodes.get(p.id)!,c=config.connections.find(c=>c.id===n.primary)
        return <p key={p.id}>{locationName(p)} → {n.provider==='gbrain'?n.pending??
          (c?.name+' · '+c?.sourceId+' · '+c?.endpoint+' · '+c?.state+(n.mode==='isolated'?' · isolated':'')):
          n.provider==='disabled'?'Skipped · memory disabled':'Skipped · Native storage'}</p>
      })}</details>
    </div>}
    {!!available.length?<Selection {...details(selected[0]!)} ids={ids} key={ids.join()} ready={ready}/>:
      <p>Select a location with its own GBrain assignment in Preferences. Jobs for inactive sources wait.</p>}
    {config.analyzing && <div className="settings-row"><p>{config.analyzing.scanned.toLocaleString()} conversations scanned locally</p>
      <button onClick={()=>void admin({op:'stopAnalysis'})}>Stop preview</button></div>}
    {!!omissions?.length&&<details className="discovery"><summary>{omissions.length} need attention · kept local</summary>
      {omissions.map(o=><p key={o.project}>{locationName(model.nodes.get(o.project)!.project)} · {o.reason}</p>)}</details>}
    {fresh?<Batch key={draft.map(r=>r.id).join()} runs={batch} invalidate={()=>ready()} {...props}/>:
      !busy&&runs.some(r=>r.state==='preview')&&<p role="status">This selection changed, expired or needs access. Rebuild the preview before approval.</p>}
    {runs.length>0&&<details className="discovery" open={runs.length<=3}><summary>Project details and records ({runs.length})</summary>
      {runs.filter(r=>r.state!=='preview'||fresh&&reviewed.includes(r.id)).map(r=>
        <Run key={r.id} {...details(model.nodes.get(r.project)!.project)} run={r}/>)}
    </details>}
    {selected.length===1&&<><button onClick={()=>show(!tracked)}>{tracked?'Hide records':'Review synchronized records'}</button>
      {tracked && <Records key={selected[0]!.id} {...details(selected[0]!)}/>}</>}
    <div className="settings-row"><h3>Workspace activity</h3><button disabled={busy} onClick={()=>void admin({op:'status'})}>Refresh status</button></div>
    <p>{describe(config.activity)||'No transfers yet.'}</p>
    <p>Committed means the server accepted a write. Embedded confirms embedding only. Indexed requires explicit confirmation from GBrain. Verify means the outcome is being checked. Conflicts require review at the source.</p>
    {config.issues.map(item=><div className="settings-row" key={item.id}>
      <p>{config.connections.find(c=>c.id===item.connection)?.name} · {title(item.chat)} · {item.kind} · {item.state} · {issues[item.issue]}</p>
      {['verify','conflict','failed'].includes(item.state)&&<button disabled={busy} onClick={()=>void admin({op:'retry',id:item.id})}>Retry check</button>}
    </div>)}
  </section>
}
