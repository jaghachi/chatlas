import { useEffect,useMemo,useState } from 'react'
import { refKey,versionOf,type Version } from '../../../core/agents'
import { ancestry } from '../../../core/conversations'
import type { DebateInput,DebatePreview,Member } from '../../../core/debate'
import type { KnowledgeItem } from '../../../core/memory'
import { refOf } from '../../../core/graph'
import { instructions } from '../../../core/rounds'
import { connectionName } from '../preferences'
import { unwrap } from '../workspace'
import type { AgentPicker } from './AgentUse'
import type { Discussion,SetupDraft } from './Discussion'
import { nameOf,usable } from './useCanvas'
import type { LibraryPanel } from './useLibrary'

export function Seat({ member:m }: { member:Member }) {
  return <details className="match">
    <summary>{m.letter} · {m.alias} · {connectionName(m.route.profile)} · {m.model} · {m.route.profile.usage}</summary>
    <p>{m.route.profile.destination} · {m.route.profile.account || m.route.profile.label} · {m.route.context.toLocaleString()} tokens · reserve {m.route.reserve.toLocaleString()}</p>
    <p>{m.agent?'Agent v'+m.agent.revision:'Model default'} · {m.style?m.style+' v'+m.personality?.revision:'No personality'}
      {' · '}Memory limit {m.memory} · live tools off</p>
    {m.route.tuning && <pre>{JSON.stringify(m.route.tuning,null,2)}</pre>}
    <pre>{instructions(m)}</pre>
  </details>
}
interface Props {
  draft:SetupDraft;library:LibraryPanel;agents:AgentPicker;actions:Discussion;busy:boolean;lock:(b:boolean)=>void
}
export function DebateSetup({ draft,library:l,agents:a,actions,busy,lock }:Props) {
  const { workspace:w,canvas:c }=l
  const { previous }=draft
  const last=previous?.setup.input
  const messages=w.snapshot?.messages ?? []
  const eligible=messages.filter(m=>usable(m))
  const materials=useMemo(()=>[...c.items.values()].filter(usable),[c.items])
  const prior=last?.ref ?? draft.group
  const [group,choose]=useState(prior?refKey(prior):'')
  const [groups,show]=useState<Version[]>([])
  const [search,filter]=useState('')
  const [ids,pick]=useState<string[]>(last?.sources.map(s=>s.id) ?? draft.ids ?? [])
  const quoted=useMemo(()=>new Map(last?.sources.flatMap(s=>'text' in s?[[s.id,s.text] as const]:[])),[last])
  const promptText=(id:string)=>quoted.get(id) ?? c.drafts.prompt(id)?.text
  const hasPrompts=ids.some(id=>promptText(id)!==undefined)
  const [memory,include]=useState<string[]>(last?.memory.map(s=>s.id) ?? [])
  const [external,pin]=useState<string[]>([])
  const [records,list]=useState<KnowledgeItem[]>()
  const [term,searchFacts]=useState('')
  const brain=l.info?.activeMemory?.provider==='gbrain'
  const anchor=draft.origin ?? last?.origin ?? (ids.length?eligible.find(m=>ids.includes(m.id))?.id:undefined)
    ?? eligible.find(m=>m.id===w.snapshot?.conversation.selectedId)?.id ?? eligible.at(-1)?.id ?? null
  const [origin,select]=useState(anchor)
  const prompt=messages.find(m=>m.id===anchor)
  const [question,edit]=useState(last?.question ?? (prompt?.role==='user' && (!draft.ids || draft.ids.includes(prompt.id))?prompt.text:''))
  const [branch,path]=useState(last?.branch ?? (!draft.ids && !!anchor))
  const [query,type]=useState('')
  const [change,note]=useState('')
  const [plan,review]=useState<DebatePreview>()
  const selected=groups.find(row=>refKey(row)===group)
  const memories=brain||l.info?.activeMemory?.provider==='disabled'?[]:l.info?.memories.filter(m=>m.status==='accepted' &&
    (m.projectId===l.active || m.scope==='personal' && l.info?.activeMemory?.personal)) ?? []
  const threads=useMemo(()=>ancestry(new Map(messages.map(m=>[m.id,m])),origin),[messages,origin])
  const candidates=materials.filter(m=>!ids.includes(m.id) && (!branch || !threads.some(x=>x.id===m.id)) &&
    (!query || nameOf(m).toLocaleLowerCase().includes(query.toLocaleLowerCase())))
  useEffect(()=>{
    let live=true
    const timer=setTimeout(async()=>{
      try {
        const rows=unwrap(await window.chatlas.definitions({ kind:'group',archived:false,query:search }))
        if (prior && !rows.some(g=>refKey(g)===refKey(prior))) rows.unshift(unwrap(await window.chatlas.definition(prior)))
        if (live) show(rows)
      } catch (e) { if (live) w.report(e) }
    },100)
    return ()=>{ live=false;clearTimeout(timer) }
  },[search])
  useEffect(()=>()=>{ if (plan) void window.chatlas.declineDebate(plan.stamp) },[plan])
  useEffect(()=>{ void l.refresh() },[])
  function toggle(id:string,values:string[]) { return values.includes(id)?values.filter(v=>v!==id):[...values,id] }
  async function browse(personal=false){
    lock(true);w.setIssue(null)
    try{
      const {items}=unwrap(await window.chatlas.memoryBrowse({op:'list',conversationId:c.chat,query:term.trim()||undefined,personal}))
      list(items);pin([])
    }catch(e){w.report(e)}finally{lock(false)}
  }
  async function prepare() {
    if (!selected) return
    lock(true)
    w.setIssue(null)
    try {
      const base=await a.group(versionOf(selected),threads.map(m=>m.id))
      const input:DebateInput={ ...base,origin,question,branch,sources:ids.map(key=>{
        const text=promptText(key)
        return text!==undefined?{id:key,text}:refOf(c.items.get(key)!)
      }),
        ...(brain && {external:records?.filter(i=>external.includes(i.source.id)).map(({source:{id,revision}})=>({id,revision}))}),
        memory:(brain?[]:memory).map(id=>{
          const m=memories.find(m=>m.id===id)!
          return { conversationId:m.conversationId,id,revision:m.revision,kind:'memory',start:0,end:m.text.length }
        }),...(previous && { predecessor:previous.id,intervention:change }) }
      review(unwrap(await window.chatlas.reviewDebate(input)))
    } catch (e) { w.report(e) } finally { lock(false) }
  }
  async function launch() {
    if (!plan) return
    lock(true)
    w.setIssue(null)
    try {
      const { id,graph }=unwrap(await window.chatlas.launchDebate({ stamp:plan.stamp,confirmed:true,expected:c.graph?.revision ?? 0,box:c.box() }))
      w.applyGraph(c.chat,graph)
      actions.show(id)
    } catch (e) { w.report(e);review(undefined) } finally { lock(false) }
  }
  if (plan) return <>
    <div className="work-body" key="preview">
      <strong>{plan.group} · v{plan.input.ref.revision} · {plan.members.length} participants · {plan.members.length*5} scheduled contributions</strong>
      <p>All participants receive this question and the same approved material. In rounds 2–5, each visible answer from
        the previous round goes to every other listed destination. Personal instructions stay with their recipient.</p>
      <p>There are no automatic retries or live model tools. A retry requires separate approval and can incur another charge.</p>
      {plan.context.some(x=>x.external) && <p>Chatlas rechecks these exact records with GBrain before each contribution. The approved evidence is saved with this debate.</p>}
      <strong>{plan.originLabel} · {plan.input.branch?'Branch to origin':'Only selected evidence'}</strong>
      <pre>{plan.input.question}</pre>
      {hasPrompts && <p>Authorizing the debate saves the listed prompt quotes with this run and shares them with each participant.</p>}
      {plan.context.map(s=><details key={s.source.id}><summary>{s.label}</summary><pre>{s.text}</pre></details>)}
      {plan.excluded.map(r=><span key={r} role="alert">{r}</span>)}
      <strong>Recipients and private instructions</strong>
      {plan.members.map((m,i)=>{
        const limit=plan.limits[i]!
        return <section key={m.participantId}>
          <Seat member={m}/>
          <span role={limit.required>limit.available?'alert':undefined}>First round · {limit.required.toLocaleString()} required of {limit.available.toLocaleString()} available</span>
        </section>
      })}
    </div>
    <footer><button disabled={busy} onClick={()=>review(undefined)}>Change setup</button>
      <button className="primary" disabled={busy || plan.limits.some(v=>v.required>v.available)} onClick={()=>void launch()}>
        Authorize {plan.members.length*5} contributions and peer sharing</button></footer>
  </>
  return <>
    <div className="work-body debate-setup">
      <strong>{previous?'Fork from round 1 with fresh histories':'Start a five-round debate'}</strong>
      <div className="time-buttons">
        <select aria-label="Origin message" value={origin ?? ''} onChange={e=>{
          const next=eligible.find(m=>m.id===e.target.value)
          select(next?.id ?? null)
          if (!next) path(false)
          if (branch) edit(next?.role==='user'?next.text:'')
        }}>
          {!eligible.length && <option value="">New discussion root</option>}
          {eligible.map(m=><option key={m.id} value={m.id}>{nameOf(m)}</option>)}
        </select>
        <label><input type="checkbox" disabled={!origin} checked={branch} onChange={e=>path(e.target.checked)}/>Include branch through origin</label>
      </div>
      <label>Question<textarea rows={3} maxLength={60000} value={question} onChange={e=>edit(e.target.value)} aria-label="Debate question"/></label>
      {branch && <span>{threads.map(m=>'#'+m.ordinal).join(' → ')} · The question replaces a final user prompt. An assistant answer stays quoted evidence.</span>}
      <div className="time-buttons">
        <input type="search" aria-label="Find debate group" placeholder="Find group" value={search} maxLength={256} onChange={e=>filter(e.target.value)}/>
        <select aria-label="Debate group" value={group} onChange={e=>choose(e.target.value)}>
          <option value="">Select a saved group</option>
          {groups.map(r=><option disabled={r.archived} key={refKey(r)} value={refKey(r)}>{r.data.name} · v{r.revision}</option>)}
        </select>
        <button onClick={()=>{ actions.close();a.launch(undefined,'group') }}>Manage groups</button>
      </div>
      {previous && <label>Change from the prior run<input aria-label="Reason for fork" maxLength={2000} value={change} onChange={e=>note(e.target.value)}/></label>}
      <details open={ids.length>0}><summary>Selected evidence · {ids.length}</summary>
        {hasPrompts && <p>Prompt text is quoted as evidence. It will be saved with the debate only if you authorize it.</p>}
        {ids.map((id,i)=><div className="time-buttons" key={id}><button onClick={()=>pick(toggle(id,ids))}>Remove</button>
          {promptText(id)!==undefined?<details><summary>Unsent prompt {i+1}</summary><pre>{promptText(id)}</pre></details>:nameOf(c.items.get(id))}</div>)}
        <input type="search" aria-label="Find debate evidence" value={query} onChange={e=>type(e.target.value)} placeholder="Find a card or message"/>
        {candidates.slice(0,40).map(m=><div key={m.id}><button onClick={()=>pick([...ids,m.id])}>Add · {nameOf(m)}</button></div>)}
      </details>
      <details><summary>Approved memory · {brain?external.length:memory.length}</summary>
        {brain && w.host?.mode!=='hub' && <>
          <p>Only selected facts permitted for every participant are shared. Checking a selection sends its reference and excerpt to GBrain.</p>
          <div className="time-buttons">
            <input type="search" aria-label="Filter GBrain evidence" value={term} maxLength={1600} placeholder="Optional text filter" onChange={e=>searchFacts(e.target.value)}/>
            <button disabled={busy} onClick={()=>void browse()}>Load project facts</button>
            {l.info?.activeMemory?.personal && <button disabled={busy} onClick={()=>void browse(true)}>Load personal facts</button>}
          </div>
          {records?.map(i=><label key={i.source.id}><input type="checkbox" checked={external.includes(i.source.id)}
            disabled={!external.includes(i.source.id)&&external.length>=16} onChange={()=>pin(toggle(i.source.id,external))}/>{i.label} · {i.text}</label>)}
        </>}
        {(!brain&&!memories.length||records?.length===0) && <p>No approved memories here.</p>}
        {memories.map(m=><label key={m.id}><input type="checkbox" checked={memory.includes(m.id)}
          onChange={()=>include(toggle(m.id,memory))}/>{m.kind} · {m.scope} · {m.text}</label>)}
      </details>
      <details><summary>Refresh missing models</summary>
        {w.profiles.map(p=><button key={p.id} disabled={w.refreshingIds.has(p.id)} onClick={()=>void w.fetchModels(p.id)}>Refresh {connectionName(p)}</button>)}</details>
    </div>
    <footer><span>Review every destination before launch.</span>
      <button className="primary" disabled={busy || !selected || !question.trim() || !!previous && !change.trim() ||
        !origin && !ids.length || ids.some(id=>!c.items.has(id) && !promptText(id)?.trim())} onClick={()=>void prepare()}>Review debate</button></footer>
  </>
}
