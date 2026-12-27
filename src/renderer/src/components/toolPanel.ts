import { useContext, useEffect, useState } from 'react'
import type { Candidate, ToolAdmin, ToolQuery, ToolState } from '../../../core/tools'
import { unwrap } from '../workspace'
import { ActivityContext } from './ToolActivity'
import type { LibraryPanel } from './useLibrary'

export type Panel={ data:ToolState;l:LibraryPanel;apply:(input:ToolAdmin)=>Promise<Candidate[]|undefined> }
export const when=(value:number)=>new Date(value).toLocaleString()
export const caller=(data:ToolState,id:string)=>data.clients.find(c=>c.id===id)?.name ?? (id==='model'?'Model turns':id==='owner'?'Desktop owner':'Removed client')

export function useToolPanel(l: LibraryPanel, query: ToolQuery) {
  const version = useContext(ActivityContext)?.version
  const [state, set] = useState<{projectId: string; data: ToolState}>()
  const [status, say] = useState('')
  const [busy, wait] = useState(false)
  const { projectId, conversationId, attempt, filter, offset } = query
  const w = l.workspace
  useEffect(() => {
    let current = true
    void window.chatlas.toolState(query).then(unwrap).then(data => {
      if (current) set({ projectId, data })
    }).catch(w.report)
    return () => { current = false }
  }, [version, projectId, conversationId, attempt, filter, offset])
  async function apply(input: ToolAdmin) {
    if (busy) return
    wait(true)
    say('')
    w.setIssue(null)
    try {
      const result = unwrap(await window.chatlas.toolAdmin(input))
      say(input.op === 'inspect' ? 'Definitions refreshed.' : input.op === 'approve' ? 'Decision recorded.' :
        input.op === 'connect' ? 'Server saved. Select it in Tools → Servers to review its tools.' :
        input.op === 'pair' ? 'Client paired. Grant access in Tools → Access.' : 'Access updated.')
      return result
    } catch (error) { w.report(error) }
    finally { wait(false) }
  }
  const panel = state?.projectId === projectId ? { data: state.data, l, apply } : undefined
  return { panel, status, say, busy }
}
