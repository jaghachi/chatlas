import { Database, ScanSearch, Palette, Plus, Search, ShieldCheck, Trash2, X } from 'lucide-react'
import { useEffect,useState } from 'react'
import type { Conversation } from '../../../core/contracts'
import { type Theme, themes } from '../themes'
import { Mark } from './Brand'

import { Folders } from './Folders'
import type { Organization } from '../organization'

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
  useEffect(()=>{
    const reset=()=>setSearch('')
    window.addEventListener('chatlas:organizer',reset)
    return ()=>window.removeEventListener('chatlas:organizer',reset)
  },[])
  return <aside className="sidebar" aria-label="Conversations">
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
    <Folders key={library.active} org={org} conversations={conversations.filter(c => c.projectId===library.active)} current={current} open={open}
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
  </aside>
}
