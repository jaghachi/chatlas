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
import { catalogLifetime, configuredRoute, reasoningSource, reasoningState, validTuning } from '../src/core/capabilities'
import { Connections, LOCAL, type StudioConnection } from '../src/core/connections'
import { Turns } from '../src/core/turns'
import { validate } from '../src/main/ipc/validate'
import { request, route, temporary } from './helpers'
import { planFixture } from './plan'

const model = 'gpt-6.3-astra'
const live = () => Response.json({ data: [{ id: model, context_window: 700000, owned_by: 'private-owner' }] })
const outage = () => new Response('private-info', { status: 503 })
const unexpected = async () => assert.fail('Unexpected authorization request')

test('CW-01 the same slug on two independent connections keeps its own window when responses arrive in reverse order', async t => {
  const { id, cloud, server } = await fixture(t)
  const second = await cloud.saveKey({ profileId: null, label: 'Another account', key: 'fixture-key-two' })
  const first = Promise.withResolvers<Response>()
  server.respond = async (url, options) => {
    assert.equal(url, API + '/models')
    assert.equal(options.body, undefined)
    const token = new Headers(options.headers).get('Authorization')
    if (token === 'Bearer fixture-key-one') return first.promise
    assert.equal(token, 'Bearer fixture-key-two')
    return Response.json({ data: [{ id: model, context_window: 96000 }] })
  }
  const slow = cloud.catalog(id)
  await cloud.catalog(second.id)
  first.resolve(Response.json({ data: [{ id: model, context_window: 320000 }] }))
  await slow
  assert.equal((await cloud.resolve(second.id, model)).context, 96000)
  assert.equal((await cloud.resolve(id, model)).context, 320000)
})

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
  const { cloud, id, server } = await fixture(t)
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

async function fixture(t: TestContext, oauth = new OAuth(unexpected, unexpected)) {
  const db = temporary(t)
  const vault = Vault.sessionOnly(dirname(db.filename))
  const server = { respond: (async () => live()) as Transport }
  const responses = new Responses((url, init) => server.respond(url, init))
  const connect = (store: typeof db.store) => {
    const cloud = new OpenAIConnections(store, vault, responses, new Accounts(store, vault, oauth))
    t.after(() => cloud.close())
    return cloud
  }
  const cloud = connect(db.store)
  const { id } = await cloud.saveKey({ profileId: null, label: 'First API profile', key: 'fixture-key-one' })
  return { cloud, id, server, filename: db.filename, reopen: () => { cloud.close(); return connect(db.reopen()) } }
}

test('a live catalog with missing effort metadata uses recent evidence before the registry without renewing it', async t => {
  const { cloud, server, id } = await fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  server.respond = async () => Response.json({ data: [{ id: model, context_window: 600000,
    supported_reasoning_levels: ['future', 'high'], default_reasoning_level: 'future' }] })
  const original = await cloud.catalog(id)
  assert.equal(reasoningSource(original.capabilities![model]!), 'catalog')
  now += 12000
  server.respond = async () => live()
  const next = await cloud.catalog(id)
  const c = next.capabilities![model]!
  assert.ok(!next.cached)
  assert.equal(c.providerContext, 700000)
  assert.equal(reasoningSource(c), 'cache')
  assert.equal(c.reasoningAt, original.refreshedAt)
  assert.deepEqual(c.efforts, ['future', 'high'])
  assert.equal(c.defaultEffort, 'future')
  assert.ok(!c.fallback?.includes('efforts'))
  const fresh = await cloud.resolve(id, model)
  assert.equal(configuredRoute(fresh, { effort: 'future' }).context, 700000)
  const second = await cloud.saveKey({ profileId: null, label: 'Separate key', key: 'isolated-key' })
  assert.equal(reasoningSource((await cloud.catalog(second.id)).capabilities![model]!), 'registry')
  now = original.refreshedAt! + catalogLifetime
  assert.equal((await cloud.resolve(id, model)).efforts, undefined)
  const expired = (await cloud.catalog(id)).capabilities![model]!
  assert.equal(reasoningSource(expired), 'registry')
  assert.ok(!expired.efforts!.includes('future'))
  server.respond = async () => Response.json({ data: [{ id: model, supports_reasoning: false }] })
  const disabled = (await cloud.catalog(id)).capabilities![model]!
  assert.equal(reasoningState(disabled), 'unsupported')
  assert.deepEqual(validTuning(disabled, { effort: 'high' }), {})
})

