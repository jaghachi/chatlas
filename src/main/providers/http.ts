import { check, Fault } from '../../core/errors'
import type { Issue } from '../../core/contracts'

// Production uses the Node fetch implementation. Tests inject a transport here,
// never via an environment variable, renderer request or a configurable origin.
export type Transport = (url: string, init: RequestInit) => Promise<Response>
export const API = 'https://api.openai.com/v1'

export function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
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
