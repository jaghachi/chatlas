import {TransferSearch} from './TransferSearch'
import {MissingMessages} from './MissingMessages'
import {TransferTotals} from './TransferTotals'
import {useState} from 'react'
import {BrainCircuit,ChevronRight} from 'lucide-react'
import {issues} from '../../../core/contracts'
import {publicIssue} from '../../../core/errors'
import {checkedSources,type ImportReview} from '../../../core/importMemory'
import {accepted,acceptedLabel,transferProgress,type MoveLeg,type SavedRecords,type TransferAction,type TransferBatch,type TransferProgress,type TransferRun} from '../../../core/transfers'
import {unwrap} from '../workspace'
import type {LibraryPanel} from './useLibrary'
import {MemorySettings,type MemoryTarget} from './MemorySettings'
import './TransferCenter.css'

type Props={library:LibraryPanel}
const number=(n:number)=>n.toLocaleString()
const progressText=(p:TransferProgress)=>p.label+' · '+acceptedLabel(p)
const savedLabel=(s:SavedRecords)=>number(s.total)+' saved'
function activityLabel(s:SavedRecords){
  return [s.pending&&number(s.pending)+' pending',s.issues&&number(s.issues)+(s.issues===1?' issue':' issues')].filter(Boolean).join(' · ')
}
function importDetail(review:ImportReview){
  const errors=review.destinations.filter(d=>d.issue).length
  const setup=review.setup
  if(review.activity){
    if(review.activity.phase==='preparing')return 'Preparing preview'
    return setup?number(checkedSources(setup))+' of '+number(setup.total)+' projects checked':'Setting up sources'
  }
  if(errors)return number(errors)+(errors===1?' source error':' source errors')
  if(setup?.skipped)return number(setup.skipped)+(setup.skipped===1?' project skipped':' projects skipped')
  if(review.runs.some(r=>r.counts.failed||r.counts.conflict))return 'Transfer errors'
  if(review.runs.some(r=>r.state==='running'))return 'Transferring'
  if(review.runs.some(r=>r.state==='paused'))return 'Transfer paused'
  return 'Review import'
}

function indicatorContent(library:LibraryPanel,review:ImportReview|null){
  const {status,error}=library.transfers
  const p=status?.headline
  if(review&&!p?.unresolved&&(review.activity||!p||
    (review.draft&&review.runs.every(r=>r.state==='preview')))){
    const saved=review.runs.reduce((n,r)=>n+accepted(r.counts),0)
    return {kind:'import',label:importDetail(review),counts:number(saved)+' accepted',open:()=>library.openReview(review)}
  }
  const moves=status?.moves
  if(moves&&!p?.unresolved){
    const {delivery:d,removal:r}=moves
    const issue=d.conflicts+r.conflicts+d.blocked+r.blocked
    if(d.pending||r.pending||issue)return {kind:'move',label:issue?'Check access or version':'Moving records',
      counts:number(d.complete)+' of '+number(d.total)+' delivered · '+number(r.complete)+' of '+number(r.total)+' removed',
      open:()=>library.open('Transfers')}
  }
  const open=()=>library.open('Transfers')
  if(!status&&!error)return
  if(!error&&status&&!p&&!status.reviews.length){
    const {saved}=status
    if(!saved.total&&!saved.pending&&!saved.issues&&!library.info?.activeMemory?.capture)return
    return {kind:'',open}
  }
  if(error||!p)return {kind:'transfer',label:error?'Status unavailable':'Review import',open}
  if(!p.unresolved)return {kind:'',open}
  const problems=p.failed+p.conflict
  const counts=acceptedLabel(p)+(problems?' · '+number(problems)+(problems===1?' issue':' issues'):'')
  return {kind:'transfer',label:p.label,counts,progress:p,open}
}

