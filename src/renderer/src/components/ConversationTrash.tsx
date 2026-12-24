import { useEffect, useState } from 'react'
import { RotateCcw, Trash2 } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { check, publicIssue } from '../../../core/errors'
import type { Removal, TrashRemoval } from '../../../core/library'
import { unwrap } from '../workspace'
import type { LibraryPanel } from './useLibrary'
import './ConversationTrash.css'

type Props = { library:LibraryPanel }
const pageSize = 50

export function ConversationTrash({ library:l }:Props) {
  const { trash, workspace:w } = l
  const [target,review] = useState<string>()
  const [page,move] = useState(0)
  const [notice,tell] = useState('')
  const start = Math.min(page, Math.max(0, Math.ceil(trash.length / pageSize) - 1)) * pageSize
  const project = l.info!.projects.find(p => p.id === l.active)!
  const readOnly = w.host?.mode === 'hub'
  async function restore(id:string) {
    const { folders,chats } = w.organizer
    w.setIssue(null)
    if (await w.organize({ folders,chats:{ ...chats,[id]:{ ...chats[id],state:'' } } })) tell('Restored to Chats.')
  }
  if (target) return <RemovalReview library={l} target={target} back={() => review(undefined)}
    done={() => { review(undefined); tell(target === 'all' ? '' : 'Conversation permanently deleted.') }}/>
  return <>
    <div className="work-bar trash-bar">
      <h2>Trash · {project.name}</h2>
      <span>{trash.length.toLocaleString()} {trash.length === 1 ? 'conversation' : 'conversations'}</span>
      <button className="trash-action secondary" disabled={!trash.length || readOnly || w.saving}
        onClick={() => review('all')}><Trash2/>Empty Trash</button>
    </div>
    <div className="work-body" key={start}>
      {readOnly ? <p>Manage Trash on the host desktop.</p> : !trash.length ? <p role="status">Trash is empty for this project.</p> :
        <p>Restore a conversation to open it in Chats. Empty Trash permanently deletes every conversation in this project’s Trash.</p>}
      {notice && trash.length > 0 && <p role="status">{notice}</p>}
      {trash.slice(start,start+pageSize).map(chat => <div className="trash-row" key={chat.id}>
        <div><strong>{chat.title}</strong><span>Updated {new Date(chat.updatedAt).toLocaleString()}</span></div>
        <button aria-label={'Restore ' + chat.title} disabled={readOnly || w.saving} onClick={() => void restore(chat.id)}>
          <RotateCcw/>Restore</button>
        <button className="trash-action" aria-label={'Permanently delete ' + chat.title} disabled={readOnly || w.saving}
          onClick={() => review(chat.id)}>Delete permanently</button>
      </div>)}
    </div>
    {trash.length > pageSize && <footer>
      <span>{start+1}–{Math.min(start+pageSize,trash.length)} of {trash.length}</span>
      <button disabled={!start} onClick={() => move(start/pageSize-1)}>Previous</button>
      <button disabled={start+pageSize >= trash.length} onClick={() => move(start/pageSize+1)}>Next</button>
    </footer>}
  </>
}

export function RemovalReview({ library:l,target,back,done }:Props & { target:string; back:()=>void; done?:()=>void }) {
  const { workspace:w, active, trash } = l
  const fromTrash = l.tab === 'Trash'
  const project = l.info!.projects.find(p => p.id === active)!
  const [plan,show] = useState<Removal|TrashRemoval>()
  const [confirmed,confirm] = useState(false)
  const [busy,wait] = useState(false)
  const [error,report] = useState('')
  const [attempt,retry] = useState(0)
  function failed(error:unknown) {
    const issue = publicIssue(error)
    show(undefined)
    confirm(false)
    report(issue === 'changed' || issue === 'consent' || issue === 'history'
      ? 'The conversation list changed or the confirmation expired. Review the deletion again.'
      : issue === 'busy' ? 'A conversation is still receiving a reply. Wait for it to finish before deleting.' : issues[issue])
  }
  useEffect(() => {
    let mounted = true
    async function preview() {
      const next = target === 'all' ? unwrap(await window.chatlas.previewTrash(active))
        : unwrap(await window.chatlas.previewRemoval(target))
      if (!mounted) return
      check(next.projectId === active, 'changed')
      if ('ids' in next) {
        const ids = new Set(next.ids)
        check(fromTrash && ids.size && ids.size === trash.length && trash.every(c => ids.has(c.id)), 'changed')
      } else check(next.inTrash === fromTrash && next.id === target, 'changed')
      show(next)
    }
    void preview().catch(e => { if (mounted) failed(e) })
    return () => { mounted = false }
  }, [active, target, fromTrash, attempt])
  async function remove() {
    if (!plan || !confirmed || busy) return
    wait(true)
    try {
      const consent = { stamp:plan.stamp, confirmed:true as const }
      if ('ids' in plan) unwrap(await window.chatlas.emptyTrash({ ...consent,projectId:plan.projectId }))
      else unwrap(await window.chatlas.removeChat({ ...consent,id:plan.id }))
      await w.removed('ids' in plan ? plan.ids : [plan.id], plan.dependent)
      if (fromTrash) { done?.(); void l.refresh() }
      else l.close()
    } catch (e) { failed(e) }
    finally { wait(false) }
  }
  return <div className="work-body trash-review">
    {!fromTrash && <div className="time-buttons">
      <span>This action skips Trash and deletes the open conversation.</span>
      <button className="secondary" onClick={() => l.open('Trash')}>View Trash ({trash.length})</button>
    </div>}
    {error ? <><p role="alert">{error}</p>
      <button className="secondary" onClick={() => {
        if (fromTrash) { back(); void l.reload().catch(w.report) }
        else { report(''); retry(attempt+1) }
      }}>{fromTrash ? 'Refresh Trash' : 'Review again'}</button></> : !plan ? <p>Checking conversations…</p> : <>
      <h2>{'ids' in plan ? 'Empty Trash in “' + project.name + '”?' : 'Permanently delete “' + plan.title + '”?'}</h2>
      {'ids' in plan && <p>This permanently deletes {plan.ids.length.toLocaleString()} {plan.ids.length === 1 ? 'conversation' : 'conversations'} from this project’s Trash.</p>}
      <p>{plan.messages.toLocaleString()} messages · {plan.revisions.toLocaleString()} material revisions · {plan.dependent.toLocaleString()} directly dependent records in other chats.</p>
      <p>Chatlas removes linked memory and search records and redacts dependent excerpts.
        Backups, exports and previously delivered model inputs stay unchanged.</p>
      <label><input type="checkbox" checked={confirmed} disabled={busy} onChange={e => confirm(e.target.checked)}/>
        I understand this cannot be undone</label>
      <div className="time-buttons">
        <button className="secondary" onClick={back} disabled={busy}>Cancel</button>
        <button className="trash-action secondary" disabled={!confirmed || busy || (!fromTrash && (w.working || !!w.snapshot?.live))}
          onClick={() => void remove()}><Trash2/>{'ids' in plan ? 'Permanently delete all' : 'Permanently delete conversation'}</button>
      </div>
    </>}
  </div>
}
