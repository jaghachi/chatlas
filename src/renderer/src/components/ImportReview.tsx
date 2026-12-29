import {accepted,transferProgress} from '../../../core/transfers'
import {TransferSearch} from './TransferSearch'
import {TransferTotals} from './TransferTotals'
import {useEffect,useMemo,useRef,useState} from 'react'
import type {ImportPreview,ProvisionApproval} from '../../../core/archives'
import {issues} from '../../../core/contracts'
import {publicIssue} from '../../../core/errors'
import {checkedSources,importDestinations,importTargets,type ImportDestination,type ImportMemoryAction,type ImportReview} from '../../../core/importMemory'
import type {MemorySettings} from '../../../core/memory'
import {unwrap} from '../workspace'
import type {MemoryTarget} from './MemorySettings'
import {captureLabels} from './MemoryPreferences'

import {number,bytes,count} from './ImportChoices'
import {PathChoice,Records} from './MemoryTransfer'
import type {LibraryPanel} from './useLibrary'
import {ImportVerification} from './ImportVerification'

type Configure=(target:MemoryTarget)=>void

function captureDetails(d:ImportDestination){
  return `${captureLabels[d.capture]} · Reviewed summaries ${d.summaries?'on':'off'}`
}

function capturePlan(projects:ImportDestination[]){
  const modes=[...new Set(projects.map(captureDetails))]
  return modes.length===1?'Future capture · '+modes[0]:'Future capture varies by project. Review individual destinations for details.'
}

function destination(d:ImportDestination,propose=false){
  switch(d.status){
    case 'assigned':return (d.provisioned?'Created':d.global?'Personal':'Assigned')+' · '+d.source!.sourceId+' · '+d.source!.endpoint+' · '+d.source!.state
    case 'missing':return propose?'Create dedicated source if eligible':'Missing dedicated source'
    case 'unassigned':return 'Existing connection needs assignment'
    case 'personal':return 'Set up Personal separately'
    case 'native':return 'Chatlas Native · kept locally'
    case 'disabled':return 'Memory disabled · kept locally'
    case 'blocked':return d.reason??'Check permissions'
  }
}
export function ImportProposal({preview,automatic,approval,authorize}:{
  preview:ImportPreview;automatic:boolean;approval?:ProvisionApproval;authorize:(approval?:ProvisionApproval)=>void
}){
  const [config,set]=useState<MemorySettings|null>()
  useEffect(()=>{
    let live=true
    authorize(undefined)
    void window.chatlas.memoryAdmin({op:'status'}).then(unwrap).then(c=>{if(live)set(c)}).catch(()=>{if(live)set(null)})
    return ()=>{live=false}
  },[preview.stamp,automatic])
  if(!config)return <p>{config===null?'Settings unavailable. Import locally and review destinations later.':'Checking destinations…'}</p>
  const targets=importDestinations(config,importTargets(preview)),p=config.provisioning
  const missing=targets.filter(d=>d.status==='missing')
  const proposed=automatic&&missing.length>0
  const ready=!!(p?.active&&p.unlocked&&proposed)
  return <section className="import-section" aria-label="Proposed GBrain assignments">
    <h3>GBrain destinations</h3>
    <p>Unassigned chats use Personal. Each named project needs its own source. Linking alone sends no messages.</p>
    <details className="import-details" open={targets.length<=3}><summary>{targets.filter(d=>!d.global).length} named projects
      {targets.some(d=>d.global)?' and Personal':''} · Review proposed destinations</summary>
      {targets.map(d=><div className="import-owner" key={d.project}><strong>{d.name}</strong>
        <span>{destination(d,ready)}{d.automatic?' · recall already on':''}
          {(d.status==='missing'||d.status==='unassigned')&&<small>Capture once linked · {captureDetails(d)}</small>}</span></div>)}
    </details>
    {!targets.length&&<p>No new destinations in this preview.</p>}
    {ready&&p?<label className="import-type"><input type="checkbox" checked={!!approval} onChange={e=>
      authorize(e.target.checked?{profile:p.id,stamp:config.stamp,confirmed:true}:undefined)}/>
      <span>Authorize source creation after local import · {count(missing.length,'project')}
        <small>{p.base} · Only listed, eligible projects get a private source.</small></span>
    </label>:proposed&&<p>Provisioning is unavailable. You can set it up after saving locally.</p>}
    {ready&&<p>New projects inherit workspace capture settings. <small>{capturePlan(missing)}</small></p>}
    <p>Imported messages stay local until you review and approve the transfer.</p>
  </section>
}

