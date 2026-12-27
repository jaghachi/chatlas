import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Play, Server } from 'lucide-react'
import { isLocal, issues, type Catalog, type LocalProvider, type Profile } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unwrap, type Workspace } from '../workspace'

const templates = {
  ollama: { name: 'Ollama', port: 11434, hint: 'Start Ollama on this computer to check installed models.' },
  lmstudio: { name: 'LM Studio', port: 1234, hint: 'Start the server without authentication. Disable LM Link to keep processing on this computer.' },
  unsloth: { name: 'Unsloth Studio', port: 8888, hint: 'Create a key in Studio’s API settings to connect to your downloaded models.' },
  compatible: { name: 'OpenAI-compatible', port: 8000, hint: 'Use a trusted server with /v1/models and /v1/chat/completions. It may forward requests.' }
} satisfies Record<LocalProvider, { name: string; port: number; hint: string }>

type LocalProfile = Profile & { provider: LocalProvider }

function nextName(provider: LocalProvider, profiles: Profile[]) {
  const base = templates[provider].name
  const names = new Set(profiles.map(p => p.label.toLowerCase()))
  let label = base
  for (let suffix = 2; names.has(label.toLowerCase()); suffix++) label = base + ' ' + suffix
  return label
}

function status(catalog: Catalog) {
  if (catalog.issue) return issues[catalog.issue]
  const active = catalog.studio?.active
  if (active) return 'Active model is ' + (catalog.names?.[active] ?? active)
  if (catalog.studio) return 'No active model'
  return catalog.models.length + (catalog.models.length === 1 ? ' model' : ' models')
}

function LocalEditor({ workspace, provider, profile, close }: {
  workspace: Workspace; provider: LocalProvider; profile?: Profile; close: (id?: string) => void
}) {
  const template = templates[provider]
  const [port, setPort] = useState(profile?.destination.split(':').at(-1) ?? String(template.port))
  const [authenticated, setAuthenticated] = useState(profile?.authorization === 'apiKey')
  const [sessionOnly, setSessionOnly] = useState(false)
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const form = useRef<HTMLFormElement>(null)
  const studio = provider === 'unsloth'
  const custom = provider === 'compatible'
  const needsKey = studio || (custom && authenticated)
  const validPort = Number.isInteger(+port) && +port >= 1024 && +port <= 65535
  const destination = 'http://127.0.0.1:' + Number(port)
  const reuse = profile?.authorization === 'apiKey' && profile.available && profile.destination === destination
  const disabled = !!busy || workspace.switching
  useEffect(() => {
    if (needsKey) void window.chatlas.protection(undefined)
      .then(result => setSessionOnly(!result.ok || result.value === 'session')).catch(() => setSessionOnly(true))
  }, [needsKey])
  useEffect(() => { form.current?.scrollIntoView({ block: 'nearest' }) }, [needsKey, error, message, sessionOnly])

  async function perform(activity: string, action: () => Promise<void>) {
    setBusy(activity)
    setMessage('')
    setError('')
    try { await action() }
    catch (err) { setError(issues[publicIssue(err)]) }
    finally { setBusy('') }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = event.currentTarget.elements
    const label = (fields.namedItem('label') as HTMLInputElement).value.trim()
    const secret = fields.namedItem('secret') as HTMLInputElement | null
    const key = secret?.value.trim()
    if (secret) secret.value = ''
    void perform('Testing connection…', async () => {
      const result = await workspace.saveLocal({
        provider, port: +port, label, ...(profile && { id: profile.id }), ...(key && { key }),
        ...(custom && authenticated && { authenticated: true })
      })
      close(result.profile.id)
    })
  }

  return <form className="local-editor" ref={form} autoComplete="off" onSubmit={submit}
    onChange={() => { setError(''); setMessage('') }}>
    <div><strong>{profile ? 'Edit' : 'Add'} {custom ? 'OpenAI-compatible server' : template.name}</strong>
      <p>{template.hint}</p>
      {custom && <p>If the server omits the context window, you can override the safe default in Settings → Models.</p>}</div>
    <div className="local-fields">
      <label>Profile name<input name="label" required autoFocus maxLength={40} autoComplete="off"
        defaultValue={profile?.label ?? nextName(provider, workspace.profiles.filter(isLocal))} disabled={disabled}/></label>
      <label>Local port<input type="number" required min={1024} max={65535} value={port}
        onChange={e => setPort(e.target.value)} disabled={disabled}/></label>
    </div>
    <small>{validPort ? destination + (custom ? '/v1' : '') : 'Enter a local port from 1024 to 65535.'}</small>
    {custom && <label className="local-auth"><input type="checkbox" checked={authenticated}
      onChange={e => setAuthenticated(e.target.checked)} disabled={disabled}/>Use API key</label>}
    {needsKey && <>
      <label>{studio ? 'Studio API key' : 'Local API key'}<input key={port} name="secret" type="password" autoComplete="new-password"
        spellCheck={false} maxLength={studio ? 1011 : 1024} required={!reuse} disabled={disabled}
        placeholder={reuse ? 'Leave blank to reuse the saved key' : studio ? 'sk-unsloth-…' : 'Enter the local server’s key'}/></label>
      {sessionOnly && <small>Secure storage is unavailable. This key will only last for this session.</small>}
    </>}
    <div className="local-actions">
      {studio && <button type="button" className="secondary" disabled={disabled || !validPort}
        onClick={() => perform('Starting Studio…', async () => {
          const result = unwrap(await window.chatlas.startStudio(+port))
          setMessage((result === 'running' ? 'Studio is already running' : 'Studio started') + ' at ' + destination + '.')
        })}><Play/>Start Studio</button>}
      <button type="button" disabled={!!busy} onClick={() => close()}>Cancel</button>
      <button className="primary" disabled={disabled}>Test and save</button>
    </div>
    {error && <p className="settings-error" role="alert">{error}</p>}
    {(busy || message) && <p className="settings-status" role="status">{busy || message}</p>}
  </form>
}

