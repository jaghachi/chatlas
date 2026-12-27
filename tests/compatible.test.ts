import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import test, { type TestContext } from 'node:test'
import { configuredRoute } from '../src/core/capabilities'
import type { Profile } from '../src/core/contracts'
import { Fault } from '../src/core/errors'
import { Compatible } from '../src/main/providers/compatible'

const model = 'vendor/sample:Q4'
const entry = { object: 'model', id: model, max_model_len: 8192 }
async function collect<T>(stream: AsyncIterable<T>) {
  const events: T[] = []
  for await (const event of stream) events.push(event)
  return events
}

function profile(port: number, keyed = false): Profile {
  return { id: 'compatible:' + randomUUID(), provider: 'compatible', label: 'Local chat',
    authorization: keyed ? 'apiKey' : 'none', usage: 'Local', available: false, account: null,
    destination: 'http://127.0.0.1:' + port }
}

async function fixture(t: TestContext, key?: string) {
  const state = { key, headers: [] as (string | undefined)[], posts: [] as object[], status: 200,
    data: [entry] as unknown[], text: ['hello'] }
  const server = createServer(async (req, res) => {
    state.headers.push(req.headers.authorization)
    if (req.method === 'GET' && req.url === '/v1/models') {
      return res.writeHead(state.status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: state.data }))
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    state.posts.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const content of state.text) res.write('data: ' + JSON.stringify({ model, choices: [{ delta: { content } }] }) + '\n\n')
    res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const adapter = new Compatible(profile(address.port, !!key), async () => state.key)
  return { adapter, state }
}

test('Custom profiles only bind canonical numeric loopback destinations', () => {
  for (const destination of ['http://127.0.0.1:80', 'http://127.0.0.1:65536', 'http://127.0.0.1:08080',
    'https://127.0.0.1:8080', 'http://localhost:8080', 'http://127.0.0.1:8080/v1', 'http://example.org:8080']) {
    assert.throws(() => new Compatible({ ...profile(8080), destination }, async () => undefined), { issue: 'profile' })
  }
})

test('Custom discovery keeps only local text models and never returns raw server metadata or a reflected key', async t => {
  const key = 'sampleSecret'
  const { adapter, state } = await fixture(t, key)
  state.data = [{ ...entry, display_name: key }, entry, { id: 'manual' }, { id: key }, { id: 'sk-private' },
    { id: 'image', output_modalities: ['image'] }, { id: 'vectors', type: 'embedding' },
    { id: 'offline', supports_streaming: false }, { id: 'hosted', remote: true }, { id: 'hosted' },
    { id: 'wrong', supported_endpoints: ['/v1/responses'] }, { id: '../bad' }, null]
  const catalog = await adapter.catalog()
  assert.equal(catalog.issue, 'malformedCatalog')
  assert.deepEqual(catalog.models, [model, 'manual'])
  assert.ok(!JSON.stringify(catalog).includes(key))
  assert.ok(!JSON.stringify(catalog).includes('private'))
  assert.equal(catalog.capabilities?.[model]?.tools, false)
  assert.equal(catalog.capabilities?.[model]?.topK, false)
  const manual = await adapter.resolve('manual')
  assert.equal(configuredRoute(manual).context, 16_384)
  assert.equal(configuredRoute(manual, { context: 4096 }).context, 4096)
  await assert.rejects(adapter.resolve('hosted'), { issue: 'cloudModel' })
  state.data = []
  assert.equal((await adapter.catalog()).issue, 'catalog')
  state.status = 401
  assert.equal((await adapter.catalog()).issue, 'keyInvalid')
  state.key = undefined
  assert.equal((await adapter.catalog()).issue, 'keyRequired')
  assert.ok(state.headers.every(value => value === 'Bearer ' + key))
})

test('Custom model windows accept a maximum alone and choose the largest valid alias', async t => {
  const { adapter, state } = await fixture(t)
  state.data = [{ ...entry, context_length: 4096, n_ctx: 16384 },
    { id: 'max-only', max_context_length: 65536, max_input_tokens: 48000 }]
  assert.equal((await adapter.resolve(model)).context, 16384)
  const route = await adapter.resolve('max-only')
  assert.equal(route.context, 65536)
  assert.equal(route.maxInput, 48000)
})

test('Custom chat rechecks the selected model and guard before sending only reviewed text and supported settings', async t => {
  const { adapter, state } = await fixture(t)
  const route = configuredRoute(await adapter.resolve(model), { limit: 256, temperature: 0, topP: 0.5 })
  assert.equal(route.context, 8192)
  const input = [{ role: 'user' as const, content: 'hello', id: 'private' }]
  const send = (guard?: () => void) => collect(adapter.stream(route, input, new AbortController().signal, undefined, guard))
  assert.deepEqual(await send(), [{ kind: 'text', text: 'hello' }, { kind: 'end', status: 'completed', inputTokens: undefined }])
  await assert.rejects(send(() => { throw new Fault('denied') }), { issue: 'denied' })
  state.data = [{ ...entry, max_model_len: 4096 }]
  await assert.rejects(send(), { issue: 'changed' })
  state.data = []
  await assert.rejects(send(), { issue: 'cloudModel' })
  assert.deepEqual(state.posts, [{ model, messages: [{ role: 'user', content: 'hello' }],
    stream: true, max_tokens: 256, temperature: 0, top_p: 0.5 }])
  assert.ok(state.headers.every(value => value === undefined))
})

test('Custom profiles keep credentials separate and redact keys reflected across chat deltas', async t => {
  const { adapter, state } = await fixture(t, 'private-key')
  const other = await fixture(t, 'other-key')
  const route = await adapter.resolve(model)
  const signal = new AbortController().signal
  await assert.rejects(collect(other.adapter.stream(route, [], signal)), { issue: 'profile' })
  assert.equal(other.state.headers.length, 0)
  state.text = ['private-', 'key']
  const published: string[] = []
  await assert.rejects(async () => {
    for await (const event of adapter.stream(route, [], signal)) if (event.kind === 'text') published.push(event.text)
  }, { issue: 'cloudStream' })
  assert.deepEqual(published, [])
  assert.equal(state.posts.length, 1)
  assert.ok(state.headers.every(value => value === 'Bearer private-key'))
})
