import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { check, Fault } from '../../core/errors'
import { API } from '../providers/http'

export const ISSUER = 'https://auth.openai.com'
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
export const USAGE = 'https://chatgpt.com/settings/usage'
const dynamicClient = 'dynamic_agent_client'
const path = '/auth/callback'
const fresh = () => randomBytes(32).toString('base64url')

export type OpenBrowser = (url: string) => Promise<void>
export interface Authorization {
  hostId: string
  clientId?: string
  idToken?: string
  enablePlan: boolean
}

function callback(query: URLSearchParams, state: string, registration?: string) {
  for (const param of ['code', 'error', 'state', 'iss', 'client_id']) {
    check(query.getAll(param).length <= 1, 'signInInvalid')
  }
  check(query.get('state') === state && (!query.has('iss') || query.get('iss') === ISSUER), 'signInInvalid')
  if (query.has('error')) {
    switch (query.get('error')) {
      case 'access_denied': throw new Fault('signInDenied')
      case 'unauthorized_client':
      case 'invalid_client':
      case 'invalid_scope': throw new Fault('planConfiguration')
      default: throw new Fault('signInInvalid')
    }
  }
  const clientId = query.get('client_id') ?? registration
  check(clientId && clientId !== dynamicClient && /^[a-zA-Z0-9_.-]{1,256}$/.test(clientId), 'signInInvalid')
  check(!registration || clientId === registration, 'signInAccount')
  const code = query.get('code')
  check(code && /^[\x21-\x7e]{1,4096}$/.test(code), 'signInInvalid')
  return { clientId, code }
}

// The callback is consumed exactly once. Nothing from the browser request is
// reflected, logged or sent to the renderer, even on verification failure.
export async function authorize(open: OpenBrowser, options: Authorization, signal: AbortSignal) {
  signal.throwIfAborted()
  const state = fresh()
  const nonce = fresh()
  const verifier = fresh()
  const result = Promise.withResolvers<ReturnType<typeof callback>>()
  let consumed = false
  let host = ''
  let redirectUri = ''
  const server = createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Connection', 'close')
    const target = req.url ?? ''
    if (consumed || req.method !== 'GET' || req.headers.host !== host ||
        !target.startsWith(path + '?') || target.includes('#')) {
      res.writeHead(404).end()
      return
    }
    consumed = true
    try {
      const value = callback(new URLSearchParams(target.slice(path.length + 1)), state, options.clientId)
      res.writeHead(200).end('Return to Chatlas to finish signing in. You can close this tab.')
      result.resolve(value)
    } catch (error) {
      res.writeHead(400).end('Sign-in was not completed. Return to Chatlas.')
      result.reject(error)
    }
  })
  server.on('error', () => result.reject(new Fault('signInInvalid')))
  const abort = () => result.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    server.listen({ port: 0, host: '127.0.0.1', signal }, () => {
      const address = server.address()
      if (signal.aborted || !address || typeof address === 'string') {
        result.reject(new Fault('signInInvalid'))
        return
      }
      host = '127.0.0.1:' + address.port
      redirectUri = 'http://' + host + path
      const url = new URL('/api/accounts/authorize', ISSUER)
      url.search = new URLSearchParams({
        client_id: options.clientId ?? dynamicClient,
        ext_agent_host_id: options.hostId,
        response_type: 'code',
        redirect_uri: redirectUri,
        resource: API,
        scope: 'openid profile email offline_access resource.invoke ' + PLAN_SCOPE,
        state, nonce,
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url')
      }).toString()
      if (!options.clientId) url.searchParams.set('agent_name_hint', 'Chatlas')
      else if (options.idToken) url.searchParams.set('id_token_hint', options.idToken)
      if (options.enablePlan) url.searchParams.set('prompt', 'consent')
      void Promise.resolve().then(() => {
        if (!signal.aborted) return open(url.href)
      }).catch(() => result.reject(new Fault('browser')))
    })
    return { ...await result.promise, redirectUri, verifier, nonce }
  } finally {
    consumed = true
    signal.removeEventListener('abort', abort)
    server.close()
    server.closeAllConnections()
  }
}
