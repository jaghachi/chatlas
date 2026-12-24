import { Discuss,OpenDiscussion } from './Discussion'
import { AssignCard } from './AgentUse'
import { useEffect, useState } from 'react'
import type { Message, TurnRequest } from '../../../core/contracts'
import { ancestry, inputCost } from '../../../core/conversations'
import { cite } from '../../../core/library'
import { refOf, type CardRevision, type SentInput, type SourceRef } from '../../../core/graph'
import { unwrap, type Workspace } from '../workspace'
import { nameOf, usable, type Canvas, type Item } from './useCanvas'
import { frameAround } from '../../../core/frames'

type Props = { library:import('./useLibrary').LibraryPanel; canvas: Canvas; workspace:Workspace; request:TurnRequest; root: (card:CardRevision) => void }

function Frozen({ canvas:c, message:m, current }: { canvas:Canvas; message:Message; current:TurnRequest }) {
  const [sent,setSent] = useState<SentInput | null>()
  useEffect(() => {
    if (m.role !== 'assistant') return
    let active = true
    window.chatlas.sent({ conversationId:c.chat, answerId:m.id }).then(r => {
      if (active) setSent(r.ok ? r.value : null)
    })
    return () => { active = false }
  },[c.chat,m.id,m.role])
  if (m.role !== 'assistant') return null
  return <><strong>Frozen generation inputs</strong>
    {!sent ? <p>{sent === null ? 'Historical input unavailable. This answer has no recoverable input record.' : 'Reading inputs…'}</p> :
      <div className="frozen-input">
        <p>{sent.route.profile.label} · {sent.route.model} · {sent.route.profile.destination} · {sent.route.profile.usage}</p>
        {sent.agent && <details><summary>{sent.agent.alias} · agent v{sent.agent.agent?.revision} · {sent.agent.role} · {sent.agent.style ?? 'Model default'}</summary>
          <p>Personality revision {sent.agent.personality?.revision ?? 'none'} · {sent.agent.memory} memory · Tools granted at send {sent.agent.authorized.join(', ') || 'none'}</p>
          <pre>{sent.agent.instructions}</pre></details>}
        <p>Recorded estimate · {sent.estimate.toLocaleString()} tokens · Policy {sent.policy} · Individual estimates exclude shared formatting.</p>
        {sent.messages.map((m,i) => <details key={i}><summary>{i+1}. {m.role} · {sent.reasons[i]} · ~{inputCost(m)} tokens
          {m.id && ' · ' + nameOf(c.items.get(m.id))}
          {m.source && ' · ' + m.source.id + ' · v' + m.source.revision}
          {m.summaryOf?.map(id => ' · ' + nameOf(c.items.get(id)))}</summary><pre>{m.content}</pre></details>)}
      </div>}
    <details><summary>Current draft selection · {current.model}</summary>
      <p>Use Preview on the draft to resolve the current route and full outgoing input.</p>
      {Array.from(c.items).filter(([id]) => c.included(id)).map(([id,item]) => <p key={id}>{nameOf(item)}</p>)}
      <pre>{current.text}</pre></details></>
}

export function ReadDocument({ canvas:c, replace }: { canvas:Canvas; replace?:CardRevision }) {
  const [busy,setBusy] = useState(false)
  async function read() {
    setBusy(true)
    try {
      const next = unwrap(await window.chatlas.readDocument({ conversationId:c.chat, expected:c.graph?.revision ?? 0,
        box:replace ? c.graph!.cards[replace.id]!.box : c.box(), ...(replace && { replace:refOf(replace) }) }))
      if (next) {
        if (replace && next.revision === c.graph?.revision) c.say('The document text is unchanged.')
        else c.created(next)
      }
    } catch (err) { c.report(err) }
    finally { setBusy(false) }
  }
  return <button disabled={busy} onClick={() => void read()}>{busy ? 'Reading…' :
    replace ? 'Check or replace file…' : 'Read local document…'}</button>
}

