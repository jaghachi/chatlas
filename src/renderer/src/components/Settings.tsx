import { useContext, useEffect, useState } from 'react'
import { ArrowLeft, Box, BrainCircuit, Cable, ChevronRight, Cpu, Database, Frame, Globe2, KeyRound,
  Monitor, Plug, RefreshCw, Server, UserRound, Wrench, X } from 'lucide-react'
import { HostedConnections, OllamaWeb } from './HostedConnections'
import { McpConnections } from './McpConnections'
import { ToolSettings } from './ToolSettings'
import { ActivityContext, type ToolView } from './ToolActivity'
import type { Pick } from './useRunPicker'
import { RuntimeConnection } from './RuntimePicker'
import { MemorySettings } from './MemorySettings'
import { DataSettings } from './LibraryDialog'
import type { PinControl } from './KnowledgePanel'
import type { LibraryPanel } from './useLibrary'
import { isLocal, issues, type Profile } from '../../../core/contracts'
import type { Organization } from '../organization'
import { canvasDefaults, canvasRanges, connectionName, type CanvasDefaults } from '../preferences'
import { unwrap,type Workspace } from '../workspace'
import { ConnectionsDialog } from './ConnectionsDialog'
import { Modal, ModelFields } from './Controls'
import { LocalModels } from './LocalModels'
import { StudioSwitch } from './StudioControls'
import './Settings.css'

function choices(profiles: Profile[]) {
  const plans = profiles.filter(p => p.authorization === 'oauth')
  const list = plans.map(p => ({ id: p.id, name: 'ChatGPT OAuth · ' + (p.account ?? p.label), icon: UserRound,
    detail: p.available ? 'Uses your ChatGPT plan' : 'Sign in to use your plan' }))
  if (!plans.length) list.push({ id: 'chatgpt', name: 'ChatGPT OAuth', icon: UserRound, detail: 'Sign in when you’re ready to chat' })
  return list.concat(profiles.filter(p => p.authorization !== 'oauth').map(p => ({
    id: p.id, name: connectionName(p), icon: p.provider === 'ollama' ? Box : isLocal(p) ? Server : KeyRound,
    detail: isLocal(p) ? p.destination + (p.provider === 'compatible' ? '/v1' : '') : p.usage
  })))
}

