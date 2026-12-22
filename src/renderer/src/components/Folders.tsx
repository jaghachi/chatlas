import { useState, type DragEvent } from 'react'
import { ChevronDown, ChevronRight, Ellipsis, FolderClosed, FolderPlus, Import, ListChecks, MessageSquare, Pin, Star } from 'lucide-react'
import type { Conversation, Filing, Folder } from '../../../core/contracts'
import { filing, lineage, type Organization } from '../organization'
import { Modal } from './Controls'

const empty: Folder = { name: '', parent: '', color: '#6986ba', icon: '', instructions: '', notes: '', isolated: false }
type Props = {
  conversations: Conversation[]
  current: string
  open: (id: string) => void
  org: Organization
  search: string
  reload: () => Promise<void>
}

export function Folders({ conversations, current, open, org, search, reload }: Props) {
  const { data, save } = org
  const { folders, chats } = data
  const [collapsed, fold] = useState<string[]>([])
  const [edit, setEdit] = useState<{ id: string; folder: Folder }>()
  const [selection, select] = useState<string[]>([])
  const [multi, setMulti] = useState(false)
  const [manage, setManage] = useState<string[]>([])
  const [notice, tell] = useState('')
  const [busy, setBusy] = useState(false)
  const [view, setView] = useState('Chats')
  const query = search.trim().toLowerCase()
  const entries = Object.entries(folders).sort((a,b) => a[1].name.localeCompare(b[1].name))
  const folderPath = (id: string) => lineage(data, id).map(key => folders[key]!.name).join(' / ')
  const rows = conversations.filter(c => {
    const info = filing(data, c)
    const visible = view === 'Trash' ? info.state === 'trash' : view === 'Archived' ? info.state === 'archive' :
      !info.state && (view !== 'Favorites' || info.favorite)
    return visible && [c.title, info.tags, c.importedProject, folderPath(info.folder ?? '')].join(' ').toLowerCase().includes(query)
  }).sort((a,b) => Number(!!chats[b.id]?.pinned) - Number(!!chats[a.id]?.pinned))

  async function apply(ids: string[], patch: Filing) {
    const next = { ...chats }
    for (const id of ids) next[id] = { ...next[id], ...patch }
    if (await save({ folders, chats: next })) {
      setManage([])
      select([])
      setMulti(false)
      if (patch.folder) fold(old => old.filter(id => !lineage(data, patch.folder).includes(id)))
    }
  }
  function drop(folder: string) {
    return {
      onDragOver: (e: DragEvent) => { if (e.dataTransfer.types.includes('application/chatvas')) e.preventDefault() },
      onDrop: (e: DragEvent) => {
        e.preventDefault()
        e.stopPropagation()
        const id = e.dataTransfer.getData('application/chatvas')
        if (Object.hasOwn(folders, id) && !lineage(data, folder).includes(id)) {
          void save({ chats, folders: { ...folders, [id]: { ...folders[id]!, parent: folder } } })
        } else if (conversations.some(c => c.id === id)) void apply(selection.includes(id) ? selection : [id], { folder, state: '' })
      }
    }
  }
  async function importChats() {
    setBusy(true)
    tell('Choose your ChatGPT ZIP or JSON file…')
    try {
      const result = await window.chatvas.importChats(undefined)
      await reload()
      if (!result.ok) { tell('Import failed. Check the export format and available space. You can retry safely.'); return }
      const r = result.value
      tell(r ? r.added + ' new, ' + r.updated + ' updated, ' + r.skipped + ' skipped. ' + r.omitted + ' unmapped or adjusted nodes. Attachment names only.' : '')
      if (r) setView('Chats')
    } catch { tell('Could not refresh conversations.') }
    finally { setBusy(false) }
  }
  function chatRow(c: Conversation) {
    const info = filing(data, c)
    return <div className="file-row" key={c.id} draggable onDragStart={e => e.dataTransfer.setData('application/chatvas', c.id)}>
      {multi && <input type="checkbox" aria-label={'Select ' + c.title} checked={selection.includes(c.id)}
        onChange={e => select(e.target.checked ? [...selection, c.id] : selection.filter(id => id !== c.id))}/>}
      <button aria-current={c.id === current ? 'page' : undefined} title={[c.title, info.tags, c.importedProject].filter(Boolean).join(' · ')} onClick={() => open(c.id)}>
        {info.pinned ? <Pin/> : info.favorite ? <Star/> : <MessageSquare/>}<span>{c.title}</span>
      </button>
      <button className="icon" aria-label={'Organize ' + c.title} onClick={() => setManage([c.id])}><Ellipsis/></button>
    </div>
  }
  const grouped = new Map<string, Conversation[]>()
  for (const c of rows) {
    const key = chats[c.id]?.folder ?? ''
    if (!grouped.has(key)) grouped.set(key, [])
    grouped.get(key)!.push(c)
  }
  function tree(parent: string): React.ReactNode {
    return entries.filter(([,f]) => f.parent === parent).map(([id, f]) => {
      const shut = collapsed.includes(id)
      return <div key={id}>
        <div className="file-row" {...drop(id)} draggable onDragStart={e => e.dataTransfer.setData('application/chatvas', id)}>
          <button aria-expanded={!shut} title={folderPath(id)} onClick={() => fold(shut ? collapsed.filter(k => k !== id) : [...collapsed,id])}>
            {shut ? <ChevronRight/> : <ChevronDown/>}{f.icon || <FolderClosed color={f.color}/>}<span>{f.name}</span>
          </button>
          <button className="icon" aria-label={'Edit ' + f.name} onClick={() => setEdit({ id, folder: f })}><Ellipsis/></button>
        </div>
        {!shut && <div className="children">{tree(id)}{grouped.get(id)?.map(chatRow)}</div>}
      </div>
    })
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
    if (await save({ folders: next, chats: moved })) setEdit(undefined)
  }
  const field = (change: Partial<Folder>) => edit && setEdit({ ...edit, folder: { ...edit.folder, ...change } })
  const item = chats[manage[0] ?? ''] ?? {}
  const flat = query || view !== 'Chats'
  return <>
    <div className="file-tools">
      <select aria-label="Conversation filter" value={view} onChange={e => { setView(e.target.value); select([]) }}>
        {['Chats','Favorites','Archived','Trash'].map(v => <option key={v}>{v}</option>)}
      </select>
      <button className="icon" title="New folder" aria-label="New folder" onClick={() => setEdit({ id: '', folder: empty })}><FolderPlus/></button>
      <button className="icon" title="Select chats" aria-label="Select chats" aria-pressed={multi} onClick={() => { setMulti(!multi); select([]) }}><ListChecks/></button>
      <button className="icon" title="Import ChatGPT ZIP or JSON" aria-label="Import ChatGPT" disabled={busy} onClick={importChats}><Import/></button>
    </div>
    {multi && <button className="secondary" disabled={!selection.length} onClick={() => setManage(selection)}>Organize selected ({selection.length})</button>}
    {notice && <button className="report" role="status" onClick={() => tell('')}>{notice}</button>}
    <nav>
      {flat ? rows.map(chatRow) : <>
        {entries.length > 0 && <><h2>Projects</h2>{tree('')}</>}
        <h2 {...drop('')}>Unfiled chats</h2>
        {grouped.get('')?.map(chatRow)}
      </>}
      {!rows.length && <p>No matches</p>}
    </nav>
    {edit && <Modal className="organize" close={() => setEdit(undefined)}>
      <header><h2>{edit.id ? 'Edit folder' : 'New folder'}</h2></header>
      <div className="fields">
        <label>Name<input autoFocus maxLength={100} value={edit.folder.name} onChange={e => field({ name: e.target.value })}/></label>
        <label>Parent folder<select value={edit.folder.parent} onChange={e => field({ parent: e.target.value })}>
          <option value="">Top level</option>
          {entries.filter(([id]) => !lineage(data,id).includes(edit.id)).map(([id]) => <option key={id} value={id}>{folderPath(id)}</option>)}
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
      <div className="fields">
        <label>Move to<select value="" onChange={e => void apply(manage, { folder: e.target.value === 'root' ? '' : e.target.value, state: '' })}>
          <option disabled value="">Choose folder</option><option value="root">Unfiled chats</option>
          {entries.map(([id]) => <option key={id} value={id}>{folderPath(id)}</option>)}
        </select></label>
        <button onClick={() => void apply(manage, { favorite: !item.favorite })}>{item.favorite ? 'Remove from favorites' : 'Add to favorites'}</button>
        <button onClick={() => void apply(manage, { pinned: !item.pinned })}>{item.pinned ? 'Unpin' : 'Pin'}</button>
        <form onSubmit={e => { e.preventDefault(); void apply(manage, { tags: String(new FormData(e.currentTarget).get('tags')) }) }}>
          <label>Tags<input name="tags" maxLength={500} defaultValue={manage.length === 1 ? item.tags : ''}/></label>
          <button className="secondary">Save tags</button>
        </form>
        {view === 'Trash' || view === 'Archived' ? <button onClick={() => void apply(manage, { state: '' })}>Restore</button> :
          <button onClick={() => void apply(manage, { state: 'archive' })}>Archive</button>}
        {view !== 'Trash' && <button onClick={() => void apply(manage, { state: 'trash' })}>Move to trash</button>}
      </div>
    </Modal>}
  </>
}
