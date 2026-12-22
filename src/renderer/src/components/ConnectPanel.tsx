import { useState } from 'react'
import { inputCost } from '../../../core/conversations'
import type { Link } from '../../../core/graph'
import { draftId } from './layout'
import { nameOf, usable, type Canvas } from './useCanvas'

export function ConnectPanel({ canvas:c }: { canvas:Canvas }) {
  const { old } = c.cable
  const [source,from] = useState(c.cable.source ?? c.picked[0] ?? '')
  const [target,to] = useState(c.cable.target ?? c.picked[1] ?? draftId)
  const [kind,setKind] = useState<Link['kind']>(old?.kind ?? (c.graph?.materials.find(m => m.id === target)?.kind === 'reviewer' ? 'reviewer' : 'context'))
  const [order,setOrder] = useState(old?.order ?? c.graph?.links.length ?? 0)
  const [fixed,fix] = useState(old?.fixed)
  const [enabled,enable] = useState(old?.enabled ?? true)
  const [instruction,trust] = useState(false)
  const item = c.items.get(source)
  const destination = c.items.get(target)
  const draft = target === draftId
  const pinned = c.selection.pinned.has(source)
  const existing = draft && c.included(source)
  const prompt = source === c.selection.promptId
  const cost = !item || kind !== 'context' || !enabled ? 0 : inputCost({ role:'user',content:'body' in item ? item.body : item.text })
  const options = [...c.items.values()].filter(m => !('status' in m) || m.status === 'completed')
    .map(m => <option key={m.id} value={m.id}>{nameOf(m)}</option>)
  function apply() {
    if (!item) return
    if (draft) { c.attach(item,true,fixed,instruction); c.close(); return }
    void c.editGraph({ op:'wire', id:old?.id, link:{ source,target,kind,enabled,order,
      ...(fixed !== undefined && kind === 'context' ? { fixed } : {}) } }).then(c.close).catch(c.report)
  }
  return <><div className="work-body">
    <label>Source<select aria-label="Link source" value={source} onChange={e => { from(e.target.value); fix(undefined); trust(false) }}>
      <option value="" disabled>Choose a card</option>{options}</select></label>
    <label>Target<select aria-label="Link target" value={target} onChange={e => {
      to(e.target.value); if (e.target.value === draftId) { setKind('context'); enable(true) }
    }}>
      {!old && <option value={draftId}>Current draft · This session</option>}{options}</select></label>
    <label>Relationship<select aria-label="Link kind" value={kind} disabled={draft} onChange={e => setKind(e.target.value as Link['kind'])}>
      <option value="context">Context</option><option value="reference">Reference</option><option value="reviewer">Reviewer watch</option>
    </select></label>
    {!draft && <div className="time-buttons"><label>Order<input type="number" min={0} value={order} onChange={e => setOrder(+e.target.value)}/></label>
      <label><input type="checkbox" checked={enabled} onChange={e => enable(e.target.checked)}/>Enabled</label></div>}
    {item && kind === 'context' && 'kind' in item && <>
      <label><input type="checkbox" checked={fixed !== undefined} onChange={e => fix(e.target.checked ? item.revision : undefined)}/>
        {fixed ? 'Keep v' + fixed : 'Follow current revision on use'}</label>
      {draft && item.kind === 'instruction' && item.trusted && <label><input type="checkbox" checked={instruction}
        onChange={e => trust(e.target.checked)}/>Enable my instruction for this draft</label>}
    </>}
    <strong>{nameOf(item)} → {draft ? 'Current draft' : nameOf(destination)}</strong>
    <p>{kind === 'context' ? item && 'kind' in item ? item.kind : 'Full message' : kind} · ~{cost} tokens before formatting · This conversation</p>
    {kind === 'reviewer' ? <p>Choose a completed branch message as source and a reviewer card as target. Reviews run only on request.</p> :
      kind === 'reference' ? <p>Navigation only. This connection never adds input.</p> :
      !draft ? <p>Use this connection explicitly on a new follow-up. Recorded inputs stay unchanged.</p> :
      <p>{pinned ? 'This pin keeps the message in context even after other inclusions are removed.' :
        prompt ? 'The question always appears once as the final prompt.' :
        existing ? 'Already included. Each source appears at most once.' : 'Only this card is added to the next request.'}</p>}
  </div>
  <footer>
    {pinned && <button onClick={() => c.selection.pin(source)}>Unpin</button>}
    {(old || (existing && !prompt && !pinned)) && <button onClick={() => void c.cut([old?.id ?? 'context-' + source]).then(c.close).catch(c.report)}>Cut link</button>}
    <button className="primary" disabled={!item || !target || target === source || (kind === 'context' && !usable(item)) ||
      (draft && (pinned || prompt || c.selection.disabled))} onClick={apply}>{old ? 'Update link' : draft ? 'Attach to draft' : 'Save link'}</button>
  </footer></>
}
