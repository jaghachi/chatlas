import { useEffect, useRef, useState } from 'react'
import { isLocal, type Catalog, type Tuning } from '../../../core/contracts'
import { inputBudget, minimumInput, modelBudget, reasoningSource, reasoningState } from '../../../core/capabilities'
import type { Organization } from '../organization'
import type { Workspace } from '../workspace'
import { ContextSettings, DiscoveryDetails } from './ModelDetails'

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

interface FieldProps { catalog: Catalog; org: Organization; scope: string; model: string }

function GenerationSettings({ catalog, org, scope, model }: FieldProps) {
  const provider = catalog.profile.id
  const caps = catalog.capabilities?.[model] ?? {}
  const options = org.get(scope, provider, model)
  const inherited = scope === 'global' ? {} : org.inherited(scope, model, provider)
  const reasoning = reasoningState(caps)
  const efforts = reasoning === 'configurable' ? caps.efforts ?? [] : []
  const effective = modelBudget(caps, isLocal(catalog.profile), org.get('global', provider, model).context,
    caps.outputLimit ? options.limit ?? inherited.limit : undefined)
  const max = Math.min(caps.maxOutput ?? Number.MAX_SAFE_INTEGER,
    effective.context ? effective.context - minimumInput : Number.MAX_SAFE_INTEGER)
  const [error, setError] = useState('')
  function patch(change: Tuning) {
    const next = { ...options, ...change }
    for (const key of Object.keys(next) as (keyof Tuning)[]) if (next[key] === undefined) delete next[key]
    org.update(scope, next, provider, model)
  }
  function numeric(key: 'limit'|'temperature'|'topP'|'topK', label: string, min: number, max: number, step = 1) {
    return <label>{label}<input type="number" min={min} max={max} step={step}
      placeholder={String(inherited[key] ?? 'Provider default')} defaultValue={options[key] ?? ''}
      onChange={e => {
        setError(e.target.validationMessage)
        if (e.target.validity.valid) patch({ [key]: e.target.value === '' ? undefined : e.target.valueAsNumber })
      }} onBlur={e => {
        if (!e.target.validity.valid) e.target.value = String(options[key] ?? '')
        setError('')
      }}/></label>
  }
  // A stale override still masks a parent preference. Display the same
  // provider default as validTuning sends, preserving the saved choice until
  // the user changes it or that level is available again.
  const saved = options.effort ?? org.inheritedEffort(scope, model, provider)
  const stale = !!saved && !efforts.includes(saved)
  const effort = stale ? '' : options.effort ?? (scope === 'global' ? '' : '@inherit')
  const providerDefault = scope === 'global' ? undefined : ''
  return <section className="generation-settings">
    <h3>Generation</h3>
    <div className="tuning-grid">
      {!!efforts.length && <label>Reasoning effort<select value={effort}
        onChange={e => patch({ effort: e.target.value === '@inherit' ? undefined : e.target.value || providerDefault })}>
        {scope !== 'global' && <option value="@inherit">Inherit ({inherited.effort ?? 'provider default'})</option>}
        <option value="">Provider default{caps.defaultEffort && ' · ' + caps.defaultEffort}</option>
        {efforts.map(e => <option key={e} value={e}>{caps.booleanEfforts?.includes(e) ? e === 'true' ? 'On' : 'Off' : e}</option>)}
      </select></label>}
      {caps.outputLimit && numeric('limit', 'Max output tokens', caps.minOutput ?? 1, max)}
      {caps.temperature && numeric('temperature', 'Temperature', 0, 2, .01)}
      {caps.topP && numeric('topP', 'Top P', .01, 1, .01)}
      {caps.topK && numeric('topK', 'Top K', 1, caps.maxTopK ?? 1000)}
    </div>
    {reasoningSource(caps, catalog.cached) === 'rejected'
      ? <small role="status">The provider rejected the reasoning setting. Chatlas will use the provider default. Refresh models to check support again.</small>
      : reasoning === 'fixed' ? <small>Reasoning is fixed by the provider{caps.defaultEffort && ' · ' + caps.defaultEffort}.</small>
      : reasoning === 'unsupported' ? <small>This model does not support reasoning on this connection.</small>
      : reasoning === 'unknown' && <small>Reasoning support is unknown. Chatlas uses the provider default.</small>}
    {stale && <small className="effort-warning" role="status">
      The saved effort is unavailable. The provider default applies until that effort is supported again.
      <button onClick={() => patch({ effort: providerDefault })}>{options.effort ? 'Clear saved effort' : 'Keep provider default here'}</button>
    </small>}
    {error ? <small role="alert" className="settings-error">{error}</small> :
      !!effective.context && inputBudget(effective) < minimumInput && <small role="alert" className="settings-error">
        Increase the context window or lower the output limit to leave at least {minimumInput} input tokens.
      </small>}
    {caps.maxOutput && <small>Maximum output · {caps.maxOutput.toLocaleString()} tokens</small>}
    {catalog.profile.authorization === 'oauth' && !caps.outputLimit && !caps.temperature && !caps.topP
      ? <small>ChatGPT chooses the output limit and sampling settings. Chatlas reserves space for a reply, but this connection has no verified controls for output tokens, temperature or Top P.</small>
      : (!caps.outputLimit || !caps.temperature || !caps.topP) &&
        <small>Controls are hidden when support is unavailable or unknown for this connection.</small>}
    <label>System instructions<textarea rows={4} maxLength={32000} value={options.instructions ?? ''}
      onChange={e => patch({ instructions: e.target.value || undefined })}/></label>
  </section>
}

