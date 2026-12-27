import { useState } from 'react'
import { hostedInput, hostedKindsFor, validHostedInput, type HostedConnection, type HostedKind,
  type ResourceAccount, type Resources } from '../../../core/hosted'
import { familyNames } from '../../../core/routing'
import type { ToolPreferences } from '../toolPreferences'

export function OllamaWeb({ preferences }: { preferences: ToolPreferences }) {
  const { prefs, chat, update } = preferences
  const [key, setKey] = useState('')
  const [remove, setRemove] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  if (!prefs.web || !chat) return <p>Ollama web is unavailable.</p>
  const { connected, mode } = prefs.web
  async function save() {
    if (!chat || busy) return
    setBusy(true)
    setStatus('')
    setKey('')
    const saved = await update({ op: 'web', chat, revision: prefs.revision, key: remove ? null : key })
    setBusy(false)
    setRemove(false)
    if (saved) setStatus(remove ? 'Key removed.' : 'Key saved. Select Ollama web in Tools for Web search or Read a URL.')
  }
  return <section>
    <h3>Ollama web <span className="source-tag">{connected ? 'Key saved' : 'No key'}</span></h3>
    <p>Web search and URL reading use an Ollama account at ollama.com. Local inference works without a web key.</p>
    <label>Ollama API key<input type="password" value={key} autoComplete="off" spellCheck={false}
      disabled={busy || remove} maxLength={1024} onChange={e => { setStatus(''); setKey(e.target.value.trim()) }}
      placeholder={connected ? 'Enter a replacement key' : 'Paste a key'}/></label>
    <p>{mode === 'protected' ? 'Protected on this device' : 'Session only'} · No test query will be sent.</p>
    {connected && (remove || key) && <p>Existing choices that use this key will be unavailable. Select the service again after replacing a key.</p>}
    <div className="settings-actions">
      {connected && <button disabled={busy} onClick={() => { setRemove(!remove); setKey(''); setStatus('') }}>
        {remove ? 'Cancel' : 'Remove key'}</button>}
      <button className="primary" disabled={busy || (!remove && !key)} onClick={() => void save()}>
        {remove ? 'Confirm removal' : connected ? 'Replace key' : 'Save key'}</button>
    </div>
    {status && <p role="status" className="settings-status">{status}</p>}
  </section>
}

const list = (value: string) => value.split(',').map(v => v.trim())

