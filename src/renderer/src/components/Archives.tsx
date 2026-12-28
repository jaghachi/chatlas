import { useEffect, useRef, useState } from 'react'
import { CheckCircle2,ChevronRight,FileArchive,FolderOpen,ShieldCheck } from 'lucide-react'
import { contentTypes, type ExportPreview,type ImportActivity,type ImportOptions,type ImportPreview,type ImportProgress } from '../../../core/archives'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unwrap, type Workspace } from '../workspace'
import type { LibraryPanel } from './useLibrary'
import { bytes,ContentPicker,count,ImportCounts,MappingEditor,number,ProjectPicker,TemplateExamples } from './ImportChoices'
import './Imports.css'
import {ImportProposal,ImportMemoryReview,ContinueImport} from './ImportReview'
import type {ImportMemoryOptions,ProvisionApproval} from '../../../core/archives'
import {MissingMessages} from './MissingMessages'
import {ImportMemoryChoices} from './ImportMemoryOptions'
import {MemorySettings,type MemoryTarget} from './MemorySettings'

type Step='source'|'reader'|'map'|'choose'|'review'|'done'
function PreviewDetails({plan}:{plan:ImportPreview}) {
  const creating=plan.destinations.filter(d=>d.create)
  const folders=creating.filter(d=>d.create==='folder').length
  const existing=plan.skippedChats-plan.skippedByGroup-plan.blocked-plan.emptyChats
  return <>
    <div className="import-counts">
      {[[plan.readable,'New readable messages'],[plan.files,'Verified files to copy'],[plan.recovery,'In Recovery'],
        [plan.skippedChats,'Skipped chats']].map(([count,title])=>
          <div key={title}><strong>{number(Number(count))}</strong><span>{title}</span></div>)}
    </div>
    <div className="import-facts">
      <p><strong>{count(plan.newChats,'new chat')} · {count(plan.updatedChats,'chat')} to update</strong>
        {plan.fresh>plan.readable&&' · '+count(plan.fresh-plan.readable,'attachment-only message')}</p>
      {!!creating.length&&<p><strong>{[folders&&count(folders,'new folder'),creating.length>folders&&count(creating.length-folders,'new project')].filter(Boolean).join(' · ')}</strong>.
        {!!folders&&' New folders have no shared instructions or notes.'}</p>}
      <p><strong>{bytes(plan.bytes)} new data</strong> before indexing · {count(plan.duplicate,'existing message')} · {count(plan.enrichments,'update')}</p>
      <p>{count(plan.archivedChats,'chat')} marked archived by the source · {count(plan.internal,'internal record')} ignored · {number(plan.empty)} empty entries · {number(plan.roots)} structural entries</p>
      {!!plan.skippedChats&&<p>Skipped chats · {number(plan.emptyChats)} without selected content · {number(plan.skippedByGroup)} in groups you skipped · {number(existing)} unchanged or unsupported · {number(plan.blocked)} unavailable</p>}
      {!!plan.noTip&&<p>{number(plan.noTip)} chats have no verified visible selection. Choose a message when you open them.</p>}
      {!!plan.stagedBytes&&<p>{bytes(plan.stagedBytes)} of encrypted preview data will be cleared after import.
        {plan.availableBytes!==undefined&&' '+bytes(plan.availableBytes)+' free on the library drive.'}</p>}
      {!!(plan.unavailable+plan.unverified+plan.unlinked+plan.internalFiles)&&
        <p>File references · {number(plan.unavailable)} missing · {number(plan.unverified)} unverified.
          {' '}{number(plan.unlinked)} files have no reliable link and {number(plan.internalFiles)} belong only to internal records.</p>}
      {!!plan.excluded&&<p>{number(plan.excluded)} messages excluded by your content choices.</p>}
      {!!plan.blocked&&<p>{number(plan.blocked)} deleted chats or chats in a different project will stay unchanged.</p>}
      {!!plan.changed&&<p>{number(plan.changed)} changed records will be kept separately for review.</p>}
      {!!plan.legacy&&<p>{number(plan.legacy)} legacy matches. Check the account alias and recovery settings.</p>}
    </div>
    {!!plan.destinations.length&&<details className="import-details" open={plan.destinations.length<=3}>
      <summary>{count(plan.destinations.length,'destination')} with changes</summary>
      {plan.destinations.map(d=><p key={d.folder??d.projectId}>{d.name} · {d.folder?'Folder':'Project'} · {count(d.count,'chat')}</p>)}
    </details>}
    {!!plan.sample.length&&<details className="import-details"><summary>Preview messages and branches</summary>
      {plan.sample.map((sample,i)=><article key={i}><strong>{sample.title}</strong>
        {sample.items.map((item,n)=><p key={n}>{n+1} · {item.role} · {item.reason??(item.parent?'after '+item.parent:'opening')} · {item.text}</p>)}
      </article>)}
    </details>}
    <p>Chatlas Native uses the main path for automatic chat recall. GBrain can recall approved branch evidence when recall is enabled.
      A cancelled import keeps completed batches. Select the same source and alias to resume.</p>
  </>
}

