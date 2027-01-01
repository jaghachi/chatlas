import { useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, BrainCircuit, ChevronLeft, ChevronRight, CircleOff, Folder, GitBranch,
  MessageSquare, NotebookText, Search, UserRound, X } from 'lucide-react'
import type { ContextBudget, ContextInput, Message, Preview, Snapshot, TurnRequest } from '../../../core/contracts'
import { useRecorded } from './RecordedMemory'
import { unassigned, type MemoryMapInfo, type RecallPlan } from '../../../core/library'
import { inputBudget } from '../../../core/capabilities'
import { draftContext, planDraft, useRecallEstimate } from './useDraftPlan'
import { Modal } from './Controls'
import { contextRows, projectRows, recallRows, skippedRows, type MapRow } from './memoryDiagram'
import type { LibraryPanel, MapView } from './useLibrary'
import { KnowledgePanel, type PinControl } from './KnowledgePanel'
import './MemoryMap.css'

interface Props extends PinControl {
  library:LibraryPanel; snapshot:Snapshot; view:MapView; preview?:Preview
  request:TurnRequest; budget?:ContextBudget; projectOnly:boolean
}
type Locate = (node:{id:string;conversationId:string})=>void
type Scope = MemoryMapInfo & {current:string}
interface BoardProps {
  info:Scope; locate?:Locate; target:string; title:string; description:string
  inputs?:{ messages:ContextInput[]; reasons?:string[]; recall?:RecallPlan }
}
const icons = {memory:NotebookText,personal:UserRound,path:GitBranch,context:MessageSquare,skipped:CircleOff}
const pageSize = 6

// Each column has its own coordinate system. Cards stay readable as the
// viewport changes width, and the lines always meet their vertical centers.
function Connections({rows,selected,origins}:{rows:MapRow[];selected:MapRow;origins?:number[]}) {
  return <svg className="mm-lines" aria-hidden="true" viewBox={'0 0 100 '+rows.length*100} preserveAspectRatio="none">
    {rows.map((row,i)=>{
      const y=i*100+50
      const start=origins ? origins[i]! : y
      const end=origins ? y : rows.length*50
      return <path key={row.id} data-active={selected===row} data-muted={!!row.inactive}
        vectorEffect="non-scaling-stroke" d={'M0 '+start+' C50 '+start+' 50 '+end+' 100 '+end}/>
    })}
  </svg>
}

function SourceLinks({row,locate}:{row:MapRow;locate:Locate}) {
  const [index,pick]=useState(0)
  const links=row.links
  if (!links?.length)return null
  return <div className="mm-links">
    {links.length>1 && <label>Source <input type="number" aria-label="Source number" value={index+1} min={1}
      max={links.length} onChange={e=>pick(Math.max(0,Math.min(links.length-1,Math.trunc(Number(e.target.value))-1)))}/>
      {' of '+links.length}</label>}
    <button className="secondary" onClick={()=>locate(links[index]!)}>
      {row.label==='Main path'?'Show main reply':'Show on canvas'}<ArrowUpRight/>
    </button>
  </div>
}

