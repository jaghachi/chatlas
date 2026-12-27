import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { Accounts } from '../src/main/credentials/accounts'
import { ISSUER } from '../src/main/credentials/authorization'
import { OAuth } from '../src/main/credentials/oauth'
import { Vault } from '../src/main/credentials/vault'
import { Connections } from '../src/core/connections'
import { CloudRoutes, DeveloperConnections } from '../src/main/providers/developer'
import { API } from '../src/main/providers/http'
import { OpenAIConnections } from '../src/main/providers/openai'
import { Responses } from '../src/main/providers/responses'
import { temporary, route } from './helpers'
import { planFixture } from './plan'

function protection(tag = 'v11') {
  // Exercise the protected-storage boundary with opaque in-process handles.
  const handles = new Map<string, string>()
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    async encryptStringAsync(value: string) {
      const handle = tag + randomUUID()
      handles.set(handle, value)
      return Buffer.from(handle)
    },
    async decryptStringAsync(value: Buffer) { return { result: handles.get(value.toString())!, shouldReEncrypt: false } }
  }
}

test('Linux rejects the async POSIX fallback even when GNOME is selected and encryption is available', async t => {
  const directory = join(dirname(temporary(t).filename), 'credentials')
  const ref = randomUUID()
  const credential = { kind: 'apiKey', profileId: randomUUID(), key: 'synthetic-original' } as const
  const offline = async () => { throw Error('Keyring locked') }
  for (const os of [protection('v10'), protection('unknown'), { ...protection(), encryptStringAsync: offline },
    { ...protection(), getSelectedStorageBackend: () => 'unknown' }]) {
    const session = await Vault.open(directory, os, 'linux')
    assert.equal(session.mode, 'session')
    await session.put(ref, credential)
    assert.deepEqual(await session.get(ref), credential)
    assert.equal(existsSync(directory), false)
    assert.equal((await Vault.open(directory, os, 'linux')).has(ref), false)
  }
  for (const tag of ['v11', 'v12']) {
    const os = protection(tag)
    const vault = await Vault.open(directory, os, 'linux')
    assert.equal(vault.mode, 'protected')
    await vault.put(ref, credential)
    const file = join(directory, ref + '.bin')
    const original = readFileSync(file)
    os.encryptStringAsync = protection('v10').encryptStringAsync
    await assert.rejects(vault.put(ref, { ...credential, key: 'replacement' }), { issue: 'vault' })
    assert.deepEqual(readFileSync(file), original)
    assert.deepEqual(await vault.get(ref), credential)
    writeFileSync(file, Buffer.from('v10-unprotected'))
    const decrypt = t.mock.method(os, 'decryptStringAsync')
    await assert.rejects(vault.get(ref), { issue: 'vault' })
    assert.equal(decrypt.mock.callCount(), 0)
  }
})

function pauseEncryption(os: ReturnType<typeof protection>) {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const encrypt = os.encryptStringAsync
  os.encryptStringAsync = async value => {
    os.encryptStringAsync = encrypt
    started.resolve()
    await release.promise
    return encrypt(value)
  }
  return { started: started.promise, resume: release.resolve }
}

test('async storage failure at startup keeps keys in memory, later outages preserve protected files', async t => {
  const directory = join(dirname(temporary(t).filename), 'credentials')
  const os = protection()
  const ref = randomUUID()
  const credential = { kind: 'apiKey', profileId: randomUUID(), key: 'synthetic-original' } as const
  const unavailable = async () => { throw Error('Backend offline') }
  const session = await Vault.open(directory, { ...os, isAsyncEncryptionAvailable: unavailable })
  assert.equal(session.mode, 'session')
  await session.put(ref, credential)
  assert.deepEqual(await session.get(ref), credential)
  assert.equal(existsSync(directory), false)

  const vault = await Vault.open(directory, os, 'linux')
  assert.equal(vault.mode, 'protected')
  await vault.put(ref, credential)
  os.isAsyncEncryptionAvailable = unavailable
  await assert.rejects(vault.get(ref), { issue: 'vault' })
  await assert.rejects(vault.put(ref, { ...credential, key: 'replacement' }), { issue: 'vault' })
  os.isAsyncEncryptionAvailable = async () => true
  assert.deepEqual(await vault.get(ref), credential)
})

