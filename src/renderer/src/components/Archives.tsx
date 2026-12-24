import { useEffect, useRef, useState } from 'react'
import type { ExportPreview,ImportPreview,ImportProgress } from '../../../core/archives'
import type { Project } from '../../../core/library'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unwrap, type Workspace } from '../workspace'

export function ImportArchive({ project, projects, refresh }: { project:string;projects:Project[];refresh:()=>Promise<void> }) {
  const [alias,name] = useState('Local account')
  const [scope,choose] = useState(project)
  const [restore,allow] = useState(false)
  const [legacy,match] = useState(false)
  const [busy,setBusy] = useState(false)
  const [preview,show] = useState<ImportPreview>()
  const [progress,update] = useState<ImportProgress>()
  const [error,report] = useState('')
  const active = useRef(0)
  const api = window.chatlas
  useEffect(() => () => { active.current++; void api.discardArchive(undefined) },[])
  async function run() {
    const token = ++active.current
    setBusy(true); report('')
    try {
      if (!preview) {
        update(undefined)
        const plan = unwrap(await api.importChats({ alias:alias.trim(),projectId:scope,restore,linkLegacy:legacy }))
        if (plan && active.current===token) show(plan)
        return
      }
      while (active.current === token) {
        const done = unwrap(await api.applyImport({ stamp:preview.stamp,confirmed:true }))
        update(done)
        if (done.done) { show(undefined); break }
      }
      await refresh()
    } catch (e) { if (token===active.current) report(issues[publicIssue(e)]) }
    finally { if (token===active.current) setBusy(false) }
  }
  return <><div className="work-body">
    {!preview ? <>
      <p>Choose an account and destination, then select your original ChatGPT ZIP, all related JSON parts together,
        or a Chatlas archive. Files stay on this device.</p>
      <p>Large ZIPs don’t need splitting. Chatlas reads conversations and skips attachments.</p>
      <label>Local account alias<input value={alias} maxLength={100} onChange={e => name(e.target.value)}/></label>
      <p>Use the same alias on repeat imports. Give different accounts different aliases, even if their conversations have identical names.</p>
      <label>Destination project<select value={scope} onChange={e => choose(e.target.value)}>
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <details><summary>Recovery and legacy account matching</summary>
        <label><input type="checkbox" checked={legacy} onChange={() => match(!legacy)}/>I verified that matching legacy conversation IDs belong to this account</label>
        <label><input type="checkbox" checked={restore} onChange={() => allow(!restore)}/>Restore previously deleted source conversations in this file</label>
      </details>
    </> : <>
      <strong>{preview.portable ? 'Chatlas' : 'ChatGPT'} · {alias} → {projects.find(p => p.id===scope)?.name}</strong>
      <p>{preview.conversations} conversations · {preview.fresh} new messages · {preview.duplicate} duplicates · {preview.changed} changed ·
        {' '}{preview.unsupported} unsupported · {preview.uncertain} uncertain · {preview.blocked} deleted or out of scope</p>
      {!!preview.legacy && <p>{preview.legacy} possible legacy matches. {legacy ? 'Matching records will use the existing namespace.' :
        'They will stay separate unless you verify the account under recovery settings.'}</p>}
      <p>Changed and ambiguous records stay read-only. Imported memory needs review. Main paths stay off until you designate one.</p>
      {preview.sample.map((sample,i) => <div key={i}><strong>{sample.title}</strong>
        {sample.items.map((item,n) => <p key={n} style={{ marginLeft:item.parent ? 18:0 }}>
          {n+1} · {item.role} · {item.reason ?? (item.parent ? 'after '+ item.parent:'root')} · {item.text}</p>)}</div>)}
    </>}
    {progress && <p role="status">{progress.added} new, {progress.updated} updated, {progress.skipped} skipped. {progress.omitted} archived.
      {' '}{progress.processed} of {progress.total} processed · Receipt {progress.batch.slice(0,12)}</p>}
    {error && <p role="alert">{error}</p>}
  </div><footer>
    {(busy || preview) && <button onClick={() => {
      active.current++; void api.discardArchive(undefined); setBusy(false); show(undefined); void refresh()
    }}>Cancel import</button>}
    <button className="primary" disabled={busy || !alias.trim()} onClick={() => void run()}>
      {busy ? (preview ? 'Importing…' : 'Reading files…') : preview ? 'Apply import' : 'Choose files and preview'}</button>
  </footer></>
}

export function ExportArchive({ project,workspace:w }: { project:string;workspace:Workspace }) {
  const chats = w.conversations.filter(c => c.projectId===project)
  const [ids,select] = useState<string[]>([w.snapshot!.conversation.id])
  const [materials,include] = useState(true)
  const [memory,remember] = useState(false)
  const [plan,show] = useState<ExportPreview>()
  const [busy,setBusy] = useState(false)
  const [saved,done] = useState(false)
  useEffect(() => () => { void window.chatlas.discardArchive(undefined) },[])
  async function run() {
    setBusy(true); done(false)
    try {
      if (!plan) show(unwrap(await window.chatlas.planExport({ projectId:project,chats:ids,materials,memory })))
      else if (unwrap(await window.chatlas.writeExport({ stamp:plan.stamp,confirmed:true }))) { show(undefined); done(true) }
    } catch (e) { show(undefined); w.report(e) }
    finally { setBusy(false) }
  }
  return <><div className="work-body">
    <strong>Plaintext export · Readable by anyone with the file</strong>
    <p>Review your content for sensitive details. No connection credentials, tool permissions, model settings or imported binaries are included.</p>
    {!plan ? <>
      <div className="time-buttons">
        <button onClick={() => select(chats.map(c => c.id))}>Select project</button>
        <label><input type="checkbox" checked={materials} onChange={() => include(!materials)}/>Materials and links</label>
        <label><input type="checkbox" checked={memory} onChange={() => remember(!memory)}/>Accepted project memory</label>
      </div>
      {chats.map(c => <label key={c.id}><input type="checkbox" checked={ids.includes(c.id)}
        onChange={() => select(ids.includes(c.id) ? ids.filter(id => id!==c.id) : [...ids,c.id])}/>{c.title}</label>)}
    </> : <p>{plan.conversations} conversations · {plan.messages} messages · {plan.materials} material revisions · {plan.memories} memories ·
      {' '}{plan.excluded} excluded · {plan.bytes.toLocaleString()} bytes</p>}
    {saved && <p role="status">Plaintext archive saved.</p>}
  </div><footer>{plan && <button onClick={() => show(undefined)}>Change selection</button>}
    <button disabled={!ids.length || busy} className="primary" onClick={() => void run()}>{plan ? 'Save plaintext archive…' : 'Preview export'}</button>
  </footer></>
}
