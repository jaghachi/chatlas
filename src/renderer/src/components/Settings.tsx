import { useState } from 'react'
import { Box, Cable, Cpu, Frame, KeyRound, RefreshCw, Server, UserRound, X } from 'lucide-react'
import { issues, type Profile } from '../../../core/contracts'
import type { Organization } from '../organization'
import { canvasDefaults, canvasRanges, connectionName, type CanvasDefaults } from '../preferences'
import type { Workspace } from '../workspace'
import { ConnectionsDialog } from './ConnectionsDialog'
import { Modal, TuningFields } from './Controls'
import { StudioSettings, StudioSwitch } from './StudioControls'
import './Settings.css'

function choices(profiles: Profile[]) {
  const plans = profiles.filter(p => p.authorization === 'oauth')
  const list = plans.map(p => ({ id: p.id, name: 'ChatGPT OAuth · ' + (p.account ?? p.label), icon: UserRound,
    detail: p.available ? 'Uses your ChatGPT plan' : 'Sign in to use your plan' }))
  if (!plans.length) list.push({ id: 'chatgpt', name: 'ChatGPT OAuth', icon: UserRound, detail: 'Sign in when you’re ready to chat' })
  return list.concat(profiles.filter(p => p.authorization !== 'oauth').map(p => ({
    id: p.id, name: connectionName(p), icon: p.id === 'ollama' ? Box : p.id === 'unsloth' ? Server : KeyRound,
    detail: p.id === 'ollama' ? 'Use your local Ollama server' : p.id === 'unsloth' ?
      'Use models running in Studio' : 'Billed separately by OpenAI'
  })))
}

export function FirstConnection({ workspace }: { workspace: Workspace }) {
  const providers = choices(workspace.profiles)
  const [id, setId] = useState<string>()
  const selected = id ?? providers.find(p => workspace.profiles.some(item =>
    item.id === p.id && item.authorization === 'oauth' && item.available))?.id ?? providers[0]!.id
  return <Modal className="first-provider" label="Choose a default connection">
    <h2>Choose a default connection</h2>
    <p>New conversations start here. Change it anytime in Settings, or choose a different connection for just one chat.</p>
    <div className="provider-choices">
      {providers.map(({ id, name, detail, icon: Icon }) => <label key={id}>
        <Icon/><span><strong>{name}</strong><small>{detail}</small></span>
        <input type="radio" name="provider" value={id} aria-label={name} checked={id === selected} onChange={() => setId(id)}/>
      </label>)}
    </div>
    {workspace.issue && <p role="alert">{issues[workspace.issue]}</p>}
    <button className="primary" disabled={!workspace.profiles.length} onClick={() => workspace.chooseConnection(selected, true)}>Set default</button>
  </Modal>
}

