import { randomUUID } from 'node:crypto'
import { Fault,check } from '../core/errors'
import { validAnswers,type Ask,type PendingReview,type ReviewAnswer,type ReviewAction } from '../core/reviews'

interface Request {
  view:PendingReview
  signal:AbortSignal
  stop:()=>void
  resolve:(answer:ReviewAnswer)=>void
}

// Short-lived capabilities for the trusted desktop frame. No question,
// submitted form, service credential or answer goes in the workspace.
export class Reviews {
  private pending=new Map<string,Request>()
  constructor(private readonly changed:()=>void,private readonly open:(url:string)=>Promise<void>){}
  ask:Ask=(question,signal)=>{
    signal.throwIfAborted()
    check(this.pending.size<32 && JSON.stringify(question).length<=512_000,'consent')
    const id=randomUUID()
    return new Promise<ReviewAnswer>((resolve,reject)=>{
      const remove=()=>{
        signal.removeEventListener('abort',abort)
        if(this.pending.delete(id))this.changed()
      }
      const abort=()=>{remove();reject(signal.reason)}
      this.pending.set(id,{view:{...question,id},signal,stop:()=>{remove();reject(new Fault('disconnected'))},resolve:value=>{remove();resolve(value)}})
      signal.addEventListener('abort',abort,{once:true})
      this.changed()
    })
  }
  async act(action:ReviewAction){
    const current=this.pending.values().next().value
    if(action.op==='status')return current?.view ?? null
    check(current && current.view.id===action.id && !current.signal.aborted,'changed')
    if(action.op==='stop')current.stop()
    else if(action.op==='open'){
      check(current.view.link,'denied')
      const url=new URL(current.view.link)
      check(url.protocol==='https:' && !url.username && !url.password,'denied')
      await this.open(url.href)
    }else{
      if(action.allow)check(validAnswers(current.view.fields,action.values),'invalid')
      current.resolve({allow:action.allow,...(action.allow && {values:action.values})})
    }
    return this.pending.values().next().value?.view ?? null
  }
  close(){
    for(const request of this.pending.values())request.resolve({allow:false})
  }
}
