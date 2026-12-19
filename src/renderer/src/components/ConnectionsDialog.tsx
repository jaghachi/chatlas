import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Check, KeyRound, Plus, ShieldCheck, X } from 'lucide-react'
import { issues, type Issue, type Profile } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unwrap, type Workspace } from '../workspace'

export type SettingsPage = 'settings' | 'add'

export function ConnectionsDialog({ initial, workspace, close }: {
  initial: SettingsPage; workspace: Workspace; close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [protection, setProtection] = useState<'session' | 'protected'>()
  const [edit, setEdit] = useState<Profile | 'new' | null>(initial === 'add' ? 'new' : null)
  const [removing, setRemoving] = useState('')
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<Issue | null>(null)
  const api = window.chatvas
  const keys = workspace.profiles.filter(profile => profile.authorization === 'apiKey')
  const report = (error: unknown) => setIssue(publicIssue(error))

  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    api.protection(undefined).then(unwrap).then(setProtection).catch(report)
    workspace.loadProfiles().catch(report)
    return () => modal.close()
  }, [workspace.loadProfiles])

  function useProfile(id: string) {
    void workspace.chooseConnection(id)
    close()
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
      const pending = api.saveKey({ label, profileId: edit === 'new' ? null : edit.id, key: key.value.trim() })
      key.value = ''
      const profile = unwrap(await pending)
      useProfile(profile.id)
    } catch (error) { report(error) }
    finally { setBusy(false) }
  }

  async function remove(id: string) {
    setBusy(true)
    setIssue(null)
    try {
      unwrap(await api.removeKey(id))
      if (workspace.profileId === id) await workspace.chooseConnection('')
      else await workspace.loadProfiles()
      setRemoving('')
    } catch (error) { report(error) }
    finally { setBusy(false) }
  }

  return <dialog ref={dialog} aria-labelledby="connections-title" className="connections"
    onCancel={e => { e.preventDefault(); if (!busy) close() }}>
    <header><h2 id="connections-title">Manage connections</h2>
      <button className="icon" aria-label="Close settings" disabled={busy} onClick={close}><X/></button>
    </header>
    <div className="connection-list">
      {issue && <div className="notice" role="alert">{issues[issue]}</div>}
      <section>
        <h3><KeyRound/>OpenAI API · separately billed</h3>
        {edit ? <form onSubmit={save} autoComplete="off">
          <label>Profile name<input name="label" required autoFocus maxLength={40} autoComplete="off"
            placeholder="Personal project" defaultValue={edit === 'new' ? '' : edit.label}/></label>
          <label>API key<input name="secret" type="password" spellCheck={false} required maxLength={1024}
            placeholder={edit === 'new' ? 'Enter your API key' : 'Enter a replacement key'} autoComplete="new-password"/></label>
          <p>Saving checks available models at api.openai.com. Messages are shared only after you confirm a preview.</p>
          <div className="actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => { setEdit(null); setIssue(null) }}>Cancel</button>
            <button className="primary" disabled={busy || !protection} type="submit">Save and use</button>
          </div>
        </form> : <>
          {keys.map(profile => <div className="profile-row" key={profile.id}>
            <div><strong>{workspace.profileId === profile.id && <Check/>}{profile.label}</strong>
              <p>{removing === profile.id ? 'Remove this key? Saved chats will remain.' :
                profile.available ? 'API key saved' : 'Key needed for this session'}</p>
            </div>
            {removing === profile.id ? <>
              <button disabled={busy} onClick={() => setRemoving('')}>Cancel</button>
              <button className="secondary" disabled={busy} onClick={() => remove(profile.id)}>Remove key</button>
            </> : <>
              <button disabled={busy} onClick={() => setRemoving(profile.id)}>Remove</button>
              <button disabled={busy} onClick={() => { setEdit(profile); setIssue(null) }}>Replace key</button>
              {profile.available && <button className="secondary" disabled={busy} onClick={() => useProfile(profile.id)}>Use</button>}
            </>}
          </div>)}
          <button className="secondary" disabled={busy} onClick={() => { setEdit('new'); setIssue(null) }}><Plus/>Add API key</button>
        </>}
      </section>
    </div>
    <footer><ShieldCheck/><div>
      <strong>{protection === 'session' ? 'Session-only credentials' :
        protection === 'protected' ? 'OS-protected credentials' : 'Checking credential storage…'}</strong>
      <p>{protection === 'session' && 'Secure storage is unavailable. Enter credentials again after quitting. '}
        Chat history is stored locally in an unencrypted database.</p>
    </div></footer>
  </dialog>
}
