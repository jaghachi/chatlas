import { useEffect,useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { validAnswers,type PendingReview,type ReviewAction } from '../../../core/reviews'
import { Modal } from './Controls'
import './DecisionDialog.css'

export function DecisionDialog(){
  const [current,show]=useState<PendingReview|null>(null)
  useEffect(()=>{
    let revision=0
    const read=async()=>{
      const key=++revision
      const result=await window.chatlas.review({op:'status'})
      if(key===revision)show(result.ok?result.value:null)
    }
    const off=window.chatlas.subscribeReviews(read)
    void read()
    return ()=>{off();revision++}
  },[])
  return current && <Decision key={current.id} question={current}/>
}

function Decision({question:q}:{question:PendingReview}){
  const [values,set]=useState(()=>q.fields?.map(()=>'') ?? [])
  const [busy,lock]=useState(false)
  const [error,issue]=useState(false)
  async function send(action:ReviewAction){
    if(busy)return
    lock(true)
    try{
      const result=await window.chatlas.review(action)
      issue(!result.ok)
    }catch{issue(true)}finally{lock(false)}
  }
  const reply=(allow:boolean)=>void send({op:'reply',id:q.id,allow,...(allow && {values})})
  return <Modal className="decision" labelledBy="review-title" close={()=>reply(false)}>
    <header><ShieldCheck/><h2 id="review-title">{q.title}</h2></header>
    <div className="decision-body">
      <div className="decision-origin">{q.origin}</div>
      <pre dir="ltr">{q.detail}</pre>
      {q.link && <button className="secondary" disabled={busy} onClick={()=>void send({op:'open',id:q.id})}>
        Open {new URL(q.link).hostname} in your browser</button>}
      {q.fields?.map((f,i)=>{
        const change=(v:string)=>set(prev=>prev.map((x,k)=>i===k?v:x))
        const choices=f.type==='boolean'?['true','false']:f.choices
        return <label key={i}>{f.prompt}{!f.required?' (optional)':''}
          {choices && !f.other?<select value={values[i]} onChange={e=>change(e.target.value)}>
            <option value="">Choose…</option>
            {choices.map((v,j)=><option key={j} value={v}>{v}</option>)}
          </select>:<>
            <input autoComplete="off" spellCheck={false} list={choices?'field-'+i:undefined}
              type={f.type==='password'?'password':f.type==='number'||f.type==='integer'?'number':'text'}
              maxLength={4096} value={values[i]} onChange={e=>change(e.target.value)}/>
            {choices && <datalist id={'field-'+i}>{choices.map((v,j)=><option key={j} value={v}/>)}</datalist>}
          </>}
        </label>
      })}
      {error && <p role="alert">The request is no longer available or the reply was invalid.</p>}
    </div>
    <footer><button className="secondary" disabled={busy} onClick={()=>void send({op:'stop',id:q.id})}>Stop run</button>
      <button className="secondary" autoFocus disabled={busy} onClick={()=>reply(false)}>Deny</button>
      <button className="primary" disabled={busy||!validAnswers(q.fields,values)} onClick={()=>reply(true)}>{q.allow}</button>
    </footer>
  </Modal>
}
