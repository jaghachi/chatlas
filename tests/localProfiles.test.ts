import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import test, { type TestContext } from 'node:test'
import { Connections, LOCAL } from '../src/core/connections'
import { localProviderForId, type Profile } from '../src/core/contracts'
import { Vault } from '../src/main/credentials/vault'
import { validate } from '../src/main/ipc/validate'
import { LMStudio } from '../src/main/providers/lmstudio'
import { LocalProfiles } from '../src/main/providers/localProfiles'
import { Ollama } from '../src/main/providers/ollama'
import { Studio } from '../src/main/providers/studio'
import type { SQLiteStore } from '../src/main/storage'
import { pending, temporary } from './helpers'
import { fixtureKey, studioStub } from './studioStub'

function host(store: SQLiteStore, vault = Vault.sessionOnly('')) {
  const connections = new Connections(store, undefined)
  const locals = new LocalProfiles(store, vault, connections, new Ollama())
  return { connections, locals, vault }
}

async function server(t: TestContext, model: string) {
  const state = { port: 0, status: 200, headers: [] as (string | undefined)[] }
  const http = createServer((req, res) => {
    state.headers.push(req.headers.authorization)
    if (req.method !== 'GET') return res.writeHead(405).end()
    const json = (data: object) => res.writeHead(state.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    if (req.url === '/api/v1/models') return json({ models: [{ type: 'llm', key: model,
      loaded_instances: [{ id: model, config: { context_length: 8192 } }] }] })
    if (req.url === '/v1/models') return json({ data: [{ id: model, context_length: 8192 }] })
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve, reject) => {
    http.on('error', reject)
    http.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => { http.closeAllConnections(); http.close() })
  const address = http.address()
  assert.ok(address && typeof address !== 'string')
  state.port = address.port
  return state
}

test('An unused Ollama seed stays hidden and local operations cannot change a cloud account', async t => {
  const { store, reopen } = temporary(t)
  const cloud: Profile = { id: randomUUID(), label: 'Cloud', provider: 'openai', destination: 'https://api.openai.com',
    authorization: 'apiKey', account: null, usage: 'OpenAI API · separately billed', available: true }
  const ref = randomUUID()
  const vault = Vault.sessionOnly('')
  await vault.put(ref, { kind: 'apiKey', profileId: cloud.id, key: 'fixture-cloud' })
  store.saveProfile(cloud, ref)
  const { connections, locals } = host(store, vault)
  assert.deepEqual(connections.profiles(), [])
  await assert.rejects(connections.catalog('ollama'), { issue: 'profile' })
  await assert.rejects(locals.save({ provider: 'ollama', id: cloud.id, label: 'Local', port: 11434 }), { issue: 'profile' })
  assert.throws(() => locals.remove(cloud.id), { issue: 'profile' })
  const restored = reopen()
  assert.deepEqual(host(restored, vault).connections.profiles(), [])
  assert.deepEqual(restored.profiles(), [cloud])
  assert.equal(restored.credentialRef(cloud.id), ref)
  assert.ok(vault.has(ref))
})

test('Legacy model catalogs and a configured Studio retain their original connection IDs without probing', async t => {
  const { store, reopen } = temporary(t)
  const vault = Vault.sessionOnly('')
  const service = await studioStub(t)
  await new Studio(store, vault).connect({ port: service.port, key: fixtureKey })
  const ref = store.credentialRef('unsloth')
  service.auth.length = 0
  for (const profile of [LOCAL, new LMStudio().profile()]) {
    store.recordCatalog({ profile, models: ['local-model'], issue: null })
  }
  const restored = reopen()
  const { connections, locals } = host(restored, vault)
  assert.deepEqual(connections.profiles().map(p => p.id).sort(), ['lmstudio', 'ollama', 'unsloth'])
  assert.deepEqual(service.auth, [])
  assert.equal(restored.credentialRef('unsloth'), ref)
  assert.equal(locals.studio().profile().destination, 'http://127.0.0.1:' + service.port)
  assert.equal((await connections.catalog('unsloth')).issue, null)
  for (const profile of connections.profiles().filter(p => p.id !== 'unsloth')) {
    assert.deepEqual(restored.serviceCatalog(profile)?.catalog.models, ['local-model'])
  }
  locals.remove('lmstudio')
  assert.deepEqual(host(reopen(), vault).connections.profiles().map(p => p.id).sort(), ['ollama', 'unsloth'])
})

test('Earlier replies restore a used connection once and survive its explicit removal', t => {
  const { store, reopen, id } = temporary(t)
  const attempt = pending(id)
  store.commit({ attempt, newPrompt: { parentId: null, text: 'Prompt' }, selectionAtStart: null })
  store.save({ ...attempt, status: 'completed', text: 'Original reply' })
  const { connections, locals } = host(store)
  assert.deepEqual(connections.profiles().map(p => p.id), ['ollama'])
  locals.remove('ollama')
  const restored = reopen()
  assert.deepEqual(host(restored).connections.profiles(), [])
  assert.equal(restored.read(id).messages.at(-1)?.text, 'Original reply')
  assert.equal(restored.byOperation(attempt.operationId)?.route.profile.id, 'ollama')
})

test('The host refuses to remove a busy Studio and keeps its key on the configured port', async t => {
  const { store, reopen } = temporary(t)
  const [a, b] = await Promise.all([studioStub(t), studioStub(t)])
  const { locals, vault } = host(store)
  const provider = 'unsloth'
  const added = await locals.save({ provider, label: 'Studio A', port: a.port, key: fixtureKey })
  const id = added.profile.id
  const ref = store.credentialRef(id)!
  const renamed = await locals.save({ id, provider, label: 'Renamed', port: a.port })
  assert.equal(store.credentialRef(id), ref)
  await assert.rejects(locals.save({ id, provider, label: 'Moved', port: b.port }), { issue: 'studioKey' })
  assert.deepEqual(b.auth, [])
  const restored = host(reopen(), vault)
  const studio = restored.locals.studio(id)
  assert.deepEqual(studio.profile(), renamed.profile)
  const peer = await restored.locals.save({ provider, label: 'Second key', port: a.port, key: fixtureKey })
  const switchModel = studio.switchModel(added.models[1]!, added.studio!.active)
  await assert.rejects(restored.locals.studio(peer.profile.id).switchModel(added.models[1]!, added.studio!.active),
    { issue: 'studioBusy' })
  assert.throws(() => restored.locals.remove(id), { issue: 'studioBusy' })
  assert.equal((await switchModel).studio?.active, added.models[1])
  restored.locals.remove(id)
  assert.ok(!vault.has(ref))
  assert.throws(() => restored.locals.studio(id), { issue: 'profile' })
})

test('Named LM Studio profiles commit successful edits, keep the previous settings on failure and remove independently', async t => {
  const { store, reopen } = temporary(t)
  const [a, b, c] = await Promise.all([server(t, 'alpha'), server(t, 'beta'), server(t, 'gamma')])
  const { locals, connections } = host(store)
  const provider = 'lmstudio'
  const first = await locals.save({ provider, port: a.port, label: 'First GPU' })
  const second = await locals.save({ provider, port: b.port, label: 'Second GPU' })
  const id = first.profile.id
  assert.equal(localProviderForId(id), provider)
  assert.notEqual(id, second.profile.id)
  assert.deepEqual(first.models, ['alpha'])
  assert.deepEqual(second.models, ['beta'])
  await assert.rejects(locals.save({ id, provider, port: a.port, label: 'second gpu' }), { issue: 'duplicateLabel' })
  c.status = 401
  const edit = { id, provider, label: 'Replacement', port: c.port } as const
  await assert.rejects(locals.save(edit), { issue: 'lmDenied' })
  assert.deepEqual((await connections.resolve(id, 'alpha')).profile, first.profile)
  assert.deepEqual(store.serviceCatalog(first.profile)?.catalog.models, ['alpha'])
  c.status = 200
  const changed = await locals.save(edit)
  assert.deepEqual(changed.models, ['gamma'])
  assert.equal(changed.profile.id, id)
  const restored = host(reopen())
  assert.equal((await restored.connections.resolve(id, 'gamma')).profile.label, 'Replacement')
  assert.deepEqual((await restored.connections.catalog(second.profile.id)).models, ['beta'])
  restored.locals.remove(id)
  await assert.rejects(restored.connections.resolve(id, 'gamma'), { issue: 'profile' })
  assert.deepEqual(host(reopen()).connections.profiles().map(p => p.id), [second.profile.id])
})

test('A custom key can be reused on the same port and never follows a profile to another port', async t => {
  const { store, reopen } = temporary(t)
  const a = await server(t, 'first')
  const b = await server(t, 'second')
  const { locals, connections, vault } = host(store)
  const input = { provider: 'compatible', port: a.port, label: 'Local chat', authenticated: true } as const
  const created = await locals.save({ ...input, key: 'first-secret' })
  const id = created.profile.id
  const ref = store.credentialRef(id)!
  const edit = { ...input, id, label: 'Renamed' }
  await locals.save(edit)
  assert.equal(store.credentialRef(id), ref)
  assert.deepEqual(a.headers, ['Bearer first-secret', 'Bearer first-secret'])
  await assert.rejects(locals.save({ ...edit, port: b.port }), { issue: 'localKey' })
  assert.deepEqual(b.headers, [])
  assert.deepEqual((await connections.catalog(id)).models, ['first'])
  const moved = await locals.save({ ...edit, port: b.port, key: 'second-secret' })
  assert.equal(moved.profile.id, id)
  const replaced = store.credentialRef(id)!
  assert.notEqual(ref, replaced)
  assert.ok(!vault.has(ref))
  const restored = host(reopen(), vault)
  assert.deepEqual((await restored.connections.catalog(id)).models, ['second'])
  assert.deepEqual(b.headers, ['Bearer second-secret', 'Bearer second-secret'])
  assert.ok(!JSON.stringify([created, moved, restored.connections.profiles()]).includes('-secret'))
  restored.locals.remove(id)
  assert.ok(!vault.has(replaced))
  assert.deepEqual(host(reopen(), vault).connections.profiles(), [])
})

test('Local IPC accepts host-issued IDs and rejects origins, mixed providers, arbitrary ports and misplaced keys', () => {
  const id = 'unsloth:' + randomUUID()
  const input = { id, provider: 'unsloth', label: 'Studio B', port: 8889, key: fixtureKey }
  validate('saveLocal', input)
  validate('removeLocal', id)
  validate('models', id)
  validate('studioProgress', id)
  validate('switchStudio', { id, model: 'studio-' + 'a'.repeat(64), active: null })
  for (const invalid of [{ port: 80 }, { port: 65536 }, { port: 1024.5 }, { port: '8889' },
    { destination: 'http://example.org' }, { id: randomUUID() }, { id: 'lmstudio:' + randomUUID() },
    { label: fixtureKey }, { key: 'unrelated-key' }, { authenticated: true }]) {
    assert.throws(() => validate('saveLocal', { ...input, ...invalid }))
  }
  for (const provider of ['lmstudio', 'ollama', 'compatible']) {
    assert.throws(() => validate('saveLocal', { provider, port: 9000, label: 'Other', key: fixtureKey }))
  }
  assert.throws(() => validate('removeLocal', randomUUID()))
  assert.throws(() => validate('studioProgress', 'ollama'))
  assert.throws(() => validate('models', 'ollama:not-an-id'))
})
