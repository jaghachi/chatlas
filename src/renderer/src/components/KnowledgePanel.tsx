import { useState } from 'react'
import { ArrowLeft, ArrowRight, BrainCircuit, FileText, Network, Pin, Search } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import type { ExternalPin } from '../../../core/library'
import type { Feature, Knowledge, KnowledgeItem, MemoryAction, MemoryBrowse, MemoryResult } from '../../../core/memory'
import { unwrap } from '../workspace'
import type { LibraryPanel } from './useLibrary'
import './KnowledgePanel.css'

export interface PinControl { pins:ExternalPin[];pin:(ref:ExternalPin)=>void }
type Props=PinControl & {library:LibraryPanel;map?:boolean}
type FactKind='preference'|'fact'|'decision'
const asKind=(s?:string):FactKind=>s==='preference'||s==='decision'?s:'fact'
const ref=({source:{id,revision}}:KnowledgeItem)=>({id,revision})
const outcomes:Record<MemoryResult['state'],string>={
  saved:'Saved.',duplicate:'GBrain already has this fact. No duplicate was created.',
  withdrawn:'Withdrawn. The original conversation remains in Chatlas.',pending:'Pending. See Settings → Memory → Transfer for progress.',
  skipped:'Skipped. No new record was written.',review:'Held for review by GBrain.'
}
const searchModes={list:'Active facts',hybrid:'Hybrid search',keyword:'Keyword search',pack:'Entity context',
  changes:'Recent changes',synthesize:'Ask GBrain'}
type SearchMode=keyof typeof searchModes
const requirements:Record<SearchMode,Feature>={list:'facts',hybrid:'pages',keyword:'keyword',
  pack:'contextPack',changes:'changes',synthesize:'synthesis'}
type SearchInput=Omit<MemoryBrowse,'conversationId'>
interface View {input:SearchInput;data:Knowledge;center?:KnowledgeItem;selected?:string}

function NetworkView({view,pick}:{view:View;pick:(id:string)=>void}) {
  const {center,data,selected}=view
  const related=new Map(data.items.map(i=>[i.source.remoteId,i]))
  const links=(data.links??[]).flatMap(l=>{
    const outward=related.has(l.to)
    const other=related.get(outward?l.to:l.from)
    return other?[{other,outward,label:l.kind}]:[]
  })
  function tile(item:KnowledgeItem){
    const {source}=item
    return <button key={source.id} aria-pressed={source.id===selected} className="knowledge-node" onClick={()=>pick(source.id)}>
      <strong>{source.entity||source.category||source.remoteId}</strong>
      {source.branch&&<small>{source.branch==='main'?'Main reply':source.branch==='unranked'?'Alternative · no main selected':'Alternative reply'}</small>}
      <span>{item.text}</span></button>
  }
  return <div className="mm-canvas">
    {center && links.length ? <div className="knowledge-graph">
      {tile(center)}
      <svg viewBox={'0 0 100 '+links.length*120} preserveAspectRatio="none" aria-hidden="true">
        {links.map(({other},i)=>{
          const mid=links.length*60,y=i*120+60
          return <path key={i} d={'M0 '+mid+' C50 '+mid+' 50 '+y+' 100 '+y} vectorEffect="non-scaling-stroke"
            stroke={selected===other.source.id||selected===center.source.id?'var(--accent)':'var(--dot)'}/>
        })}
      </svg>
      <div>{links.map(({other,outward,label},i)=><div className="knowledge-edge" key={i}>
        <span>{outward?<ArrowRight size={17}/>:<ArrowLeft size={17}/>} {label}</span>
        {tile(other)}
      </div>)}</div>
    </div>:<div className="knowledge-grid">{center && tile(center)}{data.items.map(tile)}</div>}
    {!data.items.length && <p>{center?'No visible neighbors.':'No active records in these results.'}</p>}
  </div>
}

