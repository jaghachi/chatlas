import { vendors,isVendor } from '../../../core/developer'
import { useEffect, useState, type FormEvent } from 'react'
import { Check, KeyRound, LoaderCircle, Plus, ShieldCheck, UserRound, X } from 'lucide-react'
import { issues, type Issue, type PlanState, type Profile } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unwrap, type Workspace } from '../workspace'
import { Modal } from './Controls'
import chatgptLogo from './chatgpt-logo-white.svg'

export type SettingsPage = 'settings' | 'add' | 'plan' | 'developer'
const status: Record<PlanState, string> = {
  authorized: 'Plan access enabled', disconnected: 'Signed out', noPlan: 'Signed in without plan access',
  expired: 'Session expired', denied: 'Permission denied', unsupported: 'Plan unavailable', limited: 'Usage limit reached'
}

export function ConnectionsDialog({ initial, workspace, close, onUse }: {
  initial: SettingsPage; workspace: Workspace; close: () => void; onUse?: (id: string) => void
}) {
  const [protection, setProtection] = useState<'session' | 'protected'>()
  const [edit, setEdit] = useState<Profile | 'new' | null>(initial === 'add' || initial==='developer' ? 'new' : null)
  const [provider,selectProvider]=useState(initial==='developer'?'claude':'openai')
  const [removing, setRemoving] = useState('')
  const [busy, setBusy] = useState(false)
  const [signingIn, setSigningIn] = useState(false)
  const [welcome, setWelcome] = useState<Profile>()
  const [account, setAccount] = useState(initial === 'plan' ? '' :
    workspace.profile?.authorization === 'oauth' ? workspace.profileId : '')
  const [issue, setIssue] = useState<Issue | null>(null)
  const api = window.chatlas
  const keys = workspace.profiles.filter(profile => (profile.provider==='openai' || isVendor(profile.provider)) && profile.authorization === 'apiKey')
  const plans = workspace.profiles.filter(profile => profile.authorization === 'oauth')
  const selected = plans.find(p => p.id === account)
  const report = (error: unknown) => setIssue(publicIssue(error))

  useEffect(() => {
    api.protection(undefined).then(unwrap).then(setProtection).catch(report)
    workspace.loadProfiles().catch(report)
  }, [workspace.loadProfiles])

  function useProfile(id: string) {
    if (onUse) onUse(id)
    else if (workspace.profileId === id) workspace.refresh()
    else workspace.chooseConnection(id, workspace.profileId === 'chatgpt' && !workspace.override && !edit)
    close()
  }

  function signedIn(id: string) {
    if (!onUse || workspace.prefs.provider === 'chatgpt') { useProfile(id); return }
    // Managing an account in Settings must not replace a different default.
    setWelcome(undefined)
    void workspace.fetchModels(id)
  }

  function dismiss() {
    if (signingIn) void api.cancelSignIn(undefined)
    else if (welcome) signedIn(welcome.id)
    else if (!busy) close()
  }

  async function signIn() {
    if (busy) return
    setBusy(true)
    setIssue(null)
    setSigningIn(true)
    try {
      const enablePlan = selected?.planState === 'noPlan' || selected?.planState === 'denied'
      const result = unwrap(await api.signIn({ profileId: account || null, enablePlan }))
      setAccount(result.profile.id)
      workspace.acceptCatalog(result.profile.id)
      await workspace.loadProfiles()
      if (!result.profile.available) {
        setIssue('noPlan')
      } else if (result.welcome) setWelcome(result.profile)
      else signedIn(result.profile.id)
    } catch (error) {
      report(error)
      void workspace.loadProfiles().catch(report)
    } finally { setBusy(false); setSigningIn(false) }
  }

  async function signOut() {
    setBusy(true)
    setIssue(null)
    try {
      const { revoked } = unwrap(await api.signOut(account))
      workspace.acceptCatalog(account)
      await workspace.loadProfiles()
      if (!revoked) setIssue('revocation')
    } catch (error) { report(error) }
    finally { setBusy(false) }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !edit || !protection) return
    const form = event.currentTarget
    const key = form.elements.namedItem('secret') as HTMLInputElement
    const label = (form.elements.namedItem('label') as HTMLInputElement).value.trim()
    setBusy(true)
    setIssue(null)
    try {
      const values=new FormData(form)
      const quota=String(values.get('quota') ?? '').trim()
      const workspaceId=String(values.get('workspace') ?? '').trim()
      const input={ label,profileId:edit==='new'?null:edit.id,key:key.value.trim() }
      const pending=isVendor(provider) ? api.saveDeveloper({ ...input,provider,...(quota && { quota }),
        ...(workspaceId && { workspace:workspaceId }) }) : api.saveKey(input)
      key.value = ''
      const profile = unwrap(await pending)
      if (onUse) {
        await workspace.loadProfiles()
        workspace.acceptCatalog(profile.id)
        void workspace.fetchModels(profile.id)
        setEdit(null)
      } else useProfile(profile.id)
    } catch (error) { report(error) }
    finally { setBusy(false) }
  }

  async function remove(id: string) {
    setBusy(true)
    setIssue(null)
    try {
      unwrap(await api.removeKey(id))
      workspace.acceptCatalog(id)
      await workspace.loadProfiles()
      setRemoving('')
    } catch (error) { report(error) }
    finally { setBusy(false) }
  }

  return <Modal className="connections" labelledBy="connections-title" close={dismiss}>
    <header><h2 id="connections-title">{welcome ? 'You’re using your ChatGPT plan' : 'Manage connections'}</h2>
      <button className="icon" aria-label="Close settings" disabled={busy && !signingIn} onClick={dismiss}><X/></button>
    </header>
    {welcome ? <>
      <div className="plan-welcome">
        Eligible requests sent with {welcome.label} use your ChatGPT plan or credits.
        You can review and manage usage in ChatGPT settings.
      </div>
      <footer><button className="usage-link" onClick={workspace.manageUsage}>Manage usage</button>
        <button className="primary" onClick={dismiss}>Got it</button></footer>
    </> : <>
    <div className="connection-list">
      {issue && <div className="notice" role="alert">{issues[issue]}</div>}
      {!edit && <section className="plan-settings">
        <h3><UserRound/>Use your ChatGPT plan</h3>
        <p>Eligible requests use your ChatGPT plan or credits. Sign in through your system browser.
          {' '}<button className="usage-link" onClick={workspace.manageUsage}>Manage usage</button></p>
        {plans.length > 0 && <select aria-label="ChatGPT account" disabled={busy} value={account}
          onChange={event => { setAccount(event.target.value); setIssue(null) }}>
          <option value="">Add a ChatGPT account</option>
          {plans.map(p => <option key={p.id} value={p.id}>
            {p.label} · {status[p.planState!]}{workspace.profileId === p.id ? ' (selected)' : ''}
          </option>)}
        </select>}
        {selected && <div className="actions">
          {selected.planState !== 'disconnected' && selected.planState !== 'denied' &&
            <button disabled={busy} onClick={signOut}>Sign out</button>}
          {selected.planState === 'limited' && <button className="primary" disabled={busy}
            onClick={workspace.manageUsage}>Manage usage</button>}
          {(selected.available || selected.planState === 'limited') &&
            <button className="secondary" disabled={busy} onClick={() => selected.available ? useProfile(account) : workspace.fetchModels(account)}>
              {selected.available ? onUse ? 'Set as default' : 'Use account' : 'Refresh models'}
            </button>}
        </div>}
        {selected?.planState === 'noPlan' && <p>Continue to request permission to use your ChatGPT plan.</p>}
        {signingIn ? <div className="profile-row" role="status">
          <LoaderCircle className="spin"/><div>Waiting for your browser…</div>
          <button className="secondary" onClick={dismiss}>Cancel sign-in</button>
        </div> : <button className="continue-chatgpt" onClick={signIn} disabled={busy || !protection}>
          <img src={chatgptLogo} alt="" width="21" height="21"/>Continue with ChatGPT
        </button>}
      </section>}
      {!signingIn && <section>
        <h3><KeyRound/>API profiles · separately billed</h3>
        {edit ? <form onSubmit={save} autoComplete="off">
          <label>API provider<select aria-label="API provider" value={provider} disabled={edit!=='new'} onChange={e=>{
            const form=e.currentTarget.form!
            const secret=form.elements.namedItem('secret') as HTMLInputElement
            secret.value=''
            selectProvider(e.target.value)
          }}><option value="openai">OpenAI</option>{Object.entries(vendors).map(([k,value])=>
            <option key={k} value={k}>{value}</option>)}</select></label>
          <label>Profile name<input name="label" required autoFocus maxLength={40} autoComplete="off"
            placeholder="Personal project" defaultValue={edit === 'new' ? '' : edit.label}/></label>
          <label>API key<input name="secret" type="password" spellCheck={false} required maxLength={1024}
            placeholder={edit === 'new' ? 'Enter your API key' : 'Enter a replacement key'} autoComplete="new-password"/></label>
          {isVendor(provider) ? <>
            <label>Quota group<input name="quota" maxLength={64} autoComplete="off" defaultValue={edit==='new'?'':edit.account ?? ''}
              placeholder="Shared provider default"/></label>
            {provider==='claude' && <label>Anthropic workspace ID<input name="workspace" autoComplete="off" placeholder="Required for organization keys"/></label>}
            <p>Use the same quota label for keys in one {provider==='grok'?'team':provider==='gemini'?'project':'organization'}.
              Saving checks {vendors[provider]} model availability. API usage · charges may apply. Consumer subscriptions are separate.</p>
          </> : <p>Saving checks available models at api.openai.com. Sending a prompt shares it and your selected context with OpenAI.</p>}
          <div className="actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => { setEdit(null); setIssue(null) }}>Cancel</button>
            <button className="primary" disabled={busy || !protection} type="submit">{onUse ? 'Save key' : 'Save and use'}</button>
          </div>
        </form> : <>
          {keys.map(profile => <div className="profile-row" key={profile.id}>
            <div><strong>{workspace.profileId === profile.id && <Check/>}{isVendor(profile.provider) ? vendors[profile.provider]:'OpenAI'} · {profile.label}</strong>
              <p>{removing === profile.id ? 'Remove this key? Saved chats will remain.' :
                profile.available ? 'API key saved' : 'Key needed for this session'}</p>
            </div>
            {removing === profile.id ? <>
              <button disabled={busy} onClick={() => setRemoving('')}>Cancel</button>
              <button className="secondary" disabled={busy} onClick={() => remove(profile.id)}>Remove key</button>
            </> : <>
              <button disabled={busy} onClick={() => setRemoving(profile.id)}>Remove</button>
              <button disabled={busy} onClick={() => { selectProvider(profile.provider); setEdit(profile); setIssue(null) }}>Replace key</button>
              {profile.available && <button className="secondary" disabled={busy} onClick={() => useProfile(profile.id)}>
                {onUse ? 'Set as default' : 'Use'}
              </button>}
            </>}
          </div>)}
          <button className="secondary" disabled={busy} onClick={() => { selectProvider('openai'); setEdit('new'); setIssue(null) }}><Plus/>Add API key</button>
        </>}
      </section>}
    </div>
    <footer><ShieldCheck/><div>
      <strong>{protection === 'session' ? 'Session-only credentials' :
        protection === 'protected' ? 'OS-protected credentials' : 'Checking credential storage…'}</strong>
      <p>{protection === 'session' && 'Secure storage is unavailable. Enter credentials again after quitting. '}
        Chat history is stored locally in an unencrypted database.</p>
    </div></footer>
    </>}
  </Modal>
}
