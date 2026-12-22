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
import { InspectCard, ReadDocument } from './InspectCard'
import { draftId } from './layout'

const kinds = ['note','text','instruction','link','reviewer','frame'] as const
function Creator({ canvas:c }: { canvas:Canvas }) {
  const [kind,choose] = useState<typeof kinds[number]>('note')
  const [title,name] = useState('')
  const [body,write] = useState('')
  function save() {
    void c.editGraph({ op:'create',kind,title:title.trim(),box:c.box(),...(body.trim() && { body }),
      ...(kind === 'frame' && { members:c.picked.filter(id => c.graph?.cards[id]) }) }).then(c.created).catch(c.report)
  }
  return <><div className="work-body">
    <div className="time-buttons">{kinds.map(k => <button key={k} aria-pressed={kind === k} onClick={() => choose(k)}>
      {k[0]!.toUpperCase() + k.slice(1)}</button>)}</div>
    <input aria-label="Card title" autoFocus value={title} maxLength={160} placeholder="Title" onChange={e => name(e.target.value)}/>
    <textarea aria-label="Card body" rows={7} value={body} placeholder={kind === 'frame' ? 'Optional description' :
      kind === 'link' ? 'Reference only. No web page will be fetched.' : kind === 'reviewer' ? 'Review criteria' : 'Write here…'}
      onChange={e => write(e.target.value)} maxLength={200000}/>
    {kind === 'instruction' && <p>Write your own instructions here. You must enable them for a draft before they can guide a response.</p>}
    {kind === 'frame' && <p>Groups selected material cards. Collapse affects only their display.</p>}
    <div className="time-buttons"><ReadDocument canvas={c}/><span>PDF, UTF-8 text or Markdown up to 16 MiB. Text stays local until attached.</span></div>
  </div><footer><span>Unattached cards use no context.</span><button className="primary" disabled={!title.trim() || (!body.trim() && kind !== 'frame')}
    onClick={save}>Create card</button></footer></>
}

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
      <button onClick={() => c.start('cut')}><Scissors/>Cut links</button>
      <button onClick={() => c.start('box')}><BoxSelect/>Box select</button>
      <button disabled={!c.undo} onClick={() => void c.history(true).catch(c.report)}>Undo</button>
      <button disabled={!c.redo} onClick={() => void c.history(false).catch(c.report)}>Redo</button>
    </div>
    <div className="work-body">
      <div className="source-list">{rows.slice(0,limit).map(item => <div key={item.id}>
        <input type="checkbox" aria-label={'Select ' + nameOf(item)} checked={c.picked.includes(item.id)} onChange={() => c.toggle(item.id)}/>
        <button className="item-name" onClick={() => c.open(item.id)}>{'kind' in item && item.kind + ' · '}{nameOf(item)}</button>
        {c.graph?.stale[item.id] && <strong>Out of date</strong>}
        <button onClick={() => c.locate(item.id)}>Locate</button>
        {usable(item) && <button onClick={() => c.connect({ source:item.id,target:draftId })}>
          {c.selection.pinned.has(item.id) ? 'Pinned' : c.included(item.id) ? 'In draft' : 'Attach'}</button>}
      </div>)}</div>
      {!c.items.size && <p>Create a card or read a document to start. Nothing is sent when you browse.</p>}
      {rows.length > limit && <button onClick={() => more(limit + 60)}>Show more</button>}
      {!!c.graph?.links.length && <details><summary>Saved connections · {c.graph.links.length}</summary>
        {c.graph.links.map(l => <button key={l.id} onClick={() => c.editEdge(l.id)}>{nameOf(c.items.get(l.source))} → {nameOf(c.items.get(l.target))}
          · {l.kind} · {l.enabled ? 'Enabled' : 'Disabled'}</button>)}</details>}
    </div>
    <footer><span>{c.picked.length} selected · Ctrl+click cards or use the list</span>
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
  return <Modal className="work-dialog materials" label="Canvas cards" close={c.close}>
    <header><h2>{panel === 'Cards' ? 'Canvas cards' : panel}</h2>
      <button aria-pressed={panel === 'Cards'} onClick={() => c.setPanel('Cards')}>All cards</button>
      <button aria-pressed={panel === 'Create'} onClick={() => c.create()}>New card</button>
      <button aria-pressed={panel === 'Connect'} onClick={() => c.connect()}>Connect</button>
      <button aria-pressed={panel === 'Synthesize'} onClick={() => c.synthesize(c.picked)}>Synthesize</button>
      <button aria-pressed={panel === 'Refresh'} onClick={() => c.setPanel('Refresh')}>Refresh</button>
      <button className="icon" onClick={c.close} aria-label="Close canvas cards"><X/></button></header>
    {w.issue && <button role="alert" onClick={() => w.setIssue(null)}>{issues[w.issue]} <X/></button>}
    {c.notice && <button role="status" onClick={() => c.say('')}>{c.notice}</button>}
    {panel === 'Refresh' ? <RefreshPanel canvas={c} workspace={w}/> : panel === 'Cards' ? <Cards canvas={c}/> : panel === 'Create' ? <Creator canvas={c}/> :
      panel === 'Inspect' ? <InspectCard key={c.inspect + '/' + c.graph?.cards[c.inspect!]?.revision}
        canvas={c} workspace={w} request={request} root={root} library={library}/> :
      panel === 'Connect' ? <ConnectPanel canvas={c}/> : <SynthesisPanel canvas={c} workspace={w} org={org}/>}
  </Modal>
}

export function Attachments({ canvas:c }: { canvas:Canvas }) {
  function order(index:number, shift:number) {
    const refs = [...c.refs]
    refs.splice(index+shift,0,...refs.splice(index,1))
    c.change(refs)
  }
  if (!c.refs.length) return null
  return <div className="draft-links" aria-label="Materials for this draft">{c.refs.map((ref,i) => {
    const card = c.items.get(ref.id)
    const stale = card && 'revision' in card && card.revision !== ref.revision
    return <div key={ref.id} className="time-buttons">
      <button onClick={() => c.open(ref.id)}>{card && 'title' in card ? card.title : 'Unavailable'} · v{ref.revision}
        {ref.instruction && ' · Instruction'}{ref.fixed && ' · Fixed'}{c.graph?.stale[ref.id] && ' · Out of date'}</button>
      {stale && <button onClick={() => c.change(c.refs.map(r => r === ref ? refOf(card) : r))}>Use latest</button>}
      {stale && !ref.fixed && <button onClick={() => c.change(c.refs.map(r => r === ref ? { ...r,fixed:true } : r))}>Keep previous</button>}
      {c.refs.length > 1 && <><button aria-label="Move attachment up" disabled={!i} onClick={() => order(i,-1)}><ArrowUp/></button>
        <button aria-label="Move attachment down" disabled={i === c.refs.length-1} onClick={() => order(i,1)}><ArrowDown/></button></>}
      <button disabled={c.selection.disabled} aria-label={'Remove attachment ' + (i+1)} onClick={() => c.change(c.refs.filter(r => r !== ref))}><X/></button>
    </div>
  })}</div>
}
