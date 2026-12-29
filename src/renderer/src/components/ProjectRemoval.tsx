import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import type { Project } from '../../../core/library'
import { unwrap } from '../workspace'
import { Modal } from './Controls'
import type { LibraryPanel } from './useLibrary'

export function ProjectRemoval({ library, project }: { library: LibraryPanel; project: Project }) {
  const { workspace:w } = library
  const [busy, wait] = useState(false)
  const [error, report] = useState('')
  const count = w.allConversations.filter(c => c.projectId === project.id).length
  const close = () => library.reviewDelete(undefined)
  async function remove() {
    if (busy) return
    wait(true)
    try {
      unwrap(await window.chatlas.project({ op:'delete', projectId:project.id, revision:project.revision,
        chatCount:count, confirmed:true }))
      library.close()
      close()
      library.transfers.refresh()
      await library.reload().catch(w.report)
    } catch (e) {
      const issue = publicIssue(e)
      report(issue === 'busy' ? 'Wait for replies in this project to finish before deleting it.' :
        issue === 'changed' ? 'This project changed. Cancel and review it again.' : issues[issue])
      if (issue === 'changed') void library.reload().catch(w.report)
      wait(false)
    }
  }
  return <Modal className="organize project-removal" label="Delete project" close={busy ? undefined : close}>
    <header><h2>Delete “{project.name}”?</h2></header>
    <div className="fields">
      <p>{count ? <><strong>{count.toLocaleString()} {count === 1 ? 'chat' : 'chats'}</strong> and any subfolders will move to <strong>Unassigned</strong>. Archived chats and chats in Trash keep their status.</> :
        <>This project has no chats. Any subfolders will move to <strong>Unassigned</strong>.</>}</p>
      <p>Project settings and access grants will be removed permanently. Unassigned memory settings will apply.
        Linked memories may be withdrawn from GBrain.</p>
      {error && <p role="alert">{error}</p>}
    </div>
    <footer>
      <button autoFocus disabled={busy} onClick={close}>Cancel</button>
      <button className="secondary trash-action" disabled={busy || w.saving} onClick={() => void remove()}>
        <Trash2/>Delete project
      </button>
    </footer>
  </Modal>
}
