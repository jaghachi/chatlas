import { useCallback, useEffect, useRef, useState } from 'react'
import { type AttemptRef, type Catalog, type Change, type Conversation, type Issue, type Preview,
  type Result, type Snapshot, type TurnRequest, type View, isOpen } from '../../core/contracts'
import { Fault, publicIssue } from '../../core/errors'

export function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Fault(result.issue)
  return result.value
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
    ...message, text: change.text, status: change.status,
    generation: { ...message.generation, reportedModel: change.reportedModel, failure: change.failure }
  }
  return {
    ...snapshot, messages, sequence: change.sequence,
    live: isOpen(change.status) || change.saveFailed ? change : null
  }
}

export function useWorkspace() {
  const api = window.chatvas
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [catalog, setCatalog] = useState<Catalog>()
  const [model, setModel] = useState(localStorage.getItem('chatvas.model') ?? '')
  const [refreshing, setRefreshing] = useState(false)
  const [issue, setIssue] = useState<Issue | null>(null)
  const [working, setWorking] = useState(false)
  const [preview, setPreview] = useState<{ request: TurnRequest; data: Preview } | null>(null)
  const lock = useRef(false)
  const current = useRef<{ id: string; navigation: number } | null>(null)
  const nav = useRef(0)
  const selectionRevision = useRef(0)
  const latest = useRef(new Map<string, Change>())
  const report = useCallback((error: unknown) => setIssue(publicIssue(error)), [])

  const refresh = useCallback(async () => {
    setRefreshing(true)
    setIssue(null)
    try {
      const profile = unwrap(await api.profiles(undefined))[0]
      if (!profile) throw new Fault('profile')
      const catalog = unwrap(await api.models(profile.id))
      setCatalog(catalog)
      setModel(previous => previous || catalog.models[0] || '')
    } catch (error) { report(error) }
    finally { setRefreshing(false) }
  }, [report])

  const show = useCallback((result: Snapshot) => {
    const change = latest.current.get(result.conversation.id)
    const currentBatch = result.live ? applyChange({ ...result, sequence: result.live.sequence - 1 }, result.live) : result
    const snapshot = change ? applyChange(currentBatch, change) : currentBatch
    latest.current.delete(result.conversation.id)
    current.current = { id: snapshot.conversation.id, navigation: nav.current }
    setSnapshot(snapshot)
    setConversations(previous => [snapshot.conversation, ...previous.filter(c => c.id !== snapshot.conversation.id)])
  }, [])

  const open = useCallback(async (id?: string) => {
    const token = ++nav.current
    setPreview(null)
    setIssue(null)
    try {
      const result = unwrap(await (id ? api.open(id) : api.create(undefined)))
      if (nav.current === token) show(result)
    } catch (error) {
      if (nav.current !== token) return
      if (current.current) current.current = { ...current.current, navigation: token }
      report(error)
    }
  }, [report, show])

  useEffect(() => {
    const cleanup = api.subscribe(change => {
      latest.current.set(change.conversationId, change)
      setSnapshot(previous => previous ? applyChange(previous, change) : null)
    })
    api.list(undefined).then(unwrap).then(({ conversations, currentId }) => {
      setConversations(conversations)
      if (!nav.current) void open(currentId ?? conversations[0]?.id)
    }).catch(report)
    void refresh()
    return cleanup
  }, [open, refresh, report])

  const select = useCallback((messageId: string) => {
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
    api.saveView({ conversationId, view }).then(unwrap).catch(report)
  }, [report])

  const submit = useCallback(async (request: TurnRequest, mode: 'preview' | 'send', reviewed?: Preview) => {
    if (lock.current) return false
    const token = nav.current
    const revision = selectionRevision.current
    lock.current = true
    setWorking(true)
    setIssue(null)
    setPreview(null)
    try {
      const data = reviewed ?? unwrap(await api.preview(request))
      // Browsing during a slow metadata lookup invalidates the pending preview.
      // Once start has been requested the coordinator owns the exact target.
      if (token !== nav.current || revision !== selectionRevision.current) return false
      if (mode === 'preview') {
        setPreview({ request, data })
        return false
      }
      await api.start({ ...request, operationId: crypto.randomUUID(), stamp: data.stamp }).then(unwrap)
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
      return true
    } catch (error) {
      if (current.current?.id === request.conversationId && current.current.navigation === nav.current) report(error)
      return false
    } finally {
      setWorking(false)
      lock.current = false
    }
  }, [report, show])

  function control(change: Change) {
    const { conversationId, attemptId, answerId } = change
    const ref: AttemptRef = { conversationId, attemptId, answerId }
    setIssue(null)
    const call = change.saveFailed ? api.recover : api.cancel
    call(ref).then(unwrap).catch(report)
  }
  function chooseModel(value: string) {
    localStorage.setItem('chatvas.model', value)
    setModel(value)
    setPreview(null)
    setIssue(null)
  }
  return { snapshot, conversations, catalog, model, chooseModel, issue, setIssue, refresh, refreshing,
    open, select, saveView, preview, setPreview, working, submit, control }
}

export type Workspace = ReturnType<typeof useWorkspace>
