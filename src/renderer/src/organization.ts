import { useLayoutEffect, useMemo, useState } from 'react'
import { isLocal, type Message,type TurnRequest,type Conversation, type Filing, type Folder, type Issue, type Organizer, type Tuning } from '../../core/contracts'
import { unassigned } from '../../core/library'
import { inputBudget, minimumInput, modelBudget, reasoningState, validTuning } from '../../core/capabilities'
import type { Workspace } from './workspace'

// Run settings follow reply parents. Pins, graph edges and selected context
// do not introduce a new path. Editing a prompt creates a sibling.
export function replyPath(messages:Message[],r:TurnRequest,byId=new Map(messages.map(m=>[m.id,m]))){
  if(!r.targetId)return []
  let id:string|null=r.action==='edit'?byId.get(r.targetId)?.parentId ?? null:r.targetId
  const ids:string[]=[]
  while(id && ids.length<messages.length){ids.push(id);id=byId.get(id)?.parentId ?? null}
  return ids.reverse()
}

export function filing(data: Organizer, chat: Conversation): Filing {
  const entry=data.chats[chat.id]
  const scope=entry?.folder&&data.folders[entry.folder]?.projectId
  return { state: chat.importedArchive ? 'archive' : '', ...entry,...(scope&&scope!==chat.projectId?{folder:''}:{}) }
}

export function lineage(data: Organizer, id = '') {
  const result: string[] = []
  while (id && data.folders[id] && !result.includes(id)) {
    result.unshift(id)
    id = data.folders[id]!.parent
  }
  return result
}

// Older folders have no project ID. Show them along the paths that use them,
// without duplicating every empty folder under every expanded project.
export function projectFolders(data: Organizer, conversations: Conversation[], active: string) {
  const entries = Object.entries(data.folders).sort((a,b) => a[1].name.localeCompare(b[1].name))
  const owners = new Map<string, Set<string>>()
  function include(id: string, scope: string) {
    while (id && data.folders[id] && !owners.get(id)?.has(scope)) {
      const folder = data.folders[id]!
      if (folder.projectId && folder.projectId !== scope) break
      if (!owners.has(id)) owners.set(id,new Set())
      owners.get(id)!.add(scope)
      id = folder.parent
    }
  }
  for (const [id,f] of entries) if (f.projectId) include(id,f.projectId)
  if (entries.some(([,f]) => !f.projectId)) {
    for (const c of conversations) {
      const id = data.chats[c.id]?.folder
      if (id) include(id,c.projectId ?? unassigned)
    }
  }
  const result = new Map<string,[string,Folder][]>()
  for (const entry of entries) {
    const [id,f] = entry
    const owner = owners.has(id) ? id : lineage(data,f.parent).reverse().find(key => owners.has(key))
    for (const scope of owners.get(owner ?? '') ?? [active]) {
      if (!result.has(scope)) result.set(scope,[])
      result.get(scope)!.push(entry)
    }
  }
  return result
}

type Controls = Record<string, string | Tuning>
const storage = 'chatvas.controls'
function readControls(): Controls {
  try {
    const saved = JSON.parse(localStorage.getItem(storage) || '{}')
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved
  } catch { /* Leave unreadable preferences alone until the next edit. */ }
  return {}
}

