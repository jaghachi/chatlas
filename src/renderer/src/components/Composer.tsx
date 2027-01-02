import { ServiceButton } from './ServiceDialog'
import { RuntimePicker } from './RuntimePicker'
import { RunContext } from './useRunPicker'
import { useCodexCommands } from './CodexCommands'
import { reasoningState } from '../../../core/capabilities'
import { AgentContext,UseAgentButton } from './AgentUse'
import { useContext,useState, type ReactNode, type RefObject } from 'react'
import { AlertCircle, ArrowUp, Check, ChevronDown, Cpu, KeyRound, LoaderCircle, Pencil, RefreshCw, Server, Settings2, Square, UserRound, X } from 'lucide-react'
import { isLocal, issues, type ContextBudget, type Issue, type TurnRequest } from '../../../core/contracts'
import { DraftPreview } from './DraftPreview'
import { useDraftPlan } from './useDraftPlan'
import { useInlinePreview } from './useInlinePreview'
import { ContextSummaries } from './ContextPicker'
import type { ActiveMemory } from '../../../core/memory'
import type { PreparedPreview, Workspace } from '../workspace'
import { Controls } from './Controls'
import type { Organization } from '../organization'
import { ConnectionsDialog, type SettingsPage } from './ConnectionsDialog'

import { connectionName as labelFor } from '../preferences'
import { credentialIssue } from '../modelConnections'
import { StudioSwitch } from './StudioControls'

interface Props {
  children: ReactNode
  unresolved?:boolean
  recallActive?:number
  memory?:ActiveMemory
  memoryVersion?:string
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
  submit: (turn:TurnRequest, mode:'preview'|'send', prepared?:PreparedPreview) => void
}

