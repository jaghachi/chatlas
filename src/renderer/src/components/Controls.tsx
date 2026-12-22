import { useEffect, useRef, useState } from 'react'
import { isLocal, type Tuning } from '../../../core/contracts'
import type { Organization } from '../organization'
import type { Workspace } from '../workspace'

export function Modal({ close, children, className, label, labelledBy }: {
  close?: () => void; children: React.ReactNode; className?: string; label?: string; labelledBy?: string
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog className={className} aria-label={label} aria-labelledby={labelledBy} ref={ref}
    onCancel={event => {
      event.preventDefault()
      // Escape in Manage accounts must not also dismiss its parent Settings.
      event.stopPropagation()
      close?.()
    }}>{children}</dialog>
}

export function TuningFields({ provider, model, options, inherited = {}, efforts, save }: {
  provider: string; model: string; options: Tuning; inherited?: Tuning; efforts: string[]; save: (next: Tuning) => void
}) {
  const local = isLocal(provider)
  function patch(change: Tuning) {
    const next = { ...options, ...change }
    for (const key of Object.keys(next) as (keyof Tuning)[]) if (next[key] === undefined) delete next[key]
    save(next)
  }
  function numeric(key: 'limit'|'temperature'|'topP'|'topK', label: string, min: number, max: number, step = 1) {
    return <label>{label}<input type="number" min={min} max={max} step={step}
      placeholder={String(inherited[key] ?? 'Default')} defaultValue={options[key] ?? ''}
      onChange={e => {
        if (e.target.validity.valid) patch({ [key]: e.target.value === '' ? undefined : e.target.valueAsNumber })
      }} onBlur={e => { if (!e.target.validity.valid) e.target.value = String(options[key] ?? '') }}/></label>
  }
  return <>
    {efforts.length > 0 && <label>Reasoning effort<select value={options.effort ?? ''} onChange={e => patch({ effort: e.target.value || undefined })}>
      <option value="">Inherit ({inherited.effort ?? 'automatic'})</option>
      {efforts.map(e => <option key={e}>{e}</option>)}
    </select></label>}
    {numeric('limit', 'Max output tokens', 16, 128000)}
    {(local || model.startsWith('gpt-4')) && <>
      {numeric('temperature', 'Temperature', 0, 2, .01)}
      {numeric('topP', 'Top P', .01, 1, .01)}
    </>}
    {local && numeric('topK', 'Top K', 1, provider === 'unsloth' ? 100 : 1000)}
    <label>System instructions<textarea rows={4} maxLength={32000} value={options.instructions ?? ''}
      onChange={e => patch({ instructions: e.target.value || undefined })}/></label>
  </>
}

export function Controls({ org, workspace, close }: { org: Organization; workspace: Workspace; close: () => void }) {
  const { model, efforts, scopes, data, get, update } = org
  const [scope, setScope] = useState(workspace.snapshot!.conversation.id)
  const [reset, setReset] = useState(0)
  return <Modal className="organize" close={close}>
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
      <small>Settings apply to {workspace.catalog?.names?.[model] ?? model}. Blank fields inherit defaults.</small>
      <TuningFields key={[model, scope, reset].join('/')} provider={workspace.profileId} model={model}
        options={get(scope)} inherited={org.tuning} efforts={efforts} save={next => update(scope, next)}/>
      <button className="secondary" onClick={() => { update(scope, {}); setReset(reset + 1) }}>Reset settings for this model</button>
    </div>
  </Modal>
}
