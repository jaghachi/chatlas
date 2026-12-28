import {useEffect,useState} from 'react'
import {issues} from '../../../core/contracts'
import {publicIssue} from '../../../core/errors'
import {accepted,type SamplePage} from '../../../core/transfers'
import {unwrap} from '../workspace'
import {SemanticFields} from './GBrainConnections'

type Target={id:string;name:string;counts:Record<string,number>;messages:number;hasAcceptedMessage?:boolean}
export function TransferSearch({runs}:{runs:Target[]}){
  const eligible=runs.filter(r=>r.hasAcceptedMessage??(r.messages&&accepted(r.counts)>0))
  const [run,choose]=useState('')
  if(!eligible.length)return null
  const selected=eligible.find(r=>r.id===run)
  if(!selected)return <div className="settings-actions">
    <button onClick={()=>choose(eligible[0]!.id)}>Test search</button>
    <small>Optional · Check one accepted message.</small>
  </div>
  return <section className="memory-form transfer-search" aria-label="Test search">
    <div className="import-heading"><h3>Test search</h3><button onClick={()=>choose('')}>Close test</button></div>
    <label>Destination<select value={run} onChange={e=>choose(e.target.value)}>
      {eligible.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
    <Sample key={run} run={run}/>
  </section>
}

function Sample({run}:{run:string}){
  const [page,set]=useState<SamplePage>(),[offset,move]=useState(0)
  const [job,select]=useState(''),[question,ask]=useState('')
  const [busy,wait]=useState(false),[message,tell]=useState(''),[error,fail]=useState('')
  useEffect(()=>{
    let live=true
    set(undefined);fail('');tell('');ask('');select('')
    void window.chatlas.transferSearch({op:'samples',run,offset}).then(unwrap).then(result=>{
      if(live&&'messages' in result){set(result);select(result.messages[0]?.job??'')}
    }).catch(e=>{if(live)fail(issues[publicIssue(e)])})
    return ()=>{live=false}
  },[run,offset])
  async function check(){
    wait(true);fail('');tell('')
    try{
      const result=unwrap(await window.chatlas.transferSearch({op:'check',run,job,question:question.trim(),confirmed:true}))
      tell('verified' in result&&result.verified?'Semantic search found this sample first. This verifies only the selected message.':
        'Inconclusive. Try a different paraphrase or check again after indexing.')
    }catch(e){fail(issues[publicIssue(e)])}
    finally{wait(false)}
  }
  return <>
    {page&&<>
      <p>Only this source receives the question · {page.source} · {page.endpoint}</p>
      {page.messages.length?<><label>Accepted message<select value={job} disabled={busy}
        onChange={e=>{select(e.target.value);tell('');ask('');fail('')}}>
        {page.messages.map(m=><option value={m.job} key={m.job}>{m.title} · {m.role} · {m.excerpt.slice(0,65)}</option>)}</select></label>
        <blockquote>{page.messages.find(m=>m.job===job)?.excerpt}</blockquote>
        <SemanticFields fixed slug={job} question={question} ask={value=>{ask(value);tell('');fail('')}}
          busy={busy} run={()=>void check()}/>
      </>:<p>No visible accepted messages on this page. Check access or choose another destination.</p>}
      {(page.more||offset>0)&&<div className="settings-actions">
        <button disabled={busy||!offset} onClick={()=>move(offset-10)}>Previous messages</button>
        <button disabled={busy||!page.more} onClick={()=>move(offset+10)}>More messages</button>
      </div>}
    </>}
    {busy&&<p role="status">Checking the selected source…</p>}
    {message&&<p role="status">{message} Transfer counts are unchanged.</p>}
    {error&&<p role="alert">{error}</p>}
  </>
}
