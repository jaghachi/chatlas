import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import type { Project } from '../../../core/library'
import { unwrap } from '../workspace'
import { Modal } from './Controls'
import type { LibraryPanel } from './useLibrary'

export function ProjectRemoval({ library, projects }: { library: LibraryPanel; projects: Project[] }) {
  const { workspace:w } = library
  const [busy, wait] = useState(false)
  const [error, report] = useState('')
  const [targets] = useState(() => {
    const counts = new Map<string,number>()
    for (const {projectId} of w.allConversations) {
      if (projectId) counts.set(projectId,(counts.get(projectId) ?? 0) + 1)
    }
    return projects.map(({id,revision}) => ({ projectId:id, revision, chatCount:counts.get(id) ?? 0 }))
  })
  const count = targets.reduce((total,p) => total + p.chatCount,0)
  const single = projects.length === 1
  const label = single ? 'Delete project' : 'Delete projects'
  const close = () => library.reviewDelete(undefined)
  async function remove() {
    if (busy) return
    wait(true)
    try {
      unwrap(await window.chatlas.project(single ? { op:'delete', ...targets[0]!, confirmed:true } :
        { op:'deleteMany', projects:targets, confirmed:true }))
      library.close()
      close()
      library.transfers.refresh()
      await library.reload().catch(w.report)
    } catch (e) {
      const issue = publicIssue(e)
      if (issue === 'invalid') {
        // The development sidebar can update while the desktop process is
        // still running an older project API. Never retry a batch piecemeal.
        report('Chatlas didn’t recognize this deletion request. Quit Chatlas completely and reopen it to load the update, then try again.')
      } else if (issue === 'changed' || issue === 'project') {
        report('The selection changed. No projects were deleted. Cancel and review the selection again.')
        void library.reload().catch(w.report)
      } else if (issue === 'busy') {
        report('Wait for replies in the selected projects to finish. No projects were deleted.')
      } else report(issues[issue])
      wait(false)
    }
  }
  return <Modal className="organize project-removal" label={label} close={busy ? undefined : close}>
    <header><h2>{single ? 'Delete “' + projects[0]!.name + '”?' : 'Delete ' + projects.length.toLocaleString() + ' projects?'}</h2></header>
    <div className="fields">
      {!single && <ul aria-label="Selected projects">{projects.map((p,i) => <li key={p.id}>
        <span>{p.name}</span><small>{targets[i]!.chatCount.toLocaleString()} {targets[i]!.chatCount === 1 ? 'chat' : 'chats'}</small>
      </li>)}</ul>}
      <p>{count ? <><strong>{count.toLocaleString()} {count === 1 ? 'chat' : 'chats'}</strong> and any subfolders will move to <strong>Unassigned</strong>. Archived chats and chats in Trash keep their status.</> :
        <>{single ? 'This project has no chats.' : 'These projects have no chats.'} Any subfolders will move to <strong>Unassigned</strong>.</>}</p>
      <p>Project settings and access grants will be removed permanently. Unassigned memory settings will apply.
        Linked memories may be withdrawn from GBrain.</p>
      {error && <p role="alert">{error}</p>}
    </div>
    <footer>
      <button autoFocus disabled={busy} onClick={close}>Cancel</button>
      <button className="secondary trash-action" disabled={busy || w.saving} onClick={() => void remove()}>
        <Trash2/>{label}
      </button>
    </footer>
  </Modal>
}