function transferring(state:ImportReview){
  return state.runs.some(r=>r.state==='running'||r.counts.writing||r.counts.verify)
}

// Only the standalone owner can inspect an import. This reads local status,
// never initiates a preview, contacts a source or grants a retry.
export function usePendingImport(enabled:boolean){
  const [pending,set]=useState<ImportReview|null>(null)
  useEffect(()=>{
    if(!enabled)return
    let live=true
    let timer:ReturnType<typeof setTimeout>
    function refresh(){
      void window.chatlas.importMemory({op:'status'}).then(unwrap).then(s=>{
        if(!live)return
        set(s)
        if(s&&(s.activity||transferring(s)))timer=setTimeout(refresh,4000)
      }).catch(()=>{if(live)set(null)})
    }
    refresh()
    return ()=>{live=false;clearTimeout(timer)}
  },[enabled])
  return pending
}

export function ContinueImport({open}:{open:(state:ImportReview)=>void}){
  const pending=usePendingImport(true)
  return pending?<button className="import-jump" onClick={()=>open(pending)}>
    Continue GBrain review or transfer · {pending.progress.batch.slice(0,12)}</button>:null
}

export function ImportMemoryReview({operation,configure,library,finish}:{
  operation:string;configure:Configure;library:LibraryPanel;finish:()=>void
}){
  const titles=useMemo(()=>new Map(library.workspace.allConversations.map(c=>[c.id,c.title])),[library.workspace.allConversations])
  const title=(id:string)=>titles.get(id)??'Unavailable conversation'
  const [offset,page]=useState(0)
  const [inspecting,inspect]=useState<string>()
  const [state,set]=useState<ImportReview|null>()
  const [busy,wait]=useState(false)
  const [error,report]=useState('')
  const active=!!state?.activity
  const pending=!!state&&transferring(state)
  const reviewRef=useRef<HTMLDivElement>(null)
  const reviewId=!active&&state?.draft?.review
  useEffect(()=>{
    if(reviewId&&!library.review?.project)reviewRef.current?.scrollIntoView({block:'start'})
  },[reviewId,library.review?.project])
  useEffect(()=>{
    if(busy)return
    let live=true
    const refresh=()=>window.chatlas.importMemory({op:'status',operation,offset}).then(unwrap)
      .then(s=>{if(live)set(s)}).catch(e=>{if(live)report(issues[publicIssue(e)])})
    void refresh()
    const timer=active||pending?setInterval(()=>void refresh(),900):undefined
    const expiry=state?.draft&&!state.draft.stale?setTimeout(()=>void refresh(),Math.max(1,state.draft.expires-Date.now()+10)):undefined
    return ()=>{live=false;clearInterval(timer);clearTimeout(expiry)}
  },[operation,active,pending,busy,offset,state?.draft?.expires,state?.draft?.stale])
  async function act(action:ImportMemoryAction){
    if(action.op==='prepare')page(0)
    wait(true);report('')
    try{
      set(unwrap(await window.chatlas.importMemory(action)))
      if(action.op==='finish')finish()
    }
    catch(e){report(issues[publicIssue(e)])}
    finally{wait(false)}
  }
  if(!state)return <p>{error||(state===null?'No new readable messages to transfer.':'Checking committed destinations…')}</p>
  const {profile,stamp,destinations}=state
  const focused=destinations.find(d=>d.project===library.review?.project)
  const others=destinations.filter(d=>d!==focused)
  const otherProjects=others.filter(d=>!d.global).length
  const otherLabel=[otherProjects?count(otherProjects,focused&&!focused.global?'other project':'project'):'',
    others.find(d=>d.global)?.name].filter(Boolean).join(' and ')
  const renderDestination=(d:ImportDestination)=><div key={d.project} className="import-section"><div className="import-owner">
      <div><strong>{d.name}</strong><small>{destination(d)}</small>
        {d===focused&&d.source&&!d.issue&&!state.runs.some(r=>r.project===d.project&&r.state!=='preview')&&
          <small>Source linked. No messages from this import have been sent to this destination.</small>}
        <small>Automatic recall {d.automatic?'on':'off'} · {d.source?'Future capture · '+captureDetails(d):
          d.status==='missing'||d.status==='unassigned'?'Capture once linked · '+captureDetails(d):'Future capture inactive'}</small>
        {d.issue&&<small className="import-error">{issues[d.issue]}</small>}</div>
      <div className="time-buttons">
        {profile&&d.status==='missing'&&<button disabled={busy||active}
          onClick={()=>void act({op:'provision',operation,stamp,profile,project:d.project,confirmed:true})}>
          {d.issue?'Retry source setup':'Set up source'} for {d.name}</button>}
        {d.available.map(c=><button key={c.id} disabled={busy||active||c.state==='locked'}
          onClick={()=>void act({op:'assign',operation,stamp,project:d.project,connection:c.id,confirmed:true})}>
          Verify and assign {c.sourceId} · {c.endpoint}{c.state==='locked'?' (locked)':''}</button>)}
        {d.source&&<button aria-expanded={inspecting===d.project} onClick={()=>inspect(inspecting===d.project?undefined:d.project)}>
          Verify and inspect</button>}
        <button disabled={busy||active} onClick={()=>configure({project:d.project,tab:d.status==='missing'||
          d.source?.state==='locked'||d.available.some(c=>c.state==='locked')?'Connections':'Preferences'})}>
          Configure {d.global?'Personal':d.name}</button>
      </div>
    </div>
      {d.source&&inspecting===d.project&&<ImportVerification key={d.source.id} operation={operation} library={library}
        destination={d} title={title} disabled={busy||active} refresh={()=>void act({op:'status',operation,offset})}/>}
    </div>
  const approved=state.runs.filter(r=>r.state!=='preview')
  const needs=destinations.filter(d=>d.issue||!d.source||['locked','offline','denied'].includes(d.source.state))
  const showSetup=active||!approved.length&&!state.draft
  const linked=destinations.filter(d=>d.source).length
  const reviewable=destinations.some(d=>d.source&&d.source.state!=='locked')
  const stage=state.activity?.phase==='provisioning'?1:state.draft||state.activity?.phase==='preparing'?2:
    approved.length?(pending||approved.some(r=>r.state==='paused')?3:4):1
  const prepare=()=>void act({op:'prepare',operation,stamp})
  return <section className="import-section" aria-label="GBrain transfer">
    {!state.progress.catchUp&&<div className="import-steps transfer-steps" aria-label="GBrain setup steps">
      {['Save chats','Link projects','Review transfer','Transfer','Summary'].map((label,i)=>
        <span key={label} aria-current={i===stage?'step':undefined}>{i+1}. {label}</span>)}
    </div>}
    <div className="import-heading"><h3>GBrain transfer</h3>
      <small>{state.options.mode==='automatic'?'Automatic preparation':'Guided setup'} · {number(linked)} of {number(destinations.length)} linked</small></div>
    <ImportSummary state={state}/>
    {showSetup&&<SourceSetup state={state} busy={busy} act={act}/>}
    {showSetup&&<SourceIssues state={state}/>}
    {state.issue&&<p role="alert" className="import-error">{issues[state.issue]}</p>}
    {error&&<p role="alert">{error}</p>}
    {(!state.draft||state.draft.stale)&&!approved.length&&!!destinations.length&&<div className="import-next">
      <div><strong>{state.draft?'Rebuild your preview':reviewable?'Next · Review messages':'Connect a destination'}</strong>
        <p>{!reviewable?'Set up or unlock a source below. Unassigned chats use Personal.':
          'Check access and preview eligible messages. Approve all ready destinations together. Blocked projects stay local.'}</p></div>
      {reviewable||active?<button className="primary" disabled={busy||active} onClick={prepare}>
        {state.draft?'Rebuild preview':'Prepare transfer preview'}</button>:
        <button disabled={busy} onClick={()=>configure({project:destinations[0]?.project??library.active,
          tab:destinations[0]?.status==='native'||destinations[0]?.status==='disabled'?'Preferences':'Connections'})}>Configure access</button>}
    </div>}
    {state.draft&&!active&&<div ref={reviewRef}>
      <Outgoing key={state.draft.review} state={state} offset={offset} page={page} title={title} busy={busy} act={act}/>
    </div>}
    <TransferProgress state={state} busy={busy} act={act}/>
    {!!approved.length&&!active&&!pending&&!state.draft&&<button disabled={busy} onClick={prepare}>Check this import again</button>}
    {state.draft&&(!state.draft.stale||!!approved.length)&&<button disabled={busy||active} onClick={prepare}>Rebuild preview</button>}
    {!showSetup&&<>
      <SourceSetup state={state} busy={busy} act={act}/>
      <SourceIssues state={state}/>
    </>}
    {!!needs.length&&<p><strong>{number(needs.length)} {needs.length===1?'needs':'need'} attention.</strong> {needs.slice(0,3).map(d=>d.name).join(', ')}{needs.length>3?' and '+(needs.length-3)+' more':''}. Review access below.</p>}
    {focused&&renderDestination(focused)}
    {!!others.length&&<details className="import-details" open={destinations.length<=3}>
      <summary>Review {otherLabel} individually</summary>
      {[...others].sort((a,b)=>+needs.includes(b)-+needs.includes(a)).map(renderDestination)}
    </details>}
    {!pending&&!active&&!state.runs.some(r=>r.state==='paused')&&<details className="import-details">
      <summary>Finish this review</summary>
      <p>Discard any unsent preview and close this reminder. Local chats and synchronized records stay available. You can still use Memory transfer in Settings.</p>
      <button disabled={busy} onClick={()=>void act({op:'finish',operation,confirmed:true})}>Finish review</button>
    </details>}
  </section>
}

