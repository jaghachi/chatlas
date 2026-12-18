import test from 'node:test'
import assert from 'node:assert/strict'
import { Ollama, parseOllama } from '../src/main/providers/ollama'
import { type Transport } from '../src/main/providers/loopback'
import { Connections, type StreamEvent } from '../src/core/connections'
import { Fault } from '../src/core/errors'
import { Turns } from '../src/core/turns'
import { randomUUID } from 'node:crypto'
import { request, route, temporary } from './helpers'

async function* chunks(...values: (string | Buffer)[]) {
  for (const value of values) yield Buffer.from(value)
}
const token = (content: string, extra = {}) => JSON.stringify({ model: 'test:1:local', done: false,
  message: { role: 'assistant', content, thinking: 'HIDDEN', ...extra } })
const end = (reason?: string) => JSON.stringify({ done: true, done_reason: reason })
const valid = { name: 'test:1', model: 'test:1', digest: 'b'.repeat(64), size: 4000000 }
const details = { capabilities: ['completion'], model_info: { 'general.architecture': 'qwen2', 'qwen2.context_length': 32768 } }
const signal = () => new AbortController().signal

async function collect(iter: AsyncIterable<StreamEvent>) {
  const result: StreamEvent[] = []
  for await (const item of iter) result.push(item)
  return result
}

test('NDJSON: every split of UTF-8, several records, CRLF, empty lines, no trailing newline and duplicate terminal', async () => {
  const source = Buffer.from([token('a🤖'), token('π'), end('stop'), end('length')].join('\r\n\n'))
  const expected = [{ kind: 'text', text: 'a🤖', reportedModel: 'test:1:local' },
    { kind: 'text', text: 'π', reportedModel: 'test:1:local' },
    { kind: 'end', status: 'completed', reportedModel: 'test:1:local' }]
  for (let i = 0; i <= source.length; i++) {
    assert.deepEqual(await collect(parseOllama(chunks(source.subarray(0, i), source.subarray(i)))), expected)
  }
  assert.deepEqual(await collect(parseOllama(chunks(...Array.from(source, b => Buffer.from([b]))))), expected)
  const final = JSON.stringify({ message: { role: 'assistant', content: 'last' }, done: true, done_reason: 'stop' })
  assert.equal((await collect(parseOllama(chunks(final)))).length, 2)
})

test('NDJSON: missing done, limits and unknown stop reasons never count as success', async () => {
  for (const [last, status, failure] of [
    ['', 'interrupted', 'disconnected'], [end('length'), 'incomplete', 'length'],
    [end('load'), 'incomplete', 'reason'], [end(), 'incomplete', 'reason']
  ]) {
    const events = await collect(parseOllama(chunks(token('partial') + '\n' + last)))
    assert.deepEqual(events.at(-1), { kind: 'end', status, failure, reportedModel: 'test:1:local' })
  }
})

test('NDJSON errors, hostile bodies, malformed records and tool calls are sanitized', async () => {
  for (const [data, issue] of [
    ['{"error":"private error with payload"}', 'provider'],
    ['{"done":true,"remote_host":"example"}', 'remote'],
    ['{"done":false}', 'stream'], ['{"done":"true"}', 'stream'],
    ['{"done":false,"message":{"role":"system","content":"secret"}}', 'stream'],
    ['{"model":', 'stream'], ['null', 'stream'], [Buffer.of(0xff), 'stream'],
    [token('', { tool_calls: [{ private: 'x' }] }), 'tool'], [token('', { refusal: 'x' }), 'refused'],
    [token('x\0y'), 'stream'], [' '.repeat(1048577), 'stream']
  ] as const) {
    await assert.rejects(collect(parseOllama(chunks(data))), error => error instanceof Fault && error.issue === issue
      && !error.message.includes('private'))
  }
})

