import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { Accounts } from '../src/main/credentials/accounts'
import { OAuth } from '../src/main/credentials/oauth'
import { Vault } from '../src/main/credentials/vault'
import { API, type Transport } from '../src/main/providers/http'
import { OpenAIConnections } from '../src/main/providers/openai'
import { Responses } from '../src/main/providers/responses'
import { catalogLifetime } from '../src/core/capabilities'
import { LOCAL } from '../src/core/connections'
import { temporary } from './helpers'
import { planFixture } from './plan'

const model = 'gpt-6.3-astra'
const live = () => Response.json({ data: [{ id: model, context_window: 700000, owned_by: 'private-owner' }] })
const outage = () => new Response('private-info', { status: 503 })
const unexpected = async () => assert.fail('Unexpected authorization request')

test('a partial local refresh keeps healthy instances usable without replacing the last complete catalog', t => {
  const { store } = temporary(t)
  const profile = { ...LOCAL, available: true }
  store.recordCatalog({ profile, models: ['a', 'b'], issue: null })
  const partial = store.recordCatalog({ profile, models: ['b'], issue: 'malformedCatalog' })
  assert.deepEqual(partial.models, ['b'])
  assert.ok(partial.profile.available && !partial.cached)
  const cached = store.recordCatalog({ profile, models: [], issue: 'offline' })
  assert.deepEqual(cached.models, ['a', 'b'])
  assert.ok(cached.cached && !cached.profile.available)
})

test('a listing endpoint error or reflected credential cannot remove or contaminate a catalog', async t => {
  const { cloud, id, server } = fixture(t)
  await cloud.catalog(id)
  for (const response of [new Response(null, { status: 404 }),
    Response.json({ data: [{ id: model, display_name: 'fixture-key-one' }] })]) {
    server.respond = async () => response
    const cached = await cloud.catalog(id)
    assert.ok(cached.cached)
    assert.deepEqual(cached.models, [model])
    assert.ok(!JSON.stringify(cached).includes('fixture-key-one'))
  }
})

function fixture(t: TestContext, oauth = new OAuth(unexpected, unexpected)) {
  const db = temporary(t)
  const vault = new Vault(dirname(db.filename), {
    isEncryptionAvailable: () => false, getSelectedStorageBackend: () => 'basic_text',
    encryptString: () => assert.fail(), decryptString: () => assert.fail()
  })
  const server = { respond: (async () => live()) as Transport }
  const responses = new Responses((url, init) => server.respond(url, init))
  const connect = (store: typeof db.store) => {
    const cloud = new OpenAIConnections(store, vault, responses, new Accounts(store, vault, oauth))
    t.after(() => cloud.close())
    return cloud
  }
  const cloud = connect(db.store)
  const { id } = cloud.saveKey({ profileId: null, label: 'First API profile', key: 'fixture-key-one' })
  return { cloud, id, server, filename: db.filename, reopen: () => { cloud.close(); return connect(db.reopen()) } }
}

test('model pagination deduplicates across pages and rejects incomplete or looping pages', async t => {
  const { cloud, server, id } = fixture(t)
  const urls: string[] = []
  const first = { data: [{ id: model }], has_more: true, last_id: 'a/b:1' }
  server.respond = async url => {
    urls.push(url)
    return Response.json(urls.length === 1 ? first :
      { data: [{ id: model }, { id: 'gpt-5.3-codex' }], has_more: false })
  }
  const all = await cloud.catalog(id)
  assert.deepEqual(urls, [API + '/models', API + '/models?after=a%2Fb%3A1'])
  assert.deepEqual(all.models, [model, 'gpt-5.3-codex'])
  assert.equal(all.returned, 3)
  assert.equal(all.excluded?.length, 1)
  for (const page of [first, { ...first, last_id: null }, { ...first, data: [] }]) {
    server.respond = async () => Response.json(page)
    const partial = await cloud.catalog(id)
    assert.equal(partial.issue, 'malformedCatalog')
    assert.equal(partial.cached, true)
    assert.deepEqual(partial.models, all.models)
  }
})

test('catalog survives reopening, outage, malformed metadata and a bounded timeout without extending freshness', async t => {
  const f = fixture(t)
  const good = await f.cloud.catalog(f.id)
  assert.ok(good.refreshedAt)
  const cloud = f.reopen()
  for (const response of [outage(), new Response('{'), Response.json({ data: [{ id: 'gpt-4o' }, null] })]) {
    f.server.respond = async () => response
    const cached = await cloud.catalog(f.id)
    assert.equal(cached.issue, response.ok ? 'malformedCatalog' : 'cloudBusy')
    assert.equal(cached.cached, true)
    assert.equal(cached.refreshedAt, good.refreshedAt)
    assert.equal(cloud.resolve(f.id, model).context, 700000)
    assert.ok(!/private-|fixture-key/.test(JSON.stringify(cached)))
  }
  // Drive the transport's actual timeout signal without a 20-second sleep.
  t.mock.method(AbortSignal, 'timeout', () => {
    const controller = new AbortController()
    queueMicrotask(() => controller.abort(new DOMException('Timeout', 'TimeoutError')))
    return controller.signal
  })
  let timedOut = false
  f.server.respond = async (_, init) => {
    await Promise.resolve()
    timedOut = init.signal?.aborted === true
    init.signal?.throwIfAborted()
    return live()
  }
  const timeout = await cloud.catalog(f.id)
  assert.ok(timedOut && timeout.cached)
  assert.equal(timeout.issue, 'cloudOffline')
  t.mock.method(Date, 'now', () => good.refreshedAt! + catalogLifetime + 1)
  assert.throws(() => cloud.resolve(f.id, model), { issue: 'expiredCatalog' })
  const expired = await cloud.catalog(f.id)
  assert.deepEqual(expired.models, [])
  assert.throws(() => cloud.resolve(f.id, model), { issue: 'cloudModel' })
})

