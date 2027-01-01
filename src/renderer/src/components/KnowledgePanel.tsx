import { useState,type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, FileText, Folder, Network, Pin, RefreshCw, Search } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unassigned,type ExternalPin } from '../../../core/library'
import type { MemorySelection,SourceRead } from '../../../core/memoryExplore'
import { MemoryCollection,SourceStatus,count } from './MemoryCollection'
import { useMemoryCollection,readSource } from './useMemoryCollection'
import { ConversationMap } from './ConversationMap'
import type { Feature, Knowledge, KnowledgeItem, MemoryAction, MemoryBrowse, MemoryResult } from '../../../core/memory'
import { unwrap } from '../workspace'
import type { LibraryPanel } from './useLibrary'
import './KnowledgePanel.css'

export interface PinControl { pins:ExternalPin[];pin:(ref:ExternalPin)=>void }
type Props=PinControl & {library:LibraryPanel;map?:boolean;native?:ReactNode}
type FactKind='preference'|'fact'|'decision'
const asKind=(s?:string):FactKind=>s==='preference'||s==='decision'?s:'fact'
const ref=({source:{id,revision}}:KnowledgeItem)=>({id,revision})
const outcomes:Record<MemoryResult['state'],string>={
  saved:'Saved.',duplicate:'GBrain already has this fact. No duplicate was created.',
  withdrawn:'Withdrawn. The original conversation remains in Chatlas.',pending:'Pending. See Settings → Memory → Transfer for progress.',
  skipped:'Skipped. No new record was written.',review:'Held for review by GBrain.'
}
const searchModes={everything:'Everything',list:'Active facts',hybrid:'Hybrid search',keyword:'Keyword search',pack:'Entity context',
  changes:'Recent changes',synthesize:'Ask GBrain'}
type SearchMode=keyof typeof searchModes
const requirements:Record<Exclude<SearchMode,'everything'>,Feature>={list:'facts',hybrid:'pages',keyword:'keyword',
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
  const {library:l,map}=props
  const initial=map?l.map?.browse:l.knowledge
  const [project,choose]=useState(initial?.project??l.active)
  const [folder,file]=useState(initial?.folder)
  const w=l.workspace
  const native=project===l.active&&l.info!.activeMemory?.provider==='native'&&!map
  if(w.host?.mode!=='standalone')return native?props.native:<div className="work-body">Browse GBrain on the workspace owner.</div>
  const folders=Object.entries(w.organizer.folders).filter(([,f])=>project==='all'||(f.projectId??unassigned)===project)
    .sort((a,b)=>a[1].name.localeCompare(b[1].name))
  const picker=<div className="mem-picker">
    <Folder size={16}/>
    <select aria-label="Memory project" value={project} onChange={e=>{choose(e.target.value);file(undefined)}}>
      <option value="all">All my projects</option>
      {l.info!.projects.map(p=><option key={p.id} value={p.id}>{p.name}{p.id===l.active?' · Current':''}</option>)}
    </select>
    {!native&&!!folders.length&&<select aria-label="Memory folder" value={folder??''} onChange={e=>file(e.target.value||undefined)}>
      <option value="">All folders</option>
      <option value="unfiled">Outside folders</option>
      {folders.map(([id,f])=><option key={id} value={id}>
        {project==='all'?(l.info!.projects.find(p=>p.id===(f.projectId??unassigned))?.name??'')+' / ':''}{f.name}</option>)}
    </select>}
  </div>
  if(native)return <><div className="mem-bar">{picker}</div>{props.native}</>
  return <Browser key={project+'/'+folder+'/'+l.version} {...props} picker={picker} selection={{project,folder}}/>
}