function Reader({ canvas:c, card }: { canvas:Canvas; card:CardRevision }) {
  const [page,go] = useState(1)
  const [range,setRange] = useState([0,0] as const as readonly [number,number])
  const pages = card.body.split('\f')
  const text = pages[page-1] ?? ''
  const [start,end] = range
  function excerpt() {
    void c.editGraph({ op:'excerpt', source:refOf(card),page,start,end,
      title:(card.title.slice(0,135) + ' · p. ' + page).toWellFormed(),box:c.box() }).then(c.created).catch(c.report)
  }
  return <><div className="time-buttons"><label>Page<select value={page} onChange={e => { go(+e.target.value); setRange([0,0]) }}>
    {pages.map((_,i) => <option key={i}>{i+1}</option>)}</select></label>
    <span>of {pages.length} · Select text to make an excerpt.</span><ReadDocument canvas={c} replace={card}/></div>
    <textarea readOnly aria-label="Document text" rows={12} value={text}
      onSelect={e => setRange([e.currentTarget.selectionStart,e.currentTarget.selectionEnd])}/>
    <div className="time-buttons"><span>Characters {start}–{end}</span>
      <button disabled={!text.slice(start,end).trim()} onClick={excerpt}>Create excerpt</button></div></>
}

function Sources({ canvas:c, card }: { canvas:Canvas; card:CardRevision }) {
  const [revision,show] = useState<CardRevision>()
  const anchor = card.anchor
  async function read(ref:SourceRef) {
    try { show(unwrap(await window.chatlas.revision({ conversationId:c.chat,source:ref }))) }
    catch (err) { c.report(err) }
  }
  return <>
    {anchor && <p>Page {anchor.page} · Characters {anchor.start}–{anchor.end}</p>}
    {card.recipe && <p>{card.recipe.operation} · Template {card.template} · {card.route ?
      card.route.profile.label + ' · ' + card.route.model : 'Local excerpts'}</p>}
    {card.original && <details><summary>Original result</summary><pre>{card.original}</pre></details>}
    {card.sourceLabels && <p>Reviewed sources · {card.sourceLabels.join(' · ')}</p>}
    {card.sources.length > 0 && <div className="source-list">{card.sources.map(ref =>
      <div key={ref.id}><span>{card.retiredSources?.includes(ref.id)?'Removed by this merge':nameOf(c.items.get(ref.id))} · {ref.revision ? 'Used v' + ref.revision : 'Message'}
        {ref.fixed && ' · Fixed'}</span>
        {c.items.has(ref.id) && <>{!!ref.revision && <button onClick={() => void read(ref)}>Open used revision</button>}
          <button onClick={() => c.open(ref.id)}>Open source</button></>}</div>)}</div>}
    {card.previous && <button onClick={() => void read({ id:card.id,revision:card.previous! })}>Previous revision</button>}
    {revision && <div className="revision-read"><strong>{nameOf(revision)}</strong>
      {anchor && revision.id === anchor.source.id ? <pre>{revision.body.split('\f')[anchor.page-1]!.slice(0,anchor.start)}
        <mark>{card.body}</mark>{revision.body.split('\f')[anchor.page-1]!.slice(anchor.end)}</pre> : <pre>{revision.body}</pre>}
      {revision.previous && <button onClick={() => void read({ id:revision.id, revision:revision.previous! })}>Earlier revision</button>}
      <button onClick={() => show(undefined)}>Close revision</button></div>}
  </>
}

function Frame({ canvas:c, card }: { canvas:Canvas; card:CardRevision }) {
  const frame = c.graph!.cards[card.id]!
  const members = frame.members ?? []
  const selected = c.picked.filter(id => id !== card.id && c.graph?.cards[id] &&
    (!c.drafts.owners.has(id) || c.drafts.owners.get(id)===card.id))
  function fit() {
    const box=frameAround(members.map(id=>c.graph!.cards[id]!.box))
    void c.editGraph({ op:'arrange', moves:[{id:card.id,box}] }).catch(c.report)
  }
  return <div className="time-buttons"><span>{members.length} material cards</span>
    <button onClick={() => void c.editGraph({ op:'frame',id:card.id,members:selected,collapsed:false }).catch(c.report)}>
      Use {selected.length} selected materials</button>
    <button disabled={!members.length} onClick={fit}>Fit frame to members</button>
    <button onClick={() => void c.editGraph({ op:'frame',id:card.id,members,collapsed:!frame.collapsed }).catch(c.report)}>
      {frame.collapsed ? 'Expand' : 'Collapse'}</button></div>
}