type ReviewActions={state:ImportReview;busy:boolean;act:(action:ImportMemoryAction)=>Promise<void>}

function SourceSetup({state,busy,act}:ReviewActions){
  const {activity,setup,destinations,profile,stamp,progress:{operation}}=state
  if(activity){
    const preparing=activity.phase==='preparing'
    const project=destinations.find(d=>d.project===activity.project)?.name
    return <div className="import-next">
      <div role="status"><strong>{preparing?'Preparing preview':'Setting up sources'}{project&&' · '+project}</strong>
        {activity.scanned!==undefined&&<p>{number(activity.scanned)} scanned</p>}
        {setup&&<>
          <progress aria-label="Project setup" value={checkedSources(setup)} max={setup.total}/>
          <p>{number(checkedSources(setup))} of {number(setup.total)} checked · {number(setup.linked)} linked · {number(setup.failed)} failed · {number(setup.skipped)} skipped</p>
        </>}
      </div>
      <button disabled={busy} onClick={()=>void act({op:'stop',operation})}>
        {preparing?'Stop preview':'Stop provisioning'}</button>
    </div>
  }
  const missing=destinations.filter(d=>d.status==='missing')
  const failed=missing.filter(d=>d.issue).length
  const onlySkipped=setup&&setup.skipped===missing.length&&!failed&&checkedSources(setup)===setup.total
  return <>
    {setup&&<div role="status">
      <strong>Last setup · {number(setup.linked)} linked · {number(setup.failed)} failed · {number(setup.skipped)} skipped</strong>
      {checkedSources(setup)<setup.total&&<p>{count(setup.total-checkedSources(setup),'project')} left unchecked.</p>}
      {!!setup.skipped&&<p>{onlySkipped&&missing.length===1
        ?<><strong>{missing[0]!.name}</strong> still needs a source. Chatlas found no eligible messages.</>
        :'Skipped projects had no eligible messages.'} Prepare a transfer preview to check for chats that need a completed reply.</p>}
    </div>}
    {!!missing.length&&!onlySkipped&&(profile?<div className="import-next">
      <div>
        <strong>{missing.length===1?missing[0]!.name+' needs':count(missing.length,'project')+' need'} a source{failed>0&&' · '+number(failed)+' failed'}</strong>
        <p>{failed?'Retry all failed setups and check other missing sources.':'Check all missing sources in this import.'} Eligible projects get a private source. Setup sends no messages.</p>
        <small>{capturePlan(missing)}</small>
      </div>
      <button className="primary" disabled={busy}
        onClick={()=>void act({op:'provision',operation,stamp,profile,confirmed:true})}>
        {failed?'Fix all':missing.length>1?'Set up all':'Set up source'}</button>
    </div>:<p>Provisioning unavailable. Your conversations are saved locally. Configure a service or assign sources individually.</p>)}
    {destinations.some(d=>d.available.length)&&<small>Verify existing connections individually. New assignments are private and follow workspace capture settings unless the project has an override. Recall preferences stay in effect.</small>}
  </>
}

