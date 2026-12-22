import { useState, type RefObject } from 'react'
import { AlertCircle, ArrowUp, Check, ChevronDown, Cpu, Eye, KeyRound, LoaderCircle, Pencil, RefreshCw, Server, Settings2, Square, UserRound, X } from 'lucide-react'
import { isLocal, issues, type ContextBudget, type Issue, type TurnRequest } from '../../../core/contracts'
import { ContextMeter } from './ContextMeter'
import type { Workspace } from '../workspace'
import { Controls } from './Controls'
import type { Organization } from '../organization'
import { ConnectionsDialog, type SettingsPage } from './ConnectionsDialog'

import { connectionName as labelFor } from '../preferences'
import { StudioSwitch } from './StudioControls'

interface Props {
  org: Organization
  workspace: Workspace
  input: RefObject<HTMLTextAreaElement | null>
  request: TurnRequest
  budget: ContextBudget | null | undefined
  budgetIssue?: Issue
  setText: (text: string) => void
  cancelEdit: () => void
  retry: boolean
  openSettings: () => void
  submit: (mode: 'preview' | 'send') => void
}

export default function Composer({ org, workspace, input, request, budget, budgetIssue, setText, cancelEdit, retry, submit, openSettings }: Props) {
  const { issue, catalog, control, refresh, refreshing, setIssue, working,
    profiles, profile, profileId, chooseConnection } = workspace
  const { model } = org
  const live = workspace.snapshot?.live
  const [controls, setControls] = useState(false)
  const [settings, setSettings] = useState<SettingsPage>()
  const local = isLocal(profileId)
  const studio = profileId === 'unsloth'
  const plan = profile?.authorization === 'oauth' || profileId === 'chatgpt'
  const connectionName = profile ? labelFor(profile) : plan ? 'ChatGPT OAuth' : 'Unavailable connection'
  const modelName = catalog?.names?.[model] ?? (studio && model ? 'Unavailable model' : model)
  const answering = request.action === 'answer'
  const editing = request.action === 'edit'
  const missing = !org.ready || !!budgetIssue
  const blocked = missing || working || !!live || (!answering && !request.text.trim())
  const limited = profile?.planState === 'limited'
  const unavailable = catalog && model && !catalog.models.includes(model)
  const notice = issue ?? (catalog?.issue === 'unknownBudget' ? null : catalog?.issue) ??
    (limited ? 'planLimit' : plan && !profile?.available ? 'signIn' :
      !profile && profiles.length ? 'profile' : studio && !profile?.available ? 'studioKey' :
      unavailable ? 'cloudModel' : catalog && (!studio || model === catalog.studio?.active) ? org.budgetIssue ?? budgetIssue : null)
  const signIn = plan && (notice === 'signIn' || notice === 'signInExpired' || notice === 'signInInvalid' ||
    notice === 'signInAccount' || notice === 'signInDenied')
  const manage = !local && (!profile?.available || notice === 'keyInvalid' || notice === 'apiDenied')
  const label = answering ? (retry ? 'Retry' : 'Answer again') : (editing ? 'Edit and send' : 'Send')
  return <div className="composer-area">
    {live?.saveFailed && <div className="notice" role="alert">
      <AlertCircle/>{issues.recovery}<button onClick={() => control(live)}>Retry save</button>
    </div>}
    {notice && <div className="notice" role="alert">
      <AlertCircle/><span>{catalog?.cached && 'Cached catalog. '}{issues[notice]}</span>
      {notice === 'planLimit' ? <button className="primary" onClick={workspace.manageUsage}>Manage usage</button>
        : (notice === 'unknownBudget' || notice === 'tuning' || notice === 'reasoningRejected') && catalog ?
          <button onClick={() => setControls(true)}>Configure model</button>
        : signIn ? <button onClick={() => setSettings('settings')}>{profile ? 'Sign in again' : 'Sign in'}</button>
        : studio ? <button onClick={openSettings}>Studio settings</button>
        : issue ? <button className="icon" aria-label="Dismiss error" onClick={() => setIssue(null)}><X/></button>
        : manage ? <button onClick={() => setSettings('settings')}>Manage account</button>
        : <button disabled={refreshing} onClick={refresh}>Reconnect</button>}
    </div>}
    {!notice && profile && !local && !catalog && !refreshing && <div className="catalog-hint">
      <span>Refresh models to resume with {connectionName}.</span><button onClick={refresh}>Load models</button>
    </div>}
    {studio && catalog?.studio && <StudioSwitch workspace={workspace} catalog={catalog} model={model}/>}
    {!missing && workspace.snapshot && <ContextMeter snapshot={workspace.snapshot} request={request} budget={budget}
      disabled={working} review={() => submit('preview')}/>}
    <div className="composer">
      {editing && <div className="edit-heading">
        <Pencil size={14}/> Editing as a new branch
        <button onClick={cancelEdit}>Cancel edit</button>
      </div>}
      {answering ? <div className="reply-hint">
        {retry ? 'Retry the original prompt without using the partial reply.' : 'Send this prompt again with the selected context.'}
      </div> : <textarea
        ref={input} rows={1} value={request.text} aria-label={editing ? 'Edit prompt' : 'Message'}
        placeholder={editing ? 'Edit your prompt…' : 'Type a message…'} readOnly={working}
        onChange={e => setText(e.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            if (!blocked) submit('send')
          }
        }} />}
      <div className="composer-tools">
        <label className="picker connection" title={connectionName}>
          {local ? <Server/> : plan ? <UserRound/> : <KeyRound/>}<span>{connectionName}</span><ChevronDown/>
          <select aria-label="Connection" value={profileId} disabled={working} onChange={e => {
            const value = e.target.value
            if (value === 'add' || value === 'plan') setSettings(value)
            else void chooseConnection(value)
          }}>
            {!profile && <option value={profileId} disabled>{connectionName}</option>}
            {workspace.override && <option value="inherit">Use global default</option>}
            {profiles.map(p => <option key={p.id} value={p.id}>{labelFor(p)}</option>)}
            <option value="add">OpenAI API · Add key…</option>
            <option value="plan">ChatGPT plan · Sign in…</option>
          </select>
        </label>
        <button className="icon refresh" title="Manage connections" aria-label="Manage connections"
          disabled={working} onClick={openSettings}><Settings2/></button>
        <label className="picker model" title={modelName || 'Model'}>
          <Cpu/><span>{modelName || (refreshing ? 'Checking…' : 'No models')}</span><ChevronDown/>
          <select aria-label="Model" value={model} disabled={!catalog?.models.length || refreshing || working || workspace.switching}
            onChange={e => org.update(org.pickerScope, e.target.value)}>
            {!catalog?.models.includes(model) && <option value={model} disabled>{model ? modelName + ' (missing)' : 'Choose a model'}</option>}
            {catalog?.models.map(name => <option value={name} key={name}>{catalog.names?.[name] ?? name}
              {catalog.studio?.active === name && ' · Active'}</option>)}
          </select>
        </label>
        <button className="icon refresh" title="Refresh models" aria-label="Refresh models" onClick={refresh} disabled={refreshing || working || !profile}>
          <RefreshCw className={refreshing ? 'spin' : ''}/>
        </button>
        <button className="effort" aria-label="Model settings" disabled={!catalog || working} onClick={() => setControls(true)}
          title={org.reasoning === 'configurable' ? 'Reasoning effort · ' + (org.tuning.effort ?? 'Provider default') : 'Model settings'}>
          {org.reasoning === 'configurable' ? org.tuning.effort ?? 'Default' : 'Tune'}
        </button>
        <button className="context" title="Preview context" aria-label="Preview context"
          disabled={blocked} onClick={() => submit('preview')}><Eye/><span>Preview context</span></button>
        {live && !live.saveFailed
          ? <button className="send stop" title="Stop" aria-label="Stop" onClick={() => control(live)}><Square size={15} fill="currentColor"/></button>
          : <button className="send" title={local ? label : label + ' · ' + connectionName} aria-label={label} disabled={blocked}
              onClick={() => submit('send')}>{working ? <LoaderCircle className="spin"/> : <ArrowUp size={20} strokeWidth={2.3}/>}</button>}
      </div>
    </div>
    <div className="destination">
      <span className={missing ? 'dot' : 'dot online'} />
      <span>{profile?.destination ?? (plan ? 'ChatGPT plan · Sign in required' : 'Choose a connection to send')}</span>
      {local ? <span className="privacy"><Check size={13}/> {profileId === 'lmstudio' ? 'LM Studio server' : 'Local only'}</span>
        : profile && <strong className="privacy">{plan && !profile.available ? 'ChatGPT plan' : profile.usage}</strong>}
      {plan && profile && <button className="usage-link" onClick={workspace.manageUsage}>Manage usage</button>}
    </div>
    {controls && <Controls org={org} workspace={workspace} close={() => setControls(false)}/>}
    {settings && <ConnectionsDialog workspace={workspace} initial={settings} close={() => setSettings(undefined)}/>}
  </div>
}
