import { Discuss,OpenDiscussion } from './Discussion'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useViewport } from '@xyflow/react'
import { CalendarDays, CornerUpLeft, Crosshair, X } from 'lucide-react'
import type { Message, Point } from '../../../core/contracts'
import { landmarks, type Graph, type Landmark } from '../../../core/graph'
import { chronology, detailText, tickLabel, ticks, type Moment } from '../../../core/timeline'
import { Modal } from './Controls'
import type { Size } from './layout'
import './Graph.css'

const symbols = { Decision: '✓', Pivot: '↪', 'Open question': '?', 'Ruled out': '×', Insight: '✧' }
const levels = ['Topic','Takeaway','Short summary','Full text']
interface Props {
  messages: Message[]; graph?: Graph; path: Set<string>; selectedId: string | null
  revealed?: string; locate: (id: string, read?: boolean) => void; restore: () => void
  choose: (id: string) => void; label: (id: string, value: Landmark | null) => void
  journey?: (ids: string[]) => void; hide: () => void
  positions: Map<string,Point>; sizes: Map<string,Size>; visible: Set<string>; canvas: Size
}

export function Timeline(props: Props) {
  const { messages, graph, path, selectedId, locate, restore, revealed, positions, sizes, visible, canvas } = props
  const entries = useMemo(() => chronology(messages,graph), [messages,graph])
  const groups = useMemo(() => ticks(entries,Math.min(60,Math.floor((canvas.height - 190) / 12))), [entries,canvas.height])
  const [overview,setOverview] = useState<Moment[] | null>()
  const [tip,setTip] = useState('')
  const { x,y,zoom } = useViewport()
  const here = (m: Moment) => {
    const point = positions.get(m.id), size = sizes.get(m.id)
    return point && size && visible.has(m.id) && point.x * zoom + x < canvas.width && point.y * zoom + y < canvas.height &&
      (point.x + size.width) * zoom + x > 0 && (point.y + size.height) * zoom + y > 0
  }
  return <>
    <aside className="time-rail nodrag nowheel nopan" aria-label="Conversation timeline">
      <button autoFocus title="Timeline overview" aria-label="Timeline overview" onClick={() => setOverview(null)}><CalendarDays/></button>
      {groups.map((group,index) => {
        const entry = group[0]!
        const day = !index || entry.day !== groups[index-1]![0]!.day
        const label = tickLabel(group)
        return <button key={entry.id} className={'tick' + (day ? ' day' : '')} aria-label={label}
          data-path={group.some(m => path.has(m.id))} data-visible={group.some(here)}
          aria-current={group.some(m => m.id === selectedId || m.id === revealed)}
          onMouseEnter={() => setTip(label)} onMouseLeave={() => setTip('')} onFocus={() => setTip(label)} onBlur={() => setTip('')}
          onClick={() => { if (group.length > 1) setOverview(group); else locate(entry.id) }}
          onDoubleClick={() => { if (group.length === 1) locate(entry.id,true) }}>
          {day && <span>{entry.day.slice(5) || '?'}</span>}<i/>{entry.label && <b>{symbols[entry.label]}</b>}
        </button>
      })}
      <button aria-label="Close timeline" onClick={props.hide}><X/></button>
      {tip && <div className="time-tip" role="tooltip">{tip}</div>}
    </aside>
    {revealed && <button className="time-return nopan" onClick={restore}><CornerUpLeft/>Return to view</button>}
    {overview !== undefined && <Overview {...props} entries={overview ?? entries} close={() => setOverview(undefined)}/>}
  </>
}

