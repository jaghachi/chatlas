import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test, { type TestContext } from 'node:test'
import { configuredRoute } from '../src/core/capabilities'
import { Connections } from '../src/core/connections'
import { validate } from '../src/main/ipc/validate'
import { LMStudio } from '../src/main/providers/lmstudio'
import { Ollama } from '../src/main/providers/ollama'
import { temporary } from './helpers'

async function fixture(t: TestContext) {
  const state = { catalog: {} as object, status: 200, requests: [] as Record<string, unknown>[], headers: [] as unknown[] }
  const server = createServer(async (req, res) => {
    state.headers.push(req.headers.authorization ?? req.headers.cookie)
    if (req.method === 'GET' && req.url === '/api/v1/models') {
      return res.writeHead(state.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(state.catalog))
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    const parts: Buffer[] = []
    for await (const chunk of req) parts.push(chunk)
    const request = JSON.parse(Buffer.concat(parts).toString())
    state.requests.push(request)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ model: request.model,
      choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\n')
    res.end('data: {"choices":[],"usage":{"prompt_tokens":12}}\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { state, lm: new LMStudio(address.port) }
}

const id = 'sample/chat@Q4:2'
const instance = { id, config: { context_length: 65536 } }
const loaded = {
  type: 'llm', key: 'sample/chat', display_name: 'Example', max_context_length: 524288,
  capabilities: { trained_for_tool_use: false, vision: true,
    reasoning: { allowed_options: ['off','on'], default: 'off' } },
  loaded_instances: [instance]
}

test('LM Studio offers only loaded chat instances and checks their identity at dispatch', async t => {
  const { lm, state } = await fixture(t)
  state.catalog = { models: [
    loaded, loaded, { type: 'embedding', key: 'embedding' },
    { ...loaded, key: 'not-loaded', loaded_instances: [] },
    { ...loaded, key: 'image', output_modalities: ['image'] },
    { ...loaded, key: 'sk-private-key' }
  ] }
  const catalog = await lm.catalog()
  assert.equal(catalog.issue, 'malformedCatalog')
  assert.deepEqual(catalog.models, [id])
  assert.equal(catalog.names![id], 'Example')
  assert.equal(catalog.returned, 6)
  assert.equal(catalog.excluded!.length, 4)
  assert.ok(!JSON.stringify(catalog).includes('private'))
  const caps = catalog.capabilities![id]!
  assert.equal(caps.maxContext, 524288)
  assert.equal(caps.runtimeContext, 65536)
  assert.deepEqual(caps.advertisedEfforts, ['off', 'on'])
  assert.equal(caps.defaultEffort, 'off')
  assert.equal(caps.reasoning, 'fixed')
  assert.equal(caps.reasoningSource, 'catalog')
  assert.ok(caps.reasoningIdentity)
  assert.equal(caps.efforts, undefined)
  assert.equal(caps.vision, true)
  assert.equal(caps.tools, true, 'LM Studio provides default tool formatting even without native training')
  assert.equal(caps.structured, undefined)
  const found = await lm.resolve(id)
  assert.equal(found.context, 65536)
  assert.throws(() => configuredRoute(found, { context: 524288 }), { issue: 'tuning' })
  assert.throws(() => configuredRoute(found, { effort: 'on' }), { issue: 'tuning' })
  const route = configuredRoute(found, { limit: 4096, temperature: 0, topP: 0.25 })
  async function send() {
    const events = []
    for await (const event of lm.stream(route, [], new AbortController().signal)) events.push(event)
    return events
  }
  const events = await send()
  assert.deepEqual(events, [{ kind: 'text', text: 'ok' }, { kind: 'end', status: 'completed', inputTokens: 12 }])
  assert.deepEqual(state.requests, [{ model: id, messages: [], stream: true, stream_options: { include_usage: true },
    temperature: 0, top_p: 0.25, max_tokens: 4096 }])
  state.catalog = { models: [{ ...loaded, loaded_instances: [{ id, config: { context_length: 2048 } }] }] }
  await assert.rejects(send(), { issue: 'lmChanged' })
  state.catalog = { models: [] }
  await assert.rejects(send(), { issue: 'lmChanged' })
  assert.equal(state.requests.length, 1)
  assert.ok(state.headers.every(header => header === undefined))
})

test('LM Studio retains unknown and unsupported reasoning models and scopes diagnostics to the loaded variant', async t => {
  const { lm, state } = await fixture(t)
  state.catalog = { models: [{ ...loaded, capabilities: {} }] }
  const missing = (await lm.resolve(id)).capabilities!
  assert.equal(missing.reasoning, 'unknown')
  assert.equal(missing.reasoningSource, 'default')
  state.catalog = { models: [{ ...loaded, capabilities: { reasoning: false } }] }
  assert.equal((await lm.resolve(id)).capabilities!.reasoning, 'unsupported')
  state.catalog = { models: [{ ...loaded, selected_variant: 'other',
    capabilities: { reasoning: { allowed_options: ['on', 'on', 'new-level', null, 'sk-private'] } } }] }
  const next = (await lm.resolve(id)).capabilities!
  assert.notEqual(missing.reasoningIdentity, next.reasoningIdentity)
  assert.deepEqual(next.advertisedEfforts, ['on', 'new-level'])
  assert.equal(next.efforts, undefined)
})

test('LM Studio malformed or empty catalogs and missing context are actionable, the theoretical maximum is never a loaded size', async t => {
  const { lm, state } = await fixture(t)
  assert.equal((await lm.catalog()).issue, 'malformedCatalog')
  state.catalog = { models: [null] }
  assert.equal((await lm.catalog()).issue, 'malformedCatalog')
  state.catalog = { models: [] }
  assert.equal((await lm.catalog()).issue, 'lmEmpty')
  state.catalog = { models: [{ ...loaded, loaded_instances: [{ id, config: { context_length: -1 } }] }] }
  const found = await lm.resolve(id)
  assert.throws(() => configuredRoute(found), { issue: 'unknownBudget' })
  assert.equal(configuredRoute(found, { context: 8192 }).context, 8192)
  state.status = 401
  assert.equal((await lm.catalog()).issue, 'lmDenied')
})

test('LM Studio discovery validates IPC identifiers, retains a stale catalog on service failure, and clears on denial', async t => {
  const { state, lm } = await fixture(t)
  const { store } = temporary(t)
  const connections = new Connections(store, new Ollama(), undefined, undefined, lm)
  const profileId = 'lmstudio'
  validate('models', profileId)
  validate('budget', { profileId, model: id })
  assert.throws(() => validate('budget', { profileId, model: '../foo' }), { issue: 'lmChanged' })
  state.catalog = { models: [{ ...loaded, supports_top_p: false, supports_temperature: false }] }
  const catalog = await connections.catalog(profileId)
  assert.deepEqual(catalog.models, [id])
  assert.ok(catalog.refreshedAt)
  assert.equal((await connections.resolve(profileId, id)).context, 65536)
  await assert.rejects(connections.resolve(profileId, id, { topP: .5 }), { issue: 'tuning' })
  await assert.rejects(connections.resolve(profileId, id, { temperature: 1 }), { issue: 'tuning' })
  state.catalog = { models: [null, { ...loaded, loaded_instances: [{ id: 'new' }] }] }
  const partial = await connections.catalog(profileId)
  assert.equal(partial.issue, 'malformedCatalog')
  assert.deepEqual(partial.models, ['new'])
  assert.ok(partial.profile.available && !partial.cached)
  assert.equal(partial.refreshedAt, catalog.refreshedAt)
  state.catalog = { models: [null] }
  const cached = await connections.catalog(profileId)
  assert.ok(cached.cached)
  assert.deepEqual(cached.models, [id])
  assert.equal(cached.issue, 'malformedCatalog')
  assert.equal(cached.refreshedAt, catalog.refreshedAt)
  assert.equal(cached.profile.available, false)
  state.status = 403
  assert.equal((await connections.catalog(profileId)).issue, 'lmDenied')
  state.status = 503
  assert.deepEqual((await connections.catalog(profileId)).models, [])
})
