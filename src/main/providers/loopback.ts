import { request } from 'node:http'
import { LOCAL } from '../../core/connections'
import { Fault, check } from '../../core/errors'

type Endpoint = '/api/tags' | '/api/show' | '/api/chat'
export type Transport = (path: Endpoint, body: object | null, signal: AbortSignal) => Promise<AsyncIterable<Uint8Array>>

// A fresh, direct socket to a numeric loopback address. No proxy, redirects,
// authorization headers, cookies, Electron session or automatic retry.
export const loopback: Transport = (path, body, signal) => new Promise((resolve, reject) => {
  const payload = body ? JSON.stringify(body) : null
  const call = request(LOCAL.destination + path, {
    method: payload ? 'POST' : 'GET',
    agent: false,
    signal,
    headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}
  }, response => {
    const status = response.statusCode
    if (status !== 200) {
      response.destroy()
      reject(new Fault(status === 404 ? 'missing' : 'provider'))
      return
    }
    resolve(response)
  })
  call.setTimeout(path === '/api/chat' ? 300000 : 10000, () => call.destroy(new Fault('disconnected')))
  call.on('error', () => reject(new Fault('offline')))
  call.end(payload ?? undefined)
})

export function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function parseObject(line: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(line)
    check(object(parsed), 'stream')
    return parsed
  } catch {
    throw new Fault('stream')
  }
}

export async function metadata(transport: Transport, endpoint: '/api/tags' | '/api/show', body: object | null) {
  const response = await transport(endpoint, body, AbortSignal.timeout(12000))
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for await (const chunk of response) {
      length += chunk.length
      check(length <= 16 * 1024 * 1024, 'provider')
      chunks.push(chunk)
    }
  } catch (error) {
    throw error instanceof Fault ? error : new Fault('offline')
  }
  const result = parseObject(Buffer.concat(chunks).toString('utf8'))
  check(!('error' in result), 'provider')
  return result
}