function Browser(props:Props&{picker:ReactNode;selection:MemorySelection}) {
  const {library:l,pin,pins,map}=props
  const active=l.info!.activeMemory!
  const chat=l.canvas.chat
  const {project,folder}=props.selection
  const initial=map&&l.map?.browse?.project===project&&l.map.browse.folder===folder?l.map.browse:undefined
  const collection=useMemoryCollection(props.selection,!!map,initial?.query)
  const here=active.provider==='gbrain'&&project===l.active&&!folder
  const [mode,select]=useState<SearchMode>('everything')
  const sources=here?active.sources??[]:collection.inventory?.sources.map(s=>({id:s.connection,name:s.name,own:false,personal:false}))??[]
  const [chosen,scope]=useState<string>()
  const choice=chosen??sources.find(s=>s.own)?.id??sources[0]?.id
  const current=sources.find(s=>s.id===choice)
  const personal=!!current?.personal
  const capabilities=current?.own?active.capabilities:personal?active.personalCapabilities:undefined
  const unsupported=(k:SearchMode)=>k==='everything'?false:!!folder||!choice||
    choice==='all'&&!['list','hybrid','keyword'].includes(k)||!here&&['pack','changes'].includes(k)||
    k!=='synthesize'&&capabilities?.[requirements[k]]==='unavailable'
  const readOnly=!here||!active.writeDestination||active.capabilities?.writes==='unavailable'
  const [query,ask]=useState(initial?.query??'')
  const [answer,answered]=useState<SourceRead>()
  const [checks,checked]=useState<Record<string,SourceRead>>({})
  const [since,date]=useState('')
  const [view,show]=useState<View>()
  const [trail,trace]=useState<{input:SearchInput;label?:string}[]>([])
  const [error,fail]=useState(''),[notice,tell]=useState('')
  const [busy,working]=useState(false)
  const [confirm,approve]=useState<MemoryAction>()
  const source=here&&!map && l.source?.kind!=='memory'?l.source:undefined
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
    }catch(e){fail(issues[publicIssue(e)])}
    finally{working(false)}
  }
  async function perform(action:MemoryAction){
    if(busy)return
    working(true);tell('');fail('');approve(undefined)
    try{
      const result=unwrap(await window.chatlas.memoryAction(action))
      reset();show(undefined);trace([]);tell(outcomes[result.state])
      collection.refresh()
      await l.refresh()
    }catch(e){fail(issues[publicIssue(e)])}
    finally{working(false)}
  }
  function transfers(){l.showMap(undefined);l.open('Transfers')}
  function locate(id:string,message?:string){
    l.close()
    l.showMap({tab:'Knowledge',browse:{project,folder,chat:id,message,query:collection.search.query}})
  }
  function clear(){
    ask('');select('everything');show(undefined);trace([]);answered(undefined);fail('');tell('')
    collection.submit({mode:'everything'})
  }
  async function connectionCheck(){
    const current=collection.view
    if(!current||busy)return
    working(true);fail('');tell('')
    const results:Record<string,SourceRead>={}
    let cursor=0
    const queue=collection.inventory!.sources
    async function worker(){
      while(cursor<queue.length){
        const s=queue[cursor++]!
        try{results[s.connection]=await collection.checkSource(current!,s.connection)}
        catch(e){
          const issue=publicIssue(e)
          if(issue==='changed'){collection.handle(issue);return}
          fail(issues[issue])
        }
      }
    }
    try{
      await Promise.all(Array.from({length:Math.min(3,queue.length)},worker))
      checked(results)
      const summary=Object.values(results)
      if(queue.length>1)tell(summary.length+' of '+count(queue.length,'source')+' verified. Open source details for capabilities.')
      else if(summary[0])tell('GBrain '+summary[0].version+' · '+(summary[0].askUnavailable||'Connection verified.'))
    }finally{working(false)}
  }
  async function search(){
    const value=query.trim()||undefined
    if(mode==='everything'){
      show(undefined);trace([]);answered(undefined);fail('');tell('')
      collection.submit({mode,query:value})
      return
    }
    if(mode==='synthesize'&&collection.view&&choice){
      working(true);fail('');tell('');answered(undefined)
      try{
        const status=checks[choice]??collection.sources[choice]?.result??collection.discovery[choice]?.result??
          await collection.checkSource(collection.view,choice)
        if(status.askUnavailable){fail(status.askUnavailable);return}
        answered(await readSource(collection.view,choice,mode,value))
      }catch(e){fail(issues[publicIssue(e)])}
      finally{working(false)}
      return
    }
    if(!here){
      if(mode==='list'||mode==='keyword'||mode==='hybrid')
        collection.submit({mode:mode==='list'?'facts':mode,connection:choice==='all'?undefined:choice,query:value})
      return
    }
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
  const available=collection.inventory?.sources.length
  const health=choice?(checks[choice]??collection.sources[choice]?.result??collection.discovery[choice]?.result):undefined
  const known=health?.capabilities??collection.inventory?.sources.find(s=>s.connection===choice)?.capabilities
  const askReason=health?.askUnavailable??(known?.synthesis==='unavailable'?
    'Ask GBrain is unavailable for this connection. Search is still available.':'')
  function loadFacts(){
    if(here&&choice){
      select('list');ask('');void browse({op:'list',...(choice==='all'?{all:true}:{source:choice})})
    }else{
      select('list');ask('');collection.submit({mode:'facts',connection:choice==='all'?undefined:choice})
    }
  }
  return <div className={'knowledge-panel '+(map?'knowledge-map':'work-body')}>
    <div className="mem-bar">
      {props.picker}
      {collection.inventory&&<>
        <span className="mem-total">{count(collection.chats.length,'conversation')} · {count(collection.chats.reduce((n,c)=>n+c.count,0),'message')}</span>
        {!!available&&<SourceStatus collection={collection} check={connectionCheck} checks={checks}/>}
      </>}
      <button title="Refresh memories" aria-label="Refresh memories" disabled={busy} onClick={()=>{clear();checked({});collection.refresh()}}><RefreshCw size={14}/></button>
      {map&&<button onClick={()=>{l.showMap(undefined);l.searchKnowledge(project,folder)}}>Manage memory</button>}
    </div>
    <div className="knowledge-header">
      <form className="knowledge-search" onSubmit={e=>{e.preventDefault();void search()}}>
        {mode!=='everything'&&sources.length>1 && <select aria-label="GBrain memory scope" value={choice} disabled={busy||!!edit||form}
          onChange={e=>{scope(e.target.value);show(undefined);trace([]);approve(undefined);verify(false);answered(undefined);fail('')}}>
          {['list','hybrid','keyword'].includes(mode)&&<option value="all">All permitted sources</option>}
          {sources.map(c=><option key={c.id} value={c.id}>{here?(c.own?c.personal?'Personal · ':'Own project · ':'Shared · '):''}{c.name}</option>)}</select>}
        <select aria-label="GBrain search type" value={mode} disabled={busy}
          onChange={e=>{
            const k=e.target.value as SearchMode
            if(!['list','hybrid','keyword'].includes(k)&&choice==='all')scope(undefined)
            select(k);fail('');tell('');approve(undefined);answered(undefined)
            if(k!=='synthesize'){show(undefined);trace([])}
          }}>
          {Object.entries(searchModes).map(([k,v])=><option key={k} value={k} disabled={unsupported(k as SearchMode)}>
            {k==='hybrid' && capabilities?.embeddings==='unavailable'?'Page search · no vectors':v}</option>)}
        </select>
        {mode==='changes'?<input type="date" required aria-label="Changes since" value={since} onChange={e=>date(e.target.value)}/>:
          <input type="search" aria-label="Search GBrain" required={mode!=='list'} maxLength={1600}
            placeholder={mode==='everything'?folder?'Search titles and messages':'Search titles, messages and saved facts':
              mode==='list'?'Optional text filter':mode==='pack'?'Entity slug':mode==='synthesize'?'Ask a question':'Search this source'}
            value={query} onChange={e=>ask(e.target.value)}/>}
        <button className="primary" disabled={busy||!collection.view||unsupported(mode)||mode==='synthesize'&&!!askReason||
          mode!=='changes'&&mode!=='list'&&!query.trim()}><Search/>{mode==='list'?'Load facts':mode==='synthesize'?'Ask GBrain':'Search'}</button>
        {mode==='everything'&&!!sources.length&&!folder&&<button type="button" disabled={busy||!collection.view} onClick={loadFacts}>Load facts</button>}
        {!map && here&&<button type="button" disabled={busy||!form&&readOnly} onClick={()=>{reset();add(!form)}}>{form?'Cancel edit':'New memory'}</button>}
      </form>
      {mode==='synthesize' && <div className="mem-actions">
        <small>{askReason||'Asking GBrain sends your question and matching evidence to its configured answer model.'}</small>
        <button disabled={busy} onClick={connectionCheck}>Check connection</button>
      </div>}
      {answer&&<details open><summary>GBrain answer · verify against its sources</summary><pre>{answer.notice}</pre>
        {answer.items.map(i=><p key={i.source.id}>{i.label} · {i.text}</p>)}</details>}
      <div className="mem-actions mem-subhead">
        {(view||collection.search.query||mode!=='everything')&&<button disabled={busy} onClick={clear}><ArrowLeft/>Show all</button>}
        {collection.search.query&&<small>{count(collection.filtered.length,'conversation')} matching “{collection.search.query}” · GBrain returns limited results</small>}
        {mode==='everything'&&!!available&&available>1&&<small>Search sends your query to {available} permitted GBrain sources.</small>}
        {!here&&<small>Read-only view · Your active chat stays in its project.</small>}
        {!map&&here&&active.writeDestination&&<small>{readOnly?'Writes unavailable':'New memories go to'} · {active.writeDestination}. Shared sources are read-only.</small>}
        {map&&here&&!collection.search.query&&!view&&<small>Transferred chats are saved as pages. Facts are separate.</small>}
        <button onClick={transfers}>View transfers</button>
      </div>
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
    {collection.error&&<p role="alert">{collection.error} <button onClick={collection.refresh}>Refresh</button></p>}
    {view && map?<div className="mm-body">
      <NetworkView view={view} pick={selected=>show({...view,selected})}/>
      <section className="mm-inspector" aria-label="Knowledge details">{selected && inspect(selected)}</section>
    </div>:view?<>{view.center && inspect(view.center)}
      {view.data.links?.map((link,i)=><p key={i}>{link.from} → {link.kind} → {link.to}</p>)}
      {view.data.items.map(inspect)}
      {!view.data.items.length&&!view.data.notice && <p>No active records found.</p>}</>:
      !collection.inventory?!collection.error&&<div className="mem-loading" role="status">Checking transferred conversations…</div>:
      map?<ConversationMap collection={collection} initial={initial} library={l} checks={checks}/>:
      <MemoryCollection key={collection.search.mode+'/'+collection.search.query} collection={collection} folders={l.workspace.organizer.folders}
        locate={locate} onFacts={loadFacts}/>}
    {!map && here && !!native.length && <details><summary>Transfer approved Native memories from this chat · {native.length}</summary>
      {native.map(m=><div key={m.id} className="knowledge-details"><strong>{m.kind} · {m.scope}</strong><pre>{m.text}</pre>
        <button disabled={busy||(m.scope==='personal'?active.personalCapabilities:active.capabilities)?.writes==='unavailable'}
          onClick={()=>approve({...approval,op:'toExternal',id:m.id,revision:m.revision})}>Move to GBrain…</button></div>)}</details>}
  </div>
}