function Diagram({rows,selected,select,title,target,locate}:{rows:MapRow[];selected:MapRow;select:(row:MapRow)=>void;
  title:string;target:string;locate?:Locate}) {
  const groups:{first:number;count:number;row:MapRow}[]=[]
  for (const [index,row] of rows.entries()) {
    const last=groups.at(-1)
    if(last?.row.origin===row.origin)last.count++
    else groups.push({first:index,count:1,row})
  }
  const origins=groups.flatMap(g=>Array<number>(g.count).fill((g.first+g.count/2)*100))
  const Icon=icons[selected.kind]
  const blocked=rows.every(r=>r.inactive)
  return <div className="mm-body">
    <div className="mm-canvas">
      <div className="mm-diagram">
        <div>{groups.map(({first,count,row})=><div className="mm-origin" style={{height:count*100}} key={first}>
          <button title={row.from} data-current={row.origin===selected.origin} onClick={()=>select(row)}>
            {row.kind==='personal'?<UserRound/>:<MessageSquare/>}<span>{row.from}</span>
          </button>
        </div>)}</div>
        <Connections rows={rows} selected={selected} origins={origins}/>
        <div>{rows.map(row=>{
          const Mark=icons[row.kind]
          return <div className="mm-slot" key={row.id}>
            <button className="mm-node" data-kind={row.kind} aria-pressed={row===selected} onClick={()=>select(row)}>
              <span><Mark size={14}/>{row.label}</span>
              <span>{row.text.slice(0,260)}</span>
            </button>
          </div>
        })}</div>
        <Connections rows={rows} selected={selected}/>
        <div className="mm-target" data-blocked={blocked}>
          <span>{blocked?<CircleOff size={16}/>:<BrainCircuit size={16}/>}{target}</span>
          <strong title={title}>{title}</strong>
        </div>
      </div>
    </div>
    <section className="mm-inspector" aria-label="Source details" key={selected.id}>
      <div className="mm-label"><Icon size={16}/>{selected.label}</div>
      {selected.note && <small>{selected.note}</small>}
      <p className="mm-quote">{selected.text}</p>
      <h3>From</h3><p>{selected.from}</p>
      <h3>{selected.kind==='skipped'?'Why omitted':'How it works'}</h3>
      <p>{selected.reason}</p>
      {locate && <SourceLinks row={selected} locate={locate}/>}
    </section>
  </div>
}

function Board({info,locate,title,target,description,inputs}:BoardProps) {
  const [filter,change]=useState('')
  const [search,write]=useState('')
  const [page,go]=useState(0)
  const [picked,select]=useState<string>()
  const groups=useMemo(()=>{
    if (inputs) {
      const recall=recallRows(inputs.recall,info)
      const context=contextRows(inputs.messages,info.current,inputs.reasons)
      const skipped=skippedRows(inputs.recall)
      return [{name:'Recalled',rows:recall},{name:'Chat context',rows:context},
        {name:'Omitted',rows:skipped,count:inputs.recall?.omitted.length}]
    }
    const rows=projectRows(info)
    return [{name:'All',rows},{name:'Saved',rows:rows.filter(row=>row.kind==='memory')},
      ...(info.project.personal?[{name:'Personal',rows:rows.filter(row=>row.kind==='personal')}]:[]),
      {name:'Main paths',rows:rows.filter(row=>row.kind==='path')}]
  },[info,inputs])
  const group=groups.find(g=>g.name===filter) ?? groups.find(g=>g.rows.length) ?? groups[0]!
  const query=search.trim().toLowerCase()
  const rows=query ? group.rows.filter(row=>[row.from,row.label,row.text].some(v=>v.toLowerCase().includes(query))) : group.rows
  const start=Math.min(page,Math.max(0,Math.ceil(rows.length/pageSize)-1))*pageSize
  const slice=rows.slice(start,start+pageSize)
  const selected=slice.find(r=>r.id===picked) ?? slice[0]
  const skipped=group.name==='Omitted'
  const empty=query?'No matching sources.':inputs?
    group.name==='Chat context'?'No earlier messages or attached context.':skipped?'No recall candidates were omitted.':'No recalled items for this request.':
    info.project.id===unassigned?'Check Draft or Reply for the context of this conversation.':
    group.name==='Main paths'?'Select a reply and choose Use selected reply as main tip in Project settings.':
    'No sources in this view. Use Remember on a card or message to save a fact, preference or decision.'
  return <>
    <div className="mm-toolbar">
      <div className="mm-filters">{groups.map(g=><button key={g.name} aria-pressed={g===group}
        onClick={()=>{change(g.name);go(0);select(undefined);write('')}}>{g.name}<span>{g.count ?? g.rows.length}</span></button>)}</div>
      <label className="mm-search"><Search size={15}/><input type="search" value={search}
        aria-label="Filter map" placeholder="Filter map" onChange={e=>{write(e.target.value);go(0)}}/></label>
    </div>
    <p className="mm-description">{description}</p>
    {selected ? <Diagram key={group.name+start} rows={slice} selected={selected} select={r=>select(r.id)} locate={locate}
      title={title} target={skipped?'Omitted':target}/> : <Empty text={empty}/>}
    <div className="mm-bottom">
      <span>{skipped?'Dashed lines show omitted candidates.':slice.some(r=>r.inactive)?
        'Dashed lines indicate inactive sources.':'Select a card to inspect its contents.'}</span>
      {rows.length>pageSize && <div>
        <button className="icon" aria-label="Previous sources" disabled={!start} onClick={()=>go(start/pageSize-1)}><ChevronLeft/></button>
        {start+1}–{start+slice.length} of {rows.length}
        <button className="icon" aria-label="Next sources" disabled={start+slice.length>=rows.length}
          onClick={()=>go(start/pageSize+1)}><ChevronRight/></button></div>}
    </div>
  </>
}