export function KnowledgePanel(props:Props) {
  const {library:l,pin,pins,map}=props
  const active=l.info!.activeMemory!
  const chat=l.canvas.chat
  const [mode,select]=useState<SearchMode>('list')
  const sources=active.sources??[]
  const [choice,scope]=useState(map&&sources.length>1?'all':sources.find(s=>s.own)?.id??sources[0]?.id)
  const current=sources.find(s=>s.id===choice)
  const hasHistory=l.transfers.status?.hasImports||l.transfers.status?.headline
  const personal=!!current?.personal
  const capabilities=current?.own?active.capabilities:personal?active.personalCapabilities:undefined
  const unsupported=(k:SearchMode)=>choice==='all'?!['list','hybrid','keyword'].includes(k):capabilities?.[requirements[k]]==='unavailable'
  const readOnly=!active.writeDestination||active.capabilities?.writes==='unavailable'
  const [query,ask]=useState('')
  const [since,date]=useState('')
  const [view,show]=useState<View>()
  const [trail,trace]=useState<{input:SearchInput;label?:string}[]>([])
  const [error,fail]=useState(''),[notice,tell]=useState('')
  const [busy,working]=useState(false)
  const [confirm,approve]=useState<MemoryAction>()
  const source=!map && l.source?.kind!=='memory'?l.source:undefined
  const origin=source&&l.canvas.items.get(source.id)
  const [text,write]=useState(origin?('text' in origin?origin.text:origin.body).slice(0,8000):'')
  const [kind,category]=useState<FactKind>('fact')
  const [edit,correct]=useState<KnowledgeItem>()
  const [form,add]=useState(!!origin)
  const [verified,verify]=useState(false)
  const selected=view?.data.items.find(i=>i.source.id===view.selected)??view?.center??view?.data.items[0]
  const approval={conversationId:chat,confirmed:true as const}
  const native=l.info!.memories.filter(m=>m.conversationId===chat && m.status==='accepted' && (m.scope==='project'||active.personal))
  function reset(){
    write('');correct(undefined);add(false);verify(false);approve(undefined)
  }
  async function browse(input:SearchInput,center?:KnowledgeItem,back=false) {
    if(busy)return
    working(true);fail('');tell('');approve(undefined)
    try{
      if(back && input.pin && input.op==='related'){
        center=unwrap(await window.chatlas.memoryBrowse({conversationId:chat,op:'inspect',pin:input.pin})).items[0]
      }
      const data=unwrap(await window.chatlas.memoryBrowse({...input,conversationId:chat}))
      trace(back?trail.slice(0,-1):view && input.pin?[...trail.slice(-7),{input:view.input,
        label:view.center?.source.entity??view.center?.source.remoteId}]:[])
      show({input,center,data,selected:center?.source.id??data.items[0]?.source.id})
    }catch(e){show(undefined);fail(issues[publicIssue(e)])}
    finally{working(false)}
  }
  async function perform(action:MemoryAction){
    if(busy)return
    working(true);tell('');fail('');approve(undefined)
    try{
      const result=unwrap(await window.chatlas.memoryAction(action))
      reset();show(undefined);trace([]);tell(outcomes[result.state])
      await l.refresh()
    }catch(e){fail(issues[publicIssue(e)])}
    finally{working(false)}
  }
  function search(){
    const value=query.trim()||undefined
    const target=choice==='all'?{all:true}:{source:choice}
    if(mode==='changes')return browse({op:'changes',...target,since:+new Date(since+'T00:00')})
    if(mode==='keyword'||mode==='hybrid')return browse({op:'search',mode,...target,query:value})
    return browse({op:mode,query:value,...target})
  }
  function inspect(item:KnowledgeItem){
    const {source:s}=item
    const pinned=pins.some(p=>p.id===s.id && p.revision===s.revision)
    return <div className="knowledge-details" key={s.id}>
      <h3>{item.label}</h3>
      <p>{[sources.find(c=>c.id===s.connection)?.name,s.role==='assistant'?'Assistant reply · unverified':s.role==='user'?'User prompt':s.role,
        s.inference,s.model,s.entity,s.validity,s.trust].filter(Boolean).join(' · ')}</p>
      <pre>{item.text}</pre>
      {item.reason==='GBrain page excerpt' && <small>Showing a matching excerpt. The full eligible page stays in GBrain.</small>}
      <small>{s.provenance||s.remoteId} · revision {s.revision.slice(0,10)}</small>
      <div className="settings-actions">
        {s.origin && <button onClick={()=>{l.showMap(undefined);l.locate(s.origin!)}}>Open source</button>}
        {s.replies&&s.replies.length>1?s.replies.map((r,i)=><button key={r.remoteId} disabled={busy}
          onClick={()=>void browse({op:'exchange',pin:ref(item),reply:r.remoteId})}>
          {r.main?'View main reply':'View alternative '+(s.replies![0]?.main?i:i+1)}</button>):
          s.counterpart&&<button disabled={busy} onClick={()=>void browse({op:'exchange',pin:ref(item)})}>
            {s.role==='assistant'?'View prompt':'View reply'}</button>}
        <button disabled={busy||!pinned&&pins.length>=16} onClick={()=>pin(ref(item))}><Pin/>{pinned?'Unpin':'Pin for this turn'}</button>
        {s.object==='page' && <button disabled={busy} onClick={()=>void browse({op:'inspect',pin:ref(item)})}><FileText/>Inspect page</button>}
        {(s.entity||s.object==='page') && <button disabled={busy} onClick={()=>void browse({op:'related',pin:ref(item)},item)}><Network/>Relationships</button>}
        {!map && s.object==='fact' && item.canCorrect &&
          <button disabled={busy} onClick={()=>{add(true);correct(item);write(item.text);category(asKind(s.category));verify(false);approve(undefined)}}>Correct</button>}
        {!map && s.object==='fact' && item.canForget && <>
          <button disabled={busy} onClick={()=>approve({...approval,op:'forget',pin:ref(item)})}>Forget…</button>
          <button disabled={busy} onClick={()=>approve({...approval,op:'toNative',pin:ref(item),kind:asKind(s.category)})}>Move to Native…</button>
        </>}
        {!map && s.object==='page' && item.canExtract &&
          <button disabled={busy} onClick={()=>approve({...approval,op:'extract',pin:ref(item)})}>Request extraction…</button>}
      </div>
    </div>
  }
  if(!active.writeDestination || l.workspace.host?.mode==='hub')return <div className="work-body"><p>On the workspace owner, save sources in Settings → Connections → GBrain and select them in Memory.</p></div>
  return <div className={'knowledge-panel '+(map?'knowledge-map':'work-body')}>
    <div className="knowledge-header">
      <p><BrainCircuit size={16}/>GBrain · {active.destinations.join(' · ')||'No sources selected for retrieval'} · {active.online}</p>
      <form className="knowledge-search" onSubmit={e=>{e.preventDefault();void search()}}>
        {!!sources.length && <>
        {sources.length>1 && <select aria-label="GBrain memory scope" value={choice} disabled={busy||!!edit||form}
          onChange={e=>{scope(e.target.value);show(undefined);trace([]);approve(undefined);verify(false);select('list')}}>
          <option value="all">All permitted sources</option>
          {sources.map(c=><option key={c.id} value={c.id}>{c.own?c.personal?'Personal':'Own project':'Shared'} · {c.name}</option>)}</select>}
        <select aria-label="GBrain search type" value={mode} disabled={busy}
          onChange={e=>{select(e.target.value as SearchMode);show(undefined);trace([]);approve(undefined)}}>
          {Object.entries(searchModes).map(([k,v])=><option key={k} value={k} disabled={unsupported(k as SearchMode)}>
            {k==='hybrid' && capabilities?.embeddings==='unavailable'?'Page search · no vectors':v}</option>)}
        </select>
        {mode==='changes'?<input type="date" required aria-label="Changes since" value={since} onChange={e=>date(e.target.value)}/>:
          <input type="search" aria-label="Search GBrain" required={mode!=='list'} maxLength={1600} placeholder={mode==='list'?'Optional text filter':mode==='pack'?'Entity slug':'Search this source'}
            value={query} onChange={e=>ask(e.target.value)}/>}
        <button className="primary" disabled={busy||unsupported(mode)||mode!=='changes'&&mode!=='list'&&!query.trim()}><Search/>{mode==='list'?'Load facts':mode==='synthesize'?'Ask GBrain':'Search'}</button>
        </>}
        {!map && <button type="button" disabled={busy||!form&&readOnly} onClick={()=>{reset();add(!form)}}>{form?'Cancel edit':'New memory'}</button>}
      </form>
      {mode==='synthesize' && <small>Asking GBrain sends your question and matching evidence to its configured language model. Verify the generated answer independently.</small>}
      {!map && <small>{readOnly?'Writes unavailable':'New memories go to'} · {active.writeDestination}. Shared sources are read-only.</small>}
      {map && <small>GBrain relationships are inferred or stored links. They do not change branches, canvas connections or access.</small>}
      {view && !!trail.length && <div className="settings-actions">
        <button disabled={busy} onClick={()=>void browse(trail.at(-1)!.input,undefined,true)}><ArrowLeft/>Reload previous results</button>
        <span>{[...trail.map(v=>v.label),view.center?.source.entity??view.center?.source.remoteId].filter(Boolean).join(' → ')}</span>
      </div>}
      {busy && <p role="status">Contacting GBrain…</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {view?.data.degraded && <p>Limited retrieval. Semantic search may be unavailable.</p>}
      {view?.data.notice && <pre>{view.data.notice}</pre>}
      {!!view?.data.cursor && <button disabled={busy} onClick={()=>void browse({op:'changes',source:choice,cursor:view.data.cursor})}>Next changes</button>}
    </div>
    {form && !map && <div className="knowledge-edit">
      <label>{edit?'Correction':'Verified memory'} · {active.global?'Personal':'Project'} · {active.writeDestination}
        <select aria-label="Memory type" value={kind} onChange={e=>category(asKind(e.target.value))}>
          <option value="fact">Fact</option><option value="preference">Preference</option><option value="decision">Decision</option>
        </select></label>
      <textarea aria-label="Memory text" rows={4} maxLength={8000} value={text} onChange={e=>{write(e.target.value);verify(false)}}/>
      <label><input type="checkbox" checked={verified} onChange={()=>verify(!verified)}/>I verified this and approve sending the text and {source&&!edit?'source reference':'conversation ID'} to GBrain.</label>
      <button className="primary" disabled={busy||readOnly||!verified||!text.trim()} onClick={()=>void perform(edit?
        {...approval,op:'correct',pin:ref(edit),text,kind}:{...approval,op:'remember',text,kind,personal:!!active.global,source})}>{edit?'Save correction':'Remember'}</button>
    </div>}
    {confirm && <div className="knowledge-edit" role="group" aria-label="Confirm memory change">
      <p>{confirm.op==='forget'?'Withdraw this fact from GBrain for all clients. Chatlas hides linked evidence from recall. To withdraw a source page too, use Settings → Memory → Transfer.':
        confirm.op==='extract'?'Send this page excerpt to GBrain’s extraction model. This can create new facts available to other clients.':
        confirm.op==='toNative'?'Move this fact into Native and withdraw it from GBrain for all clients. The provider setting stays unchanged.':
        'Send this memory and its source references to GBrain. The Native record becomes read-only after confirmation.'}</p>
      <div className="settings-actions"><button className="primary" disabled={busy} onClick={()=>void perform(confirm)}>Confirm change</button>
        <button onClick={()=>approve(undefined)}>Cancel</button></div>
    </div>}
    {hasHistory&&sources.length>0&&!busy&&!form&&!confirm&&(!view||view.input.op==='list'&&!view.data.items.length&&!view.data.notice)?
      <div className={map?'mm-empty':'knowledge-details'}>
        <BrainCircuit/>
        {view&&<strong>No matching facts</strong>}
        <p>Transferred chats are saved as pages. Use {capabilities?.embeddings==='unavailable'?'Page search':'Hybrid search'} or Keyword search to find them.
          Active facts lists saved facts separately. No query is sent while you type.</p>
        <button onClick={()=>{l.showMap(undefined);l.open('Transfers')}}>View transfers</button>
      </div>:view && map?<div className="mm-body">
      <NetworkView view={view} pick={selected=>show({...view,selected})}/>
      <section className="mm-inspector" aria-label="Knowledge details">{selected && inspect(selected)}</section>
    </div>:view?<>{view.center && inspect(view.center)}
      {view.data.links?.map((link,i)=><p key={i}>{link.from} → {link.kind} → {link.to}</p>)}
      {view.data.items.map(inspect)}
      {!view.data.items.length&&!view.data.notice && <p>No active records found.</p>}</>:
      !busy && <div className={map?'mm-empty':''}><BrainCircuit/><p>{sources.length?'Load facts or search GBrain to inspect current records and follow their sources. No query is sent while you type.':'Choose retrieval sources in Settings → Memory → Preferences.'}</p></div>}
    {!map && !!native.length && <details><summary>Transfer approved Native memories from this chat · {native.length}</summary>
      {native.map(m=><div key={m.id} className="knowledge-details"><strong>{m.kind} · {m.scope}</strong><pre>{m.text}</pre>
        <button disabled={busy||(m.scope==='personal'?active.personalCapabilities:active.capabilities)?.writes==='unavailable'}
          onClick={()=>approve({...approval,op:'toExternal',id:m.id,revision:m.revision})}>Move to GBrain…</button></div>)}</details>}
  </div>
}
