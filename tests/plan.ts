import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { ISSUER, PLAN_SCOPE, USAGE } from '../src/main/credentials/authorization'
import { OAuth } from '../src/main/credentials/oauth'
import { API, type Transport } from '../src/main/providers/http'

// Ephemeral signing material and a real loopback callback, no browser or
// external network. Never route a fixture request through production fetch.
export async function planFixture() {
  const keys = await generateKeyPair('RS256')
  const jwk = await exportJWK(keys.publicKey)
  const state = {
    client: 'oaiapp_fixture1', subject: randomUUID() as string, bad: '', enabled: true,
    current: new URLSearchParams(), callbackText: undefined as Promise<string> | undefined,
    registrations: 0, exchanges: 0, rotations: 0, revocations: 0,
    usage: 0, refresh: '', access: '', lifetime: 3600, callback: '', refreshIdentity: false, clockOffset: 0
  }
  const open = async (target: string) => {
    if (target === USAGE) { state.usage++; return }
    const url = new URL(target)
    assert.ok(url.origin + url.pathname === ISSUER + '/api/accounts/authorize')
    const params = url.searchParams
    state.current = params
    assert.equal(params.get('code_challenge_method'), 'S256')
    assert.ok(params.get('scope')?.split(' ').includes(PLAN_SCOPE))
    assert.equal(params.get('resource'), API)
    const redirect = new URL(params.get('redirect_uri')!)
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(redirect.href))
    const first = params.get('client_id') === 'dynamic_agent_client'
    if (first) state.registrations++
    assert.equal(params.get('agent_name_hint'), first ? 'Chatlas' : null)
    const query = redirect.searchParams
    query.set('state', state.bad === 'state' ? 'wrong' : params.get('state')!)
    if (state.bad === 'denied') query.set('error', 'access_denied')
    else query.set('code', 'fixture-code')
    if (first || state.bad === 'client') query.set('client_id', state.bad === 'client' ? 'other' : state.client)
    if (state.bad === 'duplicate') query.append('state', params.get('state')!)
    if (state.bad === 'sentinel') query.set('client_id', 'dynamic_agent_client')
    query.set('scope', PLAN_SCOPE)
    state.callback = redirect.href
    if (state.bad === 'pause') return
    if (state.bad === 'path') {
      const bad = new URL(redirect)
      bad.pathname = '/callback'
      const refused = await fetch(bad)
      assert.equal(refused.status, 404)
    }
    state.callbackText = fetch(redirect).then(response => response.text())
    await state.callbackText
  }

  const transport: Transport = async (url, init) => {
    assert.equal(init.redirect, 'error')
    if (url === ISSUER + '/.well-known/jwks.json') {
      if (state.bad === 'keys') return Response.json({ keys: [] })
      return Response.json({ keys: [{ ...jwk, kid: 'fixture' }] },
        { headers: { date: new Date(Date.now() + state.clockOffset).toUTCString() } })
    }
    if (url === ISSUER + '/.well-known/openid-configuration') {
      return Response.json({ issuer: ISSUER, revocation_endpoint: ISSUER + '/api/accounts/oauth/revoke' })
    }
    assert.equal(init.method, 'POST')
    assert.ok(init.body instanceof URLSearchParams)
    const body = init.body
    assert.equal(body.has('client_secret'), false)
    assert.ok(body.get('client_id') === state.client)
    if (url === ISSUER + '/api/accounts/oauth/revoke') {
      assert.equal(body.get('token_type_hint'), 'refresh_token')
      assert.ok(body.get('token') === state.refresh)
      state.revocations++
      return new Response(null, { status: state.bad === 'revoke' ? 400 : 200 })
    }
    assert.equal(url, ISSUER + '/api/accounts/oauth/token')
    assert.equal(body.get('resource'), API)
    const rotating = body.get('grant_type') === 'refresh_token'
    let idToken: string | undefined
    if (rotating) {
      state.rotations++
      assert.equal(body.has('scope'), false)
      assert.ok(body.get('refresh_token') === state.refresh)
      if (state.bad === 'expired') return Response.json({ error: 'invalid_grant' }, { status: 400 })
      if (state.bad === 'expiredDetail') return Response.json({ detail: { code: 'refresh_token_invalidated' } }, { status: 401 })
      if (state.bad === 'temporary') return new Response(null, { status: 503 })
    } else {
      state.exchanges++
      if (state.bad === 'expiredCode') {
        state.bad = ''
        return Response.json({ error: 'invalid_grant' }, { status: 400 })
      }
      assert.equal(body.get('grant_type'), 'authorization_code')
      assert.ok(body.get('redirect_uri') === state.current.get('redirect_uri'))
      const challenge = createHash('sha256').update(body.get('code_verifier')!).digest('base64url')
      assert.ok(challenge === state.current.get('code_challenge'))
    }
    if (!rotating || state.refreshIdentity) {
      const nonce = state.bad === 'nonce' ? 'different' : rotating ? undefined : state.current.get('nonce')
      idToken = await new SignJWT({ nonce, email: 'shared@example.invalid' })
        .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
        .setSubject(state.subject)
        .setIssuer(state.bad === 'issuer' ? 'https://example.invalid' : ISSUER)
        .setAudience(state.bad === 'audience' ? 'different' : state.client)
        .setExpirationTime(state.bad === 'expiry' ? 1 : '10m')
        .sign(state.bad === 'signature' ? (await generateKeyPair('RS256')).privateKey : keys.privateKey)
    }
    state.access = randomUUID()
    state.refresh = randomUUID()
    return Response.json({
      token_type: 'Bearer', expires_in: state.lifetime, id_token: idToken,
      access_token: state.access, refresh_token: state.refresh,
      scope: state.enabled ? rotating ? undefined : 'openid ' + PLAN_SCOPE : 'openid'
    })
  }
  return { oauth: new OAuth(open, transport), state }
}