export default function Composer({ children, unresolved, recallActive, memory, memoryVersion, org, workspace, input, request, budget, budgetIssue, setText, cancelEdit, retry, submit:dispatch, openSettings }: Props) {
  const { issue,control,setIssue,working,profiles,chooseConnection }=workspace
  const agents=useContext(AgentContext)
  const run=useContext(RunContext)!.forPrompt(request)
  const native=run.enabled
  const turn=native?run.request:run.scoped.request
  const { profileId,model }=request
  const profile=profiles.find(p=>p.id===profileId)
  const catalog=workspace.catalogs[profileId]
  const refreshing=workspace.refreshingIds.has(profileId)
  const refresh=()=>{ setIssue(null);void workspace.fetchModels(profileId) }
  // An open draft may outlive its catalog. Resume only this draft's connection.
  const resume = !native && catalog?.issue === 'expiredCatalog' && profile?.available
    ? () => void workspace.fetchModels(profileId) : undefined
  const live = workspace.snapshot?.live
  const [controls, setControls] = useState(false)
  const [settings, setSettings] = useState<SettingsPage>()
  const local = isLocal(profile)
  const studio = profile?.provider === 'unsloth'
  const plan = profile?.authorization === 'oauth' || profileId === 'chatgpt'
  const connectionName = profile ? labelFor(profile) : plan ? 'ChatGPT OAuth' : 'Unavailable connection'
  const modelName = catalog?.names?.[model] ?? (studio && model ? 'Unavailable model' : model)
  const answering = request.action === 'answer'
  const commands=useCodexCommands(run,input,answering?'':request.text,setText,working || !!live)
  const fileOnly=answering&&workspace.snapshot?.messages.some(m=>m.id===request.targetId&&m.contentKind==='attachment')
  const editing = request.action === 'edit'
  const reasoning=reasoningState(catalog?.capabilities?.[model] ?? {})
  const missing = native ? !run.ready : (request.agent ? !profile?.available || !catalog?.profile.available || refreshing || !catalog.models.includes(model)
    || studio && (workspace.switching || catalog.studio?.loading || catalog.studio?.active!==model) : !org.ready) || !!budgetIssue
  const hub=workspace.host?.mode==='hub'
  // A revoked saved revision can still be checked against the owner to
  // explain its status. Never send unresolved input or serialize a blank quote.
  const previewBlocked = commands.active || fileOnly || !workspace.connected || missing || working || !!live || (!answering && !request.text.trim()) ||
    request.draftSources?.some(source=>!source.text.trim())
  const unavailable = catalog && model && !catalog.models.includes(model)
  const access = profile ? credentialIssue(profile, hub) : hub ? 'hubLocked' : plan ? 'signIn' : 'profile'
  const notice = native ? issue : !workspace.connected ? 'hubUnavailable' : access === 'hubLocked' ? access :
    issue ?? (catalog?.issue === 'unknownBudget' ? null : catalog?.issue) ?? access ??
    (unavailable ? 'cloudModel' : catalog && (!studio || model === catalog.studio?.active) ? (request.agent ? budgetIssue:org.budgetIssue ?? budgetIssue) : null)
  const signIn = plan && (notice === 'signIn' || notice === 'signInExpired' || notice === 'signInInvalid' ||
    notice === 'signInAccount' || notice === 'signInDenied')
  const manage = !local && (!profile?.available || notice === 'keyInvalid' || notice === 'apiDenied')
  const label = answering ? (retry ? 'Retry' : 'Answer again') : (editing ? 'Edit and send' : 'Send')
  const estimate = run.request ?? agents?.estimate ?? request
  const allowance = native ? run.budget : budget
  const draft = useDraftPlan(workspace.snapshot, estimate, missing ? undefined : allowance, workspace.savedSummaries)
  const projectOnly = !native && agents?.active?.identity.memory==='project'
  const external = memory?.provider==='gbrain' && (memory.automatic || estimate.recall?.external?.length) &&
    !estimate.recall?.disabled && !estimate.recall?.skipExternal && !(projectOnly && memory.global)
  const inline = useInlinePreview(workspace, external && !previewBlocked && !unresolved ? turn : undefined, memoryVersion)
  const blocked = unresolved || previewBlocked || inline.loading
  const submit=(mode:'preview'|'send')=>{
    if(turn && !inline.loading)dispatch(turn,mode,inline.take())
  }
  const composer = <div className="composer-area">
    {hub && <div className="hub-host" role="status"><Server size={14}/>{workspace.connected ? 'Running on '+workspace.host?.label : 'Hub disconnected · draft kept on this device'}</div>}
    {unresolved && <div className="notice" role="alert">Unresolved input · Fill the linked prompt or update or detach the unavailable source.</div>}
    {native && <RuntimePicker run={run} locked={working || !!live} panel={commands.panel}/>}
    {live?.activity && <div className="notice" role="status">{live.activity}</div>}
    {live?.queued && <div className="notice" role="status">Waiting for provider quota…</div>}
    {live?.saveFailed && <div className="notice" role="alert">
      <AlertCircle/>{issues.recovery}<button onClick={() => control(live)}>Retry save</button>
    </div>}
    {notice && <div className="notice" role="alert">
      <AlertCircle/><span>{catalog?.cached && 'Cached catalog. '}{issues[notice]}</span>
      {native?<button className="icon" aria-label="Dismiss error" onClick={()=>setIssue(null)}><X/></button>:notice==='hubLocked'||notice==='hubUnavailable' ? null : notice === 'planLimit' ? <button className="primary" onClick={workspace.manageUsage}>Manage usage</button>
        : (notice === 'unknownBudget' || notice === 'tuning' || notice === 'reasoningRejected') && catalog ?
          <button onClick={() => setControls(true)}>Configure model</button>
        : signIn ? <button onClick={() => setSettings('settings')}>{profile ? 'Sign in again' : 'Sign in'}</button>
        : !profile || notice === 'localKey' || (local && notice === 'keyInvalid') ? <button onClick={openSettings}>Connections</button>
        : studio ? <button onClick={openSettings}>Studio settings</button>
        : issue ? <button className="icon" aria-label="Dismiss error" onClick={() => setIssue(null)}><X/></button>
        : manage ? <button onClick={() => setSettings('settings')}>Manage account</button>
        : <button disabled={refreshing} onClick={refresh}>Reconnect</button>}
    </div>}
    {!native && !notice && profile && !catalog && <div className="catalog-hint" role="status">
      <span>{refreshing ? 'Checking ' + connectionName + '…' : 'Waiting to check ' + connectionName + '…'}</span>
    </div>}
    {!native && studio && catalog?.studio && <StudioSwitch workspace={workspace} catalog={catalog} model={model}/>}
    {workspace.snapshot && <DraftPreview key={request.placement?.id ?? request.targetId ?? request.conversationId}
      draft={commands.active || unresolved ? undefined : draft} snapshot={workspace.snapshot} request={estimate} saved={workspace.savedSummaries}
      recallActive={recallActive} projectOnly={projectOnly} inline={inline}
      budget={missing ? undefined : allowance} missing={missing} working={working}
      previewBlocked={!!previewBlocked || inline.loading} review={() => submit('preview')}/>}
    <div className="composer">
      {commands.menu}
      {editing && <div className="edit-heading">
        <Pencil size={14}/> Editing as a new branch
        <button onClick={cancelEdit}>Cancel edit</button>
      </div>}
      {answering ? <div className="reply-hint">
        {fileOnly ? issues.attachmentPrompt : retry ? 'Retry the original prompt without using the partial reply.' : 'Send this prompt again with the selected context.'}
      </div> : <textarea
        ref={input} rows={1} value={request.text} aria-label={editing ? 'Edit prompt' : 'Message'}
        placeholder={native ? (run.plan?'Describe what to plan…':'Message Codex or type / for commands') : editing ? 'Edit your prompt…' : 'Type a message…'} readOnly={working}
        {...commands.inputProps}
        onFocus={resume} onInput={resume}
        onChange={e => commands.change(e.target.value)}
        onKeyDown={event => {
          if(commands.keyDown(event))return
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            if (!blocked) submit('send')
          }
        }} />}
      <div className="composer-tools">
        {native?<button className="runtime-direct" disabled={working} title={'Return to '+connectionName} onClick={run.direct}>Direct chat</button>:<>
        <label className="picker connection" title={connectionName}>
          {local ? <Server/> : plan ? <UserRound/> : <KeyRound/>}<span>{connectionName}</span><ChevronDown/>
          <select aria-label="Connection" value={profileId} disabled={working || !!request.agent} onChange={e => {
            const value = e.target.value
            if (value === 'add' || value === 'plan') setSettings(value)
            else void chooseConnection(value)
          }}>
            {!profile && <option value={profileId} disabled>{connectionName}</option>}
            {workspace.override && <option value="inherit">Use global default</option>}
            {profiles.map(p => <option key={p.id} value={p.id}>{labelFor(p)}</option>)}
            {!hub && <option value="add">OpenAI API · Add key…</option>}
            {!hub && <option value="plan">ChatGPT plan · Sign in…</option>}
          </select>
        </label>
        <button className="icon refresh" title="Manage connections" aria-label="Manage connections"
          disabled={working} onClick={openSettings}><Settings2/></button></>}
        <label className="picker model" title={native?'Agent runs · Codex':modelName || 'Model'}>
          <Cpu/><span>{native?'Codex':modelName || (refreshing ? 'Checking…' : 'No models')}</span><ChevronDown/>
          <select aria-label="Model" value={native?'':model || ' '} disabled={!!request.agent || working || workspace.switching}
            onChange={e => {
              if(e.target.selectedOptions[0]?.dataset.runtime==='codex') {run.enable();return}
              run.direct()
              org.update(org.pickerScope, e.target.value)
            }}>
            {!catalog?.models.includes(model) && <option value={model || ' '} disabled>{model ? modelName + ' (missing)' : 'Choose a model'}</option>}
            {catalog?.models.map(name => <option value={name} disabled={refreshing} key={name}>{catalog.names?.[name] ?? name}
              {catalog.studio?.active === name && ' · Active'}</option>)}
            <optgroup label="Agent runs"><option value="" data-runtime="codex">Codex</option></optgroup>
          </select>
        </label>
        {!native && <><button className="icon refresh" title="Refresh models" aria-label="Refresh models" onClick={refresh} disabled={refreshing || working || !profile}>
          <RefreshCw className={refreshing ? 'spin' : ''}/>
        </button>
        <UseAgentButton/>
        <button className="effort" aria-label="Model settings" disabled={!catalog || working} onClick={() => setControls(true)}
          title={reasoning === 'configurable' ? 'Reasoning effort · ' + (request.tuning?.effort ?? 'Provider default') : 'Model settings'}>
          {reasoning === 'configurable' ? request.tuning?.effort ?? 'Default' : 'Tune'}
        </button></>}
        {!request.agent && run.preferences.active && <ServiceButton run={run} profile={profile} disabled={working || !!live}
          open={commands.service} show={commands.showService}/>}
        {live && !live.saveFailed
          ? <button className="send stop" title="Stop" aria-label="Stop" onClick={() => control(live)}><Square size={15} fill="currentColor"/></button>
          : <button className="send" title={native ? label + ' · Codex' : local ? label : label + ' · ' + connectionName} aria-label={label} disabled={blocked}
              onClick={() => submit('send')}>{working ? <LoaderCircle className="spin"/> : <ArrowUp size={20} strokeWidth={2.3}/>}</button>}
      </div>
    </div>
    {native ? <div className="destination"><span className={run.ready?'dot online':'dot'}/>
      <span>Codex · OpenAI · {run.customPolicy?'Chatlas overrides':'Native permissions'}</span><strong className="privacy">Codex plan usage</strong>
    </div>:<div className="destination">
      <span className={missing ? 'dot' : 'dot online'} />
      <span>{profile?.destination ?? (plan ? 'ChatGPT plan · Sign in required' : 'Choose a connection to send')}</span>
      {local ? <span className="privacy"><Check size={13}/> {run.external?'Local model · Tool services':external?'Local model · GBrain':profile?.provider === 'lmstudio' ? 'LM Studio server' : profile?.provider === 'compatible' ? 'Local server' : 'Local only'}</span>
        : profile && <strong className="privacy">{plan && !profile.available ? 'ChatGPT plan' : profile.usage}</strong>}
      {plan && profile && <button className="usage-link" onClick={workspace.manageUsage}>Manage usage</button>}
    </div>}
    {controls && <Controls org={org} workspace={workspace} pinned={request.agent && { profileId,model }} close={() => setControls(false)}/>}
    {settings && <ConnectionsDialog workspace={workspace} initial={settings} close={() => setSettings(undefined)}/>}
  </div>
  return <>
    <ContextSummaries value={{ planned: draft?.summaries, saved: workspace.savedSummaries }}>
      {children}
    </ContextSummaries>
    {composer}
  </>
}