test('corrupt persisted metadata is ignored and the next valid discovery repairs it', async t => {
  const { cloud, server, filename, id } = fixture(t)
  await cloud.catalog(id)
  const db = new DatabaseSync(filename)
  try {
    const row = db.prepare('SELECT data FROM model_catalogs WHERE profileId=?').get(id)
    assert.ok(row && !/private-|fixture-key|First API profile/.test(String(row.data)))
    db.prepare('UPDATE model_catalogs SET data=? WHERE profileId=?').run('{"models":["bogus"]}', id)
  } finally { db.close() }
  server.respond = async () => outage()
  assert.deepEqual((await cloud.catalog(id)).models, [])
  server.respond = async () => live()
  assert.deepEqual((await cloud.catalog(id)).models, [model])
  server.respond = async () => outage()
  assert.equal((await cloud.catalog(id)).cached, true)
})

test('API key replacement isolates cached limits and invalidates in-flight lookups', async t => {
  const { cloud, server, id } = fixture(t)
  const first = await cloud.catalog(id)
  assert.ok(first.scope)
  const second = cloud.saveKey({ profileId: null, label: 'Other profile', key: 'fixture-key-two' })
  server.respond = async () => outage()
  assert.deepEqual((await cloud.catalog(second.id)).models, [])
  assert.equal((await cloud.catalog(id)).cached, true)
  const started = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Response>()
  server.respond = async () => { started.resolve(); return pending.promise }
  const refresh = cloud.catalog(id)
  await started.promise
  cloud.saveKey({ profileId: id, label: 'First API profile', key: 'fixture-replacement' })
  pending.resolve(live())
  await assert.rejects(refresh, { issue: 'changed' })
  server.respond = async () => outage()
  const changed = await cloud.catalog(id)
  assert.notEqual(changed.scope, first.scope)
  assert.deepEqual(changed.models, [])
  assert.throws(() => cloud.resolve(id, model), { issue: 'cloudModel' })
})

test('OAuth cache stays bound to one registration and never survives revoked access', async t => {
  const { state, oauth } = await planFixture()
  const { cloud, server, id } = fixture(t, oauth)
  await cloud.catalog(id)
  const first = (await cloud.signIn(null, false)).profile.id
  state.client = 'oaiapp_fixture2'
  state.subject = randomUUID()
  const second = (await cloud.signIn(null, false)).profile.id
  server.respond = async () => outage()
  assert.deepEqual((await cloud.catalog(first)).models, [])
  server.respond = async () => Response.json({ models: [{ slug: model, visibility: 'list', context_window: 272000 }] })
  await cloud.catalog(first)
  server.respond = async () => outage()
  assert.deepEqual((await cloud.catalog(second)).models, [])
  assert.equal((await cloud.catalog(first)).cached, true)
  assert.equal(cloud.resolve(first, model).context, 272000)
  assert.equal(cloud.resolve(id, model).context, 700000)
  server.respond = async () => Response.json({ error: { code: 'token_revoked' } }, { status: 401 })
  const revoked = await cloud.catalog(first)
  assert.equal(revoked.issue, 'signInExpired')
  assert.deepEqual(revoked.models, [])
  assert.throws(() => cloud.resolve(first, model), { issue: 'signInExpired' })
})

test('valid removal, empty results and access denials supersede previous models even during later outages', async t => {
  const { cloud, server, id } = fixture(t)
  for (const [response, issue] of [
    [Response.json({ data: [{ id: 'gpt-4o' }] }), null],
    [Response.json({ data: [] }), 'catalog'],
    [Response.json({ data: [{ id: model, supports_streaming: false }] }), 'catalog'],
    [new Response(null, { status: 401 }), 'keyInvalid'],
    [new Response(null, { status: 403 }), 'apiDenied']
  ] as const) {
    server.respond = async () => live()
    await cloud.catalog(id)
    server.respond = async () => response
    const current = await cloud.catalog(id)
    assert.equal(current.issue, issue)
    assert.ok(!current.cached && !current.models.includes(model))
    server.respond = async () => outage()
    assert.ok(!(await cloud.catalog(id)).models.includes(model))
    assert.throws(() => cloud.resolve(id, model), { issue: 'cloudModel' })
  }
})
