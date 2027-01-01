import { useEffect, useRef, useState } from 'react'
import { Search, Trash2, X } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { unassigned, maxMoveChats, memoryKinds, type SearchResult, type Memory, type ProjectEdit } from '../../../core/library'
import { ConversationTrash, RemovalReview } from './ConversationTrash'
import type { Unsupported,RecoveryPage } from '../../../core/archives'
import { unwrap } from '../workspace'
import { type DataTab, type LibraryPanel } from './useLibrary'
import { TransferCenter } from './TransferCenter'
import { ExportArchive, ImportArchive } from './Archives'
import { nameOf } from './useCanvas'
import { KnowledgePanel, type PinControl } from './KnowledgePanel'

type Props = { library:LibraryPanel }

function Projects({ library:l }:Props) {
  const { workspace:w,info,active } = l
  const [name,write] = useState('')
  const [next,pick] = useState('')
  const [chosen,select] = useState([w.snapshot!.conversation.id])
  const selected=new Set(chosen)
  const [notice,tell] = useState('')
  const [busy,setBusy] = useState(false)
  const chat = w.snapshot!.conversation
  const current = info!.projects.find(p => p.id===active)!
  const [newName,rename]=useState(current.name)
  useEffect(()=>rename(current.name),[current.id,current.name])
  const memory=info?.activeMemory
  const tip = w.snapshot!.messages.find(m => m.id===chat.selectedId && m.role==='assistant' && m.status==='completed')
  async function change(edit:ProjectEdit) {
    setBusy(true); tell('')
    try {
      const id = unwrap(await window.chatlas.project(edit))
      if (edit.op==='create') { write(''); pick(id); tell('Project created. Select conversations to move or open it from the sidebar.') }
      if (edit.op==='move') { select([]); pick(''); tell('Moved. Valid memory links reconnect automatically.') }
      await l.reload()
    } catch (e) { w.report(e) }
    finally { setBusy(false) }
  }
  return <div className="work-body">
    <strong>{current.name}</strong>
    {active===unassigned ? <p>{memory?.sharing?
      'Global conversations use the Personal source. Review access in Settings → Memory.':'Private collection. Automatic cross-chat recall is off.'}</p> :
      <><div className="time-buttons">
        <input aria-label="Rename project" value={newName} onChange={e=>rename(e.target.value)} maxLength={160}/>
        <button disabled={busy||!newName.trim()||current.name===newName.trim()} onClick={()=>void change({op:'rename',projectId:active,name:newName})}>Rename project</button>
        {w.host?.mode==='standalone' && <button className="trash-action" disabled={busy || w.saving}
          onClick={() => l.reviewDelete([current])}><Trash2/>Delete project</button>}
      </div><div className="time-buttons">
        <label><input type="checkbox" checked={current.recall} disabled={busy}
          onChange={() => void change({ op:'settings',projectId:active,recall:!current.recall,personal:current.personal })}/>
          Automatically recall relevant project sources</label>
        {memory?.sharing?<p>Manage shared sources in Settings → Memory.</p>:<label><input type="checkbox" checked={current.personal} disabled={busy}
          onChange={() => void change({ op:'settings',projectId:active,recall:current.recall,personal:!current.personal })}/>
          Also include approved personal memory</label>}
      </div></>}
    <div className="time-buttons"><span>Main path · {chat.mainId ? nameOf(l.canvas.items.get(chat.mainId)) : 'None'}</span>
      <button disabled={!tip || busy} onClick={() => void change({ op:'main',conversationId:chat.id,tip:tip!.id })}>Use selected reply as main tip</button>
      <button disabled={busy} onClick={() => void change({ op:'main',conversationId:chat.id,tip:null })}>Keep search-only</button></div>
    <p>Only the designated path and its direct extensions qualify for automatic excerpts. Selecting a branch leaves this setting unchanged.</p>
    <div className="time-buttons"><input aria-label="Project name" placeholder="New project" maxLength={160} value={name} onChange={e => write(e.target.value)}/>
      <button disabled={!name.trim() || busy} onClick={() => void change({ op:'create',name })}>Create project</button></div>
    <div className="time-buttons">
      <select aria-label="Move to project" value={next} onChange={e => pick(e.target.value)}><option disabled value="">Move to…</option>
        {info!.projects.filter(p => p.id!==active).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
      <button disabled={!chosen.length || !next || busy} className="primary" onClick={() => void change({ op:'move',projectId:next,chats:chosen })}>
        Move {chosen.length} selected</button>
    </div>
    <p>The destination’s permissions apply immediately. Approved memories stay approved.
      Eligible GBrain records transfer automatically, including between servers. Follow progress in Transfers.</p>
    {notice && <p role="status">{notice}</p>}
    {selected.size===maxMoveChats && <p role="status">You can move up to {maxMoveChats.toLocaleString()} conversations at a time.</p>}
    {w.conversations.filter(c => c.projectId===active).map(c => <label key={c.id}>
      <input type="checkbox" checked={selected.has(c.id)} disabled={busy || selected.size===maxMoveChats && !selected.has(c.id)}
        onChange={() => select(selected.has(c.id) ? chosen.filter(id => id!==c.id) : [...chosen,c.id])}/>{c.title}</label>)}
  </div>
}

function Find({ library:l }:Props) {
  const [query,write] = useState('')
  const [chat,choose] = useState('')
  const [model,modelFilter] = useState('')
  const [author,by] = useState('')
  const [since,from] = useState('')
  const [until,to] = useState('')
  const [results,show] = useState<SearchResult>()
  const [notice,tell] = useState('')
  const w = l.workspace
  const lookup=useRef(0)
  async function search(offset=0) {
    if (!query.trim()) return
    const token=++lookup.current
    try {
      const end = new Date(until+'T00:00')
      end.setDate(end.getDate()+1)
      const response = unwrap(await window.chatlas.search({ projectId:l.active,query,offset,...(chat && { conversationId:chat }),
        ...(author && { author }),...(model && { model }),...(since && { since:+new Date(since+'T00:00') }),...(until && { until:+end }) }))
      if(token!==lookup.current)return
      show(offset && results ? { ...response,matches:[...results.matches,...response.matches] } : response)
    } catch (e) { w.report(e) }
  }
  return <><form className="work-bar" onSubmit={e => { e.preventDefault(); void search() }} onChange={() => {lookup.current++;show(undefined)}}>
    <input autoFocus type="search" value={query} aria-label="Search project content" placeholder="Phrase or exact text" maxLength={256} onChange={e => write(e.target.value)}/>
    <select aria-label="Filter by conversation" value={chat} onChange={e => choose(e.target.value)}><option value="">All conversations</option>
      {w.conversations.filter(c => c.projectId===l.active).map(c => <option key={c.id} value={c.id}>{c.title}</option>)}</select>
    <input aria-label="Filter by author" value={author} placeholder="Author or role" onChange={e => by(e.target.value)}/>
    <input aria-label="Filter by model" value={model} placeholder="Model ID" onChange={e => modelFilter(e.target.value)}/>
    <label>From<input type="date" value={since} onChange={e => from(e.target.value)}/></label>
    <label>To<input type="date" value={until} onChange={e => to(e.target.value)}/></label>
    <button className="primary" disabled={!query.trim()}><Search/>Find</button></form>
    <div className="work-body">
      {results && <p>{results.matches.length} matches · {results.engine}</p>}
      {results?.matches.map(m => <div key={m.source.id} className="match">
        <strong>{m.title}</strong> · {[m.author,m.provider,m.model!==m.provider&&m.model,
          new Date(m.at).toLocaleDateString()].filter(Boolean).join(' · ')}
        <pre>{m.snippet}</pre>
        <button onClick={() => l.locate(m.source)}>Open source</button>
      </div>)}
      {results?.more && <button onClick={() => void search(results.matches.length)}>More results</button>}
    </div>
    <footer><span>{notice || 'Local index · ' + l.info!.engine}</span>
      <button onClick={() => void window.chatlas.rebuild(undefined).then(unwrap)
        .then(fts => tell(fts ? 'FTS5 rebuilt and verified' : 'Literal index rebuilt')).catch(w.report)}>Rebuild index</button>
    </footer></>
}

function Memories({ library:l }:Props) {
  const w = l.workspace
  const source = l.source
  const memory = l.info!.memories.find(m => m.id===source?.id)
  const ref = source?.kind==='memory' ? undefined : source
  const item = ref && l.canvas.items.get(ref.id)
  const [old,edit] = useState<Memory|undefined>()
  const [text,write] = useState(item ? ('text' in item ? item.text : item.body).slice(0,8000) : '')
  const [kind,select] = useState<Memory['kind']>(item && 'debate' in item && item.debate?'decision':'fact')
  const active=l.info?.activeMemory
  const [personal,setPersonal] = useState(!!active?.global&&!!active.sharing)
  const [accepted,confirm] = useState(false)
  const [busy,setBusy] = useState(false)
  async function save(forget?:Memory) {
    setBusy(true)
    const fields = { kind,text,scope:personal ? 'personal' as const:'project' as const,accepted }
    try {
      unwrap(await window.chatlas.memory(forget ? { op:'forget',id:forget.id,revision:forget.revision,conversationId:forget.conversationId } :
        old ? { op:'correct',conversationId:old.conversationId,id:old.id,revision:old.revision,sources:old.sources,...fields } :
        { op:'remember',conversationId:l.canvas.chat,sources:ref ? [ref] : [],...fields }))
      edit(undefined); write(''); confirm(false)
      await l.refresh()
    } catch (e) { w.report(e) }
    finally { setBusy(false) }
  }
  const all = l.info!.memories
  return <div className="work-body">
    <p>Memory stays separate from the transcript. Review a fact or decision to make it eligible for recall. Forgetting suppresses recall and keeps the original conversation.</p>
    <div className="time-buttons"><select aria-label="Memory type" value={kind} onChange={e => select(e.target.value as Memory['kind'])}>
      {memoryKinds.map(k => <option key={k}>{k}</option>)}</select>
      <label><input type="checkbox" checked={personal} disabled={active?.mode==='isolated'||active?.sharing&&(active.global||!active.personal)}
        onChange={() => setPersonal(!personal)}/>Personal · Available to authorized projects</label>
      {!['proposal','unresolved'].includes(kind) && <label><input type="checkbox" checked={accepted} onChange={() => confirm(!accepted)}/>
        I verified this for recall</label>}</div>
    {item && !old && <p>Source · {nameOf(item)}</p>}
    <textarea rows={3} aria-label="Memory text" value={text} maxLength={8000} onChange={e => write(e.target.value)}/>
    <div className="time-buttons"><button className="primary" disabled={busy || !text.trim()} onClick={() => void save()}>
      {old ? 'Save correction' : 'Remember'}</button>
      {old && <button onClick={() => { edit(undefined); write(''); confirm(false) }}>Cancel correction</button>}</div>
    {(memory ? [memory,...all.filter(m => m!==memory)] : all).map(m => <div key={m.id} className="match">
      <strong>{m.kind} · v{m.revision}</strong> · {m.status} · {m.scope} · {new Date(m.effectiveAt).toLocaleDateString()}
      <pre>{m.text}</pre>
      <div className="time-buttons">{m.sources.map(s => <button key={s.id} onClick={() => l.locate(s)}>Open source</button>)}
        {m.status==='transferred'?<small>Transferred to GBrain · read-only history</small>:<>
          <button onClick={() => { edit(m); write(m.text); select(m.kind); setPersonal(m.scope==='personal'); confirm(false) }}>Correct</button>
          <button disabled={busy} onClick={() => void save(m)}>Forget</button></>}</div>
    </div>)}
  </div>
}

function Archive({library:l}:Props) {
  const [page,showPage]=useState<RecoveryPage>()
  const [entry,show]=useState<Unsupported>()
  const [chat,scope]=useState(l.source?.conversationId??'')
  const [batch,filter]=useState('')
  const [reason,because]=useState('')
  const [parent,follow]=useState('')
  const [offset,jump]=useState(0)
  const [search,find]=useState('')
  const [focus,inspect]=useState(l.source?.id)
  const [selection,setRange]=useState<{start:number;end:number}>()
  const projectId=l.active
  useEffect(()=>{
    let active=true
    const wait=setTimeout(()=>void window.chatlas.recovery({projectId,chat:chat||undefined,offset,search,batch,reason,parent})
      .then(unwrap).then(result=>{if(active)showPage(result)}).catch(l.workspace.report),search?180:0)
    return ()=>{active=false;clearTimeout(wait)}
  },[projectId,chat,batch,reason,parent,offset,search])
  useEffect(()=>{
    let active=true
    setRange(undefined);show(undefined)
    if(focus)void window.chatlas.recovery({projectId,id:focus,offset:0}).then(unwrap)
      .then(result=>{if(active)show(result.items[0])}).catch(l.workspace.report)
    return ()=>{active=false}
  },[focus,projectId])
  async function transfer() {
    if(!entry?.chat||!selection)return
    try {
      const next=unwrap(await window.chatlas.transfer({conversationId:entry.chat,archive:true,confirmed:true,...selection,
        source:{id:entry.id,revision:0}}))
      l.canvas.change([next.source],next.conversationId+'/continue')
      l.close()
      await l.workspace.open(next.conversationId)
    } catch(e) {l.workspace.report(e)}
  }
  const reset=()=>{jump(0);inspect(undefined);follow('')}
  return <div className="work-body import-wizard">
    <div><h2>Recovery</h2><p>These replies have missing or disputed links. They stay out of automatic model context.
      Find whole archived chats with the sidebar’s Archived filter.</p></div>
    <div className="time-buttons">
      <input type="search" aria-label="Search Recovery" value={search} maxLength={256} placeholder="Search messages or titles"
        onChange={e=>{reset();find(e.target.value)}}/>
      <select aria-label="Recovery conversation" value={chat} onChange={e=>{reset();scope(e.target.value);because('')}}>
        <option value="">All chats in project</option>
        {l.workspace.conversations.filter(c=>c.projectId===projectId).map(c=><option key={c.id} value={c.id}>{c.title}</option>)}
      </select>
      <select aria-label="Import receipt" value={batch} onChange={e=>{reset();filter(e.target.value);because('')}}>
        <option value="">All imports</option>
        {page?.batches.filter(Boolean).map(v=><option key={v} value={v}>{v.slice(0,12)}</option>)}
      </select>
      <select aria-label="Recovery reason" value={reason} onChange={e=>{reset();because(e.target.value)}}>
        <option value="">All reasons</option>
        {page?.reasons.map(r=><option key={r.reason} value={r.reason}>{r.reason} ({r.count})</option>)}
      </select>
    </div>
    {parent&&<button className="import-jump" onClick={reset}>Showing known follow-ups · Clear filter</button>}
    {entry&&<section className="import-section">
      <div className="import-heading"><h3>{entry.title}</h3><button onClick={()=>inspect(undefined)}>Close message</button></div>
      <p>{entry.provider||'Legacy import'} · {entry.role} · {entry.reason} · {new Date(entry.at).toLocaleString()}</p>
      <p>{entry.batch?'Receipt '+entry.batch.slice(0,12):'This older import did not keep its original parent links.'}
        {entry.parent&&' · Original parent '+entry.parent}</p>
      {entry.text?<><textarea readOnly rows={6} aria-label="Recovery message" value={entry.text} onSelect={e=>
        setRange({start:e.currentTarget.selectionStart,end:e.currentTarget.selectionEnd})}/>
        <button disabled={!selection||selection.start===selection.end||selection.end-selection.start>200000}
          onClick={()=>void transfer()}>Copy reviewed selection to a new chat</button>
        {selection&&selection.end-selection.start>200000&&<p>Choose an excerpt up to 200,000 characters.</p>}</>:
        <p>No readable text was retained for this entry.</p>}
      {!!entry.children&&<button onClick={()=>{jump(0);find('');because('');filter('');scope(entry.chat!);follow(entry.source!);inspect(undefined)}}>
        Show {entry.children} known follow-ups</button>}
    </section>}
    {page&&<div className="time-buttons"><strong>{page.total.toLocaleString()} messages</strong>
      {page.total>50&&<><button disabled={!offset} onClick={()=>jump(offset-50)}>Previous</button>
        <span>{offset+1}–{offset+page.items.length}</span><button disabled={offset+50>=page.total} onClick={()=>jump(offset+50)}>Next</button></>}
    </div>}
    {page?.items.map(row=><button className="recovery-row" key={row.id} aria-pressed={row.id===focus}
      onClick={e=>{inspect(row.id);e.currentTarget.closest('.work-body')?.scrollTo({top:0})}}>
      <strong>{row.title} · {row.role}</strong><span>{row.provider||'Legacy import'} · {row.reason} · {row.text.slice(0,100)}</span></button>)}
  </div>
}

const pages: Record<DataTab, string> = {
  Projects: 'Projects', Search: 'Search', Memory: 'Memories', Import: 'Import', Transfers: 'Transfers',
  Export: 'Export', Archive: 'Recovery', Trash: 'Trash', Delete: 'Delete'
}
export function DataSettings({ library:l, ...control }:Props & PinControl) {
  const { info,tab,workspace:w } = l
  return <div className="work-dialog materials data-dialog">
    <nav aria-label="Data pages">
      {(Object.keys(pages) as DataTab[]).map(t => (!['Transfers','Projects'].includes(t) || w.host?.mode === 'standalone') &&
        <button key={t} aria-pressed={tab === t} onClick={() => { if (tab !== t) l.open(t) }}>{pages[t]}</button>)}
    </nav>
    {w.issue && <button role="alert" onClick={() => w.setIssue(null)}>{issues[w.issue]}<X/></button>}
    {info && info.active===l.active && (tab==='Projects' && w.host?.mode==='standalone' ? <Projects library={l}/> : tab==='Search' ? <Find key={l.version} library={l}/> :
      tab==='Memory' ? <KnowledgePanel library={l} {...control} key={l.canvas.chat+'/'+l.active+'/'+l.version} native={<Memories library={l}/>}/> :
      tab==='Archive' ? <Archive library={l}/> :
      tab==='Trash' ? <ConversationTrash key={l.active} library={l}/> :
      tab==='Delete' ? <RemovalReview key={l.canvas.chat} library={l} target={l.canvas.chat} back={l.close}/> :
      tab==='Transfers' ? <TransferCenter library={l}/> :
      tab==='Import' ? <ImportArchive key={l.review?.progress.operation} library={l}/> :
        <ExportArchive project={l.active} workspace={w}/>)}
  </div>
}