test('Electron key rotation preserves the saved credential and never restores a removed file', async t => {
  const directory = join(dirname(temporary(t).filename), 'credentials')
  const os = protection()
  const ref = randomUUID()
  const file = join(directory, ref + '.bin')
  const credential = { kind: 'apiKey', profileId: randomUUID(), key: 'synthetic-original' } as const
  const vault = await Vault.open(directory, os, 'linux')
  await vault.put(ref, credential)
  const original = readFileSync(file)
  const decrypt = os.decryptStringAsync, encrypt = os.encryptStringAsync
  os.decryptStringAsync = async value => ({ ...await decrypt(value), shouldReEncrypt: true })
  os.encryptStringAsync = async () => { throw Error('Rotation unavailable') }
  assert.deepEqual(await vault.get(ref), credential)
  assert.deepEqual(readFileSync(file), original)
  os.encryptStringAsync = encrypt
  assert.deepEqual(await vault.get(ref), credential)
  assert.notDeepEqual(readFileSync(file), original)
  const pause = pauseEncryption(os)
  const reading = vault.get(ref)
  await pause.started
  const queued = vault.put(ref, credential)
  vault.remove(ref)
  pause.resume()
  await Promise.all([reading, queued].map(operation => assert.rejects(operation, { issue: 'vault' })))
  assert.deepEqual(readdirSync(directory), [])
})

test('cancelling sign-in or removing a key during encryption cannot restore credentials', async t => {
  const { store, filename } = temporary(t)
  const directory = dirname(filename)
  const os = protection()
  const vault = await Vault.open(directory, os, 'linux')
  const { oauth } = await planFixture()
  const accounts = new Accounts(store, vault, oauth)
  const cloud = new OpenAIConnections(store, vault, new Responses(async () => assert.fail()), accounts)
  t.after(() => cloud.close())
  const login = pauseEncryption(os)
  const signingIn = cloud.signIn(null, false)
  await login.started
  cloud.cancelSignIn()
  login.resume()
  await assert.rejects(signingIn, { issue: 'signInCancelled' })
  assert.deepEqual(store.registrations(), [])

  const key = await cloud.saveKey({ profileId: null, label: 'Test', key: 'synthetic-original' })
  const update = pauseEncryption(os)
  const saving = cloud.saveKey({ profileId: key.id, label: 'Test', key: 'synthetic-replacement' })
  await update.started
  cloud.removeKey(key.id)
  update.resume()
  await assert.rejects(saving, { issue: 'changed' })
  assert.deepEqual(cloud.profiles(), [])
  assert.deepEqual(readdirSync(directory).filter(file => file.endsWith('.bin')), [])
})

test('refresh awaits its encrypted checkpoint and sign-out revokes the rotated grant', async t => {
  const { store, filename } = temporary(t)
  const os = protection()
  const vault = await Vault.open(dirname(filename), os, 'linux')
  const { oauth, state } = await planFixture()
  const accounts = new Accounts(store, vault, oauth)
  t.after(() => accounts.close())
  state.lifetime = 30
  const { profile: { id } } = await accounts.signIn(null, false)
  const ref = store.credentialRef(id)!
  state.refreshIdentity = true
  state.bad = 'keys'
  const checkpoint = pauseEncryption(os)
  const accessing = accounts.access(id)
  await checkpoint.started
  const signingOut = accounts.signOut(id)
  // The verification endpoint only becomes available once the write can finish.
  state.bad = ''
  checkpoint.resume()
  await assert.rejects(accessing, { issue: 'signIn' })
  assert.equal((await signingOut).revoked, true)
  assert.equal(state.rotations, 1)
  assert.equal(state.revocations, 1)
  assert.equal(vault.has(ref), false)
  assert.equal(store.credentialRef(id), null)
})

