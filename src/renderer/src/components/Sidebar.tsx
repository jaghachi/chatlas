import { Palette, Plus, Search, ShieldCheck, X } from 'lucide-react'
import { useState } from 'react'
import type { Conversation } from '../../../core/contracts'
import { type Theme, themes } from '../themes'
import { Mark } from './Brand'

import { Folders } from './Folders'
import type { Organization } from '../organization'

interface SidebarProps {
  org: Organization
  reload: () => Promise<void>
  conversations: Conversation[]
  current: string
  open: (id?: string) => void
  theme: Theme
  setTheme: (value: Theme) => void
}

export default function Sidebar({ org, reload, conversations, current, open, theme, setTheme }: SidebarProps) {
  const [search, setSearch] = useState('')
  return <aside className="sidebar" aria-label="Conversations">
    <div className="brand"><Mark/>Chatvas</div>
    <button className="new-chat primary" onClick={() => { setSearch(''); open() }}>
      <Plus/>New conversation
    </button>
    <label className="search">
      <Search size={16}/><input aria-label="Search conversations" placeholder="Search conversations" value={search} onChange={e => setSearch(e.target.value)}/>
      {search && <button className="icon" onClick={() => setSearch('')} aria-label="Clear search"><X/></button>}
    </label>
    <Folders org={org} conversations={conversations} current={current} open={open} search={search} reload={reload}/>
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
