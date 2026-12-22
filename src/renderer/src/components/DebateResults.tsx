import { useContext,useState } from 'react'
import type { Debate,ExtractDebate,ProposedAction } from '../../../core/debate'
import { rollup } from '../../../core/rounds'
import { unwrap,type Workspace } from '../workspace'
import { ActivityContext } from './ToolActivity'

export interface ResultsProps {
  run:Debate;w:Workspace;remember:(item:string)=>void;inspect:(attemptId:string)=>void;use:(s:ExtractDebate['selection'])=>void
}
export function DebateResults({ run,w,remember,inspect,use }:ResultsProps) {
  const members=run.setup.members
  const tools=useContext(ActivityContext)
  const [notes,report]=useState<Record<string,string>>({})
  async function propose(a:ProposedAction) {
    report(v=>({ ...v,[a.operation]:'Waiting for approval' }))
    try {
      tools?.open({ tab:'Activity' })
      const value=unwrap(await window.chatlas.proposeDebateAction({ conversationId:run.conversationId,id:run.id,operation:a.operation }))
      report(v=>({ ...v,[a.operation]:value.status }))
    } catch (e) {
      tools?.open(undefined)
      report(v=>({ ...v,[a.operation]:'Check grants in Tools' }))
      w.report(e)
    }
  }
  const questions=rollup(run)
  return <>
    {run.state==='sealed' && <div className="time-buttons">
      <button className="primary" onClick={()=>use({ kind:'outcome' })}>Continue with the outcome</button>
      <span>{run.items.length} recommendations · {run.positions.length} explicit assessments</span>
    </div>}
    {!questions.length && <p>Individual recommendations appear when round 4 closes. Positions appear after all participants complete round 5.</p>}
    {questions.length>0 && <section className="vote-table" tabIndex={0}><table>
      <thead><tr><th>Item</th>{members.map(m=><th key={m.participantId}>{m.letter} · {m.alias}</th>)}<th>Result</th></tr></thead>
      <tbody>{questions.map(q=><tr key={q.label}>
        <th><button onClick={()=>inspect(q.attemptId)}>{q.label} · {q.recommendation}</button></th>
        {members.map(m=>{
          const opinion=q.opinions.find(p=>p.participantId===m.participantId)
          return <td key={m.participantId} data-vote={opinion?.position}>
            {opinion?<button title={opinion.reason} aria-label={q.label+' · '+m.letter+' · '+opinion.position}
              onClick={()=>inspect(opinion.attemptId)}>{opinion.position}</button>:'Pending'}
          </td>
        })}
        <td>{q.status}</td>
      </tr>)}</tbody></table></section>}
    {questions.map(q=><details className="match" key={q.label}>
      <summary>{q.label} · {q.recommendation} · {q.status}</summary>
      <p>{q.rationale}</p><p>Risks · {q.risks}</p><p>Tests · {q.tests}</p>
      <div className="time-buttons"><button onClick={()=>inspect(q.attemptId)}>Read original plan</button>
        {run.state==='sealed' && <button onClick={()=>remember(q.label)}>Save excerpt and review for memory</button>}</div>
      {members.map(m=>{
        const p=q.opinions.find(o=>o.participantId===m.participantId)
        if (!p) return null
        return <article key={m.participantId} className="discussion-position">
          <strong>{m.letter} · {m.alias} · {p.position}</strong><p>{p.reason}</p>
          <div className="time-buttons"><button onClick={()=>inspect(p.attemptId)}>Read assessment</button>
            {p.position!=='agree' && <button onClick={()=>use({ kind:'dissent',item:q.label,participantId:m.participantId })}>Continue with dissent</button>}
          </div>
        </article>
      })}
    </details>)}
    {run.actions.length>0 && <section className="match">
      <strong>Proposed actions · no automatic changes</strong>
      {run.actions.map(a=><article key={a.operation}>
        <p>{a.name} · {a.authors.length} participants · {members.filter(m=>a.authors.includes(m.participantId)).map(m=>m.letter).join(', ')}</p>
        <pre>{JSON.stringify(a.args,null,2)}</pre>
        <div className="time-buttons"><button disabled={notes[a.operation]==='Waiting for approval'} onClick={()=>void propose(a)}>Review proposed action</button>
          <span role="status">{notes[a.operation] ?? 'Separate tool grant and approval required'}</span></div>
      </article>)}
    </section>}
  </>
}