export function ImportArchive({library:l}:{library:LibraryPanel}) {
  const projects=l.info!.projects
  const [options,set]=useState<ImportOptions>({alias:'Local account',projectId:l.active,restore:false,linkLegacy:false,content:contentTypes})
  const [step,move]=useState<Step>(l.review?'done':'source')
  const [preview,show]=useState<ImportPreview>()
  const [approval,authorize]=useState<ProvisionApproval>()
  const [memory,chooseMemory]=useState<ImportMemoryOptions|undefined>(l.review?.options)
  const [settings,configure]=useState<MemoryTarget>()
  const [progress,update]=useState<ImportProgress|undefined>(l.review?.progress)
  const [activity,monitor]=useState<ImportActivity|null>(null)
  const [busy,setBusy]=useState(false)
  const [error,report]=useState('')
  const {folders,chats:filing}=l.workspace.organizer
  const token=useRef(0)
  const body=useRef<HTMLDivElement>(null)
  const api=window.chatlas
  const patch=(v:Partial<ImportOptions>)=>set(prev=>({...prev,...v}))
  const destination=projects.find(p=>p.id===options.projectId)?.name
  const configuring=step==='choose'||step==='map'||step==='reader'
  const done=step==='done'
  const groups=preview?.groups??[]
  const newProjects=preview?.destinations.filter(d=>d.create==='project').length??0
  const newFolders=preview?.destinations.filter(d=>d.create==='folder').length??0
  const needsChoice=!!groups.length&&(!options.organization||options.groups?.some(c=>
    (c.name!==undefined&&!c.name.trim())||(c.action.startsWith('existing')&&!c.target)))
  useEffect(()=>{
    return ()=>{token.current++;void api.discardArchive(undefined)}
  },[])
  useEffect(()=>{body.current?.scrollTo({top:0})},[step,busy])
  useEffect(()=>{
    if(done||(!busy&&!preview))return
    let live=true
    const timer=setInterval(()=>{void api.importActivity(preview?.stamp).then(unwrap).then(s=>{if(live)monitor(s)}).catch(()=>{})},
      busy?350:60000)
    return ()=>{live=false;clearInterval(timer)}
  },[preview?.stamp,busy,done])
  async function refresh() {
    window.dispatchEvent(new Event('chatlas:organizer'))
    return l.reload()
  }
  async function reset() {
    token.current++
    chooseMemory(undefined);authorize(undefined)
    const stopped=busy&&step==='review'
    await api.discardArchive(undefined)
    if(progress||stopped)await refresh()
    setBusy(false);show(undefined);update(undefined);monitor(null);move('source')
    report(stopped?'Import stopped. Completed batches stay in your library. Choose the same source and account to resume.':'')
    patch({resume:undefined,mapping:undefined,reader:undefined,organization:undefined,reviewDefault:undefined,groups:undefined,content:contentTypes,restore:false,linkLegacy:false})
  }
  async function resume(){
    if(!preview?.resume)return
    const resume=preview.resume.id
    authorize(undefined)
    setBusy(true)
    try{
      const next=unwrap(await api.reviseImport({stamp:preview.stamp,options:{...options,resume}}))
      patch({resume})
      show(next)
    }catch(e){await reset();report(issues[publicIssue(e)])}
    finally{setBusy(false)}
  }
  async function run() {
    const generation=++token.current
    let processed=0
    setBusy(true);report('');monitor(null)
    try {
      if(step==='review'&&preview) {
        while(generation===token.current) {
          const result=unwrap(await api.applyImport({stamp:preview.stamp,confirmed:true,memory,provision:approval}))
          if(generation!==token.current)return
          update(result)
          processed=result.processed
          if(result.done){move('done');break}
        }
        await refresh()
        return
      }
      const plan=step==='source'?unwrap(await api.importChats({...options,content:undefined})):
        unwrap(await api.reviseImport({stamp:preview!.stamp,options}))
      if(!plan||generation!==token.current)return
      show(plan)
      if(plan.readerChoice)move('reader')
      else if(plan.mapping&&(!options.mapping||plan.mapping.problems.length)) {
        patch({mapping:plan.mapping.suggested})
        move('map')
      } else if(plan.portable)move('review')
      else if(step==='source'||step==='map'||step==='reader'||!plan.ready)move('choose')
      else move('review')
    } catch(e) {
      if(generation!==token.current)return
      const issue=publicIssue(e)
      if(issue==='staleImport'&&preview&&step==='review'&&!processed){
        try {
          await refresh()
          if(generation!==token.current)return
          const next=unwrap(await api.reviseImport({stamp:preview.stamp,options}))
          if(generation!==token.current)return
          show(next)
          if(next.readerChoice)move('reader')
          else if(next.mapping&&(!options.mapping||next.mapping.problems.length)) {
            patch({mapping:next.mapping.suggested})
            move('map')
          } else move(next.portable?'review':'choose')
          report('The source or destination changed. Check the refreshed preview before applying.')
          return
        } catch {
          if(generation!==token.current)return
          // An expired preview no longer owns the selected files.
        }
      }
      report(issues[issue])
      if(step==='review'||configuring) {
        await api.discardArchive(undefined)
        if(processed)await refresh()
        if(generation!==token.current)return
        show(undefined);update(undefined);move('source')
        patch({resume:undefined,mapping:undefined,reader:undefined,groups:undefined,organization:undefined,reviewDefault:undefined,linkLegacy:false,restore:false})
      }
    } finally {if(generation===token.current)setBusy(false)}
  }
  const status=step==='review'?'Saving conversations':activity?.phase==='files'?'Verifying files':
    activity?.phase==='prepare'?'Checking reply links':'Reading your export'
  const processed=step==='review'?progress?.processed:activity?.processed
  const total=step==='review'?progress?.total:activity?.total
  if(settings)return <><div className="work-body import-settings">
    <div className="time-buttons" aria-label="Settings sections">
      <button aria-pressed={settings.tab==='Connections'} onClick={()=>configure({...settings,tab:'Connections'})}>Connections</button>
      <button aria-pressed={settings.tab==='Preferences'} onClick={()=>configure({...settings,tab:'Preferences'})}>Memory</button>
    </div>
    <MemorySettings library={l} target={settings} manage={settings.tab==='Connections'?settings.project:undefined}
      connections={project=>configure({tab:'Connections',project})}/>
  </div><footer className="import-footer"><button className="primary" onClick={()=>configure(undefined)}>Return to import</button></footer></>
  return <><div ref={body} className="work-body import-wizard">
    {!(done&&memory&&(memory.users||memory.assistants))&&<div className="import-steps" aria-label="Import steps">{(['source','choose','review','done'] as Step[]).map((s,i)=>
      <span key={s} aria-current={s===step||((step==='map'||step==='reader')&&s==='choose')?'step':undefined}>
        {i>0&&<ChevronRight/>}{['Source','Options','Review',memory?'Save chats':'Complete'][i]}</span>)}</div>}
    {busy?<section className="import-status" role="status">
      <h3>{status}</h3>
      <progress max={total||1} value={total?processed:undefined}/>
      <p>{processed!==undefined?number(processed)+(total?' of '+number(total):' conversations scanned'):
        step==='review'?'Saving the first batch…':'Preparing preview…'}
        {activity?.phase==='files'?' · '+bytes(activity.bytes):''}</p>
      {step==='review'&&<p>{number(progress?.added??0)} new chats saved · {number(progress?.updated??0)} updated</p>}
    </section>:step==='source'?<>
      <div><h2>Bring your conversations into Chatlas</h2>
        <p>Preview a ChatGPT export, a Chatlas archive or another JSON history. Large ZIPs don’t need splitting.</p></div>
      {l.transfers.status?.hasImports&&<MissingMessages library={l}/>}
      <ContinueImport open={state=>{update(state.progress);chooseMemory(state.options);move('done')}}/>
      <div className="import-options">
        <button aria-pressed={!options.folder} onClick={()=>patch({folder:false})}><FileArchive/>
          <span><strong>ZIP or JSON files</strong>Choose one archive or all its JSON parts.</span></button>
        <button aria-pressed={!!options.folder} onClick={()=>patch({folder:true})}><FolderOpen/>
          <span><strong>Extracted folder</strong>Include the files and project information inside.</span></button>
      </div>
      <div className="mapping-grid source-settings">
        <label>Local account alias<input value={options.alias} maxLength={100} onChange={e=>patch({alias:e.target.value})}/></label>
        <label>Destination project<select value={options.projectId} onChange={e=>patch({projectId:e.target.value})}>
          {projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      </div>
      <p>Use the same alias when adding files or resuming this import. Give each account its own alias.</p>
      <TemplateExamples/>
      <details className="import-details"><summary>Recovery and legacy account matching</summary>
        <label><input type="checkbox" checked={options.restore} onChange={e=>patch({restore:e.target.checked})}/>
          Allow reimport of previously deleted chats from this source</label>
        <label><input type="checkbox" checked={options.linkLegacy} onChange={e=>patch({linkLegacy:e.target.checked})}/>
          I verified this account owns matching legacy chats</label>
      </details>
      <p className="import-local"><ShieldCheck/> Files stay on this device. Nothing is saved to the library until you apply the import.</p>
    </>:done&&progress?<><section className="import-section">
        {progress.catchUp?<><div className="import-heading"><h2>Transfer missing messages</h2>
          <span>{count(progress.catchUp.imports,'completed import')}</span></div>
          <p>Reviewing {count(progress.total,'chat')} for eligible user messages and quoted replies on all completed branches. No new import or changes to future capture.</p>
          {!!progress.catchUp.unmatched&&<p role="status">{number(progress.catchUp.unmatched)} older messages couldn’t be matched to an import. They stay local.</p>}
        </>:<><div className="import-heading"><h2><CheckCircle2/> {memory?'Local import complete':'Import complete'}</h2><span>Receipt {progress.batch.slice(0,12)}</span></div>
        <p>{count(progress.added,'chat')} added · {number(progress.updated)} updated · {number(progress.skipped)} skipped.</p></>}
        {preview&&<details className="import-details" open={!memory}><summary>Local import details</summary><p>{count(preview.archivedChats,'chat')} marked archived in the source. {count(progress.omitted,'individual message')} in Recovery.</p>
        <p>{count(preview.readable,'new readable message')} · {count(preview.files,'verified file')} · {count(preview.unavailable,'missing reference')} · {number(preview.unverified)} unverified.</p>
        {!!newProjects&&<p>Open {count(newProjects,'new project')} under <strong>Projects</strong> in the sidebar. Each project has its own chat list.</p>}
        {!!newFolders&&<p>Find {count(newFolders,'new folder')} under <strong>Folders</strong> in {destination}.</p>}
        {!!preview.destinations.length&&<details className="import-details" open={!memory||preview.destinations.length<=3}>
        <summary>Open a local destination ({number(preview.destinations.length)})</summary>
        <div className="import-section">
        {preview.destinations.map(d=><button className="import-jump" key={d.folder??d.projectId} onClick={()=>{
          const target=l.workspace.conversations.find(c=>c.id===d.chat&&c.projectId===d.projectId&&(!d.folder||filing[c.id]?.folder===d.folder))
          if(target){l.close();void l.workspace.open(target.id)}
          else void l.switchProject(d.projectId)
        }}>{d.name} · {count(d.count,'chat')}<ChevronRight/></button>)}
        </div></details>}</details>}
      </section>
        {memory&&(memory.users||memory.assistants)&&<ImportMemoryReview operation={progress.operation} configure={configure}
          library={l} finish={()=>{if(progress.catchUp)l.open('Transfers');else chooseMemory(undefined)}}/>}
        {!progress.catchUp&&l.transfers.status?.hasImports&&<MissingMessages library={l}/>}
      </>:preview&&<>
        <div className="import-heading"><h2>{step==='review'?'Review import':preview.provider}</h2>
          <span>{preview.parts} {preview.parts===1?'part':'parts'} · {destination}</span></div>
        {preview.warnings.map(s=><p role="alert" key={s}>{s}</p>)}
        {step==='review'&&preview.resume&&<section className="import-section">
          <h3>{options.resume?'Resuming import':'Matching unfinished import'}</h3>
          <p>{number(preview.resume.processed)} conversations processed earlier. {options.resume?
            'The review below covers remaining local changes. Transfer review will include both parts.':
            'Resume to include earlier saved messages in this review. Applying a fresh import covers only new messages.'}</p>
          {!options.resume&&<button onClick={()=>void resume()}>Resume and review remaining changes</button>}
        </section>}
        {preview.problems?.length?<section className="import-section" role="alert">
          <h3>Check the template before importing</h3>
          <p>Correct these fields and choose the file again. The numbers count from the first item.</p>
          {preview.problems.map((p,i)=><p key={i}>{p}</p>)}
        </section>:step==='reader'?<section className="import-section">
          <h3>Two message structures were found</h3>
          <p>Choose which messages to import. Review their speakers and branches before saving.</p>
          <div className="import-options">
            <button aria-pressed={options.reader==='chatgpt'} onClick={()=>patch({reader:'chatgpt'})}>ChatGPT reply tree</button>
            <button aria-pressed={options.reader==='mapping'} onClick={()=>patch({reader:'mapping'})}>Map JSON fields</button>
          </div>
        </section>:step==='map'&&preview.mapping&&options.mapping?
          <MappingEditor guide={preview.mapping} value={options.mapping} change={mapping=>patch({mapping})}/>:step==='choose'?<>
          <ImportCounts plan={preview}/>
          {preview.mapping&&<button className="import-jump" onClick={()=>move('map')}>Edit saved field choices<ChevronRight/></button>}
          <ProjectPicker stamp={preview.stamp} groups={groups} options={options} projects={projects} folders={folders} patch={patch}/>
          <ContentPicker plan={preview} selected={options.content??[]} choices={options.groups??[]} change={content=>patch({content})}/>
        </>:<PreviewDetails plan={preview}/>}
        {(step==='choose'||step==='review'&&preview.portable)&&<ImportMemoryChoices value={memory}
          change={value=>{authorize(undefined);chooseMemory(value)}} configure={configure} project={options.projectId}/>}
        {step==='review'&&memory&&(memory.users||memory.assistants)&&<ImportProposal key={preview.stamp}
          preview={preview} automatic={memory.provision} approval={approval} authorize={authorize}/>}
    </>}
    {error&&<p role="alert">{error}</p>}
  </div><footer className="import-footer">
    {done?<>{!progress?.catchUp&&<button onClick={()=>void reset()}>Import another</button>}
      {!!progress?.omitted&&<button onClick={()=>l.open('Archive')}>Open Recovery</button>}
      {memory&&<button onClick={()=>l.open('Transfers')}>View transfers</button>}
      <button className={memory?undefined:'primary'} onClick={l.close}>Done</button></>:<>
      {(busy||preview)&&<button onClick={()=>void reset()}>{busy?'Cancel import':'Start over'}</button>}
      {!busy&&step==='review'&&!preview?.portable&&<button onClick={()=>{authorize(undefined);patch({resume:undefined});move('choose')}}>Change choices</button>}
      <button className="primary" disabled={busy||!!preview?.problems?.length||!options.alias.trim()||
        (step==='reader'&&!options.reader)||(step==='map'&&!options.mapping?.provider.trim())||
        (step==='choose'&&(!options.content?.length||!!needsChoice))||(step==='review'&&!preview?.ready)} onClick={()=>void run()}>
        {busy?status+'…':step==='source'?options.folder?'Choose folder and preview':'Choose files and preview':
          step==='reader'?'Use this format':step==='map'?'Check mapping':step==='choose'?'Review import':approval?'Apply import and provision':'Apply import'}</button>
    </>}
  </footer></>
}

export function ExportArchive({ project,workspace:w }: { project:string;workspace:Workspace }) {
  const chats = w.conversations.filter(c => c.projectId===project)
  const [ids,select] = useState<string[]>([w.snapshot!.conversation.id])
  const [materials,include] = useState(true)
  const [memory,remember] = useState(false)
  const [plan,show] = useState<ExportPreview>()
  const [busy,setBusy] = useState(false)
  const [saved,done] = useState(false)
  useEffect(() => () => { void window.chatlas.discardArchive(undefined) },[])
  async function run() {
    setBusy(true); done(false)
    try {
      if (!plan) show(unwrap(await window.chatlas.planExport({ projectId:project,chats:ids,materials,memory })))
      else if (unwrap(await window.chatlas.writeExport({ stamp:plan.stamp,confirmed:true }))) { show(undefined); done(true) }
    } catch (e) { show(undefined); w.report(e) }
    finally { setBusy(false) }
  }
  return <><div className="work-body">
    <strong>Plaintext export · Readable by anyone with the file</strong>
    <p>Review your content for sensitive details. Selected materials can include imported files. Credentials, tool permissions and model settings are excluded.</p>
    {!plan ? <>
      <div className="time-buttons">
        <button onClick={() => select(chats.map(c => c.id))}>Select project</button>
        <label><input type="checkbox" checked={materials} onChange={() => include(!materials)}/>Materials, links and attached files</label>
        <label><input type="checkbox" checked={memory} onChange={() => remember(!memory)}/>Accepted project memory</label>
      </div>
      {chats.map(c => <label key={c.id}><input type="checkbox" checked={ids.includes(c.id)}
        onChange={() => select(ids.includes(c.id) ? ids.filter(id => id!==c.id) : [...ids,c.id])}/>{c.title}</label>)}
    </> : <p>{plan.conversations} conversations · {plan.messages} messages · {plan.materials} material revisions · {plan.memories} memories ·
      {' '}{plan.excluded} excluded · {plan.bytes.toLocaleString()} bytes</p>}
    {saved && <p role="status">Plaintext archive saved.</p>}
  </div><footer>{plan && <button onClick={() => show(undefined)}>Change selection</button>}
    <button disabled={!ids.length || busy} className="primary" onClick={() => void run()}>{plan ? 'Save plaintext archive…' : 'Preview export'}</button>
  </footer></>
}
