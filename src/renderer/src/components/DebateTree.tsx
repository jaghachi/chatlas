import { useState } from 'react'
import { ArrowLeft,ArrowRight } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { roundTitles,type Contribution,type Debate,type ExtractDebate,type Member,type RunControl } from '../../../core/debate'
import { cite } from '../../../core/library'
import { privateInput } from '../../../core/rounds'
import type { Organization } from '../organization'
import { unwrap } from '../workspace'
import { ContinueDebate,type ContinueDraft } from './ContinueDebate'
import { DebateResults } from './DebateResults'
import { Seat } from './DebateSetup'
import type { Discussion } from './Discussion'
import type { LibraryPanel } from './useLibrary'

const tabs=['Rounds','Participant','Outcome','Sources'] as const
interface Props {
  run:Debate;actions:Discussion;org:Organization;library:LibraryPanel;busy:boolean;lock:(v:boolean)=>void;refresh:()=>Promise<void>
}
export function DebateTree({ run,actions,org,library:l,busy,lock,refresh }:Props) {
  const { workspace:w,canvas:c }=l
  const ref={ conversationId:run.conversationId,id:run.id }
  const { members }=run.setup
  const [tab,pick]=useState<typeof tabs[number]>(run.state==='sealed'?'Outcome':'Rounds')
  const [selected,select]=useState<number>()
  const [person,focus]=useState(members[0]!.participantId)
  const [order,reorder]=useState(members.map(m=>m.participantId))
  const columns=order.map(key=>members.find(m=>m.participantId===key)!)
  const [detail,inspect]=useState<string>()
  const [next,prepare]=useState<ContinueDraft>()
  const [confirm,arm]=useState<RunControl>()
  const locked=['sealed','revoked','cancelled'].includes(run.state)
  const n=selected ?? run.round
  const failures=run.attempts.filter(at=>at.round===run.round && !at.accepted && at.status!=='streaming'
    && !run.attempts.some(v=>v.round===at.round && v.participantId===at.participantId && v.attempt>at.attempt))
  const live=run.attempts.some(a=>a.status==='streaming')
  const current=run.attempts.find(v=>v.id===detail)
  const completed=run.attempts.filter(a=>a.accepted).length
  const member=(id:string)=>members.find(m=>m.participantId===id)!
  function swap(idx:number,step:number) {
    const updated=[...order]
    const value=updated.splice(idx,1)[0]!
    updated.splice(idx+step,0,value)
    reorder(updated)
  }
  async function control(command:RunControl) {
    lock(true)
    w.setIssue(null)
    try { unwrap(await window.chatlas.controlDebate(command));arm(undefined);await refresh() }
    catch (e) { w.report(e) } finally { lock(false) }
  }
  async function proceed(selection:ExtractDebate['selection']) {
    const input={ ...ref,selection }
    lock(true)
    try { prepare({ input,excerpt:unwrap(await window.chatlas.debateExcerpt(input)) }) }
    catch (e) { w.report(e) } finally { lock(false) }
  }
  async function remember(item:string) {
    if (busy) return
    lock(true)
    try {
      const graph=unwrap(await window.chatlas.saveDebateExcerpt({ ...ref,selection:{ kind:'item',item },
        expected:c.graph?.revision ?? 0,confirmed:true,box:c.box() }))
      const card=graph.materials.find(m=>m.id===graph.activity[0]?.affected[0])!
      w.applyGraph(c.chat,graph)
      actions.close()
      l.open('Memory',cite(c.chat,card.id,'material',card.body,card.revision))
    } catch (e) { w.report(e) } finally { lock(false) }
  }
  function attempt(a:Contribution) {
    const m=member(a.participantId)
    const closed=run.rounds[a.round-1]!.closed
    return <article key={a.id} className="peer-answer">
      <div className="time-buttons">
        <strong>{m.letter} · {m.alias}</strong><span>Attempt {a.attempt} · {a.queued?'Queued':a.accepted?closed?'Accepted':'Validated · waiting for peers':a.status}</span>
      </div>
      {a.failure && <span>{issues[a.failure]}</span>}
      {a.validation && <p>{a.validation}</p>}
      <pre tabIndex={0}>{a.text || 'Waiting for visible text…'}</pre>
      {a.parsed && !('proposal' in a.parsed) && <details><summary>Validated fields</summary><pre>{JSON.stringify(a.parsed,null,2)}</pre></details>}
      <details><summary>Inspect private input · {a.estimate.toLocaleString()} tokens</summary>
        <span>{m.model} · {a.reportedModel ?? 'No model ID returned'} · {new Date(a.started).toLocaleString()}</span>
        {privateInput(run,m,a.round).map((msg,i)=><section key={i}><strong>{msg.role}</strong><pre>{msg.content}</pre></section>)}
      </details>
      {a.accepted && closed && <button onClick={()=>void proceed({ kind:'contribution',attemptId:a.id })}>Continue from this contribution</button>}
    </article>
  }
  function cell(m:Member,index:number,round:number) {
    const list=run.attempts.filter(a=>a.round===round && a.participantId===m.participantId)
    return <section className="peer-column" key={round+'-'+m.participantId}>
      {tab==='Rounds'?<div className="time-buttons"><strong>{m.letter} · {m.alias}</strong>
        <button disabled={!index} onClick={()=>swap(index,-1)} aria-label={'Move '+m.letter+' left'}><ArrowLeft/></button>
        <button disabled={index===order.length-1} onClick={()=>swap(index,1)} aria-label={'Move '+m.letter+' right'}><ArrowRight/></button></div>:
        <strong>{round} · {roundTitles[round-1]}</strong>}
      <span>{m.model} · {m.route.profile.label}</span>
      {!list.length && <p>Waiting</p>}
      {list.map(a=><details key={a.id} open={a===list.at(-1)}><summary>Attempt {a.attempt} · {a.queued?'Queued':a.status}</summary>{attempt(a)}</details>)}
    </section>
  }
  if (next) return <ContinueDebate draft={next} library={l} org={org} actions={actions} back={()=>prepare(undefined)} busy={busy} lock={lock}/>
  return <>
    <div className="work-bar">
      <strong>{run.group} · v{run.setup.input.ref.revision}</strong>
      <span role="status">Round {run.round} · {run.state} · {completed}/{members.length*5} accepted · {run.deliveries.length} deliveries</span>
      {!locked && !run.saving && (run.state==='running' ? <button disabled={busy} onClick={()=>void control({ ...ref,op:'pause' })}>Pause</button> :
        !failures.length && <button disabled={busy || live} onClick={()=>void control({ ...ref,op:'resume' })}>Resume</button>)}
      {run.saving && <button disabled={busy} onClick={()=>void control({ ...ref,op:'save' })}>Retry save</button>}
      {!locked && <button disabled={busy} onClick={()=>arm({ ...ref,op:'cancel' })}>Cancel run</button>}
      <button disabled={busy} onClick={()=>actions.start({ previous:run })}>Fork</button>
      <button onClick={actions.close}>Collapse</button>
    </div>
    {run.problem && <div role="alert">
      {run.problem.participantId && member(run.problem.participantId).alias+' · '}{issues[run.problem.issue]}
      {run.problem.limit && ' · '+run.problem.limit.required+' required, '+run.problem.limit.available+' available'}
    </div>}
    {!locked && !run.saving && failures.map(a=><div className="work-bar" key={a.id}>
      <span>{member(a.participantId).letter} · {a.status} · {a.validation || (a.failure && issues[a.failure])}</span>
      <button disabled={busy || live} onClick={()=>arm({ ...ref,op:'retry',attemptId:a.id,confirmed:true })}>Retry failed</button>
      {a.correction && <details><summary>Review parsing correction</summary>
        <pre>{a.text}</pre><pre>{JSON.stringify(a.correction,null,2)}</pre>
        <button disabled={busy || live} onClick={()=>void control({ ...ref,op:'correct',attemptId:a.id,confirmed:true })}>
          Accept removal of code fence</button></details>}
    </div>)}
    {confirm && <div className="work-bar">
      <span>{confirm.op==='cancel'?'Stop all further calls. An accepted remote request may still be billed.':
        'A prior request may have reached the provider. Start one fresh attempt with the same approved input?'}</span>
      <button disabled={busy} onClick={()=>arm(undefined)}>Go back</button>
      <button className="primary" disabled={busy} onClick={()=>void control(confirm)}>{confirm.op==='cancel'?'Confirm cancellation':'Authorize fresh attempt'}</button>
    </div>}
    <div className="work-bar">{tabs.map(t=><button key={t} aria-pressed={tab===t && !current} onClick={()=>{ inspect(undefined);pick(t) }}>{t}</button>)}
      {current?<button onClick={()=>inspect(undefined)}>Back to {tab.toLowerCase()}</button>:
        tab==='Rounds'?<select aria-label="Round" value={selected ?? ''} onChange={e=>select(Number(e.target.value)||undefined)}>
          <option value="">Follow current round</option>
          {run.rounds.map(r=><option key={r.number} value={r.number}>{r.number} · {roundTitles[r.number-1]} {r.closed?'· Closed':''}</option>)}</select>:
        tab==='Participant'?<select aria-label="Participant history" value={person} onChange={e=>focus(e.target.value)}>
          {members.map(m=><option key={m.participantId} value={m.participantId}>{m.letter} · {m.alias}</option>)}</select>:null}
    </div>
    <div className="work-body" key={detail ?? tab}>
      {current?<><strong>Source · round {current.round} · {roundTitles[current.round-1]}</strong>{attempt(current)}</>:
        tab==='Rounds'?<>
          <strong>Round {n} · {roundTitles[n-1]} · {run.rounds[n-1]?.closed?'Closed':'Provisional until everyone completes'}</strong>
          <section className="round-columns" tabIndex={0}>{columns.map((m,i)=>cell(m,i,n))}</section>
        </>:tab==='Participant'?run.rounds.map(r=>cell(member(person),0,r.number)):
        tab==='Outcome'?<DebateResults run={run} w={w} remember={remember} inspect={inspect} use={proceed}/>:<>
          <strong>{run.setup.originLabel} · {run.setup.group} · template {run.setup.template}</strong>
          <pre>{run.setup.input.question}</pre>
          <div className="time-buttons">
            {run.origin && <button onClick={()=>{ actions.close();c.locate(run.origin!) }}>Return to origin</button>}
            {run.predecessor && <button onClick={()=>actions.show(run.predecessor!)}>Open prior run</button>}
          </div>
          {run.setup.input.intervention && <span>Fork · {run.setup.input.intervention}</span>}
          {run.setup.context.map(s=><details key={s.source.id}><summary>{s.label}</summary><pre>{s.text}</pre>
            {'revision' in s.source?<button onClick={()=>{ actions.close();if (s.memory) l.locate(s.memory);else c.locate(s.source.id) }}>Locate source</button>:
              <span>Approved prompt snapshot</span>}
          </details>)}
          {members.map(m=><Seat key={m.participantId} member={m}/>)}
          <details><summary>Delivery ledger · {run.deliveries.length}</summary>
            {run.deliveries.map(d=><p key={d.id}>Round {d.round} · {member(run.attempts.find(a=>a.id===d.source)!.participantId).letter}
              {' → '}{member(d.recipient).letter}<button onClick={()=>inspect(d.source)}>Open delivered answer</button></p>)}</details>
          <details><summary>Run history</summary>{run.audit.map((e,i)=><p key={i}>{new Date(e.at).toLocaleString()} · {e.action}</p>)}</details>
        </>}
    </div>
  </>
}
