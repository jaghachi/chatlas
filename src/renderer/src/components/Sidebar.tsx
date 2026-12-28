import { BrainCircuit, ChevronDown, ChevronRight, CircleAlert, Database, FolderKanban, Inbox, Link2, ScanSearch, Palette, Plus, Search, ShieldCheck, Trash2, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { accepted } from '../../../core/transfers'
import { issues, type Conversation } from '../../../core/contracts'
import { checkedSources, type ImportDestination, type ImportReview } from '../../../core/importMemory'
import { unassigned } from '../../../core/library'
import { type Theme, themes } from '../themes'
import { Mark } from './Brand'

import { Folders } from './Folders'
import { TransferIndicator } from './TransferCenter'
import { usePendingImport } from './ImportReview'
import { filing, type Organization } from '../organization'

const openKey = 'chatlas.sidebarOpen'
const widthKey = 'chatlas.sidebarWidth'
const minimum = 204
const canvasMinimum = 600

export function useSidebarVisibility() {
  const [sidebar, setSidebar] = useState(() => {
    try {
      const saved = localStorage.getItem(openKey)
      if (saved === 'true' || saved === 'false') return saved === 'true'
    } catch { /* Fall back to the window width. */ }
    return window.innerWidth >= 1100
  })

  function toggleSidebar() {
    const next = !sidebar
    setSidebar(next)
    try { localStorage.setItem(openKey, String(next)) }
    catch { /* Keep the current view if storage is unavailable. */ }
  }
  return { sidebar, toggleSidebar }
}

function savedWidth() {
  try {
    const width = Number(localStorage.getItem(widthKey))
    if (Number.isInteger(width) && width >= minimum) return width
  } catch { /* Use automatic sizing if storage is unavailable. */ }
}

// Keep drag updates local so they don't rebuild a large conversation list.
function ResizableSidebar({ children }: { children: ReactNode }) {
  const panel = useRef<HTMLElement>(null)
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null)
  const [preferred, setPreferred] = useState(savedWidth)
  const [preview, setPreview] = useState<number>()
  const [available, setAvailable] = useState(window.innerWidth)
  useLayoutEffect(() => {
    // The docked browser takes space outside the chat area.
    const area = panel.current!.parentElement!
    const measure = () => setAvailable(area.clientWidth)
    const observer = new ResizeObserver(measure)
    observer.observe(area)
    measure()
    return () => observer.disconnect()
  }, [])

  const maximum = Math.max(minimum, Math.min(Math.floor(available / 2), available - canvasMinimum))
  const clamp = (value: number) => Math.max(minimum, Math.min(maximum, Math.round(value)))
  const width = clamp(preview ?? preferred ?? Math.min(272, window.innerWidth * .175))
  function save(value?: number) {
    setPreferred(value)
    try {
      if (value === undefined) localStorage.removeItem(widthKey)
      else localStorage.setItem(widthKey, String(value))
    } catch { /* Keep the current width even if it can't be saved. */ }
  }
  function cancel() {
    drag.current = null
    setPreview(undefined)
  }
  return <>
    {/* Constrain the first layout too, before the canvas observes a window resize. */}
    <aside ref={panel} id="conversations" className="sidebar" aria-label="Conversations"
      style={{ flexBasis: width, minWidth: minimum, maxWidth: `calc(100% - ${canvasMinimum}px)` }}>
      {children}
    </aside>
    <div className="sidebar-divider" role="separator" tabIndex={0} aria-label="Resize sidebar"
      aria-orientation="vertical" aria-controls="conversations" aria-valuemin={minimum} aria-valuemax={maximum}
      aria-valuenow={width} aria-valuetext={width + ' pixels'} title="Drag or use arrow keys to resize. Double-click to reset."
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0 || drag.current) return
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { pointer: e.pointerId, x: e.clientX, width }
      }}
      onPointerMove={e => {
        const start = drag.current
        if (start?.pointer === e.pointerId) setPreview(clamp(start.width + e.clientX - start.x))
      }}
      onPointerUp={e => {
        const start = drag.current
        if (start?.pointer !== e.pointerId) return
        const next = clamp(start.width + e.clientX - start.x)
        if (next !== start.width) save(next)
        cancel()
      }}
      onLostPointerCapture={cancel} onPointerCancel={cancel} onDoubleClick={() => save()}
      onKeyDown={e => {
        if (drag.current) {
          if (e.key === 'Escape') cancel()
          return
        }
        const step = e.altKey ? 1 : 12
        switch (e.key) {
          case 'ArrowLeft': save(clamp(width - step)); break
          case 'ArrowRight': save(clamp(width + step)); break
          case 'Home': save(minimum); break
          case 'End': save(maximum); break
          case 'Enter': save(); break
          default: return
        }
        e.preventDefault()
      }}/>
  </>
}

