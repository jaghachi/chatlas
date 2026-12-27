import { LoaderCircle } from 'lucide-react'
import type { Catalog } from '../../../core/contracts'
import type { Workspace } from '../workspace'

export function StudioSwitch({ catalog, model, workspace }: {
  catalog: Catalog; model: string; workspace: Workspace
}) {
  const id = catalog.profile.id
  const active = catalog.studio?.active ?? null
  const busy = workspace.switchingId === id || catalog.studio?.loading
  if (busy) return <div className="studio-switch" role="status"><LoaderCircle className="spin"/>Studio is loading a model…
    {workspace.switchingId === id && workspace.loadProgress !== null && <>
      <progress aria-label="Studio model load" value={workspace.loadProgress} max="100"/>{workspace.loadProgress}%
    </>}
    {!workspace.switching && <button onClick={() => workspace.fetchModels(id)}>Refresh</button>}
  </div>
  if (!model || model === active || !catalog.models.includes(model)) return null
  return <div className="studio-switch" role="status">
    <span>{active ? <>Studio is running <strong>{catalog.names?.[active]}</strong>. Switching may interrupt other apps.</> :
      'No model is active in Studio.'}</span>
    <button className="secondary" disabled={workspace.working || workspace.switching || workspace.refreshingIds.has(id)}
      onClick={() => workspace.switchStudio(id, model, active)}>
      Switch to {catalog.names?.[model]}
    </button>
  </div>
}