test('OAuth Codex rejection is scoped, never replayed or billed to the configured API key, and survives outage', async t => {
  const { oauth } = await planFixture()
  const { cloud, server, id } = await fixture(t, oauth)
  const slug = 'codex-next'
  const plan = (await cloud.signIn(null, false)).profile.id
  const calls: string[] = []
  const delivered: { model: string; reasoning?: unknown }[] = []
  server.respond = async (url, init) => {
    calls.push(url)
    if (url.endsWith('/models')) return Response.json({ models: [
      { slug, visibility: 'list', context_window: 350000, supported_reasoning_levels: ['future', 'low'] },
      { slug: 'other', visibility: 'list', context_window: 100000, supported_reasoning_levels: ['future', 'high'] }
    ] })
    delivered.push(JSON.parse(String(init.body)))
    return Response.json({ error: { code: 'unsupported_value', param: 'reasoning.effort', message: 'private' } }, { status: 400 })
  }
  const catalog = await cloud.catalog(plan)
  assert.deepEqual(catalog.models, [slug, 'other'])
  const target = configuredRoute(await cloud.resolve(plan, slug), { effort: 'future' })
  assert.equal(target.profile.authorization, 'oauth')
  await assert.rejects(cloud.stream(target, [{ role: 'user', content: 'test' }],
    new AbortController().signal).next(), { issue: 'reasoningRejected' })
  assert.deepEqual(calls, [API + '/models', API + '/responses'])
  assert.equal(delivered[0]?.model, slug)
  assert.deepEqual(delivered[0]?.reasoning, { effort: 'future' })
  assert.equal((await cloud.resolve(plan, slug)).capabilities?.reasoningSource, 'rejected')
  assert.deepEqual((await cloud.resolve(plan, slug)).efforts, [])
  assert.deepEqual((await cloud.resolve(plan, 'other')).efforts, ['future', 'high'])
  assert.equal(configuredRoute(await cloud.resolve(plan, slug)).tuning, undefined)
  await assert.rejects(cloud.resolve(id, slug), { issue: 'cloudModel' })
  server.respond = async () => outage()
  const cached = await cloud.catalog(plan)
  assert.ok(cached.cached)
  assert.equal(cached.capabilities![slug]?.reasoningSource, 'rejected')
  assert.ok(!JSON.stringify(cached).includes('private'))
  server.respond = async () => Response.json({ models: [{ slug, visibility: 'list', context_window: 350000,
    supported_reasoning_levels: ['new', 'low'] }] })
  assert.deepEqual((await cloud.catalog(plan)).capabilities![slug]?.efforts, ['new','low'])
})

test('local detail cache requires the same model digest, provider and inference endpoint', t => {
  const { store } = temporary(t)
  const profile = route.profile
  const id = route.model
  const caps = { endpoint: 'ollama', reasoning: 'configurable', reasoningSource: 'detail',
    reasoningIdentity: 'digest-one', efforts: ['false','true'], booleanEfforts: ['false','true'] } as const
  store.recordCatalog({ profile, issue: null, models: [id], capabilities: { [id]: {
    ...caps, efforts: [...caps.efforts], booleanEfforts: [...caps.booleanEfforts] } } })
  const base = { ...route, capabilities: { endpoint: 'ollama' as const, reasoningIdentity: 'digest-one' } }
  const resolved = store.localReasoning(base)
  assert.deepEqual(resolved.capabilities?.booleanEfforts, ['false','true'])
  assert.equal(resolved.capabilities?.reasoningSource, 'cache')
  for (const changed of [
    { ...base, model: 'other' },
    { ...base, capabilities: { ...base.capabilities, reasoningIdentity: 'digest-two' } },
    { ...base, capabilities: { ...base.capabilities, endpoint: 'chat' as const } },
    { ...base, profile: { ...profile, destination: profile.destination + '/different' } }
  ]) assert.equal(store.localReasoning(changed).capabilities?.efforts, undefined)
  const fixed = { ...base, capabilities: { ...base.capabilities, reasoning: 'fixed' as const } }
  assert.equal(store.localReasoning(fixed).capabilities?.reasoning, 'fixed')
})

