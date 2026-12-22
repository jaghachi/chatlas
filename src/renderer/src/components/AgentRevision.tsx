import { useEffect,useState } from 'react'
import { issues } from '../../../core/contracts'
import { versionOf,type Definition,type DefinitionChange,type GroupReview,type Version } from '../../../core/agents'
import { connectionName } from '../preferences'
import { unwrap,type Workspace } from '../workspace'

function body(value:unknown) {
  if (value===undefined) return 'Unset'
  return typeof value==='string' ? value || 'Empty' : JSON.stringify(value,null,2)
}
function Diff({ prev,next }:{ prev:Definition;next:Definition }) {
  const a:Record<string,unknown>=prev,b:Record<string,unknown>=next
  const keys=[...new Set([...Object.keys(a),...Object.keys(b)])].filter(key=>body(a[key])!==body(b[key]))
  return <div>{!keys.length && <span>Identical settings</span>}
    {keys.map(key=><div key={key}><strong>{key}</strong>
      <div className="rev-diff"><pre>{body(a[key])}</pre><pre>{body(b[key])}</pre></div></div>)}
  </div>
}
export function Revisions({ w,row,save,busy }:{ w:Workspace;row:Version;save:(edit:DefinitionChange)=>void;busy:boolean }) {
  const [history,display]=useState<Version[]>([])
  const [offset,page]=useState(0)
  const [head,current]=useState<Version>()
  const [compare,select]=useState<Version>()
  useEffect(()=>{
    let live=true
    void window.chatlas.definitions({ history:row.id,offset }).then(unwrap).then(rows=>{
      if (!live) return
      display(rows)
      if (!offset) current(rows[0])
      select(rows.find(r=>r.revision!==row.revision))
    }).catch(w.report)
    return ()=>{ live=false }
  },[row,offset])
  const previous=head && head.revision!==row.revision ? row:compare
  return <details>
    <summary>Compare versions {row.parent && '· based on v'+row.parent.revision}</summary>
    <div className="time-buttons">
      <button disabled={!offset} onClick={()=>page(offset-100)}>Previous</button>
      <select value={compare?.revision ?? ''} aria-label="Compare with revision" onChange={e=>
        select(history.find(r=>r.revision===Number(e.target.value)))}>
        {!compare && <option value="">No other revisions</option>}
        {history.filter(r=>r.revision!==row.revision).map(r=><option key={r.revision} value={r.revision}>
          v{r.revision} · {new Date(r.at).toLocaleString()}</option>)}
      </select>
      <button disabled={history.length<100} onClick={()=>page(offset+100)}>Next</button>
    </div>
    {compare && <><div className="rev-diff"><span>v{compare.revision}</span><span>Selected · v{row.revision}</span></div>
      <Diff prev={compare.data} next={row.data}/></>}
    {previous && head && !head.archived && <button disabled={busy} onClick={()=>
      save({ op:'restore',head:versionOf(head),source:versionOf(previous) })}>Restore v{previous.revision} as a new revision</button>}
  </details>
}

export function ReviewSlots({ review }:{ review:GroupReview }) {
  const ready=review.slots.length>=2 && review.slots.every(s=>s.resolved && !s.resolved.missing.length)
  return <section className="group-slot">
    <strong>{review.name} · v{review.ref.revision} · {ready?'Ready for review':'Resolve all settings for at least two participants'}</strong>
    {review.slots.map(({ slotId,alias,issue,resolved:p })=><section className="match" key={slotId}>
      <strong>{alias} · {p ? 'Model available':'Unresolved'}</strong>
      {issue && <p>{issues[issue]}</p>}
      {p && <>
        <p>{connectionName(p.route.profile)} · {p.model} · {p.route.profile.usage} · {p.route.profile.destination}</p>
        <p>{p.agent?'Agent v'+p.agent.revision:'Model default'} · {p.style ? p.style+' v'+p.personality?.revision:'No personality'}
          {' · '}Context {p.route.context} · memory {p.memory} · tools {p.authorized.join(', ') || 'off'}</p>
        {p.missing.length>0 && <p role="alert">Missing grant or unsupported tool · {p.missing.join(', ')}</p>}
        {p.instructions && <details><summary>Instructions</summary><pre>{p.instructions}</pre></details>}
      </>}
    </section>)}
  </section>
}