export function LocalModels({ workspace, onAdded }: { workspace: Workspace; onAdded?: (id: string) => void }) {
  const profiles = workspace.profiles.filter((p): p is LocalProfile => isLocal(p) && Object.hasOwn(templates, p.provider))
  const editable = workspace.host?.mode !== 'hub'
  const [edit, setEdit] = useState<LocalProvider | LocalProfile>()
  const [removing, setRemoving] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const disabled = !!edit || !!removing || workspace.switching

  function close(id?: string) {
    setEdit(undefined)
    if (id) onAdded?.(id)
  }

  async function remove(id: string) {
    setBusy(true)
    try {
      await workspace.removeLocal(id)
      setRemoving('')
    } catch (err) { setError(issues[publicIssue(err)]) }
    finally { setBusy(false) }
  }

  return <section className="local-models">
    <div className="local-heading">
      <div><h3><Server/>Local Models</h3>
        {!onAdded && !profiles.length && <p>{editable ? 'Connect a model server on this computer.' : 'No local providers configured on the host.'}</p>}</div>
      {editable && <select aria-label="Add local provider" disabled={disabled} value=""
        onChange={e => setEdit(e.target.value as LocalProvider)}>
        <option value="" disabled>Add local provider</option>
        {Object.entries(templates).map(([provider, template]) => <option key={provider} value={provider}>
          {provider === 'compatible' ? 'Custom · ' : ''}{template.name}
        </option>)}
      </select>}
    </div>
    {editable && typeof edit === 'string' && <LocalEditor workspace={workspace} provider={edit} close={close}/>}
    {!onAdded && profiles.map(profile => {
      const { id, label, provider, destination } = profile
      const catalog = workspace.catalogs[id]
      const refreshing = workspace.refreshingIds.has(id)
      const template = templates[provider].name
      if (editable && typeof edit === 'object' && edit.id === id) return <LocalEditor key={id}
        workspace={workspace} provider={provider} profile={profile} close={close}/>
      return <div key={id} className="local-profile">
        <div><strong>{label}</strong>
          {editable && removing === id ? <>
            <p>Remove this connection? Your chats will stay saved.</p>
            {error && <p role="alert" className="settings-error">{error}</p>}
          </> : <p role="status">
            {label !== template && template + ' · '}{destination.slice('http://'.length)}{provider === 'compatible' && '/v1'}
            {refreshing ? ' · Checking…' : catalog && ' · ' + status(catalog)}
          </p>}
        </div>
        <div className="local-actions">
          {editable && removing === id ? <>
            <button disabled={busy} onClick={() => setRemoving('')}>Cancel</button>
            <button className="local-remove secondary" disabled={busy} onClick={() => remove(id)}>Confirm removal</button>
          </> : <>
            <button className="secondary" aria-label={'Check ' + label} disabled={disabled || refreshing}
              onClick={() => workspace.fetchModels(id)}>Check</button>
            {editable && <>
              <button aria-label={'Edit ' + label} disabled={disabled || refreshing} onClick={() => setEdit(profile)}>Edit</button>
              <button aria-label={'Remove ' + label} disabled={disabled || refreshing}
                onClick={() => { setError(''); setRemoving(id) }}>Remove</button>
            </>}
          </>}
        </div>
      </div>
    })}
  </section>
}