export function ModelFields(props: FieldProps) {
  const { org, scope, catalog, model } = props
  const [revision, setRevision] = useState(0)
  return <>
    {catalog.models.includes(model) && <div className="model-fields" key={[catalog.profile.id, model, revision].join('/')}>
      <ContextSettings {...props}/>
      <GenerationSettings key={scope} {...props}/>
      <button className="secondary" onClick={() => {
        org.update(scope, {}, catalog.profile.id, model)
        setRevision(revision + 1)
      }}>Reset settings for this model</button>
    </div>}
    <DiscoveryDetails {...props}/>
  </>
}

export function Controls({ org, workspace, close,pinned }: { org: Organization; workspace: Workspace; close: () => void; pinned?:{ profileId:string;model:string } }) {
  const { scopes, data, update } = org
  const catalog=pinned?workspace.catalogs[pinned.profileId]:workspace.catalog
  const [scope, setScope] = useState(org.settingsScope)
  const model = pinned?.model ?? org.modelFor(scope)
  const selected = org.preferred(scope)
  return <Modal className="organize model-controls" label="Model settings" close={close}>
    <header><h2>Model settings</h2><button onClick={close}>Done</button></header>
    <div className="fields">
      <label>Apply to<select value={scope} onChange={e => setScope(e.target.value)}>
        {scopes.map(id => <option key={id} value={id}>{id.startsWith('prompt-')?'This prompt':id === 'global' ? 'All chats' :
          data.folders[id]?.name ?? (id === workspace.snapshot!.conversation.id ? 'This chat' : 'This branch')}</option>)}
      </select></label>
      {!pinned && <label>Preferred model<select value={selected ?? ''} onChange={e => update(scope, e.target.value || null)}>
        {!scope.startsWith('prompt-') && <option value="">{scope === 'global' ? 'Initial selection' : 'Inherit'}</option>}
        {selected && !catalog?.models.includes(selected) && <option value={selected} disabled>Unavailable · {selected}</option>}
        {catalog?.models.map(id => <option value={id} key={id}>{catalog.names?.[id] ?? id}</option>)}
      </select></label>}
      <small>Settings apply to {catalog?.names?.[model] ?? model}. {scope.startsWith('prompt-')?'Changes apply only to this prompt.':'Blank generation fields inherit defaults.'}</small>
      {catalog && <ModelFields org={org} scope={scope} model={model} catalog={catalog}/>}
    </div>
  </Modal>
}
