import { useState, type RefObject } from 'react'
import { AlertCircle, ArrowUp, Check, ChevronDown, Cpu, Eye, KeyRound, LoaderCircle, Pencil, RefreshCw, Server, Settings2, Square, X } from 'lucide-react'
import { issues, type Change, type Profile, type TurnRequest } from '../../../core/contracts'
import type { Workspace } from '../workspace'
import { ConnectionsDialog, type SettingsPage } from './ConnectionsDialog'

function labelFor(profile: Profile) {
  return profile.authorization === 'none' ? 'Local · Ollama' : 'API key · ' + profile.label
}

interface Props {
  workspace: Workspace
  input: RefObject<HTMLTextAreaElement | null>
  request: TurnRequest
  live: Change | null
  setText: (text: string) => void
  cancelEdit: () => void
  retry: boolean
  submit: (mode: 'preview' | 'send') => void
}

export default function Composer({ workspace, input, request, live, setText, cancelEdit, retry, submit }: Props) {
  const { issue, catalog, model, chooseModel, control, refresh, refreshing, setIssue, working,
    profiles, profile, profileId, chooseConnection } = workspace
  const [settings, setSettings] = useState<SettingsPage>()
  const local = profileId === 'ollama'
  const connectionName = profile ? labelFor(profile) : 'Choose connection'
  const modelName = catalog?.names?.[model] ?? model
  const answering = request.action === 'answer'
  const editing = request.action === 'edit'
  const missing = !catalog?.models.includes(model)
  const blocked = missing || working || (!answering && !request.text.trim())
  const notice = issue ?? catalog?.issue ?? (missing && catalog ? local ? 'missing' : 'cloudModel' : null)
  const label = answering ? (retry ? 'Retry' : 'Answer again') : (editing ? 'Edit and send' : 'Send')
  return <div className="composer-area">
    {live?.saveFailed && <div className="notice" role="alert">
      <AlertCircle/>{issues.recovery}<button onClick={() => control(live)}>Retry save</button>
    </div>}
    {notice && <div className="notice" role="alert">
      <AlertCircle/><span>{issues[notice]}</span>
      {issue ? <button className="icon" aria-label="Dismiss error" onClick={() => setIssue(null)}><X/></button>
        : <button disabled={refreshing} onClick={refresh}>Reconnect</button>}
    </div>}
    <div className="composer">
      {editing && <div className="edit-heading">
        <Pencil size={14}/> Editing as a new branch
        <button onClick={cancelEdit}>Cancel edit</button>
      </div>}
      {answering ? <div className="reply-hint">
        {retry ? 'Retry the original prompt without using the partial reply.' : 'Answer this prompt again or edit it to create a new branch.'}
      </div> : <textarea
        ref={input} rows={1} value={request.text} aria-label={editing ? 'Edit prompt' : 'Message'}
        placeholder={editing ? 'Edit your prompt…' : 'Type a message…'} readOnly={working}
        onChange={e => setText(e.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            if (!blocked && !live) submit('send')
          }
        }} />}
      <div className="composer-tools">
        <label className="picker connection" title={connectionName}>
          {local ? <Server/> : <KeyRound/>}<span>{connectionName}</span><ChevronDown/>
          <select aria-label="Connection" value={profileId} disabled={working} onChange={e => {
            const value = e.target.value
            if (value === 'add') setSettings('add')
            else void chooseConnection(value)
          }}>
            {!profile && <option value={profileId} disabled>Choose connection</option>}
            {profiles.map(p => <option key={p.id} value={p.id}>{labelFor(p)}</option>)}
            <option value="add">OpenAI API · Add key…</option>
          </select>
        </label>
        <button className="icon refresh" title="Manage connections" aria-label="Manage connections"
          disabled={working} onClick={() => setSettings('settings')}><Settings2/></button>
        <label className="picker model" title={model || 'Model'}>
          <Cpu/><span>{modelName || (refreshing ? 'Checking…' : 'No models')}</span><ChevronDown/>
          <select aria-label="Model" value={model} disabled={!catalog?.models.length || refreshing || working}
            onChange={e => chooseModel(e.target.value)}>
            {missing && <option value={model} disabled>{model ? model + ' (missing)' : 'Choose a model'}</option>}
            {catalog?.models.map(name => <option value={name} key={name}>{catalog.names?.[name] ?? name}</option>)}
          </select>
        </label>
        <button className="icon refresh" title="Refresh models" aria-label="Refresh models" onClick={refresh} disabled={refreshing || working || !profile}>
          <RefreshCw className={refreshing ? 'spin' : ''}/>
        </button>
        <button className="context" title="Preview context" aria-label="Preview context"
          disabled={blocked} onClick={() => submit('preview')}><Eye/><span>Preview context</span></button>
        {live && !live.saveFailed
          ? <button className="send stop" title="Stop" aria-label="Stop" onClick={() => control(live)}><Square size={15} fill="currentColor"/></button>
          : <button className="send" title={label} aria-label={label} disabled={blocked || !!live}
              onClick={() => submit('send')}>{working ? <LoaderCircle className="spin"/> : <ArrowUp size={20} strokeWidth={2.3}/>}</button>}
      </div>
    </div>
    <div className="destination">
      <span className={missing ? 'dot' : 'dot online'} />
      <span>{profile?.destination ?? (local ? 'http://127.0.0.1:11434' : 'Choose a connection to send')}</span>
      {local ? <span className="privacy"><Check size={13}/> Local only</span>
        : profile && <strong className="privacy">{profile.usage}</strong>}
    </div>
    {settings && <ConnectionsDialog workspace={workspace} initial={settings} close={() => setSettings(undefined)}/>}
  </div>
}
