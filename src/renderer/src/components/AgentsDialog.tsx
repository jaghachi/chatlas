import { useEffect,useState } from 'react'
import { Plus,X } from 'lucide-react'
import { definition,refKey,versionOf,type Definition,type DefinitionChange,type GroupReview,type SlotSettings,type Version,type VersionRef } from '../../../core/agents'
import { issues } from '../../../core/contracts'
import type { PromptStage } from '../../../core/prompts'
import { unwrap } from '../workspace'
import { AgentFields,GroupFields,PersonalityFields,Routes } from './AgentFields'
import { Revisions,ReviewSlots } from './AgentRevision'
import type { AgentPicker } from './AgentUse'
import { ComparePanel } from './ComparePanel'
import { Discuss } from './Discussion'
import { Modal } from './Controls'
import { PromptImport } from './PromptImport'
import type { LibraryPanel } from './useLibrary'
import './Agents.css'

type Kind=Definition['kind']
const kinds:Kind[]=['agent','personality','group']
const titles={ agent:'Agents',personality:'Personalities',group:'Groups' }
function initial(kind:Kind):Definition {
  switch (kind) {
    case 'agent': return { kind,name:'',tools:[],memory:'off',expertise:'' }
    case 'personality': return { kind,name:'',body:'',author:'',license:'original',language:'English',origin:'Local',reviewed:true,tags:[] }
    case 'group': return { kind,name:'',slots:[] }
  }
}
interface Props { agents:AgentPicker;library:LibraryPanel;used:(answerId:string)=>void }
export function AgentsDialog({ agents:a,library:l,used }:Props) {
  const { workspace:w,canvas:c }=l
  const [kind,tab]=useState<Kind>(a.kind)
  const [query,type]=useState('')
  const [archived,archive]=useState(false)
  const [reviewed,filter]=useState('')
  const [offset,page]=useState(0)
  const [refresh,load]=useState(0)
  const [rows,list]=useState<Version[]>([])
  const [options,choices]=useState<Version[]>([])
  const [record,select]=useState<Version>()
  const [data,edit]=useState<Definition>()
  const [override,once]=useState<SlotSettings>({})
  const [busy,wait]=useState(false)
  const [stage,show]=useState<PromptStage>()
  const [notice,say]=useState('')
  const [review,resolve]=useState<GroupReview>()
  const [compare,pair]=useState(false)
  const [bundle,include]=useState<VersionRef[]>([])
  const dirty=!!data && (!record || JSON.stringify(record.data)!==JSON.stringify(data))
  const valid=data && definition.safeParse(data).success
  function pick(row?:Version,create=false) {
    select(row)
    edit(row?.data ?? (create ? initial(kind):undefined))
    once(a.active && row && refKey(a.active.use.ref)===refKey(row) ? a.active.use.override ?? {} : {})
    say('')
    w.setIssue(null)
    resolve(undefined)
    pair(false)
  }
  function switchTab(next:Kind) {
    tab(next)
    pick()
    type('')
    filter('')
    archive(false)
    page(0)
    list([])
  }
  useEffect(()=>{
    let live=true
    const ref=a.initial
    if (ref) void window.chatlas.definition(ref).then(unwrap).then(row=>{ if (live) { tab(row.data.kind);pick(row) } }).catch(w.report)
    return ()=>{ live=false }
  },[a.initial])
  useEffect(()=>{
    let live=true
    const timer=setTimeout(()=>{
      void window.chatlas.definitions({ kind,query,archived,offset,...(reviewed && { reviewed:reviewed==='yes' }) })
        .then(unwrap).then(items=>{ if (live) list(items) }).catch(w.report)
    },query?130:0)
    return ()=>{ live=false;clearTimeout(timer) }
  },[kind,query,archived,reviewed,offset,refresh])
  useEffect(()=>{
    let live=true
    const target=kind==='agent' && !compare ? 'personality':'agent'
    void window.chatlas.definitions({ kind:target,archived:false,...(target==='personality' && { reviewed:true }) })
      .then(unwrap).then(items=>{ if (live) choices(items) }).catch(w.report)
    return ()=>{ live=false }
  },[kind,refresh,compare])
  async function task(action:()=>Promise<void>) {
    wait(true)
    say('')
    w.setIssue(null)
    try { await action() } catch (e) { w.report(e) } finally { wait(false) }
  }
  function save(change:DefinitionChange) {
    void task(async()=>{
      const row=unwrap(await window.chatlas.revise(change))
      pick(row)
      type('')
      filter('')
      archive(row.archived)
      page(0)
      load(n=>n+1)
      say(row.archived?'Archived':row.data.name+' · saved v'+row.revision)
    })
  }
  function choose(role:'answer'|'review') {
    if (record) void a.choose({ role,ref:versionOf(record),override })
  }
  function doneImport(message?:string) {
    show(undefined)
    if (!message) return
    switchTab('personality')
    say(message)
    load(n=>n+1)
  }
  const prior=record && versionOf(record)
  const locked=busy || record?.archived
  const close=()=>{ if (!busy) a.close() }
  return <Modal className="work-dialog materials data-dialog agents-dialog" label="Agents and personalities" close={close}>
    <header><h2>Agents</h2>
      {!stage && !compare && kinds.map(k=><button key={k} disabled={busy} aria-pressed={kind===k} onClick={()=>switchTab(k)}>{titles[k]}</button>)}
      <button className="icon" disabled={busy} aria-label="Close agents" onClick={close}><X/></button></header>
    {w.issue && <button role="alert" onClick={()=>w.setIssue(null)}>{issues[w.issue]}<X/></button>}
    {stage ? <PromptImport w={w} stage={stage} done={doneImport}/> :
      compare && record ? <ComparePanel w={w} selection={record} options={options.filter(r=>r.data.kind==='agent')}
        used={used} lock={wait} settingsFor={a.settingsFor} request={a.base} back={()=>pair(false)}/> :
      <div className="agent-split">
        <section className="work-body agent-list">
          <button className="primary" disabled={busy} onClick={()=>pick(undefined,true)}><Plus/> New {kind}</button>
          {kind==='agent' && <button disabled={busy} onClick={()=>{ a.clear();a.close() }}>Model default</button>}
          {kind==='personality' && <>
            <button disabled={busy} onClick={()=>void task(async()=>show(unwrap(await window.chatlas.promptFile(undefined)) ?? undefined))}>Import CSV or JSON</button>
            <button disabled={busy || !bundle.length} onClick={()=>void task(async()=>{
              if (unwrap(await window.chatlas.exportStyles(bundle))) { say('Exported '+bundle.length+' personalities');include([]) }
            })}>Export selected · {bundle.length}</button>
          </>}
          <input type="search" maxLength={256} aria-label={'Search '+titles[kind]} placeholder={kind==='personality'?'Prompt, tags, language, source…':'Search '+titles[kind]}
            value={query} onChange={e=>{ type(e.target.value);page(0) }}/>
          {kind==='personality' && <select aria-label="Review state" value={reviewed} onChange={e=>{ filter(e.target.value);page(0) }}>
            <option value="">Any review state</option><option value="yes">Reviewed</option><option value="no">Needs review</option></select>}
          <label><input type="checkbox" checked={archived} onChange={e=>{ archive(e.target.checked);page(0);pick() }}/>Archived only</label>
          {!rows.length && <span>No {titles[kind].toLowerCase()} in this view.</span>}
          {rows.map(r=><div className="agent-entry" key={r.id}>
            {r.data.kind==='personality' && <input type="checkbox" aria-label={'Export '+r.data.name}
              disabled={r.archived || r.data.license==='unknown' || !r.data.reviewed}
              checked={bundle.some(b=>refKey(b)===refKey(r))} onChange={e=>include(e.target.checked ?
                [...bundle,versionOf(r)]:bundle.filter(b=>refKey(b)!==refKey(r)))}/>}
            <button disabled={busy} aria-pressed={record?.id===r.id} onClick={()=>pick(r)}>
              {r.data.name} · v{r.revision}
            </button>
          </div>)}
          {(offset>0 || rows.length===100) && <div className="time-buttons">
            <button disabled={!offset} onClick={()=>page(offset-100)}>Previous</button>
            <button disabled={rows.length<100} onClick={()=>page(offset+100)}>Next</button></div>}
        </section>
        <section className="work-body agent-editor" key={record?refKey(record):kind+!!data}>
          {notice && <span role="status">{notice}</span>}
          {!data ? <>
            <strong>{titles[kind]}</strong>
            <p>{kind==='agent'?'Choose a saved agent or use Model default for an ordinary answer. Each agent can pin a personality and request a smaller set of permissions.':
              kind==='group'?'Save an ordered set of participants. Each slot has its own history, even when several slots use the same agent.':
                'Preview or edit a prompt offline. Saving a revision leaves existing agents on their pinned versions.'}</p>
          </> : <>
            {record && prior && <>
              <div className="time-buttons"><strong>{record.data.name} · v{record.revision}</strong>
                <button disabled={busy} onClick={()=>save({ op:'duplicate',source:prior,name:record.data.name.slice(0,150)+' copy' })}>Duplicate</button>
                <button disabled={busy} onClick={()=>save({ op:'archive',source:prior,archived:!record.archived })}>{record.archived?'Restore':'Archive'}</button>
              </div>
              <Revisions w={w} row={record} busy={busy} save={save}/>
              {data.kind==='agent' && !record.archived && <>
                <div className="time-buttons">
                  <button className="primary" disabled={busy || dirty} onClick={()=>choose('answer')}>Use for this draft</button>
                  <button disabled={busy || dirty} onClick={()=>choose('review')}>Use as reviewer</button>
                  <button disabled={busy || dirty} onClick={()=>void task(async()=>{
                    const graph=unwrap(await window.chatlas.agentCard({ conversationId:c.chat,ref:prior,expected:c.graph?.revision ?? 0,box:c.box() }))
                    a.close()
                    c.created(graph)
                  })}>Add agent card</button>
                  <button disabled={busy || dirty} onClick={()=>pair(true)}>Compare answers</button>
                </div>
                <details><summary>One-turn override</summary>
                  <Routes w={w} label="One-turn" settings={override} defaultId={data.profileId} change={once}/>
                  <label className="check-agent"><input type="checkbox" checked={override.memory==='off'}
                    onChange={e=>once({ ...override,memory:e.target.checked?'off':undefined })}/>Disable memory</label>
                  <label className="check-agent"><input type="checkbox" checked={!!override.tools}
                    onChange={e=>once({ ...override,tools:e.target.checked?[]:undefined })}/>Disable tools</label>
                </details>
              </>}
              {data.kind==='group' && !record.archived && <>
                <button disabled={busy || dirty} onClick={()=>void task(async()=>{
                  resolve(unwrap(await window.chatlas.groupReview(await a.group(prior))))
                })}>Review participants</button>
                <Discuss group={prior} disabled={busy || dirty} close={a.close}/>
                {!dirty && review && <ReviewSlots review={review}/>}
              </>}
            </>}
            {data.kind!=='personality' && <span>One-turn settings take priority, followed by the slot, agent and conversation defaults.
              Tool and memory choices can only narrow current access.</span>}
            <fieldset disabled={locked}>
              <label>Name<input aria-label={titles[data.kind]+' name'} maxLength={160} value={data.name}
                onChange={e=>edit({ ...data,name:e.target.value })}/></label>
              {data.kind==='agent'?<AgentFields w={w} data={data} change={edit} styles={options.filter(r=>r.data.kind==='personality')}/> :
                data.kind==='personality'?<PersonalityFields data={data} change={edit}/> :
                  <GroupFields w={w} data={data} change={edit} agents={options.filter(r=>r.data.kind==='agent')}/>}
            </fieldset>
            {!record?.archived && <div className="time-buttons">
              <button className="primary" disabled={busy || !dirty || !valid} onClick={()=>save({ op:'save',data,prior })}>
                {prior?'Save as new revision':'Save '+kind}</button>
              {dirty && <span>{valid?'Unsaved changes':'Complete the required fields'}</span>}
            </div>}
          </>}
        </section>
      </div>}
  </Modal>
}
