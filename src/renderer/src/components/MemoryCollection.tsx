import { useState } from 'react'
import { ArrowUpRight,ChevronDown,ChevronRight,MapPin,MessageCircle,RefreshCw } from 'lucide-react'
import { issues,type Organizer } from '../../../core/contracts'
import type { ConversationPoint,MemoryMessage,SourceRead,SourceSummary } from '../../../core/memoryExplore'
import { useMessages,type Collection } from './useMemoryCollection'

export const count=(n:number,word:string)=>n.toLocaleString()+' '+word+(n===1?'':'s')
const dates=new Intl.DateTimeFormat(undefined,{day:'numeric',month:'short',year:'numeric'})
export const memoryDate=(at?:number)=>at?dates.format(at):undefined
export function Highlight({text,query}:{text:string;query?:string}){
  const index=query?text.toLowerCase().indexOf(query.toLowerCase()):-1
  return query&&index>=0?<>{text.slice(0,index)}<mark>{text.slice(index,index+query.length)}</mark>{text.slice(index+query.length)}</>:<>{text}</>
}
export function MessageText({item,query}:{item:MemoryMessage;query?:string}){
  return <div className="mem-pass">
    <strong>{item.role==='user'?'You':'Assistant · unverified'} <span>#{item.ordinal}{item.at?' · '+memoryDate(item.at):''}</span></strong>
    <pre><Highlight text={item.text} query={query}/>{item.clipped?'…':''}</pre>
  </div>
}

function sourceDetail(source:SourceSummary,c:Collection,checked?:SourceRead){
  const status=c.sources[source.connection]??c.discovery[source.connection]
  const r=status?.result,cap=checked?.capabilities??r?.capabilities??source.capabilities
  const version=checked?.version??r?.version??source.version
  const messages=[status?.issue,r?.factsIssue,r?.pagesIssue].flatMap(i=>i?[issues[i]]:[])
  return <div key={source.connection}>
    <strong>{source.name}{source.shared?' · Shared, read-only':''}</strong>
    <span>{version?'GBrain '+version:source.state} · {count(source.messages,'accepted message')}</span>
    {!!source.messages&&<span>Transfer receipts · {source.embedded.toLocaleString()} confirmed embedded · {source.indexed.toLocaleString()} confirmed indexed
      {source.queued?' · '+source.queued.toLocaleString()+' queued at transfer':''}</span>}
    {cap&&<span>Listing {cap.pageListing} · Keyword {cap.keyword} · Hybrid {cap.hybrid} · Facts {cap.facts} · Links {cap.graph} · Ask {cap.synthesis} · Similarities {cap.neighbors}</span>}
    {(checked??r)?.askUnavailable&&<span>{(checked??r)!.askUnavailable}</span>}
    {status?.pending&&<span>Checking this source…</span>}
    {!!messages.length&&<span className="mem-warning">{[...new Set(messages)].join(' ')}</span>}
    {r?.degraded&&<span>GBrain returned partial results.</span>}
    {r?.factsLimited&&<span>Showing matches from up to 100 returned facts.</span>}
  </div>
}

export function SourceStatus({collection:c,check,checks}:{collection:Collection;check:()=>void;checks:Record<string,SourceRead>}){
  const list=c.inventory?.sources??[]
  const label=c.partial?'Some results unavailable':c.pending?'Checking '+count(c.pending,'source'):count(list.length,'source')
  return <details className="mem-status">
    <summary className={c.partial?'mem-warning':''}>{label}<ChevronDown size={13}/></summary>
    <div>
      <p>Receipt counts reflect the time of transfer. Current embedding coverage is checked separately on the map.</p>
      {!!c.search.query&&<p>Local search includes eligible titles and messages. GBrain can return up to 8 pages and 100 facts per source.</p>}
      {list.map(s=>sourceDetail(s,c,checks[s.connection]))}
      <div className="mem-actions">
        <button onClick={check} disabled={!list.length}><RefreshCw size={13}/>Check connections</button>

      </div>
    </div>
  </details>
}
export type LocatePoint=(chat:string,message?:string)=>void

function ConversationMessages({collection:c,dot,locate}:{collection:Collection;dot:ConversationPoint;locate:LocatePoint}){
  const matches=c.byChat.get(dot.id)
  const [cursor,move]=useState<{offset?:number;focus?:string}>({focus:matches?.values().next().value})
  const {data,error}=useMessages(c.view,dot.id,cursor.focus,cursor.offset,c.search.query)
  if(!data)return <p>{error||'Reading messages…'}</p>
  const next=data.offset+data.messages.length
  const missing=matches&&[...matches].filter(id=>!data.messages.some(m=>m.id===id))
  return <div className="mem-messages">
    {data.total>data.messages.length&&<div className="mem-actions">
      <button disabled={!data.offset} onClick={()=>move({offset:Math.max(0,data.offset-120)})}>Previous</button>
      {data.offset+1}–{next} of {data.total}
      <button disabled={next===data.total} onClick={()=>move({offset:next})}>Next</button>
      {!!missing?.length&&<button onClick={()=>move({focus:missing[0]})}>Jump to another match</button>}
    </div>}
    {data.messages.slice().sort((a,b)=>Number(!!matches?.has(b.id))-Number(!!matches?.has(a.id))).map(m=>
      <article key={m.id} data-match={matches?.has(m.id)}>
        <MessageText item={m} query={c.search.query}/>
        <div className="mem-actions">
          {m.clipped&&cursor.focus!==m.id&&<button onClick={()=>move({focus:m.id})}>Read more</button>}
          <button onClick={()=>locate(dot.id,m.id)}><MapPin size={13}/>Show message on map</button>
        </div>
      </article>)}
  </div>
}