function SourceIssues({state}:{state:ImportReview}){
  const failures=new Map<NonNullable<ImportDestination['issue']>,number>()
  for(const d of state.destinations)if(d.issue)failures.set(d.issue,(failures.get(d.issue)??0)+1)
  if(state.activity?.phase==='provisioning')return null
  return <>{[...failures].map(([issue,n])=><p key={issue} role="alert" className="import-error">
    <strong>{count(n,'destination')} with errors.</strong> {issues[issue]}</p>)}</>
}

function ImportSummary({state}:{state:ImportReview}){
  const {destinations,progress}=state
  const approved=state.runs.filter(r=>r.state!=='preview')
  const jobs=(...keys:string[])=>approved.reduce((sum,r)=>sum+keys.reduce((n,k)=>n+(r.counts[k]??0),0),0)
  const saved=approved.reduce((n,r)=>n+accepted(r.counts),0)
  const unresolved=destinations.filter(d=>d.issue||['missing','personal','blocked','unassigned'].includes(d.status))
    .reduce((sum,d)=>sum+(d.active??0),0)
  const paths=state.draft?.needed??destinations.reduce((n,d)=>{
    const s=approved.find(r=>r.project===d.project)?.summary
    return n+(s?.skipped['Needs a completed path']??0)
  },0)
  const labels:[number,string][]=[
    [progress.catchUp?progress.total:progress.added+progress.updated,progress.catchUp?'Imported chats':'Chats saved locally'],[destinations.filter(d=>!d.global&&d.source).length,'Projects with sources'],
    [saved,'Messages accepted'],[jobs('indexed'),'Confirmed indexed']
  ]
  return <>
    <div className="import-counts">{labels.map(([n,label])=><div key={label}><strong>{number(n)}</strong><small>{label}</small></div>)}</div>
    {!approved.length&&!progress.catchUp&&<p><strong>{destinations.every(d=>d.source)?'Projects linked. No messages sent yet.':'Transfer hasn’t started.'}</strong> Imported messages stay local until you approve a preview.</p>}
    {(unresolved>0||paths>0)&&<p>{count(unresolved,'chat')} awaiting source access{!!paths&&' · '+number(paths)+' needing path review'}</p>}
  </>
}