test('only installed local text models are offered, with no probe generations or fallback', async () => {
  const entries = [
    valid, { ...valid, name: 'a:cloud', model: 'a:cloud' }, { ...valid, name: 'a:b-cloud', model: 'a:b-cloud' },
    { ...valid, remote_host: 'example' }, { ...valid, remote_model: 'remote' },
    { ...valid, model: 'x' }, { ...valid, capabilities: ['embedding'] }, { ...valid, size: 0 },
    { ...valid, name: '../../test', model: '../../test' }, { name: 'incomplete' }
  ]
  const requests: string[] = []
  const transport: Transport = async (path, body) => {
    requests.push(path)
    if (path === '/api/tags') return chunks(JSON.stringify({ models: entries }))
    assert.deepEqual(body, { model: 'test:1:local' })
    return chunks(JSON.stringify({ ...details, serving_context_length: 4096, system: 'hello', template: '💡' }))
  }
  const model = new Ollama(transport)
  assert.deepEqual(await model.models(), ['test:1'])
  for (const name of ['a:cloud', 'a:b-cloud', 'xx:cloud:local', 'https://evil.test']) {
    await assert.rejects(model.inspect(name), { issue: 'remote' })
  }
  assert.deepEqual(requests, ['/api/tags'])
  await assert.rejects(model.inspect('missing:1'), { issue: 'missing' })
  const info = await model.inspect('test:1')
  assert.deepEqual(info, { context: 4096, reserve: 1024, overhead: 9, digest: valid.digest })
  assert.deepEqual(requests, ['/api/tags','/api/tags','/api/tags','/api/show'])
})

test('remote alias, incompatible model, unknown context and implicit model history blocked before dispatch', async () => {
  for (const [info, issue] of [
    [{ ...details, remote_host: 'cloud' }, 'remote'], [{ ...details, remote_model: 'x' }, 'remote'],
    [{ ...details, capabilities: ['embedding'] }, 'unsupported'],
    [{ ...details, model_info: {} }, 'unknownBudget'], [{ ...details, messages: [{ role: 'user' }] }, 'unsupported']
  ] as const) {
    const provider = new Ollama(async path => {
      assert.notEqual(path, '/api/chat')
      return chunks(JSON.stringify(path === '/api/tags' ? { models: [valid] } : info))
    })
    await assert.rejects(provider.inspect(valid.name), { issue })
  }
})

test('loopback request format pins execution, ordered input, non-truncation and cancellation signal', async () => {
  const input = [{ role: 'user' as const, content: 'hello' }]
  const s = signal()
  const provider = new Ollama(async (path, body, requestSignal) => {
    assert.equal(path, '/api/chat')
    assert.deepEqual(body, {
      model: 'test:1:local', messages: input, stream: true, think: false, truncate: false, shift: false,
      options: { num_ctx: route.context, num_predict: route.reserve }
    })
    assert.equal(requestSignal, s)
    return chunks(token('visible') + '\n' + end('stop'))
  })
  const events = await collect(provider.stream({ ...route, model: 'test:1' }, input, s))
  assert.equal(events.length, 2)
  assert.ok(!JSON.stringify(events).includes('HIDDEN'))
  await assert.rejects(collect(provider.stream({ ...route, profile: { ...route.profile, destination: 'https://example.com' } }, input, s)), { issue: 'profile' })
})

test('mid-stream errors on HTTP 200 leave visible text; a disconnected stream interrupts, never retries', async t => {
  const { id, store } = temporary(t)
  let count = 0
  const provider = new Ollama(async path => {
    if (path === '/api/tags') return chunks(JSON.stringify({ models: [valid] }))
    if (path === '/api/show') return chunks(JSON.stringify(details))
    count++
    return (async function* () {
      yield Buffer.from(token('visible') + '\n')
      if (count === 1) yield Buffer.from('{"error":"private body"}\n')
      else throw new Error('private body')
    })()
  })
  for (const expected of ['failed', 'interrupted']) {
    const done = Promise.withResolvers<void>()
    const turns = new Turns(store, new Connections(store, provider), change => {
      if (change.status === 'failed' || change.status === 'interrupted') done.resolve()
    })
    const req = { ...request(id), model: valid.name }
    const { stamp } = await turns.preview(req)
    await turns.start({ ...req, stamp, operationId: randomUUID() })
    await done.promise
    const message = store.read(id).messages.at(-1)!
    assert.equal(message.text, 'visible')
    assert.equal(message.status, expected)
    assert.equal(message.generation?.reportedModel, 'test:1:local')
    assert.ok(!JSON.stringify(message).includes('private'))
  }
  assert.equal(count, 2)
})

test('model list remains actionable if server goes away or the last model disappears', async t => {
  const { store } = temporary(t)
  const connection = new Connections(store, new Ollama(async () => { throw new Fault('offline') }))
  assert.equal((await connection.catalog('ollama')).issue, 'offline')
  const empty = new Connections(store, new Ollama(async () => chunks('{"models":[]}')))
  assert.equal((await empty.catalog('ollama')).issue, 'missing')
  assert.equal(store.profiles()[0]!.available, false)
})
