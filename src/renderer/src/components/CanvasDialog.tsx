import { Discuss } from './Discussion'
import { useState } from 'react'
import { ArrowDown, ArrowUp, BoxSelect, Cable, Scissors, X } from 'lucide-react'
import { issues, type TurnRequest } from '../../../core/contracts'
import { refOf, type CardRevision } from '../../../core/graph'
import type { Workspace } from '../workspace'
import type { Organization } from '../organization'
import { Modal } from './Controls'
import { type Canvas, nameOf, usable } from './useCanvas'
import { SynthesisPanel } from './SynthesisPanel'
import { RefreshPanel } from './RefreshPanel'
import { ConnectPanel } from './ConnectPanel'
import { InspectCard } from './InspectCard'
import { draftId } from './layout'

function Cards({ canvas:c }: { canvas:Canvas }) {
  const [search,filter] = useState('')
  const [limit,more] = useState(60)
  const rows = [...c.items.values()].reverse().filter(item => !search ||
    (nameOf(item) + ' ' + ('body' in item ? item.body : item.text)).toLowerCase().includes(search.toLowerCase()))
  return <>
    <div className="work-bar">
      <input aria-label="Find a card" type="search" value={search} onChange={e => filter(e.target.value)} placeholder="Find a card…"/>
      {!!c.picked.length && <Discuss ids={c.picked} label="Debate selection"/>}
      <button onClick={() => c.start('connect')}><Cable/>Drag links</button>
      <button aria-label="Cut links from Cards" onClick={() => c.start('cut')}><Scissors/>Cut links</button>
      <button onClick={() => c.start('box')}><BoxSelect/>Box select</button>
      <button disabled={!c.undo} onClick={() => void c.history(true).catch(c.report)}>Undo</button>
      <button disabled={!c.redo} onClick={() => void c.history(false).catch(c.report)}>Redo</button>
    </div>
    <div className="work-body">
      <div className="source-list">{rows.slice(0,limit).map(item => <div key={item.id}>
        <input type="checkbox" aria-label={'Select ' + nameOf(item)} checked={c.picked.includes(item.id)} onChange={() => c.toggle(item.id)}/>
        <button className="item-name" onClick={() => c.open(item.id)}>{'kind' in item && item.kind + ' · '}{nameOf(item)}</button>
        {c.graph?.stale[item.id] && <strong>Out of date</strong>}
        {'role' in item && c.graph?.hiddenMessages?.includes(item.id) ?
          <button aria-label={'Restore message '+item.ordinal}
            onClick={()=>void c.editGraph({op:'messageVisibility',id:item.id,hidden:false}).catch(c.report)}>Restore</button> :
          c.graph?.cards[item.id]?.archived ? <button onClick={()=>void c.editGraph({op:'batch',action:'restore',ids:[item.id]}).catch(c.report)}>Restore</button>:
          <button onClick={() => c.locate(item.id)}>Locate</button>}
        {usable(item) && <button onClick={() => c.connect({ source:item.id,target:c.drafts.active })}>
          {c.selection.pinned.has(item.id) ? 'Pinned' : c.included(item.id) ? 'In draft' : 'Attach'}</button>}
      </div>)}</div>
      {c.drafts.board.prompts.map(p=><div className="time-buttons" key={p.id}>
        <input type="checkbox" aria-label={'Select '+c.label(p.id)} disabled={!!p.archived || !!p.sending} checked={c.picked.includes(p.id)} onChange={()=>c.toggle(p.id)}/>
        <span>{c.label(p.id)}</span>
        {p.archived?<button onClick={()=>c.drafts.batch([p.id],'restore')}>Restore prompt</button>:
          <><button onClick={()=>c.locate(p.id)}>{p.kind==='chat'?'Locate prompt':'Locate card'}</button>
          {p.kind==='chat' && <button disabled={!!p.sending} onClick={()=>c.connect({source:p.id,target:c.drafts.active===p.id?draftId:c.drafts.active})}>Link prompt</button>}</>}
      </div>)}
      {!c.items.size && <p>Create a card or read a document to start. Nothing is sent when you browse.</p>}
      {rows.length > limit && <button onClick={() => more(limit + 60)}>Show more</button>}
      {!!c.drafts.links.length && <details><summary>Draft connections · {c.drafts.links.length}</summary>
        {c.drafts.links.map(l=><button key={l.id} onClick={()=>c.editEdge(l.id)}>{c.label(l.source)} → {c.label(l.target)}
          · {l.kind} · {l.enabled?'Enabled':'Disabled'}</button>)}</details>}
      {!!c.graph?.links.length && <details><summary>Saved connections · {c.graph.links.length}</summary>
        {c.graph.links.map(l => <button key={l.id} onClick={() => c.editEdge(l.id)}>{nameOf(c.items.get(l.source))} → {nameOf(c.items.get(l.target))}
          · {l.kind} · {l.enabled ? 'Enabled' : 'Disabled'}</button>)}</details>}
    </div>
    <footer><span>{c.picked.length} selected · Ctrl+click cards or use the list</span>
      <button onClick={()=>{c.close();c.newPrompt()}}>New prompt</button>
      <button onClick={() => c.pick([])}>Clear selection</button>
      <button className="primary" onClick={() => c.synthesize(c.picked)}>Summarize into new node</button></footer>
  </>
}

