import { GlobalServices } from './ServiceDialog'
import { useState } from 'react'
import { Box, BrainCircuit, Cable, Cpu, Frame, KeyRound, RefreshCw, Server, UserRound, X } from 'lucide-react'
import { MemorySettings } from './MemorySettings'
import type { LibraryPanel } from './useLibrary'
import { issues, type Profile } from '../../../core/contracts'
import type { Organization } from '../organization'
import { canvasDefaults, canvasRanges, connectionName, type CanvasDefaults } from '../preferences'
import { unwrap,type Workspace } from '../workspace'
import { ConnectionsDialog } from './ConnectionsDialog'
import { Modal, ModelFields } from './Controls'
import { StudioSettings, StudioSwitch } from './StudioControls'
import './Settings.css'

function choices(profiles: Profile[]) {
  const plans = profiles.filter(p => p.authorization === 'oauth')
  const list = plans.map(p => ({ id: p.id, name: 'ChatGPT OAuth · ' + (p.account ?? p.label), icon: UserRound,
    detail: p.available ? 'Uses your ChatGPT plan' : 'Sign in to use your plan' }))
  if (!plans.length) list.push({ id: 'chatgpt', name: 'ChatGPT OAuth', icon: UserRound, detail: 'Sign in when you’re ready to chat' })
  return list.concat(profiles.filter(p => p.authorization !== 'oauth').map(p => ({
    id: p.id, name: connectionName(p), icon: p.id === 'ollama' ? Box : p.authorization === 'apiKey' ? KeyRound : Server,
    detail: p.id === 'ollama' ? 'Use your local Ollama server' : p.id === 'unsloth' ? 'Use models running in Studio' :
      p.id === 'lmstudio' ? 'Use loaded models on the LM Studio server' : p.usage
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
  const [accounts, setAccounts] = useState<'settings'|'developer'>()
  const provider = workspace.prefs.provider!
  const options = choices(workspace.profiles)
  const ollama = workspace.catalogs.ollama
  const lm = workspace.catalogs.lmstudio
  return <>
    <section>
      <label>Default connection<select value={provider} onChange={e => workspace.chooseConnection(e.target.value, true)}>
        {!options.some(p => p.id === provider) && <option disabled value={provider}>
          {provider === 'chatgpt' ? 'ChatGPT OAuth · choose an account' : 'Unavailable connection'}</option>}
        {options.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
      </select></label>
      <p>Applies to new chats and chats without a connection of their own.</p>
    </section>
    {workspace.host?.mode!=='hub' && <><section className="settings-row">
      <div><h3><UserRound/>ChatGPT OAuth & OpenAI keys</h3>
        <p>Sign in, manage accounts or choose a default account.</p></div>
      <button className="secondary" onClick={() => setAccounts('settings')}>Manage accounts</button>
    </section>
    <GlobalServices workspace={workspace}/>
    <section className="settings-row"><div><h3><KeyRound/>Developer APIs</h3><p>Claude, Gemini and Grok · API usage · charges may apply</p></div>
      <button className="secondary" onClick={()=>setAccounts('developer')}>Add API profile</button></section>
    <StudioSettings workspace={workspace}/></>}
    <section className="settings-row">
      <div><h3><Box/>Local · Ollama</h3>
        <p>127.0.0.1:11434{ollama && ' · ' + (ollama.issue ? issues[ollama.issue] : ollama.models.length + ' models')}</p></div>
      <button className="secondary" disabled={workspace.refreshingIds.has('ollama')} onClick={() => workspace.fetchModels('ollama')}>Check Ollama</button>
    </section>
    {options.some(p => p.id === 'lmstudio') && <section className="settings-row">
      <div><h3><Server/>Local · LM Studio</h3>
        <p>127.0.0.1:1234{lm && ' · ' + (lm.issue ? issues[lm.issue] : lm.models.length + ' loaded models')}</p>
        <p>Uses the local server without a key. Disable LM Link to keep processing on this computer.</p></div>
      <button className="secondary" disabled={workspace.refreshingIds.has('lmstudio')}
        onClick={() => workspace.fetchModels('lmstudio')}>Check LM Studio</button>
    </section>}
    {accounts && <ConnectionsDialog initial={accounts} workspace={workspace} close={() => setAccounts(undefined)}
      onUse={id => workspace.chooseConnection(id, true)}/>}
  </>
}

function Models({ workspace, org }: { workspace: Workspace; org: Organization }) {
  const [id, setId] = useState(workspace.profileId)
  const options = choices(workspace.profiles)
  const catalog = workspace.catalogs[id]
  const model = org.preferred('global', id) ?? org.initial(id)
  const busy = workspace.refreshingIds.has(id) || workspace.switching
  const active = catalog?.studio?.active
  return <section className="model-defaults">
    <div className="settings-row">
      <label>Connection<select value={id} onChange={e => {
        const provider = e.target.value
        setId(provider)
        workspace.setIssue(null)
        void workspace.fetchModels(provider)
      }}>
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
    {catalog?.issue && <p role="alert" className="settings-error">{catalog.cached && 'Cached catalog. '}{issues[catalog.issue]}</p>}
    {catalog && <>
      <label>Preferred model<select value={model} disabled={busy || !catalog.models.length}
        onChange={e => org.update('global', e.target.value, id)}>
        {!catalog.models.includes(model) && <option value={model} disabled>{model ? 'Unavailable · ' + model : 'No models'}</option>}
        {catalog.models.map(name => <option key={name} value={name}>
          {catalog.names?.[name] ?? name}{name === active && ' · Active'}
        </option>)}
      </select></label>
      {catalog.studio && <StudioSwitch catalog={catalog} workspace={workspace} model={model}/>}
      {workspace.issue && <p className="settings-error" role="alert">{issues[workspace.issue]}</p>}
      {catalog.models.includes(model) && <p>Folder, chat and branch settings take priority over these generation defaults.</p>}
      <ModelFields catalog={catalog} model={model} scope="global" org={org}/>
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

function Hosting({ workspace:w,org }:{ workspace:Workspace;org:Organization }) {
  const host=w.host
  const eligible=['ollama','lmstudio'].includes(w.profileId)
  const [copy,setCopy]=useState(false)
  const [busy,setBusy]=useState(false)
  async function approve() {
    setBusy(true)
    try {
      const result=unwrap(await window.chatlas.authorizeDesktop({ confirmed:true,
        ...(copy && eligible && { profileId:w.profileId,...(org.model && { model:org.model }) }) }))
      w.setHost(result)
    } catch (error) { w.report(error) }
    finally { setBusy(false) }
  }
  return <>
    <section>
      <h3><Server/> {host?.mode==='hub' ? 'Local hub · '+host.label : 'Standalone desktop'}</h3>
      <p>{host?.mode==='hub' ? 'Closing this window leaves accepted work running on the host. The foreground hub needs to stay awake. Credentials, file operations and administrative changes require the local owner.' :
        'The desktop owns this workspace by default. Moving ownership is a separate, local handoff with a verified encrypted backup.'}</p>
      <p>Workspace · {host?.workspace}</p>
    </section>
    {host?.mode==='standalone' && <section>
      <h3>Access from this desktop</h3>
      <p>{host.approved?'Authorized for this workspace. Renewing replaces the previous local identity.':
        'Enable this desktop to read and edit the entire workspace and run approved models in local hub mode for 30 days.'}</p>
      {eligible && <label className="hub-copy"><input type="checkbox" checked={copy} onChange={e=>setCopy(e.target.checked)}/>
        Include the local default · {w.profileId} {org.model}</label>}
      <p>Drafts, focus and your viewport stay on this client. Provider credentials stay in desktop storage.</p>
      <button className="secondary" disabled={busy} onClick={()=>void approve()}>{host.approved?'Renew desktop access':'Authorize this desktop'}</button>
    </section>}
    <section>
      <h3>Local handoff</h3>
      <p>Close the current owner and follow the source guide in docs/chatlas/HUB.md. Keep the recovery key separate. Review deletions before restoring an older backup.</p>
      {w.issue && <p role="alert" className="settings-error">{issues[w.issue]}</p>}
    </section>
  </>
}
const tabs = { Connections: Cable, Models: Cpu, Memory:BrainCircuit, Canvas: Frame, Hub:Server }
export function Settings({ workspace, org, close, data, tools, library, memory }: {
  workspace: Workspace; org: Organization; close: () => void; data: () => void; tools: () => void
  library:LibraryPanel;memory?:boolean
}) {
  const [tab, setTab] = useState<keyof typeof tabs>(memory?'Memory':'Connections')
  return <Modal className="preferences" label="Settings" close={close}>
    <header><h2>Settings</h2><button className="icon" aria-label="Close settings" onClick={close}><X/></button></header>
    <nav aria-label="Settings sections">
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map(name => {
        const Icon = tabs[name]
        return <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}><Icon/>{name}</button>
      })}
      <button onClick={() => { close(); data() }}>Data</button>
      <button onClick={() => { close(); tools() }}>Tools</button>
    </nav>
    <div className="settings-content" key={tab}>
      {tab === 'Connections' ? <Connections workspace={workspace}/> :
        tab === 'Memory' ? <MemorySettings library={library}/> :
        tab === 'Models' ? <Models workspace={workspace} org={org}/> : tab==='Hub' ? <Hosting workspace={workspace} org={org}/> : <Canvas workspace={workspace}/>}
    </div>
    <footer><span>{workspace.issue === 'storage' ? issues.storage : tab==='Memory'?'Apply changes to save them for this workspace.':'Changes save automatically on this device.'}</span>
      <button className="primary" onClick={close}>Done</button></footer>
  </Modal>
}
