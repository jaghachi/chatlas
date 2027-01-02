import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type AttemptRef, type Catalog, type Change, type Conversation, type Issue, type ExecutionHost, type Organizer, type Preview,
  type Profile, type Result, type Snapshot, type TurnRequest, type View, type LocalInput, builtinProfileId, localProviderForId, isLocal, isOpen } from '../../core/contracts'
import { Fault, publicIssue } from '../../core/errors'
import { catalogLifetime, catalogReasoning, excludeModel, rejectReasoning } from '../../core/capabilities'
import { patchPositions,type Graph, type GraphEdit,type PositionPatch } from '../../core/graph'
import { usePreferences } from './preferences'
import { filing } from './organization'
import { modelStatus, needsModelCheck } from './modelConnections'

export type PreparedPreview = { from: 'inline' | 'dialog'; data: Preview }

export function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Fault(result.issue)
  return result.value
}

// Share one editor-scoped read across the picker, preview and meters in all
// nodes. A completed review may have saved new text without changing history.
function useSavedSummaries(messages: Snapshot['messages'] | undefined, revision: number) {
  const token = useMemo(() => Symbol(), [messages, revision])
  const [result, setResult] = useState<{ token: symbol; texts: Map<string, string> | null }>()
  useEffect(() => {
    const chat = messages?.[0]?.conversationId
    if (!chat) return
    let current = true
    window.chatlas.savedSummaries(chat).then(response => {
      if (current) setResult({ token, texts: response.ok ?
        new Map(response.value.map(row => [row.messageId, row.text])) : null })
    }, () => { if (current) setResult({ token, texts: null }) })
    return () => { current = false }
  }, [token, messages])
  return result?.token === token ? result.texts : undefined
}

// Updates are cumulative, so a slow window can skip batches. Only the original
// answer accepts them; neither browsing nor choosing a new model redirects text.
export function applyChange(snapshot: Snapshot, change: Change): Snapshot {
  if (snapshot.sequence >= change.sequence || snapshot.conversation.id !== change.conversationId) return snapshot
  const index = snapshot.messages.findIndex(m => m.id === change.answerId)
  const message = snapshot.messages[index]
  if (!message?.generation || message.generation.attemptId !== change.attemptId) return snapshot
  if (!isOpen(message.status) && !(snapshot.live?.saveFailed && snapshot.live.attemptId === change.attemptId)) return snapshot
  const messages = snapshot.messages.slice()
  messages[index] = {
    ...message, results:change.results, text: change.text, status: change.status, ...(change.restricted && { restricted:true }),
    generation: { ...message.generation, reportedModel: change.reportedModel, failure: change.failure }
  }
  return {
    ...snapshot, messages, sequence: change.sequence,
    live: isOpen(change.status) || change.saveFailed ? change : null
  }
}