export function MemoryCollection({collection:c,locate,onFacts,compact=false,selected,folders}:{
  folders:Organizer['folders']
  collection:Collection;locate:LocatePoint;onFacts?:()=>void;compact?:boolean;selected?:string
}){
  const [filter,choose]=useState<'All'|'Conversations'|'Saved facts'>(c.search.mode==='facts'?'Saved facts':'All')
  const [expanded,expand]=useState<string>()
  const [limit,more]=useState(50)
  const {inventory,filtered,byChat,facts,native,known,search}=c
  const grouped=inventory?.sources??[]
  const total=facts.length+native.length
  const factsOnly=filter==='Saved facts',chatsOnly=filter==='Conversations'
  const limited=c.partial||c.limited||c.pending
  const numbers={All:'',Conversations:filtered.length.toLocaleString(),'Saved facts':known?total.toLocaleString()+(limited?'+':''):'—'}
  return <div className={'mem-collection'+(compact?' mem-compact':'')}>
    {!compact&&<div className="mem-filters">
      {(['All','Conversations','Saved facts'] as const).map(f=><button key={f} aria-pressed={filter===f} onClick={()=>{
        choose(f)
        if(f==='Saved facts'&&!known&&!c.pending)onFacts?.()
      }}>{f}{numbers[f]&&<small>{numbers[f]}</small>}</button>)}
      {c.searching&&<small role="status">Searching local messages…</small>}
    </div>}
    {!factsOnly&&<>
      {!compact&&<div className="mem-section">Conversations <span>{count(filtered.length,'conversation')}</span></div>}
      {!filtered.length&&!c.searching&&<p className="mem-empty">{search.query?'No matching conversations.':
        inventory?.provider==='disabled'?'Memory is disabled for this project. You can still choose another project.':
        inventory?.pending||(!grouped.length&&inventory?.provider==='gbrain'?'No GBrain sources are available to this project.':
          'No transferred conversations here. Try another project or check Transfers.')}</p>}
      {filtered.slice(0,limit).map(dot=>{
        const open=expanded===dot.id
        const hits=byChat.get(dot.id)
        const src=grouped.find(s=>s.connection===dot.connection)
        const folder=dot.folder&&!src?.shared?folders[dot.folder]?.name:undefined
        return <div key={dot.id} className="mem-conversation" data-selected={selected===dot.id}>
          <div className="mem-row">
            <button className="mem-title" aria-expanded={compact?undefined:open}
              onClick={()=>compact?locate(dot.id,hits?.values().next().value):expand(open?undefined:dot.id)}>
              {compact?<MessageCircle size={15}/>:open?<ChevronDown size={16}/>:<ChevronRight size={16}/>}
              <span><strong><Highlight text={dot.title} query={search.query}/></strong>
                {(!!dot.at||folder||grouped.length>1||src?.shared||!!hits?.size)&&<small>
                  {[hits?.size?count(hits.size,'matching message'):undefined,folder,memoryDate(dot.at),grouped.length>1||src?.shared?src?.name:undefined].filter(Boolean).join(' · ')}
                </small>}
              </span>
              <small>{compact?dot.count:count(dot.count,'message')}</small>
            </button>
            {!compact&&<button className="mem-locate" title="Show conversation on map" aria-label={'Show on map · '+dot.title}
              onClick={()=>locate(dot.id,hits?.values().next().value)}><ArrowUpRight size={15}/>Map</button>}
          </div>
          {!compact&&open&&<ConversationMessages collection={c} dot={dot} locate={locate}/>}
        </div>
      })}
      {filtered.length>limit&&<button className="mem-more" onClick={()=>more(n=>n+50)}>Show {Math.min(50,filtered.length-limit)} more conversations</button>}
      {!!c.other.length&&<>
        <div className="mem-section">Other GBrain pages</div>
        {c.other.slice(0,limit).map(p=><article key={p.source.id} className="mem-fact"><small>{p.label}</small><pre>{p.text}</pre></article>)}
        {c.other.length>limit&&<button onClick={()=>more(n=>n+50)}>More pages</button>}
      </>}
    </>}
    {!chatsOnly&&(!compact||!!total||factsOnly)&&<>
      <div className="mem-section">Saved facts {known&&<span>{total.toLocaleString()}{limited?' returned':''}</span>}</div>
      {!total&&<p className="mem-empty">{c.view?.folder?'GBrain facts belong to a source. Clear the folder filter to include them.':
        c.pending?'Reading saved facts…':!known||c.partial?'Saved facts unavailable. Check source details.':
          c.limited?'No matches in the returned facts.':search.query?'No matching saved facts.':'No saved facts.'}</p>}
      {native.slice(0,limit).map(m=><article key={m.id} className="mem-fact"><small>Native · {m.kind}</small>
        <pre><Highlight text={m.text} query={search.query}/></pre></article>)}
      {facts.slice(0,limit).map(m=><article key={m.source.id} className="mem-fact"><small>{m.label}</small>
        <pre><Highlight text={m.text} query={search.query}/></pre></article>)}
      {Math.max(native.length,facts.length)>limit&&<button onClick={()=>more(n=>n+50)}>Show more facts</button>}
    </>}
  </div>
}
