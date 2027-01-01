import { useEffect,useLayoutEffect,useRef,useState } from 'react'
import { ArrowLeft,X } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import type { AnalysisAnswer,AnalysisPick,AnalysisReview,MapAgent,Passage } from '../../../core/memoryAnalysis'
import { unwrap } from '../workspace'
import type { LibraryPanel } from './useLibrary'
import type { ViewScope } from './useMemoryCollection'

export interface Insight {result:AnalysisAnswer;passages:Passage[];agent:string}
interface Props {
  library:LibraryPanel;view:ViewScope;picks:AnalysisPick[];close:()=>void;finish:(insight:Insight)=>void
}
function cancel(review:string){void window.chatlas.memoryAnalysis({op:'cancel',review})}
export function MapAnalysisPanel({library,view,picks,close,finish}:Props){
  const [agents,loaded]=useState<MapAgent[]>()
  const [index,choose]=useState(0)
  const [question,ask]=useState('How are these passages connected? Explain the evidence and suggest any useful connections.')
  const [review,set]=useState<AnalysisReview>()
  const [error,fail]=useState('')
  const [busy,work]=useState(false)
  const alive=useRef(true),receipt=useRef<string|undefined>(undefined)
  const panel=useRef<HTMLElement>(null)
  useLayoutEffect(()=>{
    const region=panel.current?.parentElement
    if(region)region.scrollTop=0
  },[review,error])
  const model=library.model||undefined,profileId=library.workspace.profileId||undefined
  useEffect(()=>{
    alive.current=true
    let live=true
    if(picks.length>512){fail('Select up to 512 items. Narrow this topic or pick individual conversations.');return}
    void window.chatlas.memoryAnalysis({...view,op:'agents',picks,model,profileId}).then(unwrap).then(r=>{
      if(live&&r.op==='agents')loaded(r.agents)
    }).catch(e=>{if(live)fail(issues[publicIssue(e)])})
    return ()=>{
      live=false;alive.current=false
      if(receipt.current)cancel(receipt.current)
    }
  },[view,picks,profileId,model])
  const agent=agents?.[index]
  function reset(){
    if(receipt.current)cancel(receipt.current)
    receipt.current=undefined;set(undefined);fail('')
  }
  async function preview(){
    if(!agent||!question.trim()||busy)return
    work(true);fail('')
    try{
      const res=unwrap(await window.chatlas.memoryAnalysis({...view,op:'preview',agent:agent.ref,picks,question,profileId,model}))
      if(res.op==='preview'){
        if(!alive.current){cancel(res.review.id);return}
        receipt.current=res.review.id
        set(res.review)
      }
    }catch(e){if(alive.current)fail(issues[publicIssue(e)])}
    finally{if(alive.current)work(false)}
  }
  async function run(){
    if(!review||busy)return
    work(true);fail('')
    try{
      const res=unwrap(await window.chatlas.memoryAnalysis({op:'run',confirmed:true,review:review.id}))
      receipt.current=undefined
      if(alive.current&&res.op==='run')finish({result:res.result,passages:review.passages,agent:review.agent.name})
    }catch(e){if(alive.current){reset();fail(issues[publicIssue(e)])}}
    finally{if(alive.current)work(false)}
  }
  return <section ref={panel} className="sky-analysis" aria-label="Analyze selection">
    <div className="mem-actions">
      <strong>{review?'Review before sending':'Analyze selection'}</strong>
      <button aria-label="Cancel analysis" onClick={close}><X size={15}/></button>
    </div>
    {error&&<p role="alert">{error}</p>}
    {!review?<>
      {!agents&&!error&&<p>Checking saved agents…</p>}
      {agents&&!agents.length&&<p>No eligible saved agent. Choose a saved agent with a configured model and permission for these messages.
        Unassigned requires Personal memory access.</p>}
      {agent&&<>
        <label>Saved agent
          <select value={index} onChange={e=>choose(Number(e.target.value))} disabled={busy}>
            {agents!.map((a,i)=><option key={a.ref.id} value={i}>{a.name} · {a.model}</option>)}
          </select>
        </label>
        <p>{agent.provider} · {agent.destination}</p>
        <label>Question
          <textarea rows={4} maxLength={2000} value={question} onChange={e=>ask(e.target.value)} disabled={busy}/>
        </label>
        <p>Preview checks access and revisions with GBrain. The first selected project sets the permission boundary in All my projects.</p>
        <button className="primary" disabled={!question.trim()||busy} onClick={preview}>{busy?'Checking passages…':'Preview request'}</button>
      </>}
    </>:<>
      <strong>{review.agent.name} · {review.agent.model}</strong>
      <p>{review.agent.provider} · {review.agent.destination}</p>
      <p>{review.project} permissions · {review.passages.length} passages</p>
      {review.omissions.map(text=><p key={text} className="mem-warning">{text}</p>)}
      <details><summary>System instructions</summary><pre>{review.instructions}</pre></details>
      <strong>Exact question and excerpts</strong>
      <pre>{review.body}</pre>
      <p>No tools, extra history, automatic recall or memory capture. Only the reviewed text goes to the model.</p>
      <button className="primary" disabled={busy} onClick={run}>{busy?'Analyzing…':'Send reviewed request'}</button>
      <button disabled={busy} onClick={reset}><ArrowLeft size={14}/>Edit request</button>
    </>}
    <button onClick={close}>{busy?'Cancel':'Close'}</button>
  </section>
}
export function AnalysisResult({insight,open,clear}:{insight:Insight;open:(p:Passage)=>void;clear:()=>void}){
  const {result,passages}=insight
  return <section className="sky-analysis" aria-label="Agent suggestions">
    <div className="mem-actions"><strong>{insight.agent} · Suggestions</strong>
      <button aria-label="Discard analysis" onClick={clear}><X size={16}/></button>
    </div>
    <p>Agent interpretation · Verify the passages. No GBrain records changed.</p>
    <pre>{result.answer}</pre>
    {result.links.map(link=><article key={link.from+'/'+link.to}>
      <strong>{link.explanation}</strong>
      <button onClick={()=>open(passages[link.from-1]!)}>[{link.from}] “{link.fromQuote}”</button>
      <button onClick={()=>open(passages[link.to-1]!)}>[{link.to}] “{link.toQuote}”</button>
    </article>)}
    {!result.links.length&&<small>No suggested links with two matching quotes.</small>}
    <details>
      <summary>Reviewed passages</summary>
      {passages.map(p=><button key={p.message} onClick={()=>open(p)}>[{p.number}] {p.text.slice(0,120)}</button>)}
    </details>
  </section>
}
