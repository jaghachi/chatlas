import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Ellipsis, FolderClosed, FolderOpen, FolderPlus, Inbox, Plus, Trash2 } from 'lucide-react'
import { unassigned, type Project } from '../../../core/library'
import type { LibraryPanel } from './useLibrary'

function readIds(key: string, fallback: string[] = []): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (Array.isArray(saved)) return saved.filter(id => typeof id === 'string')
  } catch { /* Use the default view when device storage is unavailable. */ }
  return fallback
}

// Browsing a project is independent of which chat is open on the canvas.
// Folder preferences keep their existing per-workspace, per-project keys.
export function useProjectTree(library: LibraryPanel, current: string) {
  const { active, info, workspace } = library
  const workspaceId = workspace.host?.workspace
  const key = 'chatlas.expandedProjects.' + workspaceId
  const [expanded, expand] = useState(() => readIds(key, [active]))
  const [filter, setFilter] = useState('')
  const projects = useMemo(() => [...(info?.projects ?? [])].sort((a,b) =>
    Number(a.id === unassigned) - Number(b.id === unassigned) || a.name.localeCompare(b.name, undefined, { numeric: true })), [info?.projects])
  const multiple = projects.length > 1
  const query = projects.length > 9 ? filter.trim().toLowerCase() : ''
  const shown = projects.filter(p => p.name.toLowerCase().includes(query))
  const previous = useRef({ active, current })
  const scrollTo = useRef<string | undefined>(expanded.includes(active) ? active : undefined)
  const nav = useRef<HTMLElement>(null)
  function reveal(id: string) {
    setFilter('')
    expand(old => old.includes(id) ? old : [...old, id])
  }
  useLayoutEffect(() => {
    if (previous.current.active === active && previous.current.current === current) return
    previous.current = { active, current }
    scrollTo.current = active
    reveal(active)
  }, [active, current])
  useLayoutEffect(() => {
    if (!info) return
    const valid = new Set(projects.map(p => p.id))
    try { localStorage.setItem(key, JSON.stringify(expanded.filter(id => valid.has(id)))) }
    catch { /* Keep the view in memory. */ }
  }, [key, expanded, projects])
  useLayoutEffect(() => {
    const id = scrollTo.current
    if (!id || !info || query) return
    const root = nav.current?.querySelector('[data-project="' + id + '"]')
    const row = root?.querySelector('button[aria-current=page]') ?? root?.querySelector('button')
    row?.scrollIntoView({ block:'nearest' })
    if (!multiple || row && (id !== active || expanded.includes(id))) scrollTo.current = undefined
  }, [active, current, info, expanded, multiple, query])

  const folderKey = (scope: string) => 'chatlas.collapsedFolders.' + workspaceId + '.' + scope
  const saved = useMemo(() => new Map(projects.map(p => [p.id,readIds(folderKey(p.id))])), [workspaceId,projects])
  const [collapsed, setCollapsed] = useState<Record<string,string[]>>({})
  function closed(scope: string) {
    return collapsed[scope] ?? saved.get(scope) ?? []
  }
  function fold(scope: string, ids: string[]) {
    setCollapsed(old => ({ ...old, [scope]: ids }))
    try {
      if (ids.length) localStorage.setItem(folderKey(scope), JSON.stringify(ids))
      else localStorage.removeItem(folderKey(scope))
    } catch { /* Keep the view in memory. */ }
  }
  function toggle(id: string) {
    if (query) {
      setFilter('')
      scrollTo.current = id
    }
    expand(old => old.includes(id) ? old.filter(k => k !== id) : [...old, id])
  }
  const allClosed = !shown.some(p => expanded.includes(p.id))
  function toggleAll() {
    const ids = new Set(shown.map(p => p.id))
    expand(old => allClosed ? [...old, ...ids] : old.filter(id => !ids.has(id)))
  }
  return { nav, multiple, projects, shown, filter, setFilter, expanded, toggle, reveal, closed, fold, allClosed, toggleAll }
}

export function ProjectRow({ library, project:p, expanded, toggle, count, create, newFolder, status }: {
  library: LibraryPanel; project: Project; expanded: boolean; toggle: () => void; count: number
  create: () => void; newFolder: () => void; status: ReactNode
}) {
  const menu = useId()
  const owner = library.workspace.host?.mode === 'standalone'
  const label = 'New conversation in ' + p.name
  return <div className="project-row">
    <button aria-current={p.id === library.active ? 'true' : undefined} aria-label={'Open project ' + p.name}
      aria-expanded={expanded} title={(expanded ? 'Collapse ' : 'Expand ') + p.name} onClick={toggle}>
      {expanded ? <ChevronDown/> : <ChevronRight/>}
      {p.id === unassigned ? <Inbox/> : expanded ? <FolderOpen/> : <FolderClosed/>}
      <span>{p.name}</span><small>{count.toLocaleString()}</small>
    </button>
    {status}
    <button className="icon" title={label} aria-label={label} onClick={create}><Plus/></button>
    {owner && <>
      <button className="icon" title="Project options" aria-label={'Project options for ' + p.name}
        popoverTarget={menu}><Ellipsis/></button>
      <div className="project-actions" id={menu} popover="auto" onClick={e => e.currentTarget.hidePopover()}>
        <button aria-label={'New folder in ' + p.name} onClick={newFolder}><FolderPlus/>New folder</button>
        {p.id !== unassigned && <button className="trash-action" disabled={library.workspace.saving}
          onClick={() => library.reviewDelete(p)}><Trash2/>Delete project</button>}
      </div>
    </>}
  </div>
}
