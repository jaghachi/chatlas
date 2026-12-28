import { Database, ScanSearch, Palette, Plus, Search, ShieldCheck, Trash2, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { Conversation } from '../../../core/contracts'
import { type Theme, themes } from '../themes'
import { Mark } from './Brand'

import { Folders } from './Folders'
import type { Organization } from '../organization'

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
  conversations: Conversation[]
  current: string
  open: (id?: string) => void
  theme: Theme
  setTheme: (value: Theme) => void
}

export default function Sidebar({ org, library, conversations, current, open, theme, setTheme }: SidebarProps) {
  const [search, setSearch] = useState('')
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
        onChange={e => void library.switchProject(e.target.value)}>
        {library.info?.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <button className="icon" title="Projects and data" aria-label="Projects and data" onClick={() => library.open('Projects')}><Database/></button>
      <button className="icon" title="Search project text" aria-label="Search project text" onClick={() => library.open('Search')}><ScanSearch/></button>
    </div>
    <label className="search">
      <Search size={16}/><input aria-label="Search conversations" placeholder="Search conversations" value={search} onChange={e => setSearch(e.target.value)}/>
      {search && <button className="icon" onClick={() => setSearch('')} aria-label="Clear search"><X/></button>}
    </label>
    <Folders key={folderKey} collapseKey={folderKey} org={org} conversations={conversations.filter(c => c.projectId===library.active)} current={current} open={open}
      search={search} importChats={() => library.open('Import')} manageTrash={() => library.open('Trash')}/>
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