function TransferProgress({state,busy,act}:ReviewActions){
  const runs=state.runs.filter(r=>r.state!=='preview')
  if(!runs.length)return null
  return <section className="import-section" aria-label="Transfer progress">
    <TransferTotals progress={transferProgress(runs)}/>
    {!transferring(state)&&<TransferSearch runs={runs.map(r=>({id:r.id,counts:r.counts,messages:r.summary.messages,
      name:(state.destinations.find(d=>d.project===r.project)?.name??'Original location')+' · '+r.target}))}/>}
    <p>Follow progress in the sidebar or the GBrain indicator while Chatlas is open.</p>
    <details className="import-details" open={runs.length<=3}><summary>Transfer by destination ({runs.length})</summary>
    {runs.map(run=>{
      const d=state.destinations.find(d=>d.project===run.project)
      const counts=run.counts,n=(key:string)=>counts[key]??0
      const todo=n('pending')+n('writing')+n('verify')
      const failed=n('failed')+n('conflict')
      const label=run.state==='paused'?'Paused':run.state==='cancelled'?'Cancelled':
        run.state==='complete'?failed?'Completed with errors':'Completed':n('writing')?'Uploading':n('verify')?'Checking receipts':'Pending'
      const available=d?.source?.id===run.connection&&d.source.state!=='locked'
      const control=(action:'pause'|'resume'|'cancel'|'retry')=>
        void act({op:'control',operation:state.progress.operation,run:run.id,action,confirmed:true})
      return <article className="memory-form import-run" key={run.id}>
        <div className="import-heading"><strong>{d?.name??'Original location'} → {run.target}</strong><span>{label}</span></div>
        <progress aria-label={'Transfer to '+run.target} max={run.summary.messages} value={accepted(counts)}/>
        <p>{n('pending')} pending · {n('writing')} uploading · {n('verify')} checking receipts · {accepted(counts)} accepted · {n('embedded')} embedded only · {n('indexed')} indexed</p>
        <p>{n('skipped')} skipped · {failed} failed or conflicted · {n('cancelled')} cancelled</p>
        {!!todo&&!available&&<p role="alert">The original source must be active and unlocked. Restore access or cancel remaining work and review a new destination.</p>}
        {run.problems?.map(p=><p key={p.issue}>{p.count} · {issues[p.issue]}</p>)}
        <div className="settings-actions">
          {run.state==='running'&&<button disabled={busy} onClick={()=>control('pause')}>Pause</button>}
          {run.state==='paused'&&<button disabled={busy||!available} onClick={()=>control('resume')}>Resume</button>}
          {['running','paused'].includes(run.state)&&<button disabled={busy} onClick={()=>control('cancel')}>Cancel remaining</button>}
          {!!n('failed')&&['complete','running'].includes(run.state)&&
            <button disabled={busy||!available} onClick={()=>control('retry')}>Retry failed records</button>}
        </div>
      </article>
    })}</details>
  </section>
}

