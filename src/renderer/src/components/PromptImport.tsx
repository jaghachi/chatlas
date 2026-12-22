import { useMemo,useState } from 'react'
import type { PromptStage } from '../../../core/prompts'
import { unwrap,type Workspace } from '../workspace'

export function PromptImport({ w,stage,done }: { w:Workspace;stage:PromptStage;done:(notice?:string)=>void }) {
  const [query,filter]=useState('')
  const [offset,page]=useState(0)
  const [chosen,select]=useState(new Map<number,boolean>())
  const [busy,wait]=useState(false)
  const rows=useMemo(()=>{
    const words=query.trim().toLocaleLowerCase()
    return words ? stage.rows.filter(({ data })=>[data.name,data.body,data.author,data.origin,data.language,...data.tags]
      .some(s=>s.toLocaleLowerCase().includes(words))) : stage.rows
  },[stage,query])
  async function apply() {
    wait(true)
    try {
      const rows=stage.rows.filter(r=>chosen.has(r.row)).map(r=>({ row:r.row,...(chosen.get(r.row) && { revise:r.changed }) }))
      const result=unwrap(await window.chatlas.importStyles({ id:stage.id,confirmed:true,rows }))
      done(result.imported+' reviewed · '+result.duplicates+' already imported')
    } catch (e) { w.report(e) } finally { wait(false) }
  }
  return <>
    <div className="work-bar">
      <button disabled={busy} onClick={()=>done()}>Back to personalities</button>
      <input type="search" aria-label="Search file" placeholder="Search file" maxLength={256} value={query}
        onChange={e=>{ filter(e.target.value);page(0) }}/>
      <button disabled={!offset} onClick={()=>page(offset-50)}>Previous</button>
      <span>{Math.min(offset+1,rows.length)}–{Math.min(offset+50,rows.length)} of {rows.length}</span>
      <button disabled={offset+50>=rows.length} onClick={()=>page(offset+50)}>Next</button>
      <button className="primary" disabled={!chosen.size || busy} onClick={()=>void apply()}>Import {chosen.size} reviewed</button>
    </div>
    <div className="work-body" key={offset}>
      <strong>{stage.rows.length} valid · {stage.rows.filter(r=>r.duplicate).length} already imported · {stage.invalid} invalid · {stage.unsupported} unsupported</strong>
      <details><summary>{stage.reference?'Verified prompts.chat revision · CC0-1.0':'Local file · unverified rights'} · File details</summary>
        {stage.reference && <p>prompts.chat · {stage.reference}</p>}
        <pre>SHA-256 · {stage.hash}</pre>
      </details>
      {!!stage.invalid && <details><summary>Row errors · first {stage.errors.length}</summary>
        {stage.errors.map(e=><p key={e.row}>Row {e.row} · {e.reason}</p>)}</details>}
      <span>Select only text you have reviewed. Each selection becomes a usable personality. Imported prompts cannot set permissions.
        Templates with unknown rights are excluded from exports.</span>
      {rows.slice(offset,offset+50).map(({ data:d,row,hash,duplicate,changed })=><section className="match" key={row}>
        <strong>{row} · {d.name}</strong>
        <p>{d.author || 'Unknown author'} · {d.origin} · {d.license} · {d.language}{d.forDevs?' · For developers':''}</p>
        <pre>{d.body}</pre>
        <details><summary>Content hash</summary><pre>{hash}</pre></details>
        {duplicate ? <span>Already imported · v{duplicate.revision}</span> :
          <div className="time-buttons"><label><input type="checkbox" checked={chosen.has(row)} onChange={e=>{
            const next=new Map(chosen)
            if (e.target.checked) next.set(row,false)
            else next.delete(row)
            select(next)
          }}/>Reviewed · include row {row}</label>
          {changed && <select aria-label={'Changed row '+row} disabled={!chosen.has(row)} value={chosen.get(row)?'revise':'copy'}
            onChange={e=>select(new Map(chosen).set(row,e.target.value==='revise'))}>
            <option value="copy">Keep as a separate copy</option><option value="revise">New revision after v{changed.revision}</option></select>}
          </div>}
      </section>)}
    </div>
  </>
}
