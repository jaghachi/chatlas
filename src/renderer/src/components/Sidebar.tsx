import { MessageSquare, Palette, Plus, Search, ShieldCheck, X } from 'lucide-react'
import { useState } from 'react'
import type { Conversation } from '../../../core/contracts'
import { type Theme, themes } from '../themes'
import { Mark } from './Brand'

interface SidebarProps {
  conversations: Conversation[]
  current: string
  open: (id?: string) => void
  theme: Theme
  setTheme: (value: Theme) => void
}

export default function Sidebar({ conversations, current, open, theme, setTheme }: SidebarProps) {
  const [search, setSearch] = useState('')
  const filtered = conversations.filter(c => c.title.toLocaleLowerCase().includes(search.toLocaleLowerCase().trim()))
  return <aside className="sidebar" aria-label="Conversations">
    <div className="brand"><Mark/>Chatvas</div>
    <button className="new-chat primary" onClick={() => { setSearch(''); open() }}>
      <Plus/>New conversation
    </button>
    <label className="search">
      <Search size={16}/><input aria-label="Search conversations" placeholder="Search conversations" value={search} onChange={e => setSearch(e.target.value)}/>
      {search && <button className="icon" onClick={() => setSearch('')} aria-label="Clear search"><X/></button>}
    </label>
    <h2>Conversations</h2>
    <nav>{filtered.map(c => <button key={c.id} aria-current={c.id === current ? 'page' : undefined} title={c.title}
        onClick={() => open(c.id)}>
        <MessageSquare size={16}/><span>{c.title}</span>
      </button>)}
      {!filtered.length && <p>No matches</p>}
    </nav>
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