export function useOrganization(workspace: Workspace, path: string[]) {
  const { snapshot, profileId, catalog, catalogs, setIssue } = workspace
  const { organizer:data, organize:save, saving } = workspace
  const [prefs, setPrefs] = useState(readControls)
  // Remember the first selection even when the user never touched the picker.
  // A later reorder or removal must not silently change the destination.
  // Record it before the picker becomes interactive so this write cannot
  // race with an explicit selection made as soon as discovery finishes.
  useLayoutEffect(() => {
    const additions: Controls = {}
    for (const [provider, list] of Object.entries(catalogs)) {
      if (list?.models[0] && !prefs[provider + '/@initial']) additions[provider + '/@initial'] = (workspace.host?.mode==='hub' && workspace.host.defaults?.profileId===provider && workspace.host.defaults.model) || list.models[0]
      if (list?.scope && !prefs[provider + '/@scope']) additions[provider + '/@scope'] = list.scope
    }
    if (!Object.keys(additions).length) return
    const next = { ...prefs, ...additions }
    setPrefs(next)
    try { localStorage.setItem(storage, JSON.stringify(next)) }
    catch { setIssue('storage') }
  }, [catalogs, prefs, setIssue,workspace.host])
  const chat = snapshot?.conversation
  const folders = lineage(data, chat && filing(data, chat).folder)
  const boundary = folders.findLastIndex(id => data.folders[id]!.isolated)
  const shared = folders.slice(Math.max(0, boundary))
  const parents = ['global', ...shared, chat?.id ?? '']
  const scopes = [...parents,...path]
  const modelKey = (scope: string, provider = profileId) => provider + '/' + scope
  function preferred(scope: string, provider = profileId) {
    const value = prefs[modelKey(scope, provider)]
    return typeof value === 'string' && value ? value : undefined
  }
  const legacy = localStorage.getItem('chatvas.model')
  function initial(provider = profileId) {
    const approved=workspace.host?.mode==='hub' && workspace.host.defaults?.profileId===provider && workspace.host.defaults.model
    return (provider === 'ollama' && legacy) || preferred('@initial', provider) || approved || catalogs[provider]?.models[0] || ''
  }
  // Older conversations could rely on the first catalog row without
  // recording a preference. Recover the requested ID, never a display label
  // or an alias reported by the server, and only on the same connection.
  const historical = useMemo(() => {
    // A branch-specific choice must never become another branch's default.
    // Only older routes had no capability snapshot or persisted initial ID.
    const overrides = new Set<string>()
    let last: string | undefined
    for (const m of snapshot?.messages ?? []) {
      if ((m.parentId && overrides.has(m.parentId)) || typeof prefs[profileId + '/' + m.id] === 'string') {
        overrides.add(m.id)
      } else if (m.generation?.profileId === profileId && m.generation.legacyModelId) {
        last = m.generation.legacyModelId
      }
    }
    return last
  }, [snapshot?.messages, profileId, prefs])
  function modelFor(scope: string) {
    const chain = scopes.slice(0, scopes.indexOf(scope) + 1)
    const previous = chat && chain.includes(chat.id) && !(profileId === 'ollama' && legacy) ? historical : undefined
    return chain.map(id => preferred(id)).findLast(Boolean) ?? previous ?? initial()
  }
  const model = modelFor(scopes.at(-1)!)
  // A chat-level change cannot supersede an inherited branch override.
  const pickerScope = path.some(id => preferred(id)) ? path.at(-1)! : chat?.id ?? ''
  // Bind legacy settings to the first credential scope. A replacement key
  // keeps explicit chat selections but cannot inherit manual limits or prompts.
  function key(scope: string, provider: string, name: string) {
    const binding = catalogs[provider]?.scope
    const first = preferred('@scope', provider)
    const owner = binding && first && first !== binding ? provider + '@' + binding : provider
    return modelKey(scope, owner) + '/' + name
  }
  function get(scope: string, provider = profileId, name = model): Tuning {
    const saved = prefs[key(scope, provider, name)]
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  }
  const capabilities = catalog?.capabilities?.[model] ?? {}
  const reasoning = reasoningState(capabilities)
  // An effort can be overridden on a branch independently of its model.
  const settingsScope = path.some(id => get(id).effort !== undefined) ? path.at(-1)! : pickerScope
  function preferencesBefore(until?: string, name = model,provider=profileId,chain=scopes): Tuning {
    let options: Tuning = {}
    for (const scope of chain) {
      if (scope === until) break
      options = { ...options, ...get(scope, provider, name) }
    }
    return options
  }
  function inherited(until?: string, name = model,provider=profileId) {
    return validTuning(catalogs[provider]?.capabilities?.[name] ?? {}, preferencesBefore(until, name,provider))
  }
  const sharedText = shared.flatMap(id => {
    const folder = data.folders[id]!
    return [folder.instructions, folder.notes]
  }).filter(Boolean)
  function modelAt(ids:string[]) {
    return [...parents,...ids].map(id=>preferred(id)).findLast(Boolean) ?? historical ?? initial()
  }
  function tuningFor(provider:string,name:string,ids?:string[]) {
    const tuning=ids ? validTuning(catalogs[provider]?.capabilities?.[name] ?? {},
      preferencesBefore(undefined,name,provider,[...parents,...ids])):inherited(undefined,name,provider)
    if (sharedText.length) tuning.instructions = [...sharedText, tuning.instructions].filter(Boolean).join('\n\n')
    return tuning
  }
  // A floating prompt starts with the connection's generation parameters.
  // Its text inputs are explicit, even when opened inside a shared folder.
  function promptTuning(provider:string,name:string) {
    const {instructions:_inherited,...settings}=tuningFor(provider,name,[])
    return settings
  }
  const tuning=tuningFor(profileId,model)
  const budget = modelBudget(capabilities, isLocal(catalog?.profile), tuning.context, tuning.limit)
  const budgetIssue: Issue | null = !budget.context && tuning.context === undefined ? 'unknownBudget' :
    inputBudget(budget) < minimumInput ? 'tuning' : null

  function update(scope: string, value: Tuning | string | null, provider = profileId, name = model) {
    const next = { ...prefs }
    if (value === null) delete next[modelKey(scope, provider)]
    else if (typeof value === 'string') next[modelKey(scope, provider)] = value
    else next[key(scope, provider, name)] = value
    try {
      localStorage.setItem(storage, JSON.stringify(next))
      setPrefs(next)
      setIssue(null)
    } catch { setIssue('storage') }
  }
  return { data, save, saving, model, modelFor, modelAt, pickerScope, settingsScope, reasoning, tuning, tuningFor, promptTuning, get, update, inherited, initial, preferred, budgetIssue,
    inheritedEffort: (scope: string, name: string,provider=profileId) => preferencesBefore(scope, name,provider).effort,
    ready: Boolean(snapshot && !budgetIssue && catalog?.models.includes(model) && catalog.profile.available && workspace.profile?.available &&
      !workspace.refreshing && (catalog.profile.provider !== 'unsloth' ||
        (!workspace.switching && !catalog.studio?.loading && catalog.studio?.active === model))),
    scopes: ['global', ...shared, chat?.id ?? '', ...path.slice(-1)] }
}
export type Organization = ReturnType<typeof useOrganization>