test('loopback state, PKCE, JWT, consent, issued client and account binding, replay and cancellation', async t => {
  const { store, filename } = temporary(t)
  const vault = await Vault.open(dirname(filename), protection(), 'linux')
  const { state, oauth } = await planFixture()
  const accounts = new Accounts(store, vault, oauth)
  t.after(() => accounts.close())
  for (const [bad, issue] of [
    ['denied', 'signInDenied'], ['state', 'signInInvalid'], ['sentinel', 'signInInvalid'], ['duplicate', 'signInInvalid']
  ]) {
    state.bad = bad!
    await assert.rejects(accounts.signIn(null, false), { issue })
    assert.equal(await state.callbackText, 'Sign-in was not completed. Return to Chatlas.')
    assert.equal(state.exchanges, 0)
  }
  for (const bad of ['nonce', 'signature', 'issuer', 'audience', 'expiry']) {
    state.bad = bad
    await assert.rejects(accounts.signIn(null, false), { issue: 'signInInvalid' })
    assert.equal(accounts.profiles().length, 0)
  }
  state.bad = 'pause'
  state.callback = ''
  const pending = accounts.signIn(null, false)
  await t.waitFor(() => assert.ok(state.callback))
  accounts.cancel()
  await assert.rejects(pending, { issue: 'signInCancelled' })
  await assert.rejects(fetch(state.callback))
  const timed = new Accounts(store, vault, oauth, 60)
  await assert.rejects(timed.signIn(null, false), { issue: 'signInTimeout' })
  await assert.rejects(fetch(state.callback))
  timed.close()
  state.enabled = false
  state.bad = 'path'
  const first = await accounts.signIn(null, false)
  assert.equal(await state.callbackText, 'Return to Chatlas to finish signing in. You can close this tab.')
  const id = first.profile.id
  const params = state.current
  assert.equal(first.profile.planState, 'noPlan')
  assert.equal(first.welcome, false)
  await assert.rejects(accounts.access(id), { issue: 'noPlan' })
  await assert.rejects(fetch(state.callback))
  state.bad = 'client'
  await assert.rejects(accounts.signIn(id, true), { issue: 'signInAccount' })
  state.bad = ''
  state.enabled = true
  const original = state.subject
  state.subject = randomUUID()
  await assert.rejects(accounts.signIn(id, true), { issue: 'signInAccount' })
  assert.equal(accounts.profiles()[0]?.planState, 'noPlan')
  state.subject = original
  const consent = await accounts.signIn(id, true)
  assert.ok(consent.profile.available && consent.welcome)
  assert.equal(state.current.get('prompt'), 'consent')
  assert.ok(state.current.has('id_token_hint'))
  assert.ok(state.current.get('client_id') === state.client)
  for (const key of ['nonce', 'code_challenge', 'state']) assert.ok(state.current.get(key) !== params.get(key))
  assert.ok(state.current.get('ext_agent_host_id') === params.get('ext_agent_host_id'))
  const oldAccess = state.access
  state.client = 'oaiapp_fixture2'
  const registrations = state.registrations
  state.bad = 'expiredCode'
  const other = await accounts.signIn(null, false)
  assert.equal(state.registrations, registrations + 1)
  assert.notEqual(other.profile.label, first.profile.label)
  assert.equal(other.welcome, false)
  assert.ok(await accounts.access(id) === oldAccess)
  assert.ok(await accounts.access(other.profile.id) === state.access)
  assert.ok(!JSON.stringify(accounts.profiles()).includes(oldAccess))
  await accounts.usage()
  assert.equal(state.usage, 1)
})

test('OAuth releases unread error bodies without retrying a token exchange or changing the issue', async () => {
  const { oauth } = await planFixture()
  const signal = new AbortController().signal
  const grant = await oauth.login({ hostId: randomUUID(), enablePlan: false }, signal)
  const cancelled: string[] = []
  let status = 429
  const rejected = new OAuth(async () => assert.fail('Unexpected browser'), async url =>
    new Response(new ReadableStream({ cancel() { cancelled.push(new URL(url).pathname) } }), { status }))
  const save = () => assert.fail('Unexpected credential change')
  await assert.rejects(rejected.refresh(grant, signal, save), { issue: 'rate' })
  status = 503
  await assert.rejects(rejected.refresh(grant, signal, save), { issue: 'cloudBusy' })
  await assert.rejects(rejected.refresh({ ...grant, pending: { tokens: grant, receivedAt: Date.now() } }, signal, save),
    { issue: 'cloudBusy' })
  status = 400
  assert.equal(await rejected.revoke(grant, signal), false)
  assert.deepEqual(cancelled, ['/api/accounts/oauth/token', '/api/accounts/oauth/token',
    '/.well-known/jwks.json', '/.well-known/openid-configuration'])
})

test('a failed body cancellation cannot change a definitive revocation result or trigger another POST', async () => {
  const { oauth } = await planFixture()
  const signal = new AbortController().signal
  const grant = await oauth.login({ hostId: randomUUID(), enablePlan: false }, signal)
  const endpoint = ISSUER + '/api/accounts/oauth/revoke'
  for (const status of [200, 400]) {
    let posts = 0
    const client = new OAuth(async () => assert.fail('Unexpected browser'), async url => {
      if (url !== endpoint) return Response.json({ issuer: ISSUER, revocation_endpoint: endpoint })
      posts++
      return new Response(new ReadableStream({ cancel() { throw new Error('Already closed') } }), { status })
    })
    assert.equal(await client.revoke(grant, signal), status === 200)
    assert.equal(posts, 1)
  }
})

