import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { issues, previewLifetimeMs, type Preview, type TurnRequest } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { unwrap, type PreparedPreview, type Workspace } from '../workspace'

type Lookup = { token: symbol; data?: Preview; timer?: ReturnType<typeof setTimeout> }

// Only an explicit preview gesture sends the prompt to GBrain. An identical
// draft can hand its single-use receipt to Send or to the full review dialog.
export function useInlinePreview(workspace: Workspace, request?: TurnRequest, version?: string) {
  const { snapshot, savedSummaries } = workspace
  const view = snapshot?.view
  const key = request && JSON.stringify([request, version, view?.pinned, view?.autoSummary, view?.summaryMode,
    snapshot?.graph?.revision, snapshot?.conversation.projectId])
  const catalog = request && workspace.catalogs[request.profileId]
  const token = useMemo(() => Symbol(), [key, snapshot?.messages, savedSummaries, catalog])
  const lookup = useRef<Lookup>(undefined)
  const [result, setResult] = useState<{ token: symbol; data?: Preview; error?: string }>()
  const current = result?.token === token ? result : undefined

  function clear(consume = false) {
    const pending = lookup.current
    if (!pending || pending.token !== token) return
    lookup.current = undefined
    clearTimeout(pending.timer)
    if (!consume && pending.data) void window.chatlas.decline(pending.data.stamp)
  }
  useLayoutEffect(() => {
    if (result) setResult(undefined)
    return () => clear()
  }, [token])

  function cancelLoading() {
    if (!current || current.data || current.error) return
    clear()
    setResult(undefined)
  }

  async function load() {
    if (!request || lookup.current) return
    const pending: Lookup = { token }
    lookup.current = pending
    setResult({ token })
    try {
      const data = unwrap(await window.chatlas.preview(request))
      if (lookup.current !== pending) {
        void window.chatlas.decline(data.stamp)
        return
      }
      pending.data = data
      // Release the frozen evidence just before the owner's ten-minute expiry.
      pending.timer = setTimeout(() => {
        clear()
        setResult({ token, error: 'Preview expired. Load memory again to check this draft.' })
      }, previewLifetimeMs - 10_000)
      setResult({ token, data })
    } catch (error) {
      if (lookup.current !== pending) return
      clear()
      setResult({ token, error: issues[publicIssue(error)] })
    }
  }
  function take(): PreparedPreview | undefined {
    if (!current?.data || lookup.current?.data !== current.data) return
    clear(true)
    setResult(undefined)
    return { from: 'inline', data: current.data }
  }
  return { data: current?.data, error: current?.error, loading: !!current && !current.data && !current.error,
    available: !!request, load, cancelLoading, take }
}
