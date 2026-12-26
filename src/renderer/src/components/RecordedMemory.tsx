import { useEffect, useState } from 'react'
import { issues } from '../../../core/contracts'
import type { SentInput } from '../../../core/graph'
import { publicIssue } from '../../../core/errors'
import { unwrap } from '../workspace'

export function useRecorded(chat:string,answer?:string){
  const key=chat+'/'+answer
  const [record,set]=useState<{key:string;data:SentInput|null}>()
  const sent=record?.key===key?record.data:undefined
  const [approved,check]=useState<string>(),[error,fail]=useState('')
  const verify=approved===key
  useEffect(()=>{check(undefined);fail('')},[key])
  useEffect(()=>{
    if(!answer)return
    let active=true
    void window.chatlas.sent({conversationId:chat,answerId:answer,...(verify&&{verifyMemory:true as const})})
      .then(unwrap).then(data=>{if(active)set({key,data})},e=>{
        if(!active)return
        if(!verify)set({key,data:null})
        else{check(undefined);fail(issues[publicIssue(e)])}
      })
    return ()=>{active=false}
  },[chat,answer,verify,key])
  const reveal=!!sent?.hiddenMemory && <div className="evidence-review">
    <span>{sent.hiddenMemory} memory {sent.hiddenMemory===1?'record':'records'} hidden. {sent.canVerifyMemory?'Checking may send source IDs or excerpts to GBrain.':'These records are outside current permissions or have changed.'}</span>
    {sent.canVerifyMemory&&!verify&&<button onClick={()=>{fail('');check(key)}}>Verify and show memory</button>}
    {error && <p role="alert">{error}</p>}
  </div>
  return {sent,reveal}
}