test('protected restart, single refresh, rotated revocation, expiry and sign-out preserve the registration', async t => {
  const tmp = temporary(t)
  const os = protection()
  const directory = join(dirname(tmp.filename), 'vault')
  const { state, oauth } = await planFixture()
  state.lifetime = 30
  const before = new Accounts(tmp.store, await Vault.open(directory, os, 'linux'), oauth)
  const { profile: { id } } = await before.signIn(null, false)
  const host = tmp.store.hostId()
  const ref = tmp.store.credentialRef(id)!
  const file = join(directory, ref + '.bin')
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.ok(!readFileSync(file).includes(state.access))
  before.close()
  const store = tmp.reopen()
  assert.ok(!readFileSync(tmp.filename).includes(state.refresh))
  assert.ok(store.hostId() === host)
  const vault = await Vault.open(directory, os, 'linux')
  const accounts = new Accounts(store, vault, oauth)
  t.after(() => accounts.close())
  state.bad = 'temporary'
  await assert.rejects(accounts.access(id), { issue: 'cloudBusy' })
  assert.ok(vault.has(ref))
  state.bad = ''
  const result = await Promise.all([accounts.access(id), accounts.access(id)])
  assert.ok(result.every(token => token === state.access))
  assert.equal(state.rotations, 2)
  const rotated = await vault.get(ref)
  assert.ok(rotated?.kind === 'oauth' && rotated.grant.refresh === state.refresh)
  assert.ok((await accounts.signOut(id)).revoked)
  assert.equal(state.revocations, 1)
  assert.equal(vault.has(ref), false)
  assert.equal(accounts.profiles()[0]?.planState, 'disconnected')
  assert.equal((await accounts.signIn(id, false)).welcome, false)
  assert.equal(state.current.has('id_token_hint'), false)
  assert.equal(state.current.has('prompt'), false)
  state.bad = 'expired'
  await assert.rejects(accounts.access(id), { issue: 'signInExpired' })
  assert.equal(accounts.profiles()[0]?.planState, 'expired')
  assert.equal(store.credentialRef(id), null)
  await assert.rejects(accounts.access(id, true), { issue: 'signInExpired' })
  state.bad = 'revoke'
  await accounts.signIn(id, false)
  assert.equal((await accounts.signOut(id)).revoked, false)
  assert.equal(store.credentialRef(id), null)
  assert.equal(state.registrations, 1)
})

test('an unverifiable refresh pauses the account and signing back in restores the same model picker', async t => {
  const { store, filename } = temporary(t)
  const { state, oauth } = await planFixture()
  state.lifetime = 30
  state.refreshIdentity = true
  const vault = await Vault.open(dirname(filename), protection(), 'linux')
  const accounts = new Accounts(store, vault, oauth)
  let calls = 0
  const provider = new Responses(async (url, init) => {
    calls++
    assert.equal(url, API + '/models')
    assert.ok(new Headers(init.headers).get('authorization') === 'Bearer ' + state.access)
    return Response.json({ models: [{ slug: 'gpt-6.3-astra', visibility: 'list', display_name: 'Astra' }] })
  })
  const cloud = new OpenAIConnections(store, vault, provider, accounts)
  t.after(() => cloud.close())
  const { profile: { id } } = await cloud.signIn(null, false)
  state.bad = 'signature'
  const failed = await cloud.catalog(id)
  assert.equal(failed.issue, 'signInInvalid')
  assert.deepEqual(failed.models, [])
  assert.equal(failed.profile.available, false)
  assert.equal(failed.profile.planState, 'expired')
  await assert.rejects(accounts.access(id), { issue: 'signInExpired' })
  assert.equal((await cloud.catalog(id)).issue, 'signInInvalid')
  assert.equal(calls, 0)
  assert.equal(state.rotations, 1)
  state.bad = ''
  assert.equal((await cloud.signIn(id, false)).profile.id, id)
  assert.equal(state.registrations, 1)
  assert.deepEqual((await cloud.catalog(id)).models, ['gpt-6.3-astra'])
  assert.equal(calls, 1)
  state.bad = 'expiredDetail'
  assert.equal((await cloud.catalog(id)).issue, 'signInExpired')
  assert.equal(store.credentialRef(id), null)
})

