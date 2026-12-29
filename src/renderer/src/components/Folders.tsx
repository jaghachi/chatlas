import { useEffect,useLayoutEffect,useMemo,useRef,useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Ellipsis, FolderClosed, FolderPlus, FoldVertical, Import, ListChecks, MessageSquare, Pin, RotateCcw, Star, Trash2, UnfoldVertical } from 'lucide-react'
import type { Conversation, Filing, Folder } from '../../../core/contracts'
import { filing, lineage, projectFolders, type Organization } from '../organization'
import { unassigned, type Project } from '../../../core/library'
import { Modal } from './Controls'
import { ProjectHeading, ProjectRow, useProjectTree } from './ProjectTree'
import type { LibraryPanel } from './useLibrary'

const dragType = 'application/chatlas'
const empty: Folder = { name: '', parent: '', color: '#6986ba', icon: '', instructions: '', notes: '', isolated: false }
type Props = {
  library: LibraryPanel
  projectStatus: (project: Project) => ReactNode
  conversations: Conversation[]
  current: string
  open: (id: string) => void
  org: Organization
  search: string
  clearSearch: () => void
}

// Keep folder headings, the active conversation and keyboard focus mounted.
// For large imports, reserve the height of offscreen chat rows without
// constructing thousands of buttons and icons on every sidebar change.
function ChatRows({items,current,render}:{items:Conversation[];current:string;render:(c:Conversation)=>ReactNode}) {
  const ref=useRef<HTMLDivElement>(null)
  const [visible,show]=useState(false)
  const [focused,focus]=useState(false)
  const enter=useRef<'first'|'last'|undefined>(undefined)
  const mounted=visible||focused||items.some(c=>c.id===current)
  useEffect(()=>{
    const element=ref.current!
    const observer=new IntersectionObserver(records=>show(!!records.at(-1)?.isIntersecting),
      {root:element.closest('nav'),rootMargin:'540px 0px'})
    observer.observe(element)
    return ()=>observer.disconnect()
  },[])
  useLayoutEffect(()=>{
    if(!mounted||!enter.current)return
    const targets=ref.current!.querySelectorAll<HTMLElement>('button,input')
    targets[enter.current==='first'?0:targets.length-1]?.focus()
    enter.current=undefined
  },[mounted])
  return <div className="chat-rows" ref={ref} style={{height:items.length*36}}
    tabIndex={mounted?undefined:0} aria-label={mounted?undefined:'Show conversations'}
    onFocus={e=>{
      if(!mounted)enter.current=e.relatedTarget&&(e.currentTarget.compareDocumentPosition(e.relatedTarget)&Node.DOCUMENT_POSITION_FOLLOWING)?'last':'first'
      focus(true)
    }}
    onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))focus(false)}}>
    {mounted&&items.map(render)}
  </div>
}

