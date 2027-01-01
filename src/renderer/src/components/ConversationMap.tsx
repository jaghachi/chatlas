import { useEffect,useLayoutEffect,useMemo,useRef,useState } from 'react'
import { ArrowLeft,ArrowUpRight,ChevronLeft,ChevronRight,GitBranch,Layers,Link2,List,Orbit,Sparkles,X } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { overviewLayout,detailLayout,type MapPoint } from '../../../core/memoryLayout'
import type { SourceRead,StoredLink } from '../../../core/memoryExplore'
import { unwrap } from '../workspace'
import { useMessages,type Collection } from './useMemoryCollection'
import { useMemoryTopics } from './useMemoryTopics'
import { MemoryCollection,MessageText,count,memoryDate } from './MemoryCollection'
import { MemorySky,type LayerEdge } from './MemorySky'
import { MapAnalysisPanel,AnalysisResult,type Insight } from './MapAnalysisPanel'
import type { LibraryPanel,MapView } from './useLibrary'
import './ConversationMap.css'

interface Props {
  collection:Collection
  initial?:MapView['browse']
  library:LibraryPanel
  checks:Record<string,SourceRead>
}
type Focus={chat:string;message?:string}
const noLinks:StoredLink[]=[]
const start=()=>({x:0,y:0,zoom:1})