function HostedEditor({ account, preferences }: { account: ResourceAccount; preferences: ToolPreferences }) {
  const { prefs, chat, update } = preferences
  const { profile, connections, selected, scope } = account
  const kinds = hostedKindsFor(profile)
  const [kind, choose] = useState<HostedKind>(kinds.includes('connectors') ? 'connectors' : 'files')
  const [id, edit] = useState<string>()
  const [name, label] = useState('')
  const [value, set] = useState<Resources>({})
  const [busy, wait] = useState(false)
  const [status, tell] = useState('')
  const input = hostedInput.safeParse({ kind, name, value })
  const valid = input.success && validHostedInput(profile, input.data)
  function reset(item?: HostedConnection) {
    edit(item?.id)
    if (item) choose(item.kind)
    label(item?.name ?? '')
    set(item?.value ?? {})
    tell('')
  }
  async function save(remove?: string) {
    if (busy || !chat) return
    const base = { chat, scope, revision: prefs.revision }
    wait(true)
    const saved = remove ? await update({ ...base, op: 'removeResource', id: remove }) :
      input.success && await update({ ...base, op: 'saveResource', connection: input.data, id })
    wait(false)
    if (!saved) return
    reset()
    tell(remove ? 'Connection removed.' : 'Connection saved. Select it in Tools → Configure tools → Hosted tools.')
  }
  return <>
    <p>{profile.destination} · {profile.usage}</p>
    {connections.map(c => {
      const active = c.id === selected[c.kind]
      return <div className="local-profile" key={c.id}>
        <div><strong>{c.name}</strong> {active && <span className="source-tag">Selected</span>}
          <p>{familyNames[c.kind]} · {c.value.endpoint ?? c.value.stores?.join(', ') ?? c.value.skills?.join(', ')}</p>
          {c.value.endpoint && <p>{c.value.names?.join(', ') || 'All tools with individual approval'}</p>}
          {active && <small>Clear this selection in Tools before editing or removing it.</small>}
        </div>
        <div className="local-actions">
          <button disabled={busy || active || !!id} onClick={() => reset(c)}>Edit</button>
          <button className="local-remove" disabled={busy || active || !!id} onClick={() => void save(c.id)}>Remove</button>
        </div>
      </div>
    })}
    {status && <p className="settings-status" role="status">{status}</p>}
    <form className="local-editor" onSubmit={e => { e.preventDefault(); if (valid) void save() }}>
      <strong>{id ? 'Edit connection' : 'Add a connection'}</strong>
      <div className="tuning-grid">
        <label>Hosted service<select value={kind} disabled={!!id || busy} onChange={e => {
          choose(e.target.value as HostedKind)
          reset()
        }}>{kinds.map(k => <option key={k} value={k}>{familyNames[k]}</option>)}</select></label>
        <label>Connection name<input required maxLength={80} value={name} onChange={e => label(e.target.value)}/></label>
      </div>
      {kind === 'files' ? <>
        <label>File stores<input required value={value.stores?.join(',') ?? ''}
          placeholder={profile.provider === 'openai' ? 'vs_…' : profile.provider === 'gemini' ? 'fileSearchStores/…' : 'Collection ID'}
          onChange={e => set({ stores: list(e.target.value) })}/></label>
        <p>Enter existing store IDs from this account, separated by commas. Chatlas sends these IDs to models with native file search. No local files are uploaded.</p>
      </> : kind === 'shell' ? <>
        <label>Hosted shell skills<input required value={value.skills?.join(',') ?? ''} placeholder="skill_abc@2,openai-spreadsheets@latest"
          onChange={e => set({ skills: list(e.target.value) })}/></label>
        <p>Enter trusted skill IDs and versions separated by @. The API loads them in its hosted terminal. Choosing latest follows updates.</p>
      </> : <>
        <label>Public MCP URL<input type="url" required value={value.endpoint ?? ''} placeholder="https://example.org/mcp"
          onChange={e => set({ ...value, endpoint: e.target.value })}/></label>
        <label>Allowed tool names<input value={value.names?.join(',') ?? ''} placeholder="lookup,search"
          onChange={e => set({ ...value, names: e.target.value ? list(e.target.value) : undefined })}/></label>
        <p>Enter a public HTTPS address without credentials or query parameters. The API provider contacts this server when hosted MCP is enabled. Separate names with commas.</p>
        <p>{profile.provider === 'openai' ? 'Leave names blank to list all tools. Chatlas will ask before each call.' :
          'List trusted read-only tools. This provider requires approval for the whole turn. Use a project connector for writes.'}</p>
      </>}
      {name && Object.keys(value).length > 0 && !valid && <p className="settings-error">Check the connection name and {familyNames[kind]} settings.</p>}
      <div className="settings-actions">
        {id && <button type="button" disabled={busy} onClick={() => reset()}>Cancel</button>}
        <button className="primary" disabled={busy || !valid}>Save connection</button>
      </div>
    </form>
  </>
}

export function HostedConnections({ preferences, manage }: { preferences: ToolPreferences; manage: () => void }) {
  const { accounts } = preferences.prefs
  const [scope, select] = useState('')
  const account = accounts.find(a => a.scope === scope) ?? accounts[0]
  return <section>
    <h3>Hosted tools</h3>
    <p>Save public MCP servers, file stores and shell skills for a specific API account. Choose which ones to use in Tools.</p>
    {account ? <>
      <label>API connection<select value={account.scope} onChange={e => select(e.target.value)}>
        {accounts.map(a => <option key={a.scope} value={a.scope}>{a.profile.label}</option>)}
      </select></label>
      <HostedEditor account={account} preferences={preferences} key={account.scope}/>
    </> : <>
      <p>First connect an OpenAI, Claude, Gemini or Grok API account.</p>
      <button className="secondary" onClick={manage}>Manage accounts</button>
    </>}
  </section>
}