test('model pagination deduplicates across pages and rejects incomplete or looping pages', async t => {
  const { cloud, server, id } = await fixture(t)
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

test('a malformed sibling cannot mask a new model or restore a hidden model, even during a later outage', async t => {
  const { oauth } = await planFixture()
  const { cloud, server } = await fixture(t, oauth)
  const id = (await cloud.signIn(null, false)).profile.id
  const visible = (slug: string) => ({ slug, visibility: 'list', supported_reasoning_levels: ['low', 'high'] })
  server.respond = async () => Response.json({ models: [visible('codex-a'), visible('b'), visible('c')] })
  const original = await cloud.catalog(id)
  server.respond = async () => Response.json({ models: [
    { slug: 'codex-a', visibility: 'hide' }, null, visible('codex-new'), { ...visible('b'), supports_reasoning: false }
  ] })
  const partial = await cloud.catalog(id)
  assert.equal(partial.issue, 'malformedCatalog')
  assert.deepEqual(partial.models, ['codex-new', 'b'])
  await assert.rejects(cloud.resolve(id, 'codex-a'), { issue: 'cloudModel' })
  server.respond = async () => outage()
  const cached = await cloud.catalog(id)
  assert.ok(cached.cached)
  assert.equal(cached.refreshedAt, original.refreshedAt)
  assert.deepEqual(cached.models, ['b', 'c'])
  assert.deepEqual((await cloud.resolve(id, 'b')).efforts, [])
})

test('catalog survives reopening, outage, malformed metadata and a bounded timeout without extending freshness', async t => {
  const f = await fixture(t)
  const good = await f.cloud.catalog(f.id)
  assert.ok(good.refreshedAt)
  const cloud = f.reopen()
  for (const response of [outage(), new Response('{'), Response.json({ data: [null] })]) {
    f.server.respond = async () => response
    const cached = await cloud.catalog(f.id)
    assert.equal(cached.issue, response.ok ? 'malformedCatalog' : 'cloudBusy')
    assert.equal(cached.cached, true)
    assert.equal(cached.refreshedAt, good.refreshedAt)
    assert.equal((await cloud.resolve(f.id, model)).context, 700000)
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
  await assert.rejects(cloud.resolve(f.id, model), { issue: 'expiredCatalog' })
  const expired = await cloud.catalog(f.id)
  assert.deepEqual(expired.models, [])
  await assert.rejects(cloud.resolve(f.id, model), { issue: 'cloudModel' })
})

test('corrupt persisted metadata is ignored and the next valid discovery repairs it', async t => {
  const { cloud, server, filename, id } = await fixture(t)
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

test('a slow catalog response cannot replace a newer selection or its saved reasoning levels', async t => {
  const { cloud, server, id } = await fixture(t)
  const started = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Response>()
  server.respond = async () => { started.resolve(); return pending.promise }
  const slow = cloud.catalog(id)
  await started.promise
  server.respond = async () => Response.json({ data: [
    { id: 'Nouveau:2', supported_endpoints: ['responses'], supported_reasoning_efforts: ['high+', 'deep:v2'] }
  ] })
  assert.deepEqual((await cloud.catalog(id)).models, ['Nouveau:2'])
  pending.resolve(live())
  await assert.rejects(slow, { issue: 'changed' })
  assert.deepEqual((await cloud.resolve(id, 'Nouveau:2')).efforts, ['high+', 'deep:v2'])
  server.respond = async () => outage()
  assert.deepEqual((await cloud.catalog(id)).models, ['Nouveau:2'])
})

test('API key replacement isolates cached limits and invalidates in-flight lookups', async t => {
  const { cloud, server, id } = await fixture(t)
  const first = await cloud.catalog(id)
  assert.ok(first.scope)
  const second = await cloud.saveKey({ profileId: null, label: 'Other profile', key: 'fixture-key-two' })
  server.respond = async () => outage()
  assert.deepEqual((await cloud.catalog(second.id)).models, [])
  assert.equal((await cloud.catalog(id)).cached, true)
  const started = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Response>()
  server.respond = async () => { started.resolve(); return pending.promise }
  const refresh = cloud.catalog(id)
  await started.promise
  await cloud.saveKey({ profileId: id, label: 'First API profile', key: 'fixture-replacement' })
  pending.resolve(live())
  await assert.rejects(refresh, { issue: 'changed' })
  server.respond = async () => outage()
  const changed = await cloud.catalog(id)
  assert.notEqual(changed.scope, first.scope)
  assert.deepEqual(changed.models, [])
  await assert.rejects(cloud.resolve(id, model), { issue: 'cloudModel' })
})

test('OAuth cache stays bound to one registration and never survives revoked access', async t => {
  const { state, oauth } = await planFixture()
  const { cloud, server, id } = await fixture(t, oauth)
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
  assert.equal((await cloud.resolve(first, model)).context, 272000)
  assert.equal((await cloud.resolve(id, model)).context, 700000)
  server.respond = async () => Response.json({ error: { code: 'token_revoked' } }, { status: 401 })
  const revoked = await cloud.catalog(first)
  assert.equal(revoked.issue, 'signInExpired')
  assert.deepEqual(revoked.models, [])
  await assert.rejects(cloud.resolve(first, model), { issue: 'signInExpired' })
})

test('valid removal, empty results and access denials supersede previous models even during later outages', async t => {
  const { cloud, server, id } = await fixture(t)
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
    await assert.rejects(cloud.resolve(id, model), { issue: 'cloudModel' })
  }
})

test('P1 two registered instances of one local provider isolate metadata, authentication, routes and dispatch', async t => {
  const { store, id } = temporary(t)
  const calls: string[] = []
  const local = { models: async () => [], inspect: async () => route, async *stream() { assert.fail('Wrong adapter') } }
  const runtime = (port: number, context: number, authorization: 'none' | 'apiKey') => {
    const profile = { ...LOCAL, id: randomUUID(), label: 'Runtime ' + port, authorization,
      destination: 'http://127.0.0.1:' + port, available: true }
    store.saveProfile(profile, authorization === 'none' ? null : randomUUID())
    const connection: StudioConnection = {
      profile: () => profile,
      catalog: async () => ({ profile, issue: null, models: [model], capabilities: { [model]: { providerContext: context } } }),
      resolve: async () => ({ ...route, profile, model, context, capabilities: { providerContext: context } }),
      async *stream() {
        calls.push(profile.id)
        yield { kind: 'text', text: 'OK' }
        yield { kind: 'end', status: 'completed' }
      }
    }
    return connection
  }
  const first = runtime(9001, 32000, 'none')
  const other = runtime(9002, 64000, 'apiKey')
  const connections = new Connections(store, local, undefined, first, other)
  const turns = new Turns(store, connections, () => {})
  t.after(() => turns.shutdown())
  for (const client of [first, other]) {
    const profileId = client.profile().id
    validate('models', profileId)
    const catalog = await connections.catalog(profileId)
    const input = { ...request(id), profileId, model }
    const preview = await turns.preview(input)
    assert.equal(preview.route.context, catalog.capabilities![model]!.providerContext)
    const action = { ...input, operationId: randomUUID(), stamp: preview.stamp, confirmed: true as const }
    validate('start', action)
    await turns.start(action)
    await t.waitFor(() => assert.ok(!store.hasOpen(id)))
  }
  assert.deepEqual(calls, [first.profile().id, other.profile().id])
  first.catalog = other.catalog
  await assert.rejects(connections.catalog(first.profile().id), { issue: 'profile' })
  const crossed = { ...await other.resolve(model), profile: { ...other.profile(), id: first.profile().id } }
  first.resolve = async () => crossed
  await assert.rejects(connections.resolve(first.profile().id, model), { issue: 'profile' })
  assert.throws(() => connections.stream(crossed, [], new AbortController().signal), { issue: 'profile' })
  assert.equal(calls.length, 2)
})