test('an eight-hour clock jump blocks verification until sync, then recovers the pending account', async t => {
  const { store, filename } = temporary(t)
  const { state, oauth } = await planFixture()
  const vault = await Vault.open(dirname(filename), protection(), 'linux')
  const accounts = new Accounts(store, vault, oauth)
  t.after(() => accounts.close())
  const jump = 8 * 60 * 60_000
  state.clockOffset = jump
  await assert.rejects(accounts.signIn(null, false), { issue: 'signInClock' })
  state.clockOffset = 0
  state.lifetime = 30
  const { profile: { id } } = await accounts.signIn(null, false)
  state.refreshIdentity = true
  state.clockOffset = -jump
  state.lifetime = 3600
  await assert.rejects(accounts.access(id, true), { issue: 'signInClock' })
  assert.equal(state.rotations, 1)
  state.clockOffset = 0
  assert.ok(await accounts.access(id, true) === state.access)
  assert.equal(state.rotations, 1)
  assert.equal(accounts.profiles()[0]?.planState, 'authorized')
})

test('after a clock rollback, a paused pending identity must verify before the profile can send', async t => {
  const { store, filename } = temporary(t)
  const { state, oauth } = await planFixture()
  const vault = await Vault.open(dirname(filename), protection(), 'linux')
  const accounts = new Accounts(store, vault, oauth)
  t.after(() => accounts.close())
  state.lifetime = 30
  const { profile } = await accounts.signIn(null, false)
  state.refreshIdentity = true
  state.lifetime = 3600
  state.bad = 'keys'
  await assert.rejects(accounts.access(profile.id), { issue: 'cloudBusy' })
  // Recreate a checkpoint written eight hours ahead before Windows synced.
  const ref = store.credentialRef(profile.id)!
  const saved = await vault.get(ref)
  assert.ok(saved?.kind === 'oauth' && saved.grant.pending)
  saved.grant.pending.receivedAt += 8 * 60 * 60_000
  saved.grant.pending.tokens.expiresAt += 8 * 60 * 60_000
  await vault.put(ref, saved)
  store.saveRegistration({ ...profile, available: false }, { ...store.registrations()[0]!, state: 'expired' }, ref)
  state.bad = ''
  await assert.rejects(accounts.access(profile.id), { issue: 'signInExpired' })
  assert.ok(await accounts.access(profile.id, true) === state.access)
  assert.equal(accounts.profiles()[0]?.planState, 'authorized')
  const renewed = await vault.get(ref)
  assert.ok(renewed?.kind === 'oauth' && !renewed.grant.pending)
  assert.ok(renewed.grant.expiresAt <= Date.now() + 3600_000)
  assert.equal(state.rotations, 1)
})

test('a key outage after rotation resumes verification across restart without reusing the refresh token', async t => {
  const tmp = temporary(t)
  const directory = dirname(tmp.filename)
  const os = protection()
  const { state, oauth } = await planFixture()
  state.lifetime = 30
  state.refreshIdentity = true
  const before = new Accounts(tmp.store, await Vault.open(directory, os, 'linux'), oauth)
  const { profile: { id } } = await before.signIn(null, false)
  state.bad = 'keys'
  await assert.rejects(before.access(id), { issue: 'cloudBusy' })
  assert.equal(state.rotations, 1)
  assert.equal(before.profiles()[0]?.planState, 'authorized')
  before.close()
  const store = tmp.reopen()
  assert.ok(!readFileSync(tmp.filename).includes(state.refresh))
  const accounts = new Accounts(store, await Vault.open(directory, os, 'linux'), oauth)
  t.after(() => accounts.close())
  state.bad = ''
  assert.ok(await accounts.access(id) === state.access)
  assert.equal(state.rotations, 1)
  state.bad = 'keys'
  await assert.rejects(accounts.access(id), { issue: 'cloudBusy' })
  assert.equal(state.rotations, 2)
  assert.ok((await accounts.signOut(id)).revoked)
  assert.equal(state.revocations, 1)
})