interface SidebarProps {
  org: Organization
  library: import('./useLibrary').LibraryPanel
  settingsOpen: boolean
  conversations: Conversation[]
  current: string
  open: (id?: string) => void
  theme: Theme
  setTheme: (value: Theme) => void
}

function sourceStatus(review: ImportReview, d: ImportDestination) {
  if (review.activity?.project === d.project) return { label: review.activity.phase === 'preparing' ? 'Checking' : 'Setting up' }
  if (d.issue) return { label: d.source ? 'Check source' : 'Setup failed', error: issues[d.issue] }
  if (d.status === 'native' || d.status === 'disabled') return { label: 'Local only' }
  if (!d.source) return { label: 'Needs setup' }
  if (d.source.state === 'locked') return { label: 'Locked' }
  if (d.source.state === 'offline' || d.source.state === 'denied')
    return { label: 'Check source', error: 'Source access failed. Open the review to verify the connection.' }
  const runs = review.runs.filter(r => r.project === d.project && r.state !== 'preview')
  if (runs.some(r => r.counts.failed || r.counts.conflict)) return { label: 'Transfer error', error: 'Review failed or conflicting records.' }
  if (runs.some(r => r.state === 'running' || r.counts.writing || r.counts.verify)) return { label: 'Transferring' }
  if (runs.some(r => r.state === 'paused')) return { label: 'Paused' }
  const saved = runs.reduce((n,r) => n + accepted(r.counts), 0)
  if (saved) return { label: saved.toLocaleString() + ' accepted' }
  return { label: 'Linked · 0 sent', linked: true, hint: 'Source linked. No messages sent from this import. Click to review the transfer.' }
}

function ProjectList({ library, review, choose }: {
  library: SidebarProps['library']; review: ImportReview | null; choose: (id: string) => void
}) {
  const { active, info, workspace } = library
  const currentRow = useRef<HTMLButtonElement>(null)
  const [expanded, expand] = useState(true)
  const [filter, setFilter] = useState('')
  const statuses = useMemo(() => new Map(review?.destinations.map(d => [d.project, sourceStatus(review, d)])), [review])
  const projects = useMemo(() => (info?.projects ?? []).filter(p => p.id !== unassigned)
    .sort((a,b) => a.name.localeCompare(b.name, undefined, { numeric: true })), [info?.projects])
  useLayoutEffect(() => {
    if (!filter) currentRow.current?.scrollIntoView({ block: 'nearest' })
  }, [active, expanded, filter, projects.length])
  const counts = useMemo(() => {
    const result = new Map<string, number>()
    for (const chat of workspace.conversations) {
      const project = chat.projectId ?? unassigned
      if (!filing(workspace.organizer, chat).state) result.set(project, (result.get(project) ?? 0) + 1)
    }
    return result
  }, [workspace.conversations, workspace.organizer])
  if (!projects.length) return null
  const home = info?.projects.find(p => p.id === unassigned)
  const query = filter.trim().toLowerCase()
  const list = home && active !== unassigned ? [home, ...projects] : projects
  const shown = list.filter(p => p.name.toLowerCase().includes(query))
  return <section className="sidebar-projects" aria-label="Projects">
    <button className="project-heading" aria-expanded={expanded} onClick={() => expand(!expanded)}>
      {expanded ? <ChevronDown/> : <ChevronRight/>}Projects <span>{projects.length.toLocaleString()}</span>
    </button>
    {expanded && <>
      {projects.length > 8 && <input type="search" aria-label="Filter projects" placeholder="Filter projects"
        value={filter} onChange={e => setFilter(e.target.value)}/>}
      <div className="project-list">
        {shown.map(p => {
          const count = counts.get(p.id) ?? 0
          const setup = statuses.get(p.id)
          const progress = library.transfers.status?.projects[p.id]
          const showProgress = progress && !setup?.error && (!setup || setup.linked || progress.unresolved)
          const status = showProgress ? {label:progress.unresolved?progress.label:progress.accepted.toLocaleString()+' accepted',
            error:progress.failed||progress.conflict?'Open transfer details':undefined,linked:false,hint:undefined} : setup
          return <div className="project-row" key={p.id}>
            <button ref={p.id === active ? currentRow : null}
              aria-current={p.id === active ? 'true' : undefined} aria-label={'Open project ' + p.name}
              title={p.name + ' · ' + count.toLocaleString() + (count === 1 ? ' active chat' : ' active chats')}
              onClick={() => { setFilter(''); if (p.id !== active) choose(p.id) }}>
              {p.id === unassigned ? <Inbox/> : <FolderKanban/>}<span>{p.name}</span><small>{count.toLocaleString()}</small>
            </button>
            {status && <button className="project-transfer" data-error={!!status.error}
              aria-label={'GBrain for ' + p.name + ' · ' + status.label}
              title={'GBrain · ' + p.name + ' · ' + (status.error ?? status.hint ?? status.label)}
              onClick={() => showProgress || !review ? library.open('Transfers') : library.openReview(review,p.id)}>
              {status.error ? <CircleAlert/> : status.linked ? <Link2 color="var(--accent)"/> : <BrainCircuit/>}<span>{status.label}</span>
            </button>}
          </div>
        })}
        {!shown.length && <p>No matching projects</p>}
      </div>
    </>}
  </section>
}