export function TransferIndicator({library,review}:Props&{review:ImportReview|null}){
  const content=indicatorContent(library,review)
  if(!content)return null
  const {kind,label,counts,progress,open}=content
  const {status,error}=library.transfers
  const saved=!error&&status?.saved
  const activity=saved&&activityLabel(saved)
  const automatic=saved&&!kind&&!activity&&saved.automatic>0&&number(saved.automatic)+' captured automatically'
  const title=[kind?'GBrain '+kind:'GBrain',saved&&savedLabel(saved),activity,automatic,label,counts].filter(Boolean).join(' · ')
  return <button className="canvas-transfer" aria-label={title} title={title} onClick={open}>
    <BrainCircuit/><strong>GBrain{kind&&<> <span>{kind}</span></>}</strong>
    {saved&&<b className="saved-total" aria-live="polite" aria-atomic="true">{savedLabel(saved)}</b>}
    {activity&&<span className="save-activity" data-issue={!!saved&&saved.issues>0}>{activity}</span>}
    {automatic&&<small>{automatic}</small>}
    {label&&<span>{label}</span>}
    {progress&&<>
      <progress aria-label="Accepted by GBrain" max={progress.total||1} value={progress.accepted}/>
      <b>{progress.percent}%</b>
    </>}
    {counts&&<small>{counts}</small>}
    <ChevronRight/>
  </button>
}

function SavedTotals({saved:s}:{saved:SavedRecords}){
  const activity=activityLabel(s)
  return <section className="saved-totals" aria-label="Saved in GBrain">
    <details>
      <summary><strong>{savedLabel(s)}</strong> across this workspace · {number(s.automatic)} captured automatically</summary>
      <p>{number(s.messages)} {s.messages===1?'message':'messages'} · {number(s.summaries)} {s.summaries===1?'summary':'summaries'} · {number(s.facts)} {s.facts===1?'fact':'facts'}</p>
      <p>Each eligible prompt and reply counts separately once GBrain accepts it. The saved total counts active Chatlas records. Transfer history keeps the original totals, including records later withdrawn.</p>
    </details>
    {activity&&<p role="status">Outside transfers · {activity}. Check Settings → Memory → Transfer → Workspace activity.</p>}
  </section>
}

const batchTitle=(b:TransferBatch)=>b.origin+' · '+(b.runs.length===1?b.runs[0]!.name:number(b.runs.length)+' destinations')
const verbs={pause:'Pause',resume:'Resume',cancel:'Cancel remaining',retry:'Retry failed',verify:'Check receipts'}
type Change=(action:TransferAction,runs:TransferRun[])=>void
function Controls({runs,change,busy}:{runs:TransferRun[];change:Change;busy:boolean}){
  const [confirm,ask]=useState(false)
  const actions=(['pause','resume','retry','verify','cancel'] as const).filter(a=>runs.some(r=>r.actions.includes(a)))
  if(!actions.length)return null
  return <div className="settings-actions">
    {actions.map(action=>{
      const list=runs.filter(r=>r.actions.includes(action))
      const name=verbs[action]+(runs.length>1?' ('+number(list.length)+')':'')
      return <button key={action} disabled={busy} onClick={()=>{
        if(action==='cancel'&&!confirm){ask(true);return}
        ask(false);change(action,list)
      }}>{action==='cancel'&&confirm?'Confirm cancellation':name}</button>
    })}
    {confirm&&<><button onClick={()=>ask(false)}>Keep transfer</button>
      <p>Accepted records stay in GBrain. In-flight requests may still finish.</p></>}
  </div>
}
function BatchDetails({batch:b,change,busy,configure}:{
  batch:TransferBatch;change:Change;busy:boolean;configure:(v:MemoryTarget)=>void
}){
  const [filter,pick]=useState(false)
  const p=transferProgress(b.runs)
  const attention=b.runs.filter(r=>r.block||r.counts.failed||r.counts.conflict||r.state==='paused')
  const list=filter&&attention.length?attention:b.runs
  return <section className="import-section transfer-batch">
    <div className="import-heading"><h3>{batchTitle(b)}</h3>
      <small>{new Date(b.approvedAt).toLocaleString()}</small></div>
    <TransferTotals progress={p}/>
    {(b.unchanged>0||b.unmatched>0||!!Object.keys(b.exclusions).length)&&<details>
      <summary>Excluded from the preview</summary>
      {b.unchanged>0&&<p>{number(b.unchanged)} already handled</p>}
      {b.unmatched>0&&<p>{number(b.unmatched)} older messages couldn’t be matched to a completed import.</p>}
      {Object.entries(b.exclusions).map(([why,n])=><p key={why}>{number(n)} · {why}</p>)}
      <p>Only approved records count toward transfer progress.</p>
    </details>}
    {!!b.omissions.length&&<details>
      <summary>{number(b.omissions.length)} {b.omissions.length===1?'destination':'destinations'} outside this approval</summary>
      {b.omissions.map(o=><p key={o.project}>{o.name} · {o.reason}</p>)}
      <p>If a source needs access, repair it and preview a separate transfer. This approval stays unchanged.</p>
    </details>}
    <Controls runs={b.runs} change={change} busy={busy}/>
    {!p.active&&<TransferSearch runs={b.runs}/>}
    <details><summary>Project details{attention.length?' · '+attention.length+' need attention':''}</summary>
      {attention.length>0&&attention.length<b.runs.length&&<button aria-pressed={filter} onClick={()=>pick(!filter)}>
        {filter?'Show all projects':'Show only projects needing attention'}</button>}
      {list.map(r=><div className="transfer-project" key={r.id}>
        <div><strong>{r.name}</strong><small>{r.source} · {progressText(transferProgress([r]))}</small>
          {r.issue&&<p>{issues[r.issue]}</p>}
          {r.block&&<p>{r.block} · Check the original source before continuing.</p>}</div>
        {r.block&&<button onClick={()=>configure({tab:r.block==='Access changed'?'Preferences':'Connections',project:r.project})}>
          {r.block==='Locked'?'Unlock connection':'Review access'}</button>}
        {b.runs.length>1&&<Controls runs={[r]} change={change} busy={busy}/>}
      </div>)}
    </details>
  </section>
}

