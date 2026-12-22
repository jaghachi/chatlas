import { useEffect, useState } from 'react'
import type { Conversation, Filing, Organizer, Tuning } from '../../core/contracts'
import { unwrap, type Workspace } from './workspace'
import { publicIssue } from '../../core/errors'

export function filing(data: Organizer, chat: Conversation): Filing {
  return { state: chat.importedArchive ? 'archive' : '', ...data.chats[chat.id] }
}

export function lineage(data: Organizer, id = '') {
  const result: string[] = []
  while (id && data.folders[id] && !result.includes(id)) {
    result.unshift(id)
    id = data.folders[id]!.parent
  }
  return result
}

export function useOrganization(workspace: Workspace, path: string[]) {
  const { snapshot, profileId, catalog, model: base, setIssue } = workspace
  const [data, setData] = useState<Organizer>({ folders: {}, chats: {} })
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [prefs, setPrefs] = useState<Record<string, string | Tuning>>(() => {
    try { return JSON.parse(localStorage.getItem('chatvas.controls') || '{}') } catch { return {} }
  })
  useEffect(() => {
    window.chatvas.organizer(undefined).then(unwrap).then(value => {
      setData(value)
      setLoaded(true)
    }).catch(error => setIssue(publicIssue(error)))
  }, [setIssue])

  async function save(next: Organizer) {
    if (!loaded || saving) return false
    setSaving(true)
    try {
      unwrap(await window.chatvas.organize(next))
      setData(next)
      return true
    } catch (e) { setIssue(publicIssue(e)); return false }
    finally { setSaving(false) }
  }

  const chat = snapshot?.conversation
  const folders = lineage(data, chat && filing(data, chat).folder)
  const boundary = folders.findLastIndex(id => data.folders[id]!.isolated)
  const shared = folders.slice(Math.max(0, boundary))
  const scopes = ['global', ...shared, chat?.id ?? '', ...path]
  const modelKey = (scope: string, provider = profileId) => provider + '/' + scope
  const preferred = scopes.map(scope => prefs[modelKey(scope)]).findLast(value => typeof value === 'string')
  const model = typeof preferred === 'string' ? preferred : base
  const key = (scope: string, provider = profileId, name = model) => modelKey(scope, provider) + '/' + name
  const get = (scope: string, provider = profileId, name = model) => (prefs[key(scope, provider, name)] ?? {}) as Tuning
  const tuning: Tuning = Object.assign({}, ...scopes.map(scope => get(scope)))
  const sharedText = shared.flatMap(id => {
    const folder = data.folders[id]!
    return [folder.instructions, folder.notes]
  }).filter(Boolean)
  if (sharedText.length) tuning.instructions = [...sharedText, tuning.instructions].filter(Boolean).join('\n\n')
  const efforts = catalog?.efforts?.[model] ?? []
  if (!efforts.includes(tuning.effort ?? '')) delete tuning.effort

  function update(scope: string, value: Tuning | string | null, provider = profileId, name = model) {
    const next = { ...prefs }
    if (value === null) delete next[modelKey(scope, provider)]
    else if (typeof value === 'string') next[modelKey(scope, provider)] = value
    else next[key(scope, provider, name)] = value
    try {
      localStorage.setItem('chatvas.controls', JSON.stringify(next))
      setPrefs(next)
      setIssue(null)
    } catch { setIssue('storage') }
  }
  return { data, save, loaded, saving, model, efforts, tuning, get, update,
    ready: Boolean(loaded && catalog?.models.includes(model) && workspace.profile?.available &&
      (profileId !== 'unsloth' || (!workspace.switching && !catalog.issue && catalog.studio?.active === model))),
    scopes: ['global', ...shared, chat?.id ?? '', ...path.slice(-1)],
    preferred: (scope: string, provider = profileId) => prefs[modelKey(scope, provider)] as string | undefined }
}
export type Organization = ReturnType<typeof useOrganization>