function ImportStatus({ review, open }: { review: ImportReview; open: () => void }) {
  const errors = review.destinations.filter(d => d.issue).length
  const saved = review.runs.reduce((n,r) => n + accepted(r.counts), 0)
  const setup = review.setup
  const detail = review.activity ? review.activity.phase === 'preparing' ? 'Preparing preview' :
    setup ? checkedSources(setup).toLocaleString() + ' of ' + setup.total.toLocaleString() + ' projects checked' : 'Setting up sources' :
    errors ? errors.toLocaleString() + (errors === 1 ? ' source error' : ' source errors') :
    setup?.skipped ? setup.skipped.toLocaleString() + (setup.skipped === 1 ? ' project skipped' : ' projects skipped') :
    review.runs.some(r => r.counts.failed || r.counts.conflict) ? 'Transfer errors' :
    review.runs.some(r => r.state === 'running') ? 'Transferring' :
    review.runs.some(r => r.state === 'paused') ? 'Transfer paused' : 'Review import'
  return <button className="sidebar-import" onClick={open} title="Open GBrain import review">
    <BrainCircuit/><span>GBrain · {saved.toLocaleString()} accepted<small>{detail}</small></span><ChevronRight/>
  </button>
}

export default function Sidebar({ org, library, settingsOpen, conversations, current, open, theme, setTheme }: SidebarProps) {
  const [search, setSearch] = useState('')
  const review = usePendingImport(library.workspace.host?.mode === 'standalone' && !settingsOpen && library.tab !== 'Import')
  function chooseProject(id: string) {
    setSearch('')
    void library.switchProject(id)
  }
  const folderKey = `chatlas.collapsedFolders.${library.workspace.host?.workspace}.${library.active}`
  useEffect(()=>{
    const reset=()=>setSearch('')
    window.addEventListener('chatlas:organizer',reset)
    return ()=>window.removeEventListener('chatlas:organizer',reset)
  },[])
  return <ResizableSidebar>
    <div className="brand"><Mark/>Chatlas</div>
    <button className="new-chat primary" onClick={() => { setSearch(''); open() }}>
      <Plus/>New conversation
    </button>
    <div className="project-selector">
      <select aria-label="Active project" value={library.active} title={library.info?.projects.find(p => p.id===library.active)?.name}
        onChange={e => chooseProject(e.target.value)}>
        {library.info?.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <button className="icon" title="Projects and data" aria-label="Projects and data" onClick={() => library.open('Projects')}><Database/></button>
      <button className="icon" title="Search project text" aria-label="Search project text" onClick={() => library.open('Search')}><ScanSearch/></button>
    </div>
    <ProjectList library={library} review={review} choose={chooseProject}/>
    <label className="search">
      <Search size={16}/><input aria-label="Search conversations" placeholder="Search conversations" value={search} onChange={e => setSearch(e.target.value)}/>
      {search && <button className="icon" onClick={() => setSearch('')} aria-label="Clear search"><X/></button>}
    </label>
    <Folders key={folderKey} collapseKey={folderKey} org={org} conversations={conversations.filter(c => c.projectId===library.active)} current={current} open={open}
      search={search} importChats={() => library.open('Import')} manageTrash={() => library.open('Trash')}/>
    {review && !library.transfers.status?.headline?.unresolved && (review.activity || !library.transfers.status?.headline ||
      (review.draft&&!review.runs.some(r=>r.state!=='preview'))) ?
      <ImportStatus review={review} open={() => library.openReview(review)}/> : <TransferIndicator library={library}/>}
    <button className="sidebar-trash" aria-label="Trash" title="View and manage Trash in this project" onClick={() => library.open('Trash')}>
      <Trash2/>Trash <span>{library.trash.length.toLocaleString()}</span>
    </button>
    <section className="appearance">
      <div><Palette size={16}/> Theme <span>{themes[theme].label}</span></div>
      <div className="swatches">
        {(Object.keys(themes) as Theme[]).map(name =>
          <button key={name} title={themes[name].label} aria-label={themes[name].label}
            aria-pressed={theme === name} style={{ background: themes[name].surface }}
            onClick={() => setTheme(name)}>
            <span style={{ background: themes[name].accent }} />
          </button>)}
      </div>
    </section>
    <div className="storage-note"><ShieldCheck size={15}/> Saved on this device</div>
  </ResizableSidebar>
}