function Reviewer({ canvas:c, workspace:w, card }: { canvas:Canvas; workspace:Workspace; card:CardRevision }) {
  const messages = w.snapshot?.messages ?? []
  const index = new Map(messages.map(m => [m.id,m]))
  const watches = c.graph?.links.filter(l => l.target === card.id && l.kind === 'reviewer' && l.enabled) ?? []
  return <><p>Each watch follows only completed replies. Critiques never trigger other reviews.</p>
    <button onClick={() => c.connect({ target:card.id })}>Watch a branch</button>
    {watches.map(l => {
      const descendants = new Set([l.source])
      for (const m of messages) if (m.parentId && descendants.has(m.parentId) && m.status === 'completed') descendants.add(m.id)
      const tip = index.get([...descendants].at(-1)!)
      const reviewed = c.graph?.materials.some(m => m.recipe?.reviewer?.id === card.id && m.sources.at(-1)?.id === tip?.id)
      return tip && <div key={l.id} className="time-buttons">{reviewed ? 'Reviewed' : 'Review available'} · {nameOf(tip)}
        <button onClick={() => c.synthesize(ancestry(index,tip.id).map(m => m.id),'Review now')}>Review now</button></div>
    })}</>
}

function Transfer({ item, canvas:c, workspace:w }: { item:Item; canvas:Canvas; workspace:Workspace }) {
  const text = 'body' in item ? item.body : item.text
  const [quote,select] = useState({ start:0,end:Math.min(200000,text.length) })
  const excerpt = text.slice(quote.start,quote.end)
  async function send() {
    try {
      const next = unwrap(await window.chatlas.transfer({ conversationId:c.chat,source:refOf(item),...quote,confirmed:true }))
      c.change([next.source],next.conversationId + '/continue')
      c.close()
      await w.open(next.conversationId)
    } catch (err) { c.report(err) }
  }
  return <details><summary>Continue in a new conversation</summary>
    <p>Review the transfer. Select a smaller range if needed. Only this attributed passage will be attached.
      Access to the original is checked on use. Nothing is sent yet.</p>
    <textarea rows={4} aria-label="Transfer range" readOnly value={text} onSelect={e => {
      const { selectionStart:start,selectionEnd:end } = e.currentTarget
      if (end > start) select({ start,end })
    }}/>
    <strong>Selected characters {quote.start}–{quote.end}</strong><pre>{excerpt}</pre>
    <button disabled={!excerpt.trim() || excerpt.length > 200000} onClick={() => void send()}>Confirm transfer to new chat</button>
  </details>
}