// Legacy transfers can have one approval per project. Keep their actions
// independent and defer rendering each set of controls until it is opened.
function TransferRow(props:Parameters<typeof BatchDetails>[0]){
  const [open,toggle]=useState(false)
  const {batch}=props
  const p=transferProgress(batch.runs)
  return <details className="transfer-row" onToggle={e=>toggle(e.currentTarget.open)}>
    <summary>{batchTitle(batch)} · {new Date(batch.approvedAt).toLocaleString()}
      <small>{progressText(p)}{p.failed+p.conflict?' · '+number(p.failed+p.conflict)+' issues':''}</small>
    </summary>
    {open&&<BatchDetails {...props}/>}
  </details>
}

function MoveStep({label,step}:{label:string;step:MoveLeg}){
  if(!step.total)return null
  const parts=[number(step.complete)+' of '+number(step.total)+' complete']
  if(step.pending)parts.push(number(step.pending)+' pending')
  if(step.blocked)parts.push(number(step.blocked)+' blocked')
  if(step.conflicts)parts.push(number(step.conflicts)+(step.conflicts===1?' conflict':' conflicts'))
  return <p><strong>{label}</strong> · {parts.join(' · ')}</p>
}

export function TransferCenter({library:l}:Props){
  const {status,error,refresh}=l.transfers
  const [busy,wait]=useState(false),[message,tell]=useState('')
  const [settings,configure]=useState<MemoryTarget>()
  async function perform(task:()=>Promise<void>){
    wait(true);tell('')
    try{await task()}catch(e){tell(issues[publicIssue(e)])}
    finally{wait(false);refresh()}
  }
  const change:Change=(action,runs)=>void perform(async()=>{
    unwrap(await window.chatlas.memoryAdmin({op:'runs',action,ids:runs.map(r=>r.id),confirmed:true}))
  })
  if(settings)return <><div className="work-body import-settings">
    <MemorySettings library={l} target={settings} manage={settings.tab==='Connections'?settings.project:undefined}
      connections={project=>configure({tab:'Connections',project})}/>
  </div><footer className="import-footer"><button className="primary" onClick={()=>{configure(undefined);refresh()}}>Return to transfers</button></footer></>
  const batches=status?.batches??[]
  const active=batches.filter(b=>{const p=transferProgress(b.runs);return p.active||p.paused||p.blocked})
  const multiple=active.length>1
  const earlier=batches.slice(Math.max(1,active.length))
  const problems=earlier.filter(b=>transferProgress(b.runs).unresolved).length
  const row=(b:TransferBatch)=><TransferRow key={b.id} batch={b} change={change} busy={busy} configure={configure}/>
  const missing=status?.hasImports&&<MissingMessages library={l} disabled={busy}/>
  const review=(operation:string)=>void perform(async()=>{
    const state=unwrap(await window.chatlas.importMemory({op:'status',operation}))
    if(state)l.openReview(state)
  })
  return <><div className="work-body import-wizard transfer-center">
    <div className="import-heading"><h2><BrainCircuit/>GBrain transfers</h2><button onClick={refresh}>Refresh</button></div>
    {(message||error)&&<p role="alert">{message||error}</p>}
    {status&&<>
      <SavedTotals saved={status.saved}/>
      {status.moves&&<section className="import-section" aria-label="Project moves">
        <h3>Project moves</h3>
        {status.moves.groups.map((group,i)=><div className="transfer-project" key={i}>
          <div><strong>{group.from} → {group.to}</strong>
            <MoveStep label="Delivery" step={group.delivery}/>
            <MoveStep label="Old copy removal" step={group.removal}/>
            {!group.delivery.total&&<p>No eligible destination was connected for these records.</p>}
            {group.issue&&<small>{issues[group.issue]}</small>}
          </div>
          {group.retry&&<button disabled={busy} onClick={()=>void perform(async()=>{
            unwrap(await window.chatlas.memoryAdmin({op:'retry',id:group.retry!}))
          })}>Retry record</button>}
        </div>)}
        {status.moves.removal.total>status.moves.removal.complete&&<p>
          Chatlas hides old copies immediately. Other apps may still see them until the old server confirms removal.
        </p>}
      </section>}
      {status.repair&&<section className="import-section"><h3>Earlier project moves</h3>
        <p>{status.repair.done?'Check complete':'Checking saved evidence'} · {number(status.repair.restored)} restored · {number(status.repair.skipped)} left inactive</p>
      </section>}
      {status.headline&&multiple&&<section className="import-section">
        <h3>All ongoing transfers ({number(active.length)})</h3><TransferTotals progress={status.headline}/></section>}
      {!status.moves&&!status.headline&&<p>No history transfers yet. Automatic capture saves eligible new messages separately.</p>}
      {!multiple&&batches[0]&&<BatchDetails key={batches[0].id} batch={batches[0]} change={change} busy={busy} configure={configure}/>}
      {missing}
      {status.reviews.filter(r=>r.errors>0).map(r=><div key={r.operation} className="import-next">
        <div><strong>{r.errors} {r.errors===1?'source needs':'sources need'} attention</strong>
          <small>Ready projects can continue. Repair access, then check for missing messages.</small>
          <details><summary>Show affected projects</summary>
            {r.attention.map((p,i)=><p key={i}>{p.name} · {issues[p.issue]}</p>)}</details></div>
        <button disabled={busy} onClick={()=>review(r.operation)}>Review source setup</button>
      </div>)}
      {multiple&&<section aria-label="Ongoing transfers">{active.map(row)}</section>}
      {status.reviews.some(r=>!r.errors)&&<details className="import-details" open={!batches.length}>
        <summary>Open import reviews</summary>
        {status.reviews.filter(r=>!r.errors).map(r=><button key={r.operation} disabled={busy} onClick={()=>review(r.operation)}>
          Review {r.catchUp?'missing messages':'import'} · {new Date(r.updatedAt).toLocaleString()}</button>)}
      </details>}
      {!!earlier.length&&<details className="import-details"><summary>Earlier transfers ({earlier.length}){problems>0?' · '+problems+' need attention':''}</summary>
        {earlier.map(row)}</details>}
      <p>Accepted includes saved, embedded and indexed records. Each counts once. You can close this window while Chatlas works.</p>
    </>}
  </div><footer className="import-footer"><button className="primary" onClick={l.close}>Done</button></footer></>
}
