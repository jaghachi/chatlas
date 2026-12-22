import { useEffect, useState, type FormEvent } from 'react'
import { LoaderCircle, Play, Server } from 'lucide-react'
import { issues, type Catalog } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unwrap, type Workspace } from '../workspace'

export function StudioSwitch({ catalog, model, workspace }: {
  catalog: Catalog; model: string; workspace: Workspace
}) {
  const active = catalog.studio?.active ?? null
  const busy = workspace.switching || catalog.studio?.loading
  if (busy) return <div className="studio-switch" role="status"><LoaderCircle className="spin"/>Studio is loading a model…
    {workspace.switching && workspace.loadProgress !== null && <>
      <progress aria-label="Studio model load" value={workspace.loadProgress} max="100"/>{workspace.loadProgress}%
    </>}
    {!workspace.switching && <button onClick={() => workspace.fetchModels('unsloth')}>Refresh</button>}
  </div>
  if (!model || model === active || !catalog.models.includes(model)) return null
  return <div className="studio-switch" role="status">
    <span>{active ? <>Studio is running <strong>{catalog.names?.[active]}</strong>. Switching may interrupt other apps.</> :
      'No model is active in Studio.'}</span>
    <button className="secondary" disabled={workspace.working || workspace.refreshingIds.has('unsloth')}
      onClick={() => workspace.switchStudio(model, active)}>
      Switch to {catalog.names?.[model]}
    </button>
  </div>
}

export function StudioSettings({ workspace }: { workspace: Workspace }) {
  const api = window.chatlas
  const studio = workspace.profiles.find(p => p.id === 'unsloth')
  const savedPort = studio?.destination.split(':').at(-1) ?? '8888'
  const [port, setPort] = useState(savedPort)
  const [busy, setBusy] = useState('')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [forgetting, setForgetting] = useState(false)
  const [sessionOnly, setSessionOnly] = useState(false)
  useEffect(() => { api.protection(undefined).then(result => setSessionOnly(!result.ok || result.value === 'session')) }, [])
  const configured = studio?.available && savedPort === port
  const disabled = !!busy || workspace.switching
  async function perform(label: string, action: () => Promise<string>) {
    setBusy(label)
    setStatus('')
    setError('')
    try {
      setStatus(await action())
      workspace.setIssue(null)
    } catch (error) { setError(issues[publicIssue(error)]) }
    finally { setBusy('') }
  }

  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const input = event.currentTarget.elements.namedItem('studioSecret') as HTMLInputElement
    const key = input.value.trim()
    input.value = ''
    void perform('Testing connection…', async () => {
      const catalog = unwrap(await api.connectStudio({ port: Number(port), ...(key ? { key } : {}) }))
      workspace.acceptCatalog('unsloth', catalog)
      const active = catalog.studio?.active
      return 'Connected · ' + (active ? 'Active model is ' + catalog.names?.[active] : 'No active model') +
        (catalog.issue ? '. ' + issues[catalog.issue] : '. Choose a model in Models or in your chat.')
    })
  }

  return <section className="studio-settings">
    <h3><Server/>Local · Unsloth Studio</h3>
    <p>Studio runs your downloaded models. Create a key in Studio’s API settings and connect on this computer.</p>
    <form onSubmit={connect} autoComplete="off">
      <div className="studio-credentials">
        <label>Local port<input type="number" required min={1024} max={65535} value={port}
          onChange={e => { setPort(e.target.value); setStatus(''); setError('') }} disabled={disabled}/></label>
        <label>Studio API key<input name="studioSecret" type="password" autoComplete="new-password" spellCheck={false}
          maxLength={1010} required={!configured} disabled={disabled}
          placeholder={configured ? 'Key saved · leave blank to reuse' : 'sk-unsloth-…'}/></label>
      </div>
      {sessionOnly && <small>Secure storage is unavailable. This key will only last for this session.</small>}
      <div className="settings-actions">
        <button type="button" className="secondary" disabled={disabled || +port < 1024 || +port > 65535}
          onClick={() => perform('Starting Studio…', async () => {
            const result = unwrap(await api.startStudio(Number(port)))
            return (result === 'running' ? 'Studio is already running' : 'Studio started') + ' at http://127.0.0.1:' + port + '.'
          })}><Play/>Start Studio</button>
        {studio?.available && (forgetting ? <>
          <button type="button" onClick={() => setForgetting(false)}>Cancel</button>
          <button type="button" disabled={disabled} onClick={() => perform('Removing key…', async () => {
            unwrap(await api.forgetStudio(undefined))
            workspace.acceptCatalog('unsloth')
            await workspace.loadProfiles()
            setForgetting(false)
            return 'Studio key removed.'
          })}>Confirm removal</button>
        </> : <button type="button" disabled={disabled} onClick={() => setForgetting(true)}>Remove key</button>)}
        <button className="primary" disabled={disabled}>Test and save</button>
      </div>
      {error && <p className="settings-error" role="alert">{error}</p>}
      {(busy || status) && <p className="settings-status" role="status">{busy || status}</p>}
    </form>
  </section>
}