function Connections({ workspace }: { workspace: Workspace }) {
  const [accounts, setAccounts] = useState(false)
  const provider = workspace.prefs.provider!
  const options = choices(workspace.profiles)
  const ollama = workspace.catalogs.ollama
  return <>
    <section>
      <label>Default connection<select value={provider} onChange={e => workspace.chooseConnection(e.target.value, true)}>
        {!options.some(p => p.id === provider) && <option disabled value={provider}>
          {provider === 'chatgpt' ? 'ChatGPT OAuth · choose an account' : 'Unavailable connection'}</option>}
        {options.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
      </select></label>
      <p>Applies to new chats and chats without a connection of their own.</p>
    </section>
    <section className="settings-row">
      <div><h3><UserRound/>ChatGPT OAuth & OpenAI keys</h3>
        <p>Sign in, manage accounts or choose a default account.</p></div>
      <button className="secondary" onClick={() => setAccounts(true)}>Manage accounts</button>
    </section>
    <StudioSettings workspace={workspace}/>
    <section className="settings-row">
      <div><h3><Box/>Local · Ollama</h3>
        <p>127.0.0.1:11434{ollama && ' · ' + (ollama.issue ? issues[ollama.issue] : ollama.models.length + ' models')}</p></div>
      <button className="secondary" disabled={workspace.refreshingIds.has('ollama')} onClick={() => workspace.fetchModels('ollama')}>Check Ollama</button>
    </section>
    {accounts && <ConnectionsDialog initial="settings" workspace={workspace} close={() => setAccounts(false)}
      onUse={id => workspace.chooseConnection(id, true)}/>}
  </>
}

function Models({ workspace, org }: { workspace: Workspace; org: Organization }) {
  const [id, setId] = useState(workspace.profileId)
  const [revision, setRevision] = useState(0)
  const options = choices(workspace.profiles)
  const catalog = workspace.catalogs[id]
  const preferred = org.preferred('global', id)
  const model = preferred || catalog?.models[0] || ''
  const busy = workspace.refreshingIds.has(id) || workspace.switching
  const active = catalog?.studio?.active
  return <section className="model-defaults">
    <div className="settings-row">
      <label>Connection<select value={id} onChange={e => { setId(e.target.value); workspace.setIssue(null) }}>
        {!options.some(p => p.id === id) && <option disabled value={id}>Unavailable connection</option>}
        {options.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
      </select></label>
      <button className="secondary" disabled={busy || id === 'chatgpt'} onClick={() => {
        workspace.setIssue(null)
        void workspace.fetchModels(id)
      }}><RefreshCw className={workspace.refreshingIds.has(id) ? 'spin' : ''}/>Refresh models</button>
    </div>
    {id === 'chatgpt' ? <p>Sign in with ChatGPT in Connections to choose a model.</p> :
      !catalog && <p>Refresh models to see what’s available on this connection.</p>}
    {catalog?.issue && <p role="alert" className="settings-error">{issues[catalog.issue]}</p>}
    {!!catalog?.models.length && <>
      <label>Preferred model<select value={preferred ?? ''} disabled={busy}
        onChange={e => org.update('global', e.target.value || null, id)}>
        <option value="">Automatic · {catalog.names?.[catalog.models[0]!] ?? catalog.models[0]}</option>
        {preferred && !catalog.models.includes(preferred) && <option value={preferred} disabled>Unavailable model</option>}
        {catalog.models.map(name => <option key={name} value={name}>
          {catalog.names?.[name] ?? name}{name === active && ' · Active'}
        </option>)}
      </select></label>
      {catalog.studio && <StudioSwitch catalog={catalog} workspace={workspace} model={model}/>}
      {workspace.issue && <p className="settings-error" role="alert">{issues[workspace.issue]}</p>}
      {catalog.models.includes(model) && <>
        <p>Defaults for <strong>{catalog.names?.[model] ?? model}</strong>. Folder, chat and branch settings take priority.</p>
        <div className="tuning-grid">
          <TuningFields key={id + '/' + model + '/' + revision} provider={id} model={model}
            options={org.get('global', id, model)} efforts={catalog.efforts?.[model] ?? []}
            save={next => org.update('global', next, id, model)}/>
        </div>
        <button className="secondary" onClick={() => { org.update('global', {}, id, model); setRevision(revision + 1) }}>
          Reset settings for this model
        </button>
      </>}
    </>}
  </section>
}

function Canvas({ workspace }: { workspace: Workspace }) {
  const { prefs: { canvas }, saveCanvas } = workspace
  const [revision, setRevision] = useState(0)
  return <section className="canvas-defaults">
    <h3>Canvas defaults</h3>
    <p>Nodes grow until they reach the height limit, then scroll. Saved node sizes and zoom levels take priority.</p>
    <div key={revision}>
      {(Object.keys(canvasRanges) as (keyof CanvasDefaults)[]).map(key => {
        const [label, min, max, unit] = canvasRanges[key]
        return <label key={key}>{label}
          <input aria-label={label} type="number" defaultValue={canvas[key]} min={min} max={max} required
            onChange={e => { if (e.target.validity.valid) saveCanvas({ ...canvas, [key]: e.target.valueAsNumber }) }}
            onBlur={e => { if (!e.target.validity.valid) e.target.value = String(canvas[key]) }}/>
          <span>{unit}</span>
        </label>
      })}
    </div>
    <button className="secondary" onClick={() => { saveCanvas(canvasDefaults); setRevision(revision + 1) }}>Reset canvas defaults</button>
  </section>
}

const tabs = { Connections: Cable, Models: Cpu, Canvas: Frame }
export function Settings({ workspace, org, close }: { workspace: Workspace; org: Organization; close: () => void }) {
  const [tab, setTab] = useState<keyof typeof tabs>('Connections')
  return <Modal className="preferences" label="Settings" close={close}>
    <header><h2>Settings</h2><button className="icon" aria-label="Close settings" onClick={close}><X/></button></header>
    <nav aria-label="Settings sections">
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map(name => {
        const Icon = tabs[name]
        return <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}><Icon/>{name}</button>
      })}
    </nav>
    <div className="settings-content" key={tab}>
      {tab === 'Connections' ? <Connections workspace={workspace}/> :
        tab === 'Models' ? <Models workspace={workspace} org={org}/> : <Canvas workspace={workspace}/>}
    </div>
    <footer><span>{workspace.issue === 'storage' ? issues.storage : 'Changes save automatically on this device.'}</span>
      <button className="primary" onClick={close}>Done</button></footer>
  </Modal>
}