export function useWorkspace() {
  const api = window.chatlas
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [allConversations, setConversations] = useState<Conversation[]>([])
  const [organizer, setOrganizer] = useState<Organizer>({ folders:{}, chats:{} })
  const [saving, setSaving] = useState(false)
  // Only the sidebar filter and Trash manager need the complete list.
  const conversations = useMemo(() => allConversations.filter(c => organizer.chats[c.id]?.state !== 'trash'),
    [allConversations, organizer])
  const [host,setHost]=useState<ExecutionHost>()
  const [connected,setConnected]=useState(true)
  const [profiles, setProfiles] = useState<Profile[]>([])
  const { prefs, save } = usePreferences()
  const chatId = snapshot?.conversation.id ?? ''
  const override = prefs.overrides[chatId]
  const approvedDefault=host?.mode==='hub' ? host.defaults?.profileId : undefined
  const profileId = override ?? prefs.provider ?? approvedDefault ?? 'chatgpt'
  const [catalogs, setCatalogs] = useState<Record<string, Catalog | undefined>>({})
  const catalog = catalogs[profileId]
  // Expire cached controls independently from the rest of the listing.
  // Timers only update local state. They never initiate network activity.
  useEffect(() => {
    const timers: number[] = []
    for (const [id, list] of Object.entries(catalogs)) {
      if (!list?.models.length) continue
      let earliest = isLocal(list.profile) ? undefined : list.refreshedAt
      for (const model of list.models) {
        const c = list.capabilities?.[model]
        if (c?.reasoningSource === 'cache' && c.reasoningAt && (!earliest || c.reasoningAt < earliest)) {
          earliest = c.reasoningAt
        }
      }
      if (!earliest) continue
      const remaining = earliest + catalogLifetime - Date.now()
      timers.push(window.setTimeout(() => {
        const now = Date.now()
        const expired = !isLocal(list.profile) && list.refreshedAt &&
          (now < list.refreshedAt || now - list.refreshedAt >= catalogLifetime)
        setCatalogs(previous => previous[id] !== list ? previous : { ...previous,
          [id]: expired ? { ...list, models: [], issue: 'expiredCatalog' } : catalogReasoning(list, now) })
      }, remaining > catalogLifetime ? 0 : Math.max(0, remaining)))
    }
    return () => timers.forEach(timer => window.clearTimeout(timer))
  }, [catalogs])
  const pending = useRef(new Map<string, symbol>())
  const checkedAt = useRef(new Map<string, number>())
  const [retryBefore, setRetryBefore] = useState(0)
  const retryConnections = useCallback(() => setRetryBefore(performance.now()), [])
  const profileLookup = useRef(0)
  const [refreshingIds, setRefreshingIds] = useState(new Set<string>())
  const [switchingId, setSwitchingId] = useState<string>()
  const switching = Boolean(switchingId)
  const [loadProgress, setLoadProgress] = useState<number | null>(null)
  useEffect(() => {
    if (!switchingId) return
    let active = true
    let timer: number
    const sample = async () => {
      const result = await api.studioProgress(switchingId).catch(() => null)
      if (!active) return
      setLoadProgress(result?.ok ? result.value : null)
      timer = window.setTimeout(sample, 1000)
    }
    timer = window.setTimeout(sample, 500)
    return () => { active = false; clearTimeout(timer) }
  }, [switchingId])
  const [issue, setIssue] = useState<Issue | null>(null)
  const [working, setWorking] = useState(false)
  const [preview, setPreview] = useState<{ request: TurnRequest; data: Preview } | null>(null)
  const [summaryRevision, setSummaryRevision] = useState(0)
  const savedSummaries = useSavedSummaries(connected && snapshot?.view.summaryMode === 'model' && !snapshot.live ?
    snapshot.messages : undefined, summaryRevision)
  const [memoryFailure, setMemoryFailure] = useState<{request:TurnRequest;issue:Issue}>()
  const lock = useRef(false)
  const current = useRef<{ id: string; projectId?: string; navigation: number } | null>(null)
  const nav = useRef(0)
  const selectionRevision = useRef(0)
  const latest = useRef(new Map<string, Change>())
  const report = useCallback((error: unknown) => setIssue(publicIssue(error)), [])

  const acceptCatalog = useCallback((id: string, result?: Catalog) => {
    pending.current.delete(id)
    if (result) checkedAt.current.set(id, performance.now())
    else checkedAt.current.delete(id)
    setRefreshingIds(new Set(pending.current.keys()))
    setCatalogs(previous => ({ ...previous, [id]: result }))
    // Studio's profile describes its saved credential. An offline cache
    // disables inference without hiding the credential management controls.
    if (result && !(result.cached && result.profile.provider === 'unsloth')) {
      setProfiles(previous => previous.map(p => p.id === id ? result.profile : p))
    }
  }, [])

  const loadProfiles = useCallback(async (changedId?: string) => {
    const revision = ++profileLookup.current
    if (changedId) {
      // A sign-out or key replacement can race discovery. Retire the old
      // profile and its request together before reading the new credentials.
      setProfiles(previous => previous.filter(p => p.id !== changedId))
      acceptCatalog(changedId)
    }
    const list = unwrap(await api.profiles(undefined))
    if (revision === profileLookup.current) setProfiles(list)
    return list
  }, [acceptCatalog])

  const fetchModels = useCallback(async (id: string, profile?: Profile) => {
    if (!connected || id === 'chatgpt' || pending.current.has(id)) return
    const token = Symbol()
    pending.current.set(id, token)
    setRefreshingIds(new Set(pending.current.keys()))
    try {
      // The automatic pass already has the owner's full profile list.
      profile ??= (await loadProfiles()).find(p => p.id === id)
      if (pending.current.get(id) !== token) return
      if (!profile) { acceptCatalog(id); return }
      const result = unwrap(await api.models(id))
      if (pending.current.get(id) === token) acceptCatalog(id, result)
    } catch (error) {
      if (pending.current.get(id) !== token) return
      // A failed background check belongs to that connection alone.
      if (profile) {
        acceptCatalog(id, { profile, models: [], issue: publicIssue(error) })
        return
      }
      acceptCatalog(id)
      report(error)
    }
  }, [connected, loadProfiles, acceptCatalog, report])

  // Discover every saved model connection once per host session. Give the
  // current draft the first slot, and let each completion free the next one.
  // A refresh can invalidate a preview or queued request on a cached catalog.
  const canRetry = !working && !snapshot?.live && !preview && !switching
  useEffect(() => {
    if (!host || !connected || !chatId) return
    const active = profiles.find(p => p.id === profileId)
    const ordered = active ? [active, ...profiles.filter(p => p !== active)] : profiles
    for (const profile of ordered) {
      if (pending.current.size >= 4) break
      const { id } = profile
      if (pending.current.has(id) || switchingId === id) continue
      const retry = canRetry && (checkedAt.current.get(id) ?? 0) < retryBefore
      if (needsModelCheck(profile, catalogs[id], host.mode === 'hub', retry)) void fetchModels(id, profile)
    }
    // A completed pass must not authorize a later timer-driven refresh.
    if (canRetry && retryBefore && !pending.current.size) setRetryBefore(0)
  }, [profiles, catalogs, host, connected, chatId, profileId, switchingId, canRetry, retryBefore, fetchModels])

  useEffect(() => {
    window.addEventListener('online', retryConnections)
    window.addEventListener('focus', retryConnections)
    return () => {
      window.removeEventListener('online', retryConnections)
      window.removeEventListener('focus', retryConnections)
    }
  }, [retryConnections])

  // Studio's active model is shared with other apps and may have changed.
  useEffect(() => {
    if (chatId && catalog?.studio && !switching) void fetchModels(profileId)
  }, [chatId, profileId, fetchModels])

  function changeProvider(id: string, global = false) {
    const overrides = { ...prefs.overrides }
    if (id === 'inherit') delete overrides[chatId]
    else overrides[chatId] = id
    if (!save(global ? { provider: id } : { overrides })) { setIssue('storage'); return }
    selectionRevision.current++
    setPreview(null)
    setIssue(null)
    const next = id === 'inherit' ? prefs.provider ?? approvedDefault : id
    if (next && catalogs[next]?.issue) void fetchModels(next)
  }

  async function saveLocal(input: LocalInput) {
    const result = unwrap(await api.saveLocal(input))
    if (input.id) {
      selectionRevision.current++
      closePreview()
    }
    acceptCatalog(result.profile.id, result)
    await loadProfiles()
    setIssue(null)
    return result
  }

  async function removeLocal(id: string) {
    unwrap(await api.removeLocal(id))
    selectionRevision.current++
    closePreview()
    // Keep existing chat bindings unavailable until the user chooses another
    // connection. Silently inheriting a cloud default could send a local chat.
    await loadProfiles(id)
    setIssue(null)
  }

  async function switchStudio(id: string, model: string, active: string | null) {
    setSwitchingId(id)
    setLoadProgress(null)
    setIssue(null)
    setPreview(null)
    try {
      acceptCatalog(id, unwrap(await api.switchStudio({ id, model, active })))
    } catch (error) {
      await fetchModels(id)
      report(error)
    } finally { setSwitchingId(undefined) }
  }

  const show = useCallback((result: Snapshot) => {
    const change = latest.current.get(result.conversation.id)
    const currentBatch = result.live ? applyChange({ ...result, sequence: result.live.sequence - 1 }, result.live) : result
    const snapshot = change ? applyChange(currentBatch, change) : currentBatch
    latest.current.delete(result.conversation.id)
    current.current = { id: snapshot.conversation.id, projectId: snapshot.conversation.projectId, navigation: nav.current }
    setSnapshot(snapshot)
    setConversations(previous => [snapshot.conversation, ...previous.filter(c => c.id !== snapshot.conversation.id)])
  }, [])

  const open = useCallback(async (id?: string, newInProject?: string) => {
    const token = ++nav.current
    setPreview(null)
    setIssue(null)
    try {
      if (!id && newInProject) {
        id = unwrap(await api.projectChat(newInProject))
        if (nav.current !== token) return
      }
      const result = unwrap(await (id ? api.open(id) : api.create(undefined)))
      if (nav.current === token) show(result)
    } catch (error) {
      if (nav.current !== token) return
      if (current.current) current.current = { ...current.current, navigation: token }
      else setSnapshot(null)
      report(error)
    }
  }, [report, show])

  // A removed chat has no successor. Keep the project, never open an unrelated
  // transcript, and invalidate any request still resolving for the old canvas.
  const startBlank = useCallback((projectId?:string) => {
    current.current = null
    return open(undefined, projectId)
  }, [open])

  async function organize(next:Organizer) {
    if (saving) return false
    setSaving(true)
    try {
      unwrap(await api.organize(next))
      const active = current.current
      if (active && next.chats[active.id]?.state === 'trash') await startBlank(active.projectId)
      setOrganizer(next)
      return true
    } catch (error) { report(error); return false }
    finally { setSaving(false) }
  }

  async function removed(ids:string[], dependent:number) {
    const deleted = new Set(ids)
    for (const id of ids) latest.current.delete(id)
    setConversations(rows => rows.filter(c => !deleted.has(c.id)))
    setOrganizer(previous => {
      const chats = { ...previous.chats }
      for (const id of ids) delete chats[id]
      return { ...previous, chats }
    })
    const active = current.current
    if (!active) return
    if (deleted.has(active.id)) await startBlank(active.projectId)
    // Refresh any redacted excerpts in place without switching chats.
    else if (dependent && active.navigation === nav.current) await open(active.id)
  }

  const [libraryRevision,updateLibrary]=useState(0)
  const [captureRevision,updateCapture]=useState(0)
  const reload = useCallback(async (hub = false) => {
    const token = nav.current
    // Resolve filing before the first open, including profiles whose saved
    // currentId still points into Trash from an earlier version.
    const [list, data] = await Promise.all([api.list(undefined).then(unwrap), api.organizer(undefined).then(unwrap)])
    if (token !== nav.current) return
    setConversations(list.conversations)
    updateLibrary(n=>n+1)
    setOrganizer(data)
    const id = current.current?.id ?? list.currentId
    // A newly attached hub editor starts without a personal selection. On a
    // standalone desktop a null selection can mean deletion interrupted by exit.
    const selected = id ? list.conversations.find(c => c.id === id)
      : hub ? list.conversations.find(c => !filing(data, c).state) : undefined
    if (selected && data.chats[selected.id]?.state !== 'trash') await open(selected.id)
    else await startBlank(selected?.projectId ?? current.current?.projectId)
  }, [open, startBlank])

  useEffect(() => {
    const connection=api.subscribeHost(available=>{
      setConnected(available)
      latest.current.clear()
      profileLookup.current++
      setProfiles([])
      pending.current.clear()
      checkedAt.current.clear()
      setRefreshingIds(new Set())
      setCatalogs({})
      setPreview(null)
      nav.current++
      selectionRevision.current++
      if (!available) { setIssue('hubUnavailable'); return }
      void loadProfiles().catch(report)
      void reload(true).catch(report)
    })
    const cleanup = api.subscribe(change => {
      latest.current.set(change.conversationId, change)
      setSnapshot(previous => previous ? applyChange(previous, change) : null)
      // Capture is queued in the final save transaction, even if the user
      // switched conversations before the reply finished.
      if (change.status === 'completed' && !change.saveFailed) updateCapture(n => n + 1)
      if (change.invalidated && change.failure) {
        const id = change.invalidated
        const issue = change.failure
        setCatalogs(previous => {
          const last = previous[id]
          if (!last || (change.catalogAt && change.catalogAt !== last.refreshedAt)) return previous
          return { ...previous, [id]: { profile: { ...last.profile, available: false }, models: [], issue,
            refreshedAt: last.refreshedAt } }
        })
      } else if (change.reasoningRejected) {
        const { profileId, model } = change.reasoningRejected
        setCatalogs(previous => {
          const current = previous[profileId]
          return current ? { ...previous, [profileId]: rejectReasoning(current, model, change.catalogAt) } : previous
        })
      } else if (change.unavailable) {
        const { profileId, model } = change.unavailable
        setCatalogs(previous => {
          const current = previous[profileId]
          return current && current.refreshedAt === change.catalogAt
            ? { ...previous, [profileId]: excludeModel(current, model) } : previous
        })
      }
      // A provider failure can pause a plan or expire its grant. Re-read
      // only local profile metadata, never refetch or switch the catalog.
      if (change.failure && !isOpen(change.status)) void loadProfiles().catch(report)
    })
    void api.execution(undefined).then(unwrap).then(host => {
      setHost(host)
      return host.mode === 'hub'
    }).catch(error => { report(error); return false }).then(reload).catch(report)
    void loadProfiles().catch(report)
    return ()=>{connection();cleanup()}
  }, [reload, loadProfiles, report])

  const select = useCallback((messageId: string | null) => {
    const conversationId = current.current?.id
    if (!conversationId) return
    selectionRevision.current++
    setIssue(null)
    setPreview(null)
    setSnapshot(previous => previous && {
      ...previous, conversation: { ...previous.conversation, selectedId: messageId }
    })
    api.select({ conversationId, messageId }).then(unwrap).catch(error => {
      if (current.current?.id === conversationId) void open(conversationId)
      report(error)
    })
  }, [open, report])

  const saveView = useCallback((conversationId: string, view: View) => {
    setSnapshot(previous => previous?.conversation.id === conversationId ? { ...previous, view } : previous)
    api.saveView({ conversationId, view }).then(unwrap).catch(error => {
      // Pins affect outbound context. Reconcile a failed optimistic change
      // with the saved settings rather than showing a stale selection.
      if (current.current?.id === conversationId) void open(conversationId)
      report(error)
    })
  }, [open, report])

  const submit = useCallback(async (request: TurnRequest, mode: 'preview' | 'send', prepared?: PreparedPreview) => {
    if (lock.current || !connected) return false
    const token = nav.current
    const revision = selectionRevision.current
    lock.current = true
    setWorking(true)
    setMemoryFailure(undefined)
    setIssue(null)
    setPreview(null)
    try {
      // Reading an inline preview freezes the selected inputs. Only a Send
      // from the full review grants any separate confirmation it requires.
      const reviewed = prepared?.from === 'dialog'
      const data = prepared?.data ?? unwrap(await api.preview(request))
      // Browsing during a slow metadata lookup invalidates the pending preview.
      // Once start has been requested the coordinator owns the exact target.
      const remote = !isLocal(data.route.profile)
      const hasSummary = data.messages.some(m => m.modelSummary)
      if (token !== nav.current || revision !== selectionRevision.current) {
        void api.decline(data.stamp)
        return false
      }
      const pins = new Set(snapshot?.view.pinned)
      const included = data.messages.filter(m => m.pinned)
      if (pins.size !== included.length || included.some(m => !m.id || !pins.has(m.id))) {
        void api.decline(data.stamp)
        throw new Fault('changed')
      }
      // Chat and Codex use the same review rules for every send shortcut.
      // Both still bind the request to the owner's single-use preview.
      if (mode === 'preview' || (!reviewed && (hasSummary || data.recall?.review || (remote && data.agent) ||
        data.route.routing?.choices.some(s=>s.state==='service'||(s.source!=='native' && s.state==='unavailable'))))) {
        setPreview({ request, data })
        return false
      }
      const attempt=await api.start({ ...request, operationId: crypto.randomUUID(), stamp: data.stamp,
        ...(data.recall?.review && reviewed && { shared:true as const }), ...(!builtinProfileId(request.profileId) ? { confirmed: true } : {}) }).then(unwrap)
      // A user can leave and reopen this conversation during start's second
      // model check, before the new message exists. Refresh the displayed
      // conversation in that case, but never undo a pending navigation.
      const displayed = current.current
      if (displayed?.id === request.conversationId && displayed.navigation === nav.current) {
        const result = unwrap(await api.open(request.conversationId))
        if (displayed.navigation === nav.current) show(result)
      } else {
        const { conversations } = unwrap(await api.list(undefined))
        setConversations(conversations)
      }
      return attempt
    } catch (error) {
      if (current.current?.id === request.conversationId && current.current.navigation === nav.current && token===nav.current && revision===selectionRevision.current) {
        const issue=publicIssue(error)
        if(issue.startsWith('memory'))setMemoryFailure({request,issue})
        report(error)
        if (localProviderForId(request.profileId) === 'unsloth') void fetchModels(request.profileId)
      }
      return false
    } finally {
      setWorking(false)
      lock.current = false
    }
  }, [connected,report, show, snapshot?.view.pinned, fetchModels])

  const applyGraph = useCallback((id: string, graph: Graph,positions?:PositionPatch) => {
    setSnapshot(previous => previous?.conversation.id === id && (previous.graph?.revision ?? -1) <= graph.revision
      ? { ...previous, graph,...(positions && {view:patchPositions(previous.view,positions)}) } : previous)
  }, [])
  const moveMessages=useCallback(async(positions:PositionPatch)=>{
    if(!snapshot) throw new Fault('changed')
    const view=patchPositions(snapshot.view,positions)
    unwrap(await api.saveView({conversationId:chatId,view}))
    setSnapshot(previous=>previous?.conversation.id===chatId?{...previous,view:patchPositions(previous.view,positions)}:previous)
  },[api,chatId,snapshot?.view])
  const editGraph = useCallback(async (edit: GraphEdit,positions?:PositionPatch) => {
    const graph = unwrap(await api.graph({ conversationId: chatId, expected: snapshot?.graph?.revision ?? 0, edit,...(positions && {positions}) }))
    applyGraph(chatId,graph,positions)
    return graph
  }, [api, chatId, snapshot?.graph?.revision, applyGraph])

  function control(change: Change) {
    const { conversationId, attemptId, answerId } = change
    const ref: AttemptRef = { conversationId, attemptId, answerId }
    setIssue(null)
    const call = change.saveFailed ? api.recover : api.cancel
    call(ref).then(unwrap).catch(report)
  }
  function closePreview() {
    if (preview) void api.decline(preview.data.stamp)
    setPreview(null)
  }
  function updatePreview(data: Preview) {
    setPreview(current => current && current === preview ? { ...current, data } : current)
    setSummaryRevision(previous => previous + 1)
  }
  const profile = profiles.find(p => p.id === profileId)
  function manageUsage() {
    api.manageUsage(undefined).then(unwrap).catch(report)
  }
  return { host,setHost,connected,libraryRevision,captureRevision,reload, editGraph, moveMessages, applyGraph, report, snapshot, conversations, catalog, issue, setIssue, manageUsage, prefs, override,
    organizer, organize, saving, allConversations, removed,
    saveCanvas: (canvas: typeof prefs.canvas) => { if (!save({ canvas })) setIssue('storage') },
    profiles, profile, profileId, chooseConnection: changeProvider, loadProfiles, catalogs, retryConnections,
    fetchModels, refreshingIds, refreshing: refreshingIds.has(profileId), saveLocal, removeLocal, switching, switchingId, switchStudio, loadProgress,
    connectionStatus: (p: Profile) => modelStatus(p, catalogs[p.id], refreshingIds.has(p.id), host?.mode === 'hub'),
    open, select, saveView, preview, closePreview, updatePreview, savedSummaries, working, submit, control,memoryFailure,setMemoryFailure }
}

export type Workspace = ReturnType<typeof useWorkspace>
