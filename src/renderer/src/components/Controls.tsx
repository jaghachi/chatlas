import { useEffect, useRef, useState } from 'react'
import type { Tuning } from '../../../core/contracts'
import type { Organization } from '../organization'
import type { Workspace } from '../workspace'

export function Modal({ close, children }: { close: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog className="organize" ref={ref} onCancel={close}>{children}</dialog>
}

export function Controls({ org, workspace, close }: { org: Organization; workspace: Workspace; close: () => void }) {
  const { model, efforts, scopes, data, get, update } = org
  const [scope, setScope] = useState(workspace.snapshot!.conversation.id)
  const local = workspace.profileId === 'ollama'
  const options = get(scope)
  function patch(change: Tuning) {
    const next = { ...options, ...change }
    for (const key of Object.keys(next) as (keyof Tuning)[]) if (next[key] === undefined) delete next[key]
    update(scope, next)
  }
  function numeric(key: 'limit'|'temperature'|'topP'|'topK', label: string, min: number, max: number, step = 1) {
    return <label>{label}<input type="number" min={min} max={max} step={step}
      placeholder={String(org.tuning[key] ?? 'Default')} value={options[key] ?? ''}
      onChange={e => patch({ [key]: e.target.value === '' ? undefined : e.target.valueAsNumber })}/></label>
  }
  return <Modal close={close}>
    <header><h2>Model settings</h2><button onClick={close}>Done</button></header>
    <div className="fields">
      <label>Apply to<select value={scope} onChange={e => setScope(e.target.value)}>
        {scopes.map(id => <option key={id} value={id}>{id === 'global' ? 'All chats' :
          data.folders[id]?.name ?? (id === workspace.snapshot!.conversation.id ? 'This chat' : 'This branch')}</option>)}
      </select></label>
      <label>Preferred model<select value={org.preferred(scope) ?? ''} onChange={e => update(scope, e.target.value || null)}>
        <option value="">Inherit</option>
        {workspace.catalog?.models.map(id => <option value={id} key={id}>{workspace.catalog?.names?.[id] ?? id}</option>)}
      </select></label>
      <small>Settings below apply to {model} on this connection. Blank fields inherit defaults.</small>
      {efforts.length > 0 && <label>Reasoning effort<select value={options.effort ?? ''} onChange={e => patch({ effort: e.target.value || undefined })}>
        <option value="">Inherit ({org.tuning.effort ?? 'automatic'})</option>
        {efforts.map(e => <option key={e}>{e}</option>)}
      </select></label>}
      {numeric('limit', 'Max output tokens', 16, 128000)}
      {(local || model.startsWith('gpt-4')) && <>
        {numeric('temperature', 'Temperature', 0, 2, .01)}
        {numeric('topP', 'Top P', .01, 1, .01)}
      </>}
      {local && numeric('topK', 'Top K', 1, 1000)}
      <label>System instructions<textarea rows={4} maxLength={32000} value={options.instructions ?? ''}
        onChange={e => patch({ instructions: e.target.value || undefined })}/></label>
      <button className="secondary" onClick={() => update(scope, {})}>Reset settings for this model</button>
    </div>
  </Modal>
}