function Overview({ entries, path, locate, choose, label, graph, close, journey }: Props & { entries: Moment[]; close: () => void }) {
  const [active,setActive] = useState(false)
  const [activity,setActivity] = useState(false)
  const [search,setSearch] = useState('')
  const [from,setFrom] = useState('')
  const [until,setUntil] = useState('')
  const [role,setRole] = useState('')
  const [model,setModel] = useState('')
  const [branch,setBranch] = useState('')
  const [mark,setMark] = useState('')
  const [detail,setDetail] = useState(1)
  const rows = useMemo(() => entries.filter(m => (!active || path.has(m.id)) && (!role || role === m.role) &&
    (!model || model === m.model) && (!branch || branch === m.branch) && (!mark || mark === m.label) &&
    (!from || m.day >= from) && (!until || !!m.day && m.day <= until) &&
    (!search || (m.title + ' ' + m.body).toLocaleLowerCase().includes(search.toLocaleLowerCase()))),
    [entries,active,role,model,branch,mark,from,until,search,path])
  const height = [120,156,224,352][detail]!
  const list = useRef<HTMLDivElement>(null)
  const [offset,setOffset] = useState(0)
  const start = Math.max(0,Math.floor(offset / height) - 3)
  const anchor = useRef(0)
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = anchor.current * height
  },[height])
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0
    setOffset(0)
  },[active,role,model,branch,mark,from,until,search])
  const options = (field: 'role'|'model'|'branch') => [...new Set(entries.map(entry => entry[field]).filter(Boolean))]
    .map(item => <option key={item}>{item}</option>)
  const discussions=new Map(graph?.materials.filter(card=>card.debate).map(card=>[card.id,card.debate!]))
  function jump(id: string, read = false) { close(); locate(id,read) }
  return <Modal className="work-dialog timeline-overview" label="Timeline overview" close={close}>
    <header><h2>Timeline</h2><button onClick={() => setActivity(!activity)}>{activity ? 'Cards' : 'Activity'}</button>
      <button className="icon" aria-label="Close overview" onClick={close}><X/></button></header>
    {activity ? <div className="work-body">{graph?.activity.length ? graph.activity.map(row =>
      <p key={row.seq}>{new Date(row.at).toLocaleString()} · {row.actor} · {row.action}</p>) : 'No recorded activity yet.'}</div> : <>
      <div className="work-bar">
        <input type="search" placeholder="Find a decision…" aria-label="Filter timeline" value={search} onChange={e => setSearch(e.target.value)}/>
        <label>From<input type="date" value={from} onChange={e => setFrom(e.target.value)}/></label>
        <label>To<input type="date" value={until} onChange={e => setUntil(e.target.value)}/></label>
        <label><input type="checkbox" checked={active} onChange={() => setActive(!active)}/> Active path</label>
        <select aria-label="Timeline type" value={role} onChange={e => setRole(e.target.value)}><option value="">All types</option>{options('role')}</select>
        <select aria-label="Timeline model" value={model} onChange={e => setModel(e.target.value)}><option value="">All models</option>{options('model')}</select>
        <select aria-label="Timeline branch" value={branch} onChange={e => setBranch(e.target.value)}><option value="">All branches</option>{options('branch')}</select>
        <select aria-label="Timeline landmark" value={mark} onChange={e => setMark(e.target.value)}><option value="">All landmarks</option>
          {landmarks.map(m => <option key={m}>{m}</option>)}</select>
        <label>{levels[detail]}<input type="range" aria-label="Timeline detail" aria-valuetext={levels[detail]} min={0} max={3}
          value={detail} onChange={e => { anchor.current = (list.current?.scrollTop ?? 0) / height; setDetail(+e.target.value) }}/></label>
      </div>
      <div className="time-list" ref={list} tabIndex={0} onScroll={e => setOffset(e.currentTarget.scrollTop)}>
        <div style={{ height: rows.length * height, position:'relative' }}>
          {rows.slice(start,start + 18).map((entry,i) => <article key={entry.id} style={{ top:(start + i) * height, height }}
            data-day-start={entry.day!==rows[start+i-1]?.day}>
            <div><strong>{entry.title}</strong>
              {entry.branch==='Materials' && ' · '+entry.role+' · '+entry.author}
              {entry.model && ' · '+entry.model}
              {entry.branch!=='Materials' && ' · Branch '+entry.branch}
              {entry.imported && ' · Imported'} {entry.modified && ' · Edited ' + new Date(entry.modified).toLocaleString()}</div>
            <time>{entry.day || 'Unknown time'} {entry.time ? new Date(entry.time).toLocaleTimeString() : ''}</time>
            <pre tabIndex={0}>{detailText(entry.body,detail)}</pre>
            <div className="time-buttons">
              <select aria-label={'Landmark ' + entry.title} value={entry.label ?? ''}
                onChange={e => label(entry.id,e.target.value as Landmark || null)}>
                <option value="">Add landmark</option>{landmarks.map(m => <option value={m} key={m}>{symbols[m]} {m}</option>)}
              </select>
              <button onClick={() => jump(entry.id)}><Crosshair/>Locate</button>
              <button onClick={() => jump(entry.id,true)}>Open</button>
              {discussions.has(entry.id) && <OpenDiscussion id={discussions.get(entry.id)!} close={close}/>}
              {entry.branch !== 'Materials' && <button onClick={() => { close(); choose(entry.id) }}>Continue here</button>}
            </div>
          </article>)}
        </div>
      </div>
      <footer><span>{rows.length} items · Local time</span>
        <Discuss label="Debate range" disabled={!rows.length || rows.length>500} close={close} ids={rows.map(m=>m.id)}/>
        {journey &&
        <button disabled={!rows.length} onClick={() => { close(); journey(rows.map(m => m.id)) }}>Journey summary</button>}</footer>
    </>}
  </Modal>
}
