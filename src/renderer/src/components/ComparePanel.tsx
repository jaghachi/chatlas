import { useState } from 'react'
import type { AgentUse,ComparePreview,CompareResult,Version } from '../../../core/agents'
import { refKey,versionOf } from '../../../core/agents'
import { issues,type TurnRequest } from '../../../core/contracts'
import { connectionName } from '../preferences'
import { unwrap,type Workspace } from '../workspace'
import type { AgentPicker } from './AgentUse'
import { Routes } from './AgentFields'

interface Props {
  w:Workspace; request:TurnRequest; selection:Version; options:Version[]
  settingsFor:AgentPicker['settingsFor']; back:()=>void; used:(answerId:string)=>void; lock:(busy:boolean)=>void
}
export function ComparePanel({ w,request,selection,options,back,used,lock,settingsFor }:Props) {
  const [pair,edit]=useState<[AgentUse,AgentUse]>([{ ref:versionOf(selection),role:'answer' },
    { ref:versionOf(options.find(o=>o.id!==selection.id) ?? selection),role:'answer' }])
  const [preview,inspect]=useState<ComparePreview>()
  const [result,finish]=useState<CompareResult[]>()
  const [busy,wait]=useState(false)
  const [cancelled,cancel]=useState<number[]>([])
  const running=!!preview && busy
  const choices=options.some(o=>refKey(o)===refKey(selection))?options:[selection,...options]
  const set=(i:number,next:AgentUse)=>{
    edit(i?[pair[0],next]:[next,pair[1]])
    inspect(undefined)
  }
  async function plan() {
    wait(true)
    w.setIssue(null)
    try {
      const settings=await settingsFor(pair.map(use=>({ ...use.override,agent:use.ref })))
      inspect(unwrap(await window.chatlas.planComparison({ request,agents:pair,settings })))
    }
    catch (e) { w.report(e) } finally { wait(false) }
  }
  async function run() {
    if (!preview) return
    lock(true)
    w.setIssue(null)
    wait(true)
    try {
      const list=unwrap(await window.chatlas.compare({ stamp:preview.stamp,confirmed:true }))
      finish(list)
      const answer=list.find(r=>r.answerId)?.answerId
      if (answer) used(answer)
      await w.reload()
    } catch (e) { w.report(e);inspect(undefined) } finally { wait(false);lock(false);cancel([]) }
  }
  return <ModalBody request={request} back={back} busy={busy}>
    {!preview && pair.map((item,i)=>{
      const agent=choices.find(o=>refKey(o)===refKey(item.ref))?.data
      return <section key={i} className="group-slot">
        <div className="time-buttons"><label>Answer {i+1}<select disabled={busy} value={refKey(item.ref)}
          onChange={e=>set(i,{ ref:versionOf(choices.find(o=>refKey(o)===e.target.value)!),role:item.role })}>
          {choices.map(row=><option key={refKey(row)} value={refKey(row)}>{row.data.name} · v{row.revision}</option>)}
        </select></label>
        <select disabled={busy} aria-label={'Role '+(i+1)} value={item.role} onChange={e=>set(i,{ ...item,role:e.target.value as AgentUse['role'] })}>
          <option value="answer">Answer</option><option value="review">Review</option>
        </select></div>
        <Routes w={w} label={'Answer '+(i+1)} settings={item.override ?? {}} defaultId={agent?.kind==='agent'?agent.profileId:undefined}
          change={override=>set(i,{ ...item,override })}/>
      </section>
    })}
    {preview?.previews.map(({ route,agent:a,estimate,messages,recall },i)=><section key={i} className="group-slot">
      <strong>{i+1} · {a?.alias} v{a?.agent?.revision} · {a?.role} · {a?.style || 'Model default'} {a?.personality && 'v'+a.personality.revision}</strong>
      <span>{connectionName(route.profile)} · {route.model} · {route.profile.usage} · {route.profile.destination}</span>
      <span>Estimated {estimate} input tokens · memory {a?.memory} · {recall?.review?'Includes shared evidence · ':''}tools off</span>
      <details><summary>Exact input · {messages.length} messages</summary>
        {messages.map((m,index)=><div key={index}><strong>{m.role}</strong><pre>{m.content}</pre></div>)}</details>
      {running && <button disabled={cancelled.includes(i)} onClick={()=>{
        cancel(prev=>[...prev,i])
        void window.chatlas.stopComparison({ stamp:preview.stamp,index:i as 0|1 }).then(unwrap).catch(w.report)
      }}>Cancel answer {i+1}</button>}
      {result?.[i] && <span role="status">{result[i].status} {result[i].issue && issues[result[i].issue]}</span>}
    </section>)}
    {!result && <div className="time-buttons">
      {preview && <button disabled={busy} onClick={()=>inspect(undefined)}>Change selection</button>}
      <button className="primary" disabled={busy || !!w.snapshot?.live} onClick={()=>void (preview?run():plan())}>
        {running?'Sending in order…':preview?'Approve both inputs and send':'Review both inputs'}</button></div>}
  </ModalBody>
}
function ModalBody({ request,back,busy,children }:Pick<Props,'request'|'back'> & { busy:boolean;children:React.ReactNode }) {
  return <div className="work-body">
    <div className="time-buttons"><button disabled={busy} onClick={back}>Back to agents</button><strong>Compare answers</strong></div>
    <span>Two independent answers use the same selected material. Review the instructions and destination for each before sending.</span>
    {request.text && <pre>{request.text}</pre>}
    {children}
  </div>
}