export function FirstConnection({ workspace }: { workspace: Workspace }) {
  const providers = choices(workspace.profiles)
  const [id, setId] = useState<string>()
  const selected = providers.find(p => p.id === id)?.id ?? providers.find(p => workspace.profiles.some(item =>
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
    {workspace.host?.mode !== 'hub' && <div className="settings-content">
      <LocalModels workspace={workspace} onAdded={setId}/>
    </div>}
    {workspace.issue && <p role="alert">{issues[workspace.issue]}</p>}
    <button className="primary" onClick={() => workspace.chooseConnection(selected, true)}>Set default</button>
  </Modal>
}

const connectionPages = {
  GBrain: BrainCircuit, 'Ollama web': Globe2, 'MCP servers': Server, 'MCP clients': Plug,
  'Hosted tools': Cable, 'Hub access': Monitor
}
type ConnectionPage = keyof typeof connectionPages

function Connections({ workspace, run, manage, accounts }: {
  workspace: Workspace; run: Pick; manage: (page: ConnectionPage) => void; accounts: (page: 'settings'|'developer') => void
}) {
  const tools = useContext(ActivityContext)?.data
  const { prefs } = run.preferences
  const servers = tools?.connectors.filter(c => c.enabled).length
  const hosted = prefs.accounts.reduce((count, a) => count + a.connections.length, 0)
  const details: Record<ConnectionPage, string> = {
    GBrain: 'Personal and project memory',
    'Ollama web': prefs.web?.connected ? 'Key saved · Search and URL reading' : 'Search and URL reading',
    'MCP servers': servers ? servers + ' saved · Local stdio' : 'Local stdio programs',
    'MCP clients': 'Pair integrations by project',
    'Hosted tools': hosted ? hosted + ' saved · MCP, files and skills' : 'Public MCP, file stores and skills',
    'Hub access': workspace.host?.approved ? 'Desktop authorized' : 'Authorize this desktop'
  }
  const provider = workspace.prefs.provider!
  const options = choices(workspace.profiles)
  const remote = workspace.profiles.filter(p => !isLocal(p))
  useEffect(() => {
    if (!workspace.connected) return
    workspace.retryConnections()
    void workspace.loadProfiles().catch(workspace.report)
  }, [workspace.connected, workspace.retryConnections, workspace.loadProfiles, workspace.report])
  return <>
    <section>
      <label>Default connection for chats<select value={provider} onChange={e => workspace.chooseConnection(e.target.value, true)}>
        {!options.some(p => p.id === provider) && <option disabled value={provider}>
          {provider === 'chatgpt' ? 'ChatGPT OAuth · choose an account' : 'Unavailable connection'}</option>}
        {options.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
      </select></label>
      <p>Applies to new chats and chats without a connection of their own.</p>
    </section>
    {!!remote.length && <section className="model-connections">
      <h3><KeyRound/>Cloud models</h3>
      {remote.map(profile => <p key={profile.id} role="status">
        <strong>{connectionName(profile)}</strong>
        <span>{workspace.connectionStatus(profile)}</span>
      </p>)}
    </section>}
    {workspace.host?.mode === 'standalone' && <>
    <section className="connection-directory">
      <h3>Memory, tools and access</h3>
      <div>{(Object.keys(connectionPages) as ConnectionPage[]).map(page => {
        const Icon = connectionPages[page]
        return <button key={page} aria-label={page} onClick={() => manage(page)}>
          <Icon/><span><strong>{page}</strong><small>{details[page]}</small></span><ChevronRight/>
        </button>
      })}</div>
    </section>
    <section className="settings-row">
      <div><h3><UserRound/>ChatGPT OAuth & OpenAI keys</h3>
        <p>Sign in, manage accounts or choose a default account.</p></div>
      <button className="secondary" onClick={() => accounts('settings')}>Manage accounts</button>
    </section>
    <section className="settings-row"><div><h3><KeyRound/>Developer APIs</h3><p>Claude, Gemini and Grok · API usage · charges may apply</p></div>
      <button className="secondary" onClick={()=>accounts('developer')}>Add API profile</button></section>
    </>}
    <LocalModels workspace={workspace}/>
    {workspace.host?.mode === 'standalone' && <RuntimeConnection run={run} locked={!!workspace.snapshot?.live || workspace.working}/>}
    {workspace.host?.mode === 'hub' && <section><p>Manage accounts, memory and tool connections on the workspace owner.</p></section>}
  </>
}

function Models({ workspace, org }: { workspace: Workspace; org: Organization }) {
  const [id, setId] = useState(workspace.profileId)
  const options = choices(workspace.profiles)
  const catalog = workspace.catalogs[id]
  const profile = workspace.profiles.find(p => p.id === id)
  const model = org.preferred('global', id) ?? org.initial(id)
  const busy = workspace.refreshingIds.has(id) || workspace.switching
  const active = catalog?.studio?.active
  return <section className="model-defaults">
    <div className="settings-row">
      <label>Connection<select value={id} onChange={e => {
        const provider = e.target.value
        setId(provider)
        workspace.setIssue(null)
        if (workspace.catalogs[provider]?.issue) void workspace.fetchModels(provider)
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
      !catalog && <p role="status">{profile ? workspace.connectionStatus(profile) : issues.profile}</p>}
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

function DesktopAccess({ workspace:w,org }:{ workspace:Workspace;org:Organization }) {
  const host=w.host
  const eligible=w.profile && ['ollama','lmstudio'].includes(w.profile.provider)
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
  return host?.mode==='standalone' && <section>
      <h3>Access from this desktop</h3>
      <p>{host.approved?'Authorized for this workspace. Renewing replaces the previous local identity.':
        'Enable this desktop to read and edit the entire workspace and run approved models in local hub mode for 30 days.'}</p>
      {eligible && <label className="hub-copy"><input type="checkbox" checked={copy} onChange={e=>setCopy(e.target.checked)}/>
        Include the local default · {w.profile?.label} {org.model}</label>}
      <p>Drafts, focus and your viewport stay on this client. Provider credentials stay in desktop storage.</p>
      <button className="secondary" disabled={busy} onClick={()=>void approve()}>{host.approved?'Renew desktop access':'Authorize this desktop'}</button>
    </section>
}

function Hosting({ workspace:w, manage }:{ workspace:Workspace; manage:()=>void }) {
  const host=w.host
  return <>
    <section>
      <h3><Server/> {host?.mode==='hub' ? 'Local hub · '+host.label : 'Standalone desktop'}</h3>
      <p>{host?.mode==='hub' ? 'Closing this window leaves accepted work running on the host. The foreground hub needs to stay awake. Credentials, file operations and administrative changes require the local owner.' :
        'The desktop owns this workspace by default. Moving ownership is a separate, local handoff with a verified encrypted backup.'}</p>
      <p>Workspace · {host?.workspace}</p>
    </section>
    {host?.mode==='standalone' && <section className="settings-row">
      <div><h3>Desktop access</h3><p>{host.approved?'Authorized for this workspace.':'Authorize the desktop in Connections before handoff.'}</p></div>
      <button className="secondary" onClick={manage}>Manage hub access</button>
    </section>}

    <section>
      <h3>Local handoff</h3>
      <p>Close the current owner and follow the source guide in docs/chatlas/HUB.md. Keep the recovery key separate. Review deletions before restoring an older backup.</p>
    </section>
  </>
}
const tabs = { Connections: Cable, Models: Cpu, Memory: BrainCircuit, Tools: Wrench, Canvas: Frame, Hub: Server, Data: Database }
export type SettingsPage = keyof typeof tabs | ConnectionPage
export function Settings({ workspace, org, page, setPage, tools, library, run, pins, pin }: {
  workspace: Workspace; org: Organization; tools?: ToolView; run: Pick
  library: LibraryPanel; page: SettingsPage; setPage: (page?: SettingsPage) => void
} & PinControl) {
  const close = () => setPage()
  const [view, open] = useState<ToolView>(tools ?? { tab: 'Access' })
  const [memoryOwner, setMemoryOwner] = useState(page === 'Memory' ? library.active : undefined)
  const [accounts, setAccounts] = useState<'settings'|'developer'>()
  const { preferences } = run
  const tab = Object.hasOwn(connectionPages, page) ? 'Connections' : page
  const detail = tab !== page
  function navigate(next: SettingsPage, project = library.active) {
    // Keep Memory's pending choices when taking either route through Connections.
    if (next === 'GBrain' || next === 'Memory') setMemoryOwner(project)
    else if (next !== 'Connections') setMemoryOwner(undefined)
    if (next === 'Tools' && page === 'MCP servers') open({ tab: 'Servers' })
    if (next === 'Tools' && page === 'MCP clients') open({ tab: 'Access' })
    if (next === 'Hosted tools' || next === 'Ollama web') preferences.refresh()
    setPage(next)
  }
  return <Modal className="preferences" label="Settings" close={close}>
    <header><h2>Settings</h2><button className="icon" aria-label={tools ? 'Close tools' : 'Close settings'} onClick={close}><X/></button></header>
    <nav aria-label="Settings sections">
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map(name => {
        const Icon = tabs[name]
        return <button key={name} aria-pressed={tab === name} onClick={() => navigate(name)}><Icon/>{name}</button>
      })}
    </nav>
    {page === 'Data' ? <DataSettings library={library} pins={pins} pin={pin}/> :
      page === 'Tools' ? <ToolSettings library={library} run={run} view={view} open={open} manage={navigate} close={close}/> :
      <div className="settings-content" key={memoryOwner !== undefined ? 'memory' : page}>
        {detail && <div className="connection-back">
          <button onClick={() => navigate('Connections')}><ArrowLeft/>All connections</button>
          <button onClick={() => navigate(page === 'GBrain' ? 'Memory' : page === 'Hub access' ? 'Hub' : 'Tools')}>
            {page === 'GBrain' ? 'Memory preferences' : page === 'Hub access' ? 'Hub settings' : 'Tool settings'}<ChevronRight/>
          </button>
        </div>}
        {page === 'Connections' && <Connections workspace={workspace} run={run} manage={navigate} accounts={setAccounts}/>}
        {memoryOwner !== undefined && <MemorySettings library={library} leave={close} manage={page === 'GBrain' ? memoryOwner : undefined}
          inactive={page === 'Connections'}
          connections={project => navigate('GBrain', project)}/>}
        {page === 'Models' && <Models workspace={workspace} org={org}/>}
        {page === 'Hub' && <Hosting workspace={workspace} manage={() => navigate('Hub access')}/>}
        {page === 'Canvas' && <Canvas workspace={workspace}/>}
        {detail && workspace.host?.mode === 'standalone' && <>
          {page === 'Hub access' && <DesktopAccess workspace={workspace} org={org}/>}
          {(page === 'MCP servers' || page === 'MCP clients') && <McpConnections library={library} kind={page}/>}
          {page === 'Ollama web' && <OllamaWeb preferences={preferences}/>}
          {page === 'Hosted tools' && <HostedConnections preferences={preferences} manage={() => setAccounts('settings')}/>}
          {page !== 'GBrain' && workspace.issue && <p role="alert" className="settings-error">{issues[workspace.issue]}</p>}
        </>}
      </div>}
    {accounts && <ConnectionsDialog initial={accounts} workspace={workspace} close={() => {setAccounts(undefined); preferences.refresh()}}
      onUse={id => workspace.chooseConnection(id, true)}/>}
    {page !== 'Data' && <footer><span>{workspace.issue === 'storage' ? issues.storage :
      tab === 'Memory' ? 'Done closes Settings. Approved transfers continue while Chatlas is open.' :
      tab === 'Tools' ? 'Manage accounts, services and MCP connections in Connections.' :
      tab === 'Connections' ? 'Chatlas checks saved model connections automatically without sending prompts.' :
      tab === 'Hub' ? 'Manage desktop access in Connections.' : 'Changes save automatically on this device.'}</span>
      <button className="primary" onClick={close}>Done</button></footer>}
  </Modal>
}