export function CanvasDialog({ canvas:c, workspace:w, org, request, root,library }: {
  library:import('./useLibrary').LibraryPanel
  canvas:Canvas; workspace:Workspace; org:Organization; request:TurnRequest; root:(card:CardRevision) => void
}) {
  const panel = c.panel
  if (!panel) return null
  if(panel==='Synthesize' && c.reviewOnly)return <Modal className="work-dialog materials selection-review" label="Review selection" close={c.close}>
    <header><h2>{c.destructive!==undefined?'Merge & Delete':'Review selection'}</h2>
      <button className="icon" onClick={c.close} aria-label="Close selection review"><X/></button></header>
    <SynthesisPanel canvas={c} workspace={w} org={org}/>
  </Modal>
  return <Modal className="work-dialog materials" label="Canvas cards" close={c.close}>
    <header><h2>{panel === 'Cards' ? 'Canvas cards' : panel}</h2>
      <button aria-pressed={panel === 'Cards'} onClick={() => c.setPanel('Cards')}>All cards</button>
      <button onClick={c.create}>New card</button>
      <button aria-pressed={panel === 'Connect'} onClick={() => c.connect()}>Connect</button>
      <button aria-pressed={panel === 'Synthesize'} onClick={() => c.synthesize(c.picked)}>Synthesize</button>
      <button aria-pressed={panel === 'Refresh'} onClick={() => c.setPanel('Refresh')}>Refresh</button>
      <button className="icon" onClick={c.close} aria-label="Close canvas cards"><X/></button></header>
    {w.issue && <button role="alert" onClick={() => w.setIssue(null)}>{issues[w.issue]} <X/></button>}
    {c.notice && <button role="status" onClick={() => c.say('')}>{c.notice}</button>}
    {panel === 'Refresh' ? <RefreshPanel canvas={c} workspace={w}/> : panel === 'Cards' ? <Cards canvas={c}/> :
      panel === 'Inspect' ? <InspectCard key={c.inspect + '/' + c.graph?.cards[c.inspect!]?.revision}
        canvas={c} workspace={w} request={request} root={root} library={library}/> :
      panel === 'Connect' ? <ConnectPanel canvas={c}/> : <SynthesisPanel canvas={c} workspace={w} org={org}/>}
  </Modal>
}

export function Attachments({ canvas:c,draft }: { canvas:Canvas;draft:Canvas['main'] }) {
  const direct=draft.refs.filter(ref=>!draft.via.has(ref.id))
  function order(index:number, shift:number) {
    const refs = [...direct]
    refs.splice(index+shift,0,...refs.splice(index,1))
    draft.change(refs)
  }
  if (!draft.refs.length && !draft.pending.length && !draft.routes.size) return null
  return <div className="draft-links" aria-label="Materials for this draft">
    {[...draft.routes].map(([id,inputs])=><div key={id} className="time-buttons">
      <button onClick={()=>c.editEdge(id)}>Via frame · {inputs.map(s=>s.ref?.fixed ?
        (c.versions.find(m=>m.id===s.source && m.revision===s.ref!.revision)?.title ?? 'Card')+' · v'+s.ref.revision+' · Fixed' :
        c.label(s.source)).join(', ') || 'Waiting for a source'}</button>
      <button disabled={c.selection.disabled} aria-label="Detach frame" onClick={()=>void c.cut([id]).catch(c.failed)}><X/></button>
    </div>)}
    {draft.pending.filter(s=>!draft.via.has(s.source)).map(s=><div key={s.id} className="time-buttons">
      <button onClick={()=>c.locate(s.source)}>{c.label(s.source)}</button>
      <button aria-label="Detach prompt" onClick={()=>void c.cut([s.id]).catch(c.failed)}><X/></button>
    </div>)}
    {direct.map((ref,i) => {
    const card = c.items.get(ref.id)
    const stale = card && 'revision' in card && card.revision !== ref.revision
    return <div key={ref.id} className="time-buttons">
      <button onClick={() => c.open(ref.id)}>{card && 'title' in card ? card.title : 'Unavailable'} · v{ref.revision}
        {ref.instruction && ' · Instruction'}{ref.fixed && ' · Fixed'}{c.graph?.stale[ref.id] && ' · Out of date'}</button>
      {stale && <button onClick={() => draft.change(draft.refs.map(r => r === ref ? refOf(card) : r))}>Use latest</button>}
      {stale && !ref.fixed && <button onClick={() => draft.change(draft.refs.map(r => r === ref ? { ...r,fixed:true } : r))}>Keep previous</button>}
      {direct.length > 1 && <><button aria-label="Move attachment up" disabled={!i} onClick={() => order(i,-1)}><ArrowUp/></button>
        <button aria-label="Move attachment down" disabled={i === direct.length-1} onClick={() => order(i,1)}><ArrowDown/></button></>}
      <button disabled={c.selection.disabled} aria-label={'Remove attachment ' + (i+1)} onClick={() => draft.change(draft.refs.filter(r => r !== ref))}><X/></button>
    </div>
  })}</div>
}