function Empty({text}:{text:string}) {
  return <div className="mm-empty" role="status"><BrainCircuit size={30}/><p>{text}</p></div>
}

function Draft({info,locate,props}:{info:Scope;locate:Locate;props:Props}) {
  const {snapshot,request,projectOnly,budget,library}=props
  const materials=library.canvas.versions
  const saved=library.workspace.savedSummaries
  const {plan,status}=useRecallEstimate({snapshot,request,projectOnly,budget,materials,saved,
    recallActive:(library.info?.activeMemory?.automatic??info.project.recall) ? info.project.revision : undefined})
  const available=!!budget && inputBudget(budget)>0
  const messages=useMemo(()=>{
    if(snapshot.live)return
    try {
      const context=draftContext(snapshot.messages,request,snapshot.view,materials)
      if (!available) return [...context.inputs.slice(0,-1),...context.evidence,context.inputs.at(-1)!]
      return planDraft(context,budget,saved).messages
    } catch { return }
  },[snapshot,request,materials,budget,available,saved])
  if(snapshot.live)return <Empty text="Wait for the current reply to finish to estimate the next draft."/>
  if(!messages)return <Empty text="Check the main draft’s linked inputs before estimating its context."/>
  if(!available)return <Board info={info} locate={locate} title={messages.at(-1)?.content.trim() || 'Empty branch draft'}
    target="Selection" inputs={{messages}} description="Selected chat sources before summarization. Choose a ready model to estimate recall and the final context."/>
  if(status==='loading')return <Empty text="Checking this draft against project memory…"/>
  const statusText=plan?.pending?'GBrain recall runs at preview or send. This estimate is local.':status==='off'?'Automatic recall is off for this draft.':status==='error'?
    'Recall estimate unavailable. Check the context preview.':projectOnly?'The agent can use project memory only.':
    'Recall uses the prompt and up to three recent messages on this branch.'
  return <Board info={info} locate={locate} title={messages.at(-1)?.content.trim() || 'Empty branch draft'} target="Draft estimate"
    inputs={{messages,recall:plan}} description={statusText+' Preview context confirms the final inputs.'}/>
}

function Reply({info,locate,message}:{info:Scope;locate:Locate;message:Message}) {
  const {sent,reveal}=useRecorded(info.current,message.id)
  if(!sent)return <Empty text={sent===null?'No accessible input record for this reply.':'Reading recorded inputs…'}/>
  return <>{reveal}<Board info={info} locate={locate} inputs={sent} target={'Prompt for #'+message.ordinal}
    title={sent.messages.at(-1)?.content || 'Prompt'}
    description={'Inputs recorded for '+sent.route.model+' when this reply was requested. Later edits to memory do not change this record.'}/></>
}

