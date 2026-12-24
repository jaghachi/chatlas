import { useState } from 'react'
import { inputCost } from '../../../core/conversations'
import type { Link } from '../../../core/graph'
import { draftId } from './layout'
import { nameOf, type Canvas } from './useCanvas'
import { framePorts } from '../../../core/frameLinks'

export function ConnectPanel({ canvas:c }: { canvas:Canvas }) {
  const { old } = c.cable
  const local=old && !('order' in old)?old:undefined
  const saved=old && 'order' in old?old:undefined
  const [source,from] = useState(c.cable.source ?? c.picked[0] ?? '')
  const [target,to] = useState(c.cable.target ?? c.picked[1] ?? c.drafts.active)
  const [kind,setKind] = useState<Link['kind']>(old?.kind ?? (c.graph?.materials.find(m => m.id === target)?.kind === 'reviewer' ? 'reviewer' : 'context'))
  const [order,setOrder] = useState(saved?.order ?? c.graph?.links.length ?? 0)
  const [fixed,fix] = useState(saved?.fixed ?? (local?.ref?.fixed ? local.ref.revision:undefined))
  const [enabled,enable] = useState(old?.enabled ?? true)
  const [instruction,trust] = useState(!!local?.ref?.instruction)
  const item = c.items.get(source)
  const draft = target === draftId || !!c.drafts.prompt(target)
  const {sourceHandle,targetHandle}=framePorts({source,target},c.frames)
  const route=sourceHandle && c.drafts.resolve({source,target})
  const sourceDraft=c.drafts.promptSource(source)
  const localOnly=draft || !!c.drafts.board.frames[target] || !!c.drafts.board.frames[source] || !!sourceDraft
  const version = fixed ? c.versions.find(m=>m.id===source && m.revision===fixed) : item
  const text = version ? 'body' in version ? version.body : version.text : sourceDraft?.text
  const pinned = c.selection.pinned.has(source)
  const existing = localOnly ? c.drafts.links.find(l=>l.source===source && l.target===target) : undefined
  const cutting = old ?? existing
  const prompt = target===draftId && source===c.main.selection.promptId
  const problem = source && target ? c.invalid(source,target,old,kind) : ''
  const cost = !text || kind !== 'context' || !enabled ? 0 : inputCost({ role:'user',content:text })
  const options = [...c.items.values()].filter(m => !('status' in m) || m.status === 'completed')
    .map(m => <option key={m.id} value={m.id}>{nameOf(m)}</option>)
  const prompts=c.drafts.board.prompts.filter(p=>!p.sending && !p.archived)
    .map(p=><option key={p.id} value={p.id}>{c.label(p.id)}</option>)
  const frames=Object.keys(c.drafts.board.frames).map(id=><option key={id} value={id}>{c.label(id)}</option>)
  function apply() {
    void c.wire(source,target,old,{kind,enabled,order,fixed,instruction}).then(ok=>{ if(ok)c.close() }).catch(c.report)
  }
  return <><div className="work-body">
    <label>Source<select aria-label="Link source" value={source} onChange={e => { from(e.target.value); fix(undefined); trust(false) }}>
      <option value="" disabled>Choose a card</option>
      {c.drafts.promptSource(draftId)?.kind==='chat' && <option value={draftId}>Current draft · This session</option>}
      {c.drafts.sourceBranch(source)!==undefined && <option value={source}>{c.label(source)}</option>}
      {prompts}{frames}{options}</select></label>
    <label>Target<select aria-label="Link target" value={target} onChange={e => {
      to(e.target.value);trust(false)
    }}>
      <option value={draftId}>Current draft · This session</option>{prompts}{frames}{options}</select></label>
    <label>Relationship<select aria-label="Link kind" value={kind} onChange={e => setKind(e.target.value as Link['kind'])}>
      <option value="context">Context</option><option value="reference">Reference</option><option value="reviewer">Reviewer watch</option>
    </select></label>
    <div className="time-buttons">{!localOnly && <label>Order<input type="number" min={0} value={order} onChange={e => setOrder(+e.target.value)}/></label>}
      <label><input type="checkbox" checked={enabled} onChange={e => enable(e.target.checked)}/>Enabled</label></div>
    {item && kind === 'context' && 'kind' in item && !sourceHandle && <>
      <label><input type="checkbox" checked={fixed !== undefined} onChange={e => fix(e.target.checked ? item.revision : undefined)}/>
        {fixed ? 'Keep v' + fixed : 'Follow current revision on use'}</label>
      {draft && item.kind === 'instruction' && item.trusted && <label><input type="checkbox" checked={instruction}
        onChange={e => trust(e.target.checked)}/>Enable my instruction for this draft</label>}
    </>}
    <strong>{source?c.label(source):'Choose source'} → {c.label(target)}</strong>
    {problem && <p role="alert">{problem}</p>}
    {sourceDraft && kind==='context' && !text?.trim() && <p>Pending prompt. Fill it in before sending.</p>}
    {route && kind==='context' ? <p>{sourceHandle==='pull'?'Frame input':'Frame output'} · {route.map(s=>c.label(s.source)).join(', ') || 'No source connected'}</p> :
      <p>{kind === 'context' ? item && 'kind' in item ? item.kind : 'Full message' : kind} · {fixed && !version?'Check version':'~'+cost+' tokens before formatting'} · This conversation</p>}
    {kind === 'reviewer' ? <p>Choose a completed branch message as source and a reviewer card as target. Reviews run only on request.</p> :
      kind === 'reference' ? <p>Navigation only. This connection never adds input.</p> :
      targetHandle ? <p>{targetHandle==='publish'?'This member supplies the frame output.':'Drag Pull input to the members that should receive this source.'}</p> :
      !draft ? <p>Use this connection explicitly on a new follow-up. Recorded inputs stay unchanged.</p> :
      <p>{pinned ? 'This pin keeps the message in context even after other inclusions are removed.' :
        prompt ? 'The question always appears once as the final prompt.' :
        existing ? 'Already included. Each source appears at most once.' : 'Only this card is added to the next request.'}</p>}
  </div>
  <footer>
    {pinned && <button onClick={() => c.selection.pin(source)}>Unpin</button>}
    {cutting && <button onClick={() => void c.cut([cutting.id]).then(c.close).catch(c.report)}>Cut link</button>}
    <button className="primary" disabled={!source || !target || !!problem || (!localOnly && (!Number.isSafeInteger(order) || order<0))} onClick={apply}>{old ? 'Update link' : draft ? 'Attach to draft' : localOnly ? 'Connect for session' : 'Save link'}</button>
  </footer></>
}