export function Folders({ library, projectStatus, conversations, current, open, org, search, clearSearch }: Props) {
  const { data, save } = org
  const { folders, chats } = data
  const { active } = library
  const [edit, setEdit] = useState<{ id: string; folder: Folder; scope: string }>()
  const [picked, select] = useState(() => new Set<string>())
  const anchor = useRef<string | undefined>(undefined)
  const [multi, setMulti] = useState(false)
  const [selectionProject, setSelectionProject] = useState(active)
  const [manage, setManage] = useState<string[]>([])
  const [discard, setDiscard] = useState<string[]>([])
  const [view, setView] = useState('Chats')
  const inTrash = view === 'Trash'
  function clearSelection() {
    select(new Set())
    anchor.current = undefined
  }
  const tree = useProjectTree(library,current,() => { setMulti(false); clearSelection() })
  useEffect(()=>{
    const reset=()=>{setView('Chats');clearSelection();setMulti(false)}
    window.addEventListener('chatlas:organizer',reset)
    return ()=>window.removeEventListener('chatlas:organizer',reset)
  },[])
  const query = search.trim().toLowerCase()
  const flat = !!query || view !== 'Chats'
  const byId = useMemo(() => new Map(conversations.map(c => [c.id,c])), [conversations])
  const projectOf = (id: string) => byId.get(id)?.projectId ?? unassigned
  const entries = useMemo(() => projectFolders(data,conversations,active), [data,conversations,active])
  const entriesFor = (scope: string) => entries.get(scope) ?? []
  function newFolder(scope: string) {
    setEdit({ id: '', folder: { ...empty, projectId:scope }, scope })
  }
  function showProject(scope: string) {
    clearSearch()
    setView('Chats')
    tree.reveal(scope)
  }
  function revealFolder(scope: string, folder: string) {
    const path = lineage(data, folder)
    tree.fold(scope, tree.closed(scope).filter(id => !path.includes(id)))
  }
  const folderPath = (id: string) => lineage(data, id).map(key => folders[key]!.name).join(' / ')
  const rows = useMemo(() => conversations.filter(c => {
    const info = filing(data, c)
    const visible = inTrash ? info.state === 'trash' : view === 'Archived' ? info.state === 'archive' :
      !info.state && (view !== 'Favorites' || info.favorite)
    return visible && (!query||[c.title, info.tags, c.importedProject, folderPath(info.folder ?? '')].join(' ').toLowerCase().includes(query))
  }).sort((a,b) => Number(!!chats[b.id]?.pinned) - Number(!!chats[a.id]?.pinned) ||
    (chats[a.id]?.pinned && chats[b.id]?.pinned ? (chats[b.id]?.pinnedAt??0)-(chats[a.id]?.pinnedAt??0):0)), [conversations, data, view, query])
  const groups = useMemo(() => Map.groupBy(rows,c => c.projectId ?? unassigned), [rows])

  async function apply(ids: string[], patch: Filing) {
    const next = { ...chats }
    for (const id of ids) {
      const entry=next[id] = { ...next[id], ...patch }
      if(patch.pinned===true)entry.pinnedAt=Date.now()
      if(patch.pinned===false)delete entry.pinnedAt
    }
    if (await save({ folders, chats: next })) {
      setManage([])
      clearSelection()
      setDiscard([])
      setMulti(false)
      if (patch.folder) revealFolder(projectOf(ids[0]!), patch.folder)
    }
  }
  function drop(scope: string, folder: string) {
    return {
      onDragOver: (e: DragEvent) => { if (e.dataTransfer.types.includes(dragType)) e.preventDefault() },
      onDrop: (e: DragEvent) => {
        e.preventDefault()
        e.stopPropagation()
        const [source,id] = e.dataTransfer.getData(dragType).split('/')
        // A filing change must never move a chat across permission boundaries.
        if (source !== scope || !id) return
        if (entriesFor(scope).some(([key]) => key === id) && !lineage(data, folder).includes(id)) {
          void save({ chats, folders: { ...folders, [id]: { ...folders[id]!, parent: folder } } })
            .then(saved => { if (saved) revealFolder(scope,folder) })
        } else if (byId.has(id) && projectOf(id) === scope) void apply(picked.has(id) ? selection : [id], { folder, state: '' })
      }
    }
  }
  function pick(id: string, e: Pick<MouseEvent,'shiftKey'|'ctrlKey'|'metaKey'>) {
    tree.clearSelection()
    setMulti(true)
    const scope = projectOf(id)
    setSelectionProject(scope)
    const order = orders.get(scope) ?? []
    const from = order.indexOf(anchor.current ?? current)
    if (e.shiftKey && from >= 0) {
      const to = order.indexOf(id)
      const range = order.slice(Math.min(from,to), Math.max(from,to)+1)
      select(new Set((e.ctrlKey || e.metaKey) && scope === selectionScope ? [...selection,...range] : range))
    } else {
      anchor.current = id
      const next = new Set(scope === selectionScope ? selection : [])
      if (next.has(id)) next.delete(id)
      else next.add(id)
      select(next)
    }
  }
  function selectAll(scope: string) {
    tree.clearSelection()
    setMulti(true)
    setSelectionProject(scope)
    const order = orders.get(scope) ?? []
    anchor.current = order[0]
    select(new Set(order))
  }
  function shortcuts(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      if (tree.owner && (tree.selected.length || (e.target as HTMLElement).closest('.project-heading,.project-row'))) {
        return tree.selectAll()
      }
      selectAll((e.target as HTMLElement).closest<HTMLElement>('[data-project]')?.dataset.project ?? selectionScope)
    } else if (tree.selected.length && e.key === 'Escape') {
      tree.clearSelection()
    } else if (tree.selected.length && e.key === 'Delete' && !org.saving) {
      e.preventDefault()
      library.reviewDelete(tree.selected)
    } else if (multi && e.key === 'Escape') {
      clearSelection()
      setMulti(false)
    } else if (multi && e.key === 'Delete' && !inTrash && selection.length && !org.saving) {
      e.preventDefault()
      setDiscard(selection)
    }
  }
  function chatRow(c: Conversation) {
    const info = filing(data, c)
    return <div className="file-row" key={c.id} data-selected={picked.has(c.id)} draggable onDragStart={e => e.dataTransfer.setData(dragType, projectOf(c.id) + '/' + c.id)}>
      {multi && <input type="checkbox" aria-label={'Select ' + c.title} checked={picked.has(c.id)}
        onChange={e => pick(c.id,e.nativeEvent as MouseEvent)}/>}
      <button aria-current={c.id === current ? 'page' : undefined} title={[c.title, info.tags, c.importedProject].filter(Boolean).join(' · ')}
        onClick={e => {
          if (multi || e.ctrlKey || e.metaKey || e.shiftKey) return pick(c.id,e)
          anchor.current = c.id
          if (inTrash) setManage([c.id])
          else open(c.id)
        }}>
        {info.pinned ? <Pin/> : info.favorite ? <Star/> : <MessageSquare/>}<span>{c.title}</span>
      </button>
      <button className="icon" aria-label={'Organize ' + c.title} onClick={() => setManage(picked.has(c.id) ? selection : [c.id])}><Ellipsis/></button>
    </div>
  }
  // Construct each project's keyboard order before virtualizing its chat rows.
  // Collapsed branches never participate in a range or a bulk action.
  const orders = new Map<string,string[]>()
  function contents(scope: string, items: Conversation[]) {
    const order: string[] = []
    orders.set(scope,order)
    function chatList(list: Conversation[] = []) {
      for (const chat of list) order.push(chat.id)
      if (rows.length <= 200) return list.map(chatRow)
      const chunks = []
      for (let i=0; i<list.length; i+=24)
        chunks.push(<ChatRows key={list[i]!.id} items={list.slice(i,i+24)} current={current} render={chatRow}/>)
      return chunks
    }
    if (flat) return chatList(items)
    const grouped = Map.groupBy(items,c => filing(data,c).folder ?? '')
    const scoped = entriesFor(scope)
    const children = Map.groupBy(scoped,([,f]) => f.parent)
    const closed = new Set(tree.closed(scope))
    const allCollapsed = scoped.every(([id]) => closed.has(id))
    const folderAction = allCollapsed ? 'Expand all' : 'Collapse all'
    function branch(parent: string): ReactNode {
      return children.get(parent)?.map(([id, f]) => {
        const shut = closed.has(id)
        return <div key={id}>
          <div className="file-row" {...drop(scope,id)} draggable onDragStart={e => e.dataTransfer.setData(dragType, scope + '/' + id)}>
            <button aria-expanded={!shut} title={folderPath(id)} onClick={() => {
              tree.fold(scope,shut ? [...closed].filter(k => k !== id) : [...closed,id])
            }}>
              {shut ? <ChevronRight/> : <ChevronDown/>}{f.icon || <FolderClosed color={f.color}/>}<span>{f.name}</span>
            </button>
            <button className="icon" aria-label={'Edit ' + f.name} onClick={() => setEdit({ id, folder: f, scope })}><Ellipsis/></button>
          </div>
          {!shut && <div className="children">{branch(id)}{chatList(grouped.get(id))}</div>}
        </div>
      })
    }
    return <>
      {scoped.length > 0 && <div>
        <div className="folder-heading">
          <h2>Folders</h2>
          <button aria-label={folderAction + ' folders'} title={folderAction + ' folders'}
            onClick={() => tree.fold(scope,allCollapsed ? [] : scoped.map(([id]) => id))}>
            {allCollapsed ? <UnfoldVertical/> : <FoldVertical/>}<span>{folderAction}</span>
          </button>
        </div>
        {branch('')}
      </div>}
      {(!tree.multiple || !!scoped.length) && <h2 {...drop(scope,'')}>Unfiled chats</h2>}
      {chatList(grouped.get(''))}
      {tree.multiple && !items.length && !scoped.length && <p>No chats yet</p>}
    </>
  }
  async function saveFolder(remove = false) {
    if (!edit) return
    const { id, folder } = edit
    const next = { ...folders }
    const moved = { ...chats }
    if (remove) {
      const parent = folders[id]!.parent
      delete next[id]
      for (const [key, f] of Object.entries(next)) if (f.parent === id) next[key] = { ...f, parent }
      for (const [key, c] of Object.entries(moved)) if (c.folder === id) moved[key] = { ...c, folder: parent }
    } else next[id || crypto.randomUUID()] = { ...folder, name: folder.name.trim() }
    if (await save({ folders: next, chats: moved })) {
      if (!remove) {
        showProject(edit.scope)
        revealFolder(edit.scope,folder.parent)
      }
      setEdit(undefined)
    }
  }
  const field = (change: Partial<Folder>) => edit && setEdit({ ...edit, folder: { ...edit.folder, ...change } })
  const item = chats[manage[0] ?? ''] ?? {}
  const list = !tree.multiple ? contents(active,groups.get(active) ?? []) : <>
    {tree.shown.map(p => {
      const expanded = tree.expanded.includes(p.id)
      const items = groups.get(p.id) ?? []
      return <div key={p.id} data-project={p.id}>
        <ProjectRow library={library} tree={tree} project={p} expanded={expanded} count={items.length} status={projectStatus(p)}
          newFolder={() => newFolder(p.id)}
          create={() => { showProject(p.id); void library.workspace.open(undefined,p.id) }}/>
        {expanded && <div className="children project-contents">
          {contents(p.id,items)}
          {flat && !items.length && <p>{inTrash && !query ? 'Trash is empty' : 'No matches'}</p>}
        </div>}
      </div>
    })}
    {!tree.shown.length && <p>No matching projects</p>}
  </>
  const navigation = <nav key={view} ref={tree.nav} aria-label="Chat list" onKeyDown={tree.multiple ? undefined : shortcuts}>
    {list}
    {!tree.multiple && !rows.length && <p>{inTrash && !query ? 'Trash is empty' : 'No matches'}</p>}
  </nav>
  const selectionScope = orders.get(selectionProject)?.length ? selectionProject :
    [...orders].find(([,ids]) => ids.length)?.[0] ?? active
  const order = orders.get(selectionScope) ?? []
  const selection = picked.size ? order.filter(id => picked.has(id)) : []
  const all = !!order.length && selection.length === order.length
  // A folder may be closed or a selected chat restored in the Trash dialog.
  useLayoutEffect(() => {
    if (selection.length !== picked.size) select(new Set(selection))
    if (anchor.current && !order.includes(anchor.current)) anchor.current = undefined
  }, [selection.length,picked.size,tree.expanded,chats])
  useLayoutEffect(clearSelection, [view, search, tree.filter])
  useLayoutEffect(() => {
    setSelectionProject(active)
    clearSelection()
    setMulti(false)
  }, [active])
  return <>
    <div className="file-tools" onKeyDown={shortcuts}>
      <select aria-label="Conversation filter" value={view} onChange={e => setView(e.target.value)}>
        {['Chats','Favorites','Archived','Trash'].map(v => <option key={v}>{v}</option>)}
      </select>
      <button className="icon" title="New folder" aria-label="New folder" onClick={() => newFolder(active)}><FolderPlus/></button>
      <button className="icon" title="Select chats · Ctrl/⌘-click to toggle, Shift-click for a range" aria-label="Select chats" aria-pressed={multi}
        onClick={() => { tree.clearSelection(); setMulti(!multi); clearSelection() }}><ListChecks/></button>
      <button className="icon" title="Import a ZIP, extracted folder or JSON" aria-label="Import conversations" onClick={() => library.open('Import')}><Import/></button>
    </div>
    {multi && <div className="chat-selection" onKeyDown={shortcuts}>
      <button disabled={!order.length} onClick={all ? clearSelection : () => selectAll(selectionScope)}
        title={all ? 'Clear selection' : 'Select all visible chats in ' + tree.projects.find(p => p.id===selectionScope)?.name + ' (Ctrl/⌘+A)'}>
        {all ? 'Clear all' : 'Select all'}
      </button>
      <span aria-live="polite">{selection.length.toLocaleString()} selected</span>
      <button className="icon" aria-label={'Organize selected ('+selection.length+')'} title="Organize selected"
        disabled={!selection.length || org.saving} onClick={() => setManage(selection)}><Ellipsis/></button>
      <button className="icon" aria-label={inTrash ? 'Restore selected chats' : 'Move selected chats to Trash'}
        title={inTrash ? 'Restore selected chats' : 'Move selected chats to Trash (Delete)'} disabled={!selection.length || org.saving}
        onClick={() => inTrash ? void apply(selection,{state:''}) : setDiscard(selection)}>
        {inTrash ? <RotateCcw/> : <Trash2/>}
      </button>
    </div>}
    {tree.multiple ? <section className="sidebar-projects" aria-label="Projects" onKeyDown={shortcuts}>
      <ProjectHeading tree={tree} library={library}/>
      {navigation}
    </section> : navigation}
    {!!discard.length && <Modal className="organize" label="Move selected chats to Trash" close={() => setDiscard([])}>
      <header><h2>Move {discard.length.toLocaleString()} {discard.length === 1 ? 'chat' : 'chats'} to Trash?</h2></header>
      <div className="fields">You can restore these chats from Trash. Linked memory will be withdrawn where applicable.</div>
      <footer>
        <button autoFocus onClick={() => setDiscard([])}>Cancel</button>
        <button className="primary" disabled={org.saving} onClick={() => void apply(discard,{state:'trash'})}>Move to trash</button>
      </footer>
    </Modal>}
    {edit && <Modal className="organize" close={() => setEdit(undefined)}>
      <header><h2>{edit.id ? 'Edit folder' : 'New folder'}</h2></header>
      <div className="fields">
        <label>Name<input autoFocus maxLength={100} value={edit.folder.name} onChange={e => field({ name: e.target.value })}/></label>
        <label>Parent folder<select value={edit.folder.parent} onChange={e => field({ parent: e.target.value })}>
          <option value="">Top level</option>
          {entriesFor(edit.scope).filter(([id]) => !lineage(data,id).includes(edit.id)).map(([id]) => <option key={id} value={id}>{folderPath(id)}</option>)}
        </select></label>
        <label>Folder color<input type="color" value={edit.folder.color} onChange={e => field({ color: e.target.value })}/></label>
        <label>Custom icon<input placeholder="Optional emoji" maxLength={5} value={edit.folder.icon} onChange={e => field({ icon: e.target.value })}/></label>
        <label><input type="checkbox" checked={edit.folder.isolated} onChange={e => field({ isolated: e.target.checked })}/> Ignore parent folder context and defaults</label>
        <small>These instructions and notes go into every prompt in this folder and inheriting subfolders. Other transcripts stay separate.</small>
        <label>Shared instructions<textarea rows={3} maxLength={32000} value={edit.folder.instructions} onChange={e => field({ instructions: e.target.value })}/></label>
        <label>Shared notes<textarea rows={4} maxLength={32000} value={edit.folder.notes} onChange={e => field({ notes: e.target.value })}/></label>
        <label>Append text reference<input type="file" accept=".txt,.md" onChange={async e => {
          const file = e.target.files?.[0]
          if (!file) return
          if (file.size > 128000) { e.target.setCustomValidity('Reference too large'); e.target.reportValidity(); return }
          const notes = [edit.folder.notes, file.name, await file.text()].filter(Boolean).join('\n')
          if (notes.length <= 32000) field({ notes })
          else { e.target.setCustomValidity('Notes exceed 32,000 characters'); e.target.reportValidity() }
        }}/></label>
      </div>
      <footer>
        {edit.id && <button title="Keep chats and subfolders in the parent" onClick={() => void saveFolder(true)}>Remove folder</button>}
        <button onClick={() => setEdit(undefined)}>Cancel</button>
        <button className="primary" disabled={!edit.folder.name.trim() || org.saving} onClick={() => void saveFolder()}>Save</button>
      </footer>
    </Modal>}
    {!!manage.length && <Modal className="organize" close={() => setManage([])}>
      <header><h2>Organize {manage.length === 1 ? 'chat' : manage.length + ' chats'}</h2><button onClick={() => setManage([])}>Close</button></header>
      {inTrash ? <div className="fields">
        {manage.length === 1 && <strong>{conversations.find(c => c.id === manage[0])?.title}</strong>}
        <p>Restore to Chats to open {manage.length === 1 ? 'this conversation' : 'these conversations'}.</p>
        <button disabled={org.saving} onClick={() => void apply(manage, { state: '' })}>Restore</button>
        {projectOf(manage[0]!) === active && <button onClick={() => { setManage([]); library.open('Trash') }}>Manage Trash</button>}
      </div> : <div className="fields">
        <label>Move to<select value="" onChange={e => void apply(manage, { folder: e.target.value === 'root' ? '' : e.target.value, state: '' })}>
          <option disabled value="">Choose folder</option><option value="root">Unfiled chats</option>
          {entriesFor(projectOf(manage[0]!)).map(([id]) => <option key={id} value={id}>{folderPath(id)}</option>)}
        </select></label>
        <button onClick={() => void apply(manage, { favorite: !item.favorite })}>{item.favorite ? 'Remove from favorites' : 'Add to favorites'}</button>
        <button onClick={() => void apply(manage, { pinned: !item.pinned })}>{item.pinned ? 'Unpin' : 'Pin'}</button>
        <form onSubmit={e => { e.preventDefault(); void apply(manage, { tags: String(new FormData(e.currentTarget).get('tags')) }) }}>
          <label>Tags<input name="tags" maxLength={500} defaultValue={manage.length === 1 ? item.tags : ''}/></label>
          <button className="secondary">Save tags</button>
        </form>
        {view === 'Archived' ? <button onClick={() => void apply(manage, { state: '' })}>Restore</button> :
          <button onClick={() => void apply(manage, { state: 'archive' })}>Archive</button>}
        <button disabled={org.saving} onClick={() => void apply(manage, { state: 'trash' })}>Move to trash</button>
      </div>}
    </Modal>}
  </>
}
