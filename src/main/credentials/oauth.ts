import { setTimeout as delay } from 'node:timers/promises'
import { createLocalJWKSet, jwtVerify } from 'jose'
import { check, Fault } from '../../core/errors'
import { API, json, object, request, type Transport } from '../providers/http'
import { authorize, ISSUER, USAGE, type Authorization, type OpenBrowser } from './authorization'

export interface Grant {
  clientId: string
  subject: string
  hostId: string
  nonce: string
  idToken: string
  access: string
  refresh: string | null
  scopes: string[]
  expiresAt: number
  earliestRefresh: number
}

const tokenEndpoint = ISSUER + '/api/accounts/oauth/token'
const unusable = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused'])
const form = { 'Content-Type': 'application/x-www-form-urlencoded' }

function secret(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,65536}$/.test(value)
}

function refreshTime(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000
  if (typeof value === 'string' && /^\d+$/.test(value)) return refreshTime(Number(value))
  if (typeof value === 'string') return Date.parse(value) || 0
  return 0
}

export class OAuth {
  constructor(private readonly open: OpenBrowser, private readonly transport: Transport = fetch) {}

  async usage() {
    try { await this.open(USAGE) }
    catch { throw new Fault('browser') }
  }

  private async verify(idToken: string, clientId: string, nonce: string, returning: boolean, signal: AbortSignal) {
    const response = await request(this.transport, ISSUER + '/.well-known/jwks.json', { signal }, 15_000)
    check(response.ok, 'cloudBusy')
    const keys = await json(response, 'signInInvalid')
    check(Array.isArray(keys.keys), 'signInInvalid')
    try {
      const { payload } = await jwtVerify(idToken, createLocalJWKSet({ keys: keys.keys }), {
        algorithms: ['RS256'], issuer: ISSUER, audience: clientId, requiredClaims: ['sub', 'exp']
      })
      check(typeof payload.sub === 'string' && payload.sub.length > 0, 'signInInvalid')
      if (payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) {
        check(payload.azp === clientId, 'signInInvalid')
      }
      // A fresh authorization must bind the nonce. An ID token issued during
      // refresh may omit it but must never substitute a different nonce.
      if (!returning || payload.nonce !== undefined) check(payload.nonce === nonce, 'signInInvalid')
      return payload.sub
    } catch { throw new Fault('signInInvalid') }
  }

  private async exchange(fields: Record<string, string> & { client_id: string }, nonce: string, hostId: string,
                         signal: AbortSignal, previous?: Grant): Promise<Grant> {
    const clientId = fields.client_id
    const response = await request(this.transport, tokenEndpoint, {
      method: 'POST', headers: form, signal, body: new URLSearchParams({ ...fields, resource: API })
    }, 20_000)
    if (response.status >= 500) throw new Fault('cloudBusy')
    if (response.status === 429) throw new Fault('rate')
    const result = await json(response, 'signInInvalid')
    if (response.status !== 200 || result.error) {
      const code = object(result.error) ? result.error.code : result.error
      if (previous && typeof code === 'string' && unusable.has(code)) throw new Fault('signInExpired')
      if (code === 'invalid_grant') throw new Fault('signInCode')
      if (code === 'invalid_client') throw new Fault('planConfiguration')
      if (code === 'access_denied') throw new Fault('signInDenied')
      throw new Fault('signInInvalid')
    }
    check(typeof result.token_type === 'string' && result.token_type.toLowerCase() === 'bearer' &&
      secret(result.access_token) && Number.isSafeInteger(result.expires_in) && Number(result.expires_in) > 0, 'signInInvalid')
    const expiresAt = Date.now() + Number(result.expires_in) * 1000
    const scopes = result.scope === undefined && previous ? previous.scopes :
      typeof result.scope === 'string' ? result.scope.split(/\s+/).filter(Boolean) : []
    // These are the granted scopes. Neither browser parameters nor requested
    // scopes grant permission to charge a plan.
    const refresh = result.refresh_token
    if (previous || refresh !== undefined) check(secret(refresh), 'signInInvalid')
    const idToken = result.id_token ?? previous?.idToken
    check(secret(idToken), 'signInInvalid')
    const subject = previous && result.id_token === undefined ? previous.subject :
      await this.verify(idToken, clientId, nonce, Boolean(previous), signal)
    check(!previous || previous.subject === subject, 'signInAccount')
    signal.throwIfAborted()
    return { clientId, subject, hostId, nonce, idToken, access: result.access_token,
      refresh: typeof refresh === 'string' ? refresh : null, scopes, expiresAt,
      earliestRefresh: refreshTime(result.earliest_refresh_at) }
  }

  async login(options: Authorization, signal: AbortSignal, retryCode = true): Promise<Grant> {
    const { clientId, code, redirectUri, verifier, nonce } = await authorize(this.open, options, signal)
    try {
      return await this.exchange({ grant_type: 'authorization_code', client_id: clientId,
        code, code_verifier: verifier, redirect_uri: redirectUri }, nonce, options.hostId, signal)
    } catch (error) {
      // An expired first code can already have issued a client. Keep that
      // binding for one fresh authorization, never reuse the code or verifier.
      if (!retryCode || !(error instanceof Fault) || error.issue !== 'signInCode') throw error
      return this.login({ ...options, clientId }, signal, false)
    }
  }

  refresh(grant: Grant, signal: AbortSignal) {
    check(grant.refresh, 'signInExpired')
    return this.exchange({ grant_type: 'refresh_token', client_id: grant.clientId, refresh_token: grant.refresh },
      grant.nonce, grant.hostId, signal, grant)
  }

  async revoke(grant: Grant, signal: AbortSignal) {
    if (!grant.refresh) return true
    // Use discovery for revocation but never forward a token to a new origin
    // or an arbitrary path. Never follow a redirect.
    for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
      try {
        if (attempt) await delay(300 * 2 ** (attempt - 1), undefined, { signal })
        const discovery = await request(this.transport, ISSUER + '/.well-known/openid-configuration', { signal }, 4000)
        if (discovery.status >= 500) continue
        if (discovery.status !== 200) return false
        const config = await json(discovery, 'signInInvalid')
        const endpoint = config.revocation_endpoint
        if (config.issuer !== ISSUER || endpoint !== ISSUER + '/api/accounts/oauth/revoke') return false
        const response = await request(this.transport, endpoint, {
          method: 'POST', headers: form, signal, body: new URLSearchParams({
            client_id: grant.clientId, token_type_hint: 'refresh_token', token: grant.refresh
          })
        }, 4000)
        await response.body?.cancel()
        if (response.status === 200) return true
        if (response.status < 500) return false
      } catch { /* bounded retries only for revocation, never for inference */ }
    }
    return false
  }
}
