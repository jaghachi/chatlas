import { check, Fault } from '../../core/errors'
import type { Issue } from '../../core/contracts'
import { object } from '../guards'

// Production uses the Node fetch implementation. Tests inject a transport here,
// never via an environment variable, renderer request or a configurable origin.
export type Transport = (url: string, init: RequestInit) => Promise<Response>
export const API = 'https://api.openai.com/v1'

// Unread responses still own a stream. A closed connection during cleanup
// must not override the provider's status.
export async function discardBody(response: Response) {
  await response.body?.cancel().catch(() => {})
}

export async function json(response: Response, failure: Issue) {
  try {
    const result: unknown = await response.json()
    check(object(result), failure)
    return result
  } catch { throw new Fault(failure) }
}

export async function request(transport: Transport, url: string, options: RequestInit, timeout: number) {
  const limit = AbortSignal.timeout(timeout)
  const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit
  signal.throwIfAborted()
  try {
    return await transport(url, { ...options, signal, redirect: 'error', credentials: 'omit', cache: 'no-store' })
  } catch { throw new Fault('cloudOffline') }
}