test('plan limits and unavailable grants never silently retry or change billing', async t => {
  const { store, filename } = temporary(t)
  const vault = await Vault.open(dirname(filename), protection(), 'linux')
  const { state, oauth } = await planFixture()
  const accounts = new Accounts(store, vault, oauth)
  let calls = 0
  let limited = false
  const provider = new Responses(async (url, init) => {
    assert.ok(new Headers(init.headers).get('authorization') === 'Bearer ' + state.access)
    calls++
    if (url === API + '/models') {
      if (limited) return Response.json({ detail: 'private' }, { status: 403 })
      return Response.json({ models: [{ slug: 'gpt-6.1-sol', visibility: 'list', display_name: 'Sol', context_window: 500000 }] })
    }
    assert.equal(url,API+'/responses')
    assert.deepEqual(JSON.parse(String(init.body)).tools,[{type:'web_search'}])
    limited = true
    const error = { code: 'subscription_sharing_usage_limit_exceeded' }
    return new Response('data: ' + JSON.stringify({ type: 'response.failed', response: { error } }) + '\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const cloud = new OpenAIConnections(store, vault, provider, accounts)
  t.after(() => cloud.close())
  state.enabled = false
  const { profile: { id } } = await cloud.signIn(null, false)
  assert.equal((await cloud.catalog(id)).issue, 'noPlan')
  assert.equal(calls, 0)
  state.enabled = true
  await cloud.signIn(id, true)
  const [model] = (await cloud.catalog(id)).models
  const route = await cloud.resolve(id, model!)
  route.routing={native:['search'],choices:[],revision:0}
  const signal = new AbortController().signal
  for await (const event of cloud.stream(route, [], signal)) assert.ok(event.kind === 'end' && event.failure === 'planLimit')
  await assert.rejects(cloud.resolve(id, model!), { issue: 'planLimit' })
  assert.equal(calls, 2)
  assert.equal((await cloud.catalog(id)).issue, 'planUnsupported')
  await assert.rejects(accounts.access(id), { issue: 'planUnsupported' })
  assert.equal(calls, 3)
})

test('P1 a damaged legacy registration stays isolated from working profiles and cannot sign in', async t => {
  const { store, filename } = temporary(t)
  const vault = await Vault.open(dirname(filename), protection(), 'linux')
  const { oauth, state } = await planFixture()
  const accounts = new Accounts(store, vault, oauth)
  const responses = new Responses(async () => { throw new Error('No network') })
  const cloud = new CloudRoutes(new OpenAIConnections(store, vault, responses, accounts), new DeveloperConnections(store, vault))
  t.after(() => cloud.close())
  const developer = await cloud.developer.save({ provider:'gemini', profileId:null, label:'Project A', key:'test-key-synthetic' })
  const key = await cloud.saveKey({ label:'API A', profileId:null, key:'local-fake-key' })
  const good = randomUUID(), bad = randomUUID()
  const db = store.library.db
  const profile = db.prepare("INSERT INTO profiles VALUES (?,?,'openai',?,'oauth',?,?,?,0)")
  const registration = db.prepare("INSERT INTO registrations VALUES (?,?,?,'disconnected',1)")
  profile.run(bad,'Old',API,'Test',null,null)
  profile.run(good,'Saved',API,'Using ChatGPT plan','Account 1',null)
  for (const id of [bad,good]) registration.run(id,randomUUID(),'synthetic')
  assert.deepEqual(cloud.profiles().map(({id}) => id),[key.id,good,developer.id])
  await assert.rejects(accounts.checkPlan(bad), { issue:'profile' })
  await assert.rejects(accounts.signIn(bad, true), { issue:'profile' })
  assert.equal(state.exchanges,0)
  await assert.rejects(accounts.checkPlan(good), { issue:'signIn' })
  assert.equal(store.registrations().length,2)
  await assert.rejects(cloud.saveKey({ label:developer.label, profileId:null, key:'local-test-key' }),{issue:'duplicateLabel'})
  db.prepare("UPDATE profiles SET credentialRef='malformed' WHERE id=?").run(good)
  assert.equal(cloud.profiles().find(p=>p.id===good)?.available,false)
  const connections = new Connections(store,{ models:async()=>[],inspect:async()=>route,async *stream(){ throw Error() } },cloud)
  const claimed = { ...route,profile:developer,capabilities:{tools:true} }
  assert.equal(connections.supportsFunctions({ ...claimed,profile:key }),true)
  assert.equal(connections.supportsFunctions({ ...claimed,profile:key,capabilities:{} }),false)
  assert.equal(connections.supportsFunctions(claimed),false)
  const tools = { tools:[],history:[] }
  const signal = new AbortController().signal
  assert.throws(() => connections.stream(claimed,[],signal,tools),{issue:'toolAccess'})
  assert.throws(() => cloud.stream(claimed,[],signal,tools),{issue:'toolAccess'})
})