export function ConversationMap({collection:c,initial,checks,library}:Props){
  const {chats,byChat,filtered,view}=c
  const topics=useMemoryTopics(c,checks)
  const [focus,choose]=useState<Focus|undefined>(initial?.chat?{chat:initial.chat,message:initial.message}:undefined)
  const [detail,zoom]=useState(!!initial?.message)
  const [reply,branch]=useState(false)
  const [offset,page]=useState(0)
  const [fromEnd,last]=useState(false)
  const [side,panel]=useState(true)
  const [manual,record]=useState<Map<string,StoredLink[]>>(new Map())
  const [linkStatus,note]=useState('')
  const [linking,working]=useState(false)
  const [stored,toggle]=useState(true)
  const [extra,setExtra]=useState<Focus[]>([])
  const [review,analyze]=useState<Focus[]>()
  const [insight,save]=useState<Insight>()
  const [suggestions,show]=useState(false)
  const [info,explain]=useState(false)
  const inspector=useRef<HTMLElement>(null)
  const selection=useRef<HTMLDivElement>(null)
  const linkRequest=useRef(0)
  const previousSearch=useRef(c.search)
  const overviewCamera=useRef(start()),messageCamera=useRef(start())
  const selected=chats.find(chat=>chat.id===focus?.chat)
  const chat=selected?.id
  const {data,error}=useMessages(view,chat,focus?.message,offset,c.search.query)
  const message=data?.messages.find(m=>m.id===focus?.message)??data?.messages.at(fromEnd?-1:0)
  useEffect(()=>{
    if(c.search!==previousSearch.current){
      previousSearch.current=c.search
      if(c.search.query||c.search.mode==='facts'){
        choose(undefined);page(0);zoom(false);branch(false);panel(true);analyze(undefined)
      }
    }
  },[c.search])
  useEffect(()=>{
    linkRequest.current++
    working(false);note('')
  },[message?.id,detail])
  const current=detail?message?.id:chat
  // Switching between the list, a conversation and its evidence replaces
  // the contents of the same scroll region. Keep the chosen item in view.
  useLayoutEffect(()=>{
    const pane=inspector.current
    if(!pane)return
    pane.scrollTop=0
    if(suggestions&&selection.current&&current){
      pane.scrollTop=selection.current.getBoundingClientRect().top-pane.getBoundingClientRect().top-10
    }
  },[current,side])
  useLayoutEffect(()=>{
    if(inspector.current)inspector.current.scrollTop=0
  },[suggestions,insight,review])
  useEffect(()=>{record(new Map())},[view,checks])
  const links=useMemo(()=>{
    if(!manual.size)return topics.links
    const merged=new Map<string,StoredLink>()
    for(const list of [topics.links,...manual.values()])for(const e of list)merged.set(e.from+'/'+e.to+'/'+e.kind,e)
    return [...merged.values()]
  },[manual,topics.links])
  const visibleLinks=stored?links:noLinks
  const overview=useMemo(()=>overviewLayout(chats,topics.neighbors,visibleLinks),[topics.neighbors,chats,visibleLinks])
  const layout=useMemo(()=>detail&&chat&&data?
    detailLayout(chat,data.messages,reply,topics.neighbors,chats,visibleLinks):overview,
    [chat,data,detail,reply,overview,topics.neighbors,chats,visibleLinks])
  const connected=useMemo(()=>{
    if(!current)return []
    const titles=new Map(chats.map(c=>[c.id,c.title]))
    return visibleLinks.flatMap(edge=>{
      const outward=(detail?edge.from:edge.fromChat)===current
      if(!outward&&(detail?edge.to:edge.toChat)!==current)return []
      const target=outward?edge.toChat:edge.fromChat
      if(!titles.has(target))return []
      return [{target,title:titles.get(target),passage:outward?edge.to:edge.from,kind:edge.kind,outward,
        ordinal:outward?edge.toOrdinal:edge.fromOrdinal}]
    })
  },[visibleLinks,current,detail,chats])
  const [shown,showMore]=useState(8)
  useEffect(()=>{showMore(8)},[current])
  const group=layout.groups.find(g=>g.id>=0&&g.members.includes(current??''))
  const matches=useMemo(()=>!c.search.query?undefined:detail&&chat?byChat.get(chat):new Set(byChat.keys()),[c.search.query,byChat,chat,detail])
  const related=useMemo(()=>{
    if(!current)return []
    return layout.edges.filter(e=>e.from===current||e.to===current).map(e=>({
      point:layout.points.find(p=>p.id===(e.from===current?e.to:e.from))!,score:e.score,out:e.from===current}))
  },[current,layout])
  const chosen:Focus|undefined=chat?{chat,message:detail?message?.id:undefined}:undefined
  const included=useMemo(()=>new Set(extra.map(item=>detail?item.message??item.chat:item.chat)),[extra,detail])
  const active=extra.length?extra:chosen?[chosen]:[]
  const layers=useMemo(()=>{
    const edges:LayerEdge[]=layout.recorded.map(e=>({...e,kind:'recorded'}))
    if(insight&&suggestions)for(const link of insight.result.links){
      const a=insight.passages[link.from-1]!,b=insight.passages[link.to-1]!
      if(detail||a.chat!==b.chat)edges.push({from:detail?a.message:a.chat,to:detail?b.message:b.chat,kind:'agent'})
    }
    return edges
  },[layout,detail,insight,suggestions])
  function locate(id:string,passage?:string,inside=false){
    analyze(undefined)
    last(false)
    choose({chat:id,message:passage})
    zoom(inside);page(0);panel(true);note('')
    if(inside)messageCamera.current=start()
    else branch(false)
  }
  function back(){
    if(chat&&message)choose({chat,message:message.id})
    zoom(false);branch(false);note('');analyze(undefined)
  }
  function showReply(){
    const id=chat??filtered[0]?.id
    if(!id)return
    if(!detail)locate(id,focus?.message??byChat.get(id)?.values().next().value,true)
    messageCamera.current=start()
    branch(true)
  }
  function move(offset:number){if(chat){last(offset<(data?.offset??0));choose({chat});page(offset);messageCamera.current=start()}}
  function mark(items:Focus[],addCurrent=false){
    analyze(undefined)
    setExtra(previous=>{
      const updated=new Map((previous.length||!addCurrent||!chosen?previous:[chosen]).map(e=>[e.message??e.chat,e]))
      for(const e of items){
        const id=e.message??e.chat
        if(items.length===1&&updated.has(id))updated.delete(id)
        else updated.set(id,e)
      }
      return [...updated.values()]
    })
  }
  function pick(p:Pick<MapPoint,'id'|'chat'|'other'>,multiple=false){
    analyze(undefined)
    if(multiple){mark([{chat:p.chat,message:detail?p.id:undefined}],true);return}
    if(p.other){locate(p.chat,p.id,true);return}
    last(false)
    if(!detail)page(0)
    choose({chat:p.chat,message:detail?p.id:byChat.get(p.chat)?.values().next().value})
    panel(true);note('')
  }
  function open(p:MapPoint){
    if(detail)pick(p)
    else locate(p.chat,focus?.chat===p.chat?focus.message:byChat.get(p.chat)?.values().next().value,true)
  }
  async function linked(id:string){
    if(!view||linking)return
    const request=++linkRequest.current
    working(true);note('')
    try{
      const r=unwrap(await window.chatlas.memoryExplore({...view,op:'links',message:id}))
      if(request===linkRequest.current&&r.op==='links'){
        record(previous=>new Map(previous).set(id,r.links));toggle(true)
        note(r.links.length?count(r.links.length,'GBrain link'):'No links to other visible messages.')
      }
    }catch(e){if(request===linkRequest.current)note(issues[publicIssue(e)])}
    finally{if(request===linkRequest.current)working(false)}
  }
  const missing=!!layout.ungrouped&&layout.ungrouped===layout.points.length
  return <div className="mem-explorer">
    <div className="sky-toolbar">
      {detail&&<button onClick={back}><ArrowLeft/>Overview</button>}
      <div className="sky-modes">
        <button aria-pressed={!reply} onClick={()=>{messageCamera.current=start();branch(false)}}><Orbit/>By topic</button>
        <button aria-pressed={reply} onClick={showReply} disabled={!chat&&!filtered.length}><GitBranch/>By reply</button>
      </div>
      <strong>{detail?selected?.title:count(chats.length,'conversation')}</strong>
      {!!links.length&&<button aria-label="GBrain links" aria-pressed={stored} onClick={()=>toggle(!stored)}
        title="Show or hide recorded relationships in this selection"><Link2/>GBrain links · {links.length.toLocaleString()}</button>}
      {!!extra.length&&<button onClick={()=>setExtra([])}>Clear {extra.length}</button>}
      {insight&&<button aria-pressed={suggestions} onClick={()=>{show(!suggestions);panel(true)}}>Suggestions</button>}
      <button disabled={!active.length||!!review} onClick={()=>{analyze(active);panel(true)}}><Sparkles/>Analyze selection</button>
      <button aria-pressed={side} onClick={()=>{analyze(undefined);panel(!side)}}><List/>List</button>
    </div>
    <div className="sky-main" data-side={side}>
      <div className="sky-field">
        {chats.length>0&&(!detail||data)?<MemorySky layout={layout} detail={detail} selected={current}
          matched={matches} selection={included} layers={layers} pick={pick} open={open} back={back}
          camera={detail?messageCamera:overviewCamera}/>:<div className="sky-empty">
          <Orbit/>{chat?error||'Reading messages…':c.inventory?.provider==='disabled'?'Memory is disabled for this project.':
            c.inventory?.pending||'No transferred conversations in this view.'}
          {!chat&&<small>Choose another project or check Transfers.</small>}
        </div>}
        {!!chats.length&&(!detail||data)&&<div className="sky-legend">
          <div>
            <i/>{detail?'Message':'Conversation'}
            {detail&&layout.points.some(p=>p.other)&&<><i className="is-other"/>Other chat</>}
            {!reply&&!!layout.edges.length&&<span><b/>{layout.edges.length.toLocaleString()} similar {layout.edges.length===1?'pair':'pairs'}</span>}
            {reply&&<span><b/>Parent → reply</span>}
            {!!layout.recorded.length&&<span><b className="is-stored"/>{count(layout.recorded.length,'GBrain link')}</span>}
            {suggestions&&!!insight?.result.links.length&&<span><b className="is-agent"/>Suggested</span>}
          </div>
          {reply?<span>Original branches · left to right</span>:!!layout.ungrouped&&<span>
            {missing?detail?'Message order':'By date · Ungrouped':count(layout.ungrouped,'ungrouped dot')+' on the right'}
            {layout.ungrouped>1&&(detail?' · First message at center':layout.points.some(p=>p.group<0&&p.at)?' · Newest chat at center':'')}
          </span>}
        </div>}
      </div>
      {side&&<aside ref={inspector} aria-label="Memory inspector" className="sky-side">
        {review&&view?<MapAnalysisPanel library={library} view={view} picks={review} close={()=>analyze(undefined)}
          finish={answer=>{save(answer);show(true);analyze(undefined)}}/>:<>
        {insight&&suggestions&&<AnalysisResult insight={insight} clear={()=>{show(false);save(undefined)}} open={p=>locate(p.chat,p.message,true)}/>}
        {selected?<div ref={selection} className="sky-inspect">
          <div className="mem-actions">
            <button onClick={()=>{back();choose(undefined);page(0)}}><ChevronLeft/>All conversations</button>
            <button aria-label="Hide inspector" onClick={()=>panel(false)}><X/></button>
          </div>
          <h3>{selected.title}</h3>
          <small>{[count(selected.count,'message'),selected.folder&&library.workspace.organizer.folders[selected.folder]?.name,
            memoryDate(selected.at),c.inventory?.sources.find(s=>s.connection===selected.connection)?.name].filter(Boolean).join(' · ')}</small>
          {error&&<p role="alert">{error}</p>}
          {!detail&&<button className="primary" onClick={()=>locate(selected.id,focus?.message,true)}>Explore messages<ArrowUpRight/></button>}
          {message&&<>
            {detail&&<div className="sky-pager">
              <button aria-label="Previous message" disabled={!data?.offset&&data?.messages[0]?.id===message.id} onClick={()=>{
                const i=data!.messages.indexOf(message)
                if(i>0)pick({chat:selected.id,id:data!.messages[i-1]!.id})
                else move(Math.max(0,data!.offset-120))
              }}><ChevronLeft/></button>
              <span>{data!.offset+data!.messages.indexOf(message)+1} of {data!.total}</span>
              <button aria-label="Next message" disabled={data!.offset+data!.messages.indexOf(message)+1===data!.total} onClick={()=>{
                const next=data!.messages[data!.messages.indexOf(message)+1]
                if(next)pick({chat:selected.id,id:next.id})
                else move(data!.offset+data!.messages.length)
              }}><ChevronRight/></button>
            </div>}
            <MessageText item={message} query={c.search.query}/>
            {detail&&message.parent&&<button onClick={()=>locate(selected.id,message.parent,true)}>Go to parent message</button>}
            {detail&&data!.total>data!.messages.length&&<small>Showing {data!.offset+1}–{data!.offset+data!.messages.length} on this map.</small>}
            <div className="mem-actions">
              {chosen&&<button aria-pressed={included.has(current!)} onClick={()=>mark([chosen])}>
                {included.has(current!)?'Remove from selection':'Add to selection'}</button>}
              {group&&<button onClick={()=>mark(group.members.map(id=>({chat:detail?layout.points.find(p=>p.id===id)!.chat:id,
                message:detail?id:undefined})))}>Select topic · {group.members.length}</button>}
              {detail&&<button disabled={linking} onClick={()=>void linked(message.id)}><Link2/>{linking?'Checking…':'Find GBrain links'}</button>}
            </div>
          </>}
          {linkStatus&&<small role="status">{linkStatus}</small>}
          {!!connected.length&&<div className="sky-related sky-records">
            <strong>{count(connected.length,'Stored link')}</strong>
            {connected.slice(0,shown).map((e,i)=><button key={i} onClick={()=>locate(e.target,e.passage,true)}>
              <span>#{e.ordinal} · {e.title}</span><small>{e.outward?'→':'←'} {e.kind}</small>
            </button>)}
            {connected.length>shown&&<button onClick={()=>showMore(shown+20)}>Show more links</button>}
          </div>}
          {!!related.length&&<div className="sky-related">
            <strong>{reply?'Branch':'Similar topics'}</strong>
            {related.map(({point:p,score,out})=><button key={p.id} onClick={()=>pick(p)}>
              <span>{p.ordinal?'#'+p.ordinal+' · ':''}{p.title}</span><small>{reply?out?'Reply':'Parent':score.toFixed(3)}</small>
            </button>)}
          </div>}
        </div>:<>
          {c.search.mode!=='facts'&&<div className="sky-intro"><strong>{c.search.query?count(filtered.length,'matching conversation'):'Explore memories'}</strong>
            <p>Pick a dot or title. Double-click a dot to see its messages.</p></div>}
          <MemoryCollection key={c.search.mode+'/'+c.search.query} compact collection={c} folders={library.workspace.organizer.folders}
            locate={(id,msg)=>locate(id,msg,!!msg)} selected={chat}/>
        </>}
        </>}
      </aside>}
    </div>
    {!!chats.length&&<div className="sky-bottom">
      <div className="sky-status">
        <button aria-expanded={info} onClick={()=>explain(!info)}><Layers/>{topics.status}
          {topics.linkStatus&&(!manual.size||!links.length||topics.pending)&&' · '+topics.linkStatus}</button>
        {topics.pending&&<button onClick={topics.toggle}>{topics.paused?'Resume mapping':'Pause mapping'}</button>}
      </div>
      <span>{active.length?count(active.length,'selection')+' · Ctrl-click to add':'Drag to pan · Scroll to zoom'}</span>
      {info&&<section>
        <strong>How to read the map</strong>
        {topics.paused&&<p>Mapping pauses after the current batch. Resume within ten minutes or use Refresh memories to start again.</p>}
        <p>Solid lines show similar passages from GBrain’s vectors. Dotted lines show stored page links.
          Select a dot to follow its connections. Chatlas groups connected dots and uses a sample title for each group. Distance is approximate.</p>
        <p>Links inside one conversation appear when you explore its messages. By reply follows the original branches.</p>
        <p>Unconnected conversations appear by date, newest in the center. Larger dots have more messages.</p>
        {topics.progress.map(p=><p key={p.id}>{c.inventory?.sources.find(s=>s.connection===p.id)?.name} · {p.issue??
          (p.status==='missing'?'The chatlas_neighbors read operation is unavailable.':p.status+' · '+p.covered+' / '+p.total+' verified'+(p.index?' · '+p.index:''))}
          <br/>Stored links · {p.linkIssue??(p.linkStatus==='missing'?'Unavailable':
            p.linkCount.toLocaleString()+' found · '+p.linkChecked.toLocaleString()+' / '+p.total.toLocaleString()+' messages checked'+(p.limited?' · Partial':''))}</p>)}
      </section>}
    </div>}
  </div>
}