export function MemoryMap(props:Props) {
  const {snapshot,library:l,view,preview}=props
  const {id,selectedId}=snapshot.conversation
  const {tab}=view
  const [info,setInfo]=useState<Scope|null>()
  const connected=l.workspace.connected
  const live=!!snapshot.live
  const localView=tab!=='Knowledge'
  useEffect(()=>{
    let active=true
    setInfo(undefined)
    if(connected&&localView)window.chatlas.memoryMap(id).then(result=>{
      if(active)setInfo(result.ok && result.value.project.id===l.active ? {...result.value,current:id}:null)
    },()=>{if(active)setInfo(null)})
    return ()=>{active=false}
  },[id,l.active,l.version,connected,live,localView])
  const replies=useMemo(()=>snapshot.messages.filter(m=>m.role==='assistant' && m.status==='completed' && !m.restricted).reverse(),[snapshot.messages])
  const answer=replies.find(m=>m.id===(view.answer ?? selectedId)) ?? replies[0]
  const close=()=>l.showMap(undefined)
  const locate:Locate=node=>{close();l.locate(node)}
  const exact=tab==='Preview'
  const active=l.info?.activeMemory
  const external=active?.provider==='gbrain'
  const project=info?.project
  const noPath=info?.chats.filter(c=>!c.mainId && c.id!==id).length
  const projectDescription=external?'Local main paths show conversation ancestry. Open Knowledge for GBrain facts and relationships.':
    active?.provider==='disabled'?'Memory is disabled. Main paths remain local.':
    project?.id===unassigned?active?.sharing?'Global conversations contribute to Personal memory. Preview a draft to see the authorized sources used.':
      'Unassigned is private. Create a project and move chats into it for cross-chat recall.':
    'Saved memories and main paths belong to this project. Personal memory is '+(project?.personal?'available.':'off.')+
    (noPath?' '+noPath+(noPath===1?' other chat has':' other chats have')+' no main path for automatic excerpts.':'')+
    (info?.truncated?' Showing the first 1,000 saved entries.':'')
  return <Modal className="memory-map" label="Memory map" close={close}>
    <header>
      <h2><BrainCircuit size={20}/>Memory map</h2>
      {exact?<strong>Context preview</strong>:<div className="mm-tabs">
        {l.workspace.host?.mode==='standalone' && <button aria-pressed={tab==='Knowledge'} onClick={()=>l.showMap({tab:'Knowledge'})}>Knowledge</button>}
        {(['Project','Draft','Reply'] as const).map(name=><button key={name} aria-pressed={name===tab}
          onClick={()=>l.showMap({...view,tab:name})}>{name}</button>)}
      </div>}
      <button className="icon" aria-label="Close memory map" onClick={close}><X/></button>
    </header>
    {tab==='Knowledge'&&connected&&l.info?.active===l.active?<KnowledgePanel map library={l} pin={props.pin} pins={props.pins}/>:
      !connected || !info || !project ? <Empty text={!connected || info===null?'Project data unavailable. Reopen the map after reconnecting.':'Reading project sources…'}/> :
      <>
        <div className="mm-scope">
          <Folder size={16}/><strong title={project.name}>{project.name}</strong>
          {tab==='Reply' && answer ? <select aria-label="Recorded reply" value={answer.id}
            onChange={e=>l.showMap({tab,answer:e.target.value})}>
            {replies.map(m=><option key={m.id} value={m.id}>#{m.ordinal} · {m.text.slice(0,80)}</option>)}
          </select> : tab==='Knowledge'?<span>GBrain</span>:tab==='Project' ? <span>Automatic recall {(active?.automatic??project.recall)?'on':'off'}</span> :
            <span>{exact?'Planned inputs':tab==='Reply'?'Recorded inputs':'Main branch draft'}</span>}
          {!exact && <div><button onClick={()=>{close();l.open('Memory')}}>Manage memory</button>
            {l.workspace.host?.mode==='standalone' && <button onClick={()=>{close();l.open('Projects')}}>Project settings</button>}</div>}
        </div>
        {tab==='Project' ? <Board info={{...info,project:{...info.project,recall:!external&&(active?.automatic??project.recall)},
            memories:external||active?.provider==='disabled'?[]:info.memories}} locate={locate} title={project.name} target="Project" description={projectDescription}/> :
          tab==='Draft' ? <Draft info={info} locate={locate} props={props}/> :
          tab==='Reply' ? (answer ? <Reply key={answer.id} info={info} locate={locate} message={answer}/> :
            <Empty text="There are no completed replies to inspect in this chat yet."/>) :
          preview && !preview.summaryRequests ? <Board info={info} inputs={preview} target="Preview"
            title={preview.messages.at(-1)?.content || 'Empty prompt'} description={'Planned inputs for '+preview.route.model+'. No request has been sent from this map.'}/> :
          <Empty text="This preview is no longer available."/>}
      </>}
  </Modal>
}