function Outgoing({state,title,busy,act,offset,page}:{
  state:ImportReview;title:(id:string)=>string;busy:boolean;act:(a:ImportMemoryAction)=>Promise<void>
  offset:number;page:(n:number)=>void
}){
  const [approved,approve]=useState(false)
  const [show,inspect]=useState<string>()
  const {review,stale,needed,total,paths,expires}=state.draft!
  const {operation}=state.progress
  const previews=state.runs.filter(r=>r.state==='preview'&&r.summary.review===review)
  const sum=(key:'eligible'|'users'|'assistants'|'bytes'|'unchanged'|'proposed'|'messages')=>
    previews.reduce((n,r)=>n+(r.summary[key]??0),0)
  const messages=sum('messages')
  const ready=previews.filter(r=>r.summary.messages)
  const attention=state.destinations.filter(d=>d.issue||!d.source).length
  const targets=ready.map(r=>{
    const d=state.destinations.find(d=>d.project===r.project)!
    return <p key={r.id}>{d.global?'Personal · Unassigned':d.name} → {d.source?.sourceId} · {d.source?.endpoint} · {count(r.summary.messages,'message')}</p>
  })
  const skipped:Record<string,number>={}
  for(const r of previews)for(const [key,n] of Object.entries(r.summary.skipped))skipped[key]=(skipped[key]??0)+n
  const unresolved=state.destinations.some(d=>d.issue||!d.source)||!!state.progress.catchUp?.unmatched||Object.keys(skipped).length>0
  return <section className="import-section" aria-label="Outgoing messages">
    <div className="import-heading"><h3>Outgoing messages</h3>
      <small>Review expires {new Date(expires).toLocaleTimeString()}</small></div>
    {stale?<p role="alert">This review changed or expired. Rebuild the preview before sending.</p>:<>
      <div className="import-counts">
        {[[number(sum('eligible')),'Eligible chats'],[number(sum('users')),'User messages'],
          [number(sum('assistants')),'Assistant replies'],[bytes(sum('bytes')),'Estimated data']].map(([n,label])=>
            <div key={label}><strong>{n}</strong><small>{label}</small></div>)}
      </div>
      <strong>Review {count(ready.length,'ready destination')} · {count(messages,'message')}
        {attention>0&&' · '+count(attention,'destination')+' kept local'}</strong>
      <p>{number(sum('unchanged'))} already synchronized · {state.options.allBranches?'All eligible completed branches':
        number(sum('proposed'))+' completed single paths proposed'} · {number(state.progress.omitted)} in Recovery</p>
      {Object.entries(skipped).length>0&&<p>Excluded · {Object.entries(skipped).map(([why,n])=>number(n)+' '+why).join(' · ')}</p>}
      {messages?<>{targets.length===1?targets[0]:
        <details className="import-details"><summary>Review destinations ({targets.length})</summary>{targets}</details>}
        <label className="import-type"><input type="checkbox" checked={approved} disabled={busy}
        onChange={e=>approve(e.target.checked)}/><span>I approve sending these {number(messages)} messages to the listed sources
          <small>Assistant responses are quoted, unverified evidence. No facts are extracted. Chatlas Native memories stay local.</small></span></label>
        <button className="primary" disabled={!approved||busy} onClick={()=>void act({op:'start',review,operation,stamp:state.stamp,confirmed:true})}>
          Start transfer</button></>:<p role="status">{state.progress.catchUp&&!unresolved?'No missing messages found.':
            'No eligible new messages for verified destinations. Nothing will be sent.'}
            {unresolved&&' Review the exclusions or source access before considering this complete.'}</p>}
      <details className="import-details" open={previews.length<=3}><summary>Destinations and outgoing records ({previews.length})</summary>
      {previews.map(run=>{
        const d=state.destinations.find(d=>d.project===run.project)
        const s=run.summary
        return <div className="memory-form" key={run.id}>
          <div className="import-owner"><strong>{d?.name} → {d?.source?.sourceId}</strong>
            <span>{number(s.eligible)} of {number(s.selected)} chats · {number(s.messages)} messages</span></div>
          {!!Object.keys(s.skipped).length&&<p>Skipped · {Object.entries(s.skipped).map(([why,n])=>why+' ('+number(n)+')').join(' · ')}</p>}
          {!!s.messages&&<button onClick={()=>inspect(show===run.id?undefined:run.id)}>{show===run.id?'Hide':'Inspect'} outgoing records</button>}
          {show===run.id&&<Records project={{id:run.project}} config={{connections:[{id:run.connection,name:d?.source?.sourceId??''}]}}
            title={title} busy={busy} run={run.id}/>}
        </div>
      })}
      </details>
    </>}
    {!!total&&<>
      <strong>{count(needed,'conversation')} {needed===1?'needs':'need'} a path</strong>
      <p>Choose a completed reply for this transfer only, then rebuild. Unselected branches stay in Chatlas. The permanent main path will stay unchanged.</p>
      {paths.map(({chat,project,chosen})=><PathChoice key={chat} project={project} chat={chat} title={title(chat)}
        chosen={chosen} disabled={busy} pick={tip=>void act({op:'choose',operation,review,chat,tip:tip||null})}/>)}
      {total>10&&<div className="settings-actions">
        <button disabled={!offset||busy} onClick={()=>page(offset-10)}>Previous paths</button>
        <button disabled={offset+10>=total||busy} onClick={()=>page(offset+10)}>Next paths</button>
      </div>}
    </>}
  </section>
}
