import { useMemo,useState } from 'react'
import type { TurnRequest } from '../../../core/contracts'
import { ancestry } from '../../../core/conversations'
import type { DebateExcerpt,ExtractDebate } from '../../../core/debate'
import { refOf } from '../../../core/graph'
import type { Organization } from '../organization'
import { connectionName } from '../preferences'
import { unwrap } from '../workspace'
import type { Discussion } from './Discussion'
import type { LibraryPanel } from './useLibrary'

export interface ContinueDraft { input:ExtractDebate;excerpt:DebateExcerpt }
export function ContinueDebate({ draft,library:l,org,actions,back,lock,busy }:{ draft:ContinueDraft;library:LibraryPanel;
  org:Organization;actions:Discussion;back:()=>void;busy:boolean;lock:(v:boolean)=>void }) {
  const { input,excerpt }=draft
  const { workspace:w,canvas:c }=l
  const { origin,role }=excerpt
  const messages=w.snapshot?.messages ?? []
  const path=useMemo(()=>ancestry(new Map(messages.map(m=>[m.id,m])),origin),[origin,messages])
  const [edit,change]=useState(false)
  const [text,write]=useState(role==='user'?path.at(-1)!.text:'')
  const action:TurnRequest['action']=role==='user' ? edit?'edit':'answer':'continue'
  const ids=path.map(m=>m.id)
  const { profileId,profile }=w
  const model=org.modelAt(ids)
  const [material,save]=useState<string>()
  const extras=(w.snapshot?.view.pinned ?? []).filter(key=>!ids.includes(key))
  async function preview() {
    w.setIssue(null)
    lock(true)
    try {
      let card=c.graph?.materials.find(m=>m.id===material)
      if (!card) {
        const result=unwrap(await window.chatlas.saveDebateExcerpt({ ...input,expected:c.graph?.revision ?? 0,box:c.box(),confirmed:true }))
        w.applyGraph(c.chat,result)
        card=result.materials.find(m=>m.id===result.activity[0]?.affected[0])!
        save(card.id)
      }
      const request:TurnRequest={ conversationId:c.chat,profileId,model,action,targetId:origin,text:action==='answer'?'':text,
        materials:[refOf(card)],recall:{ disabled:true },tuning:org.tuningFor(profileId,model,ids) }
      // Use the same trusted preview, summary review and send path as the
      // canvas draft. Keep existing text on other branches unchanged.
      await w.submit(request,'preview')
    } catch (e) { w.report(e) } finally { lock(false) }
  }
  return <div className="work-body">
    <div className="time-buttons"><button onClick={back} disabled={busy}>Back to debate</button>
      <strong>Continue in ordinary chat</strong></div>
    <strong>{excerpt.label}</strong>
    <pre>{excerpt.text}</pre>
    <p>{profile && connectionName(profile)} · {model} · {profile?.usage} · {profile?.destination}</p>
    {role==='user' && <div className="time-buttons">
      <button aria-pressed={!edit} onClick={()=>change(false)}>Another answer</button>
      <button aria-pressed={edit} onClick={()=>change(true)}>Edited sibling prompt</button></div>}
    {action!=='answer' && <label>{edit?'Edited prompt':'Follow-up'}<textarea aria-label="Follow-up" value={text} rows={4}
      onChange={e=>write(e.target.value)}/></label>}
    <p>Path · {(edit?path.slice(0,-1):path).map(m=>'#'+m.ordinal).join(' → ') || 'Root'}
      {action==='answer'?' → new answer':' → your prompt → new answer'}</p>
    {extras.length>0 && <span role="alert">{extras.length} additional pinned messages apply. Check these in the preview or remove the pins first.</span>}
    <span>Only this excerpt is attached from the debate. Fresh memory is off. Saving a local excerpt opens the normal context preview before any send.</span>
    <div className="time-buttons"><button disabled={busy} onClick={actions.close}>Cancel</button>
      <button className="primary" disabled={busy || !model || !!w.snapshot?.live || action!=='answer' && !text.trim()}
        onClick={()=>void preview()}>{material?'Review reply again':'Save excerpt and preview reply'}</button></div>
  </div>
}