export function InspectCard({ canvas:c, workspace:w, request, root,library }: Props) {
  const item = c.items.get(c.inspect ?? '')
  const card = item && 'kind' in item ? item : undefined
  const [title,name] = useState(card?.title ?? '')
  const [body,write] = useState(card?.body ?? '')
  const [editing,edit] = useState(false)
  if (!item) return <div className="work-body">Source unavailable</div>
  const stale = c.graph?.stale[item.id]
  const links = c.graph?.links.filter(l => l.target === item.id || l.source === item.id) ?? []
  return <><div className="work-body">
    <strong>{nameOf(item)}</strong>
    {card?.debate && <OpenDiscussion id={card.debate}/>}
    {usable(item) && <Discuss origin={'role' in item?item.id:undefined} ids={card ? [item.id]:undefined}/>}
    {stale && <p role="status">Out of date · {stale.map(id => nameOf(c.items.get(id))).join(', ')}</p>}
    {card && <><p>{card.kind} · Created {new Date(card.createdAt).toLocaleString()} · {card.author}</p>
      {editing ? <>
        <input aria-label="Card title" value={title} maxLength={160} onChange={e => name(e.target.value)}/>
        <textarea aria-label="Card body" rows={8} maxLength={200000} value={body} onChange={e => write(e.target.value)}/>
        <button disabled={!title.trim() || !body.trim()} onClick={() => void c.editGraph({ op:'revise',id:item.id,title,body })
          .then(() => edit(false)).catch(c.report)}>Save revision</button>
      </> : card.kind === 'document' ? <Reader canvas={c} card={card}/> : <pre>{card.body}</pre>}
      {card.kind==='agent' && card.identity && <AssignCard source={card.identity}/>}
      {card.kind === 'frame' && <Frame canvas={c} card={card}/>}
      {card.kind === 'reviewer' && <Reviewer canvas={c} workspace={w} card={card}/>}
      {card.kind === 'summary' && !card.unavailable && <div className="time-buttons">
        {card.recipe?.operation === 'Compress branch' && <>
          <button onClick={() => void c.editGraph({ op:'compress',id:item.id,
            collapsed:!c.graph?.cards[item.id]?.collapsed }).catch(c.report)}>
            {c.graph?.cards[item.id]?.collapsed ? 'Expand originals' : 'Fold originals'}</button>
          <button disabled={w.working} onClick={() => {
            const ids = new Set(c.selection.ids), summaries = new Set(c.selection.summaries)
            for (const ref of card.sources) if (!c.selection.pinned.has(ref.id)) {
              ids.delete(ref.id); summaries.delete(ref.id)
            }
            c.selection.change(ids,summaries)
            c.attach(card,true)
            c.close()
          }}>Replace branch input · Keep pins</button>
        </>}
        <button disabled={w.working} onClick={() => { c.attach(card,true); c.close() }}>Use on current draft</button>
        <button disabled={w.working} onClick={() => root(card)}>Continue from summary · New root</button>
      </div>}
      <Sources canvas={c} card={card}/></>}
    {'role' in item && <><pre>{item.text}</pre>
      {item.role==='assistant' && item.status==='completed' && !item.restricted &&
        <button onClick={() => library.showMap({tab:'Reply',answer:item.id})}>Map reply inputs</button>}
      {item.hasProviderLink && <button onClick={() => void window.chatlas.openSource({ conversationId:c.chat,id:item.id })
        .then(unwrap).catch(c.report)}>Open original on chatgpt.com ↗</button>}
      {item.status === 'completed' && <button onClick={() => c.synthesize(
        ancestry(new Map(w.snapshot?.messages.map(m => [m.id,m])),item.id).map(m => m.id),'Compress branch')}>Compress branch</button>}<Frozen canvas={c} message={item} current={request}/></>}
    {card?.origin && !card.unavailable && <button onClick={() => void w.open(card.origin!.conversationId)}>Open original conversation</button>}
    {usable(item) && !card?.origin && <button onClick={() => library.open('Memory',
      cite(c.chat,item.id,card ? 'material':'message','body' in item ? item.body:item.text,card?.revision))}>Remember</button>}
    {usable(item) && !card?.origin && <Transfer key={item.id} item={item} canvas={c} workspace={w}/>}
    {links.map(link => <div key={link.id} className="time-buttons">
      <button onClick={() => c.editEdge(link.id)}>{nameOf(c.items.get(link.source))} → {nameOf(c.items.get(link.target))}
        · {link.kind} · {link.enabled ? 'Enabled' : 'Disabled'}</button>
      {link.enabled && link.kind === 'context' && !c.frames.has(link.target) && (c.frames.has(link.source) ?
        <button disabled={!c.drafts.resolve(link).length} onClick={()=>{ c.close(); c.follow(link) }}>Follow-up</button> : <button onClick={() => {
        c.attach(c.items.get(link.source)!,true,link.fixed); c.close()
      }}>Use on this follow-up</button>)}
    </div>)}
  </div>
  <footer>
    {card && <button onClick={() => void c.deleteNode(item.id).then(c.close)}>{card.kind==='frame'?'Ungroup':'Archive card'}</button>}
    {card && !card.origin && ['note','text','link','instruction','summary','frame','reviewer'].includes(card.kind) &&
      <button onClick={() => edit(!editing)}>{editing ? 'Cancel edit' : 'Edit card'}</button>}
    <button onClick={() => c.connect({ source:item.id })}>Connect</button>
    <button className="primary" onClick={() => c.locate(item.id)}>Locate card</button>
  </footer></>
}
