import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import test from 'node:test'
import { Connections, type StreamEvent } from '../src/core/connections'
import type { Input, Issue, TurnRequest } from '../src/core/contracts'
import { Turns } from '../src/core/turns'
import { Vault } from '../src/main/credentials/vault'
import { Accounts } from '../src/main/credentials/accounts'
import { validate } from '../src/main/ipc/validate'
import { API } from '../src/main/providers/http'
import { Ollama } from '../src/main/providers/ollama'
import { OpenAIConnections } from '../src/main/providers/openai'
import { Responses } from '../src/main/providers/responses'
import { request, temporary } from './helpers'
import { planFixture } from './plan'

test('model catalogs retain supported reasoning levels and explicit empty choices', async () => {
  const signal = new AbortController().signal
  const responses = new Responses(async () => Response.json({
    data: [{ id: 'gpt-5-mini' }, { id: 'gpt-4o' }],
    models: [
      { slug: 'gpt-5-mini', visibility: 'list', display_name: 'Mini',
        supported_reasoning_levels: [{ effort: 'high' }, { effort: 'low' }, { effort: 'other' }] },
      { slug: 'gpt-5', visibility: 'list', display_name: 'Standard', supported_reasoning_efforts: [] }
    ]
  }))
  const api = await responses.models('fixture', signal)
  assert.deepEqual(api.find(m => m.id === 'gpt-5-mini')?.efforts, ['minimal', 'low', 'medium', 'high'])
  assert.deepEqual(api.find(m => m.id === 'gpt-4o')?.efforts, [])
  assert.deepEqual((await responses.models('fixture', signal, true)).map(m => m.efforts), [['high', 'low', 'other'], []])
})

const sessionOnly = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'basic_text',
  async encryptStringAsync(): Promise<never> { throw new Error('Unsafe backend') },
  async decryptStringAsync(): Promise<never> { throw new Error('Unsafe backend') }
}
const frame = (type: string, data: object) =>
  'event: ' + type + '\r\ndata: ' + JSON.stringify({ type, ...data }) + '\r\n\r\n'
const delta = (text: string) => frame('response.output_text.delta', { delta: text })
const done = (text: string, refusal = false) => frame('response.completed', {
  response: { model: 'gpt-5-mini', status: 'completed', output: [
    { type: 'reasoning', summary: ['hidden'] },
    { type: 'message', role: 'assistant', content: [refusal ? { type: 'refusal', refusal: text } : { type: 'output_text', text }] }
  ] }
})
function stream(source: string) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const byte of Buffer.from(source)) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    }
  }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

async function collect(source: AsyncIterable<StreamEvent>) {
  const events: StreamEvent[] = []
  for await (const event of source) events.push(event)
  return events
}

test('one list request discovers compatible future models without per-model or inference probes', async () => {
  const calls: string[] = []
  const responses = new Responses(async (url, init) => {
    calls.push(init.method + ' ' + url)
    return Response.json({
      data: [{ id: 'unverified' }, { id: 'next-codex', supports_responses: true }],
      models: [{ slug: 'codex-preview', visibility: 'list' }, { slug: 'hidden', visibility: 'hide' }]
    })
  })
  const signal = new AbortController().signal
  const api = await responses.discover('fixture', signal, false)
  const plan = await responses.discover('fixture', signal, true)
  assert.deepEqual(api.choices.map(m => m.id), ['next-codex'])
  assert.deepEqual(plan.choices.map(m => m.id), ['codex-preview'])
  assert.deepEqual(calls, ['GET ' + API + '/models', 'GET ' + API + '/models'])
})

test('only explicit effort rejections invalidate effort, never retry or disclose private error text', async () => {
  const signal = new AbortController().signal
  const errors: [string, string, boolean, boolean, Issue][] = [
    ['unsupported_value', 'reasoning.effort', false, true, 'reasoningRejected'],
    ['unsupported_parameter', 'reasoning', false, true, 'reasoningRejected'],
    ['subscription_sharing_unsupported_capability', 'reasoning.effort', true, true, 'reasoningRejected'],
    ['subscription_sharing_unsupported_capability', 'model', true, true, 'cloudModel'],
    ['subscription_sharing_unsupported_capability', 'reasoning.effort', true, false, 'planFeature'],
    ['unsupported_value', 'reasoning.effort', false, false, 'cloudError'],
    ['invalid_request_error', 'temperature', false, true, 'cloudError'],
    ['server_error', 'reasoning.effort', false, true, 'cloudBusy']
  ]
  for (const [code, param, plan, explicit, issue] of errors) {
    const error = { code, param, message: 'private error about reasoning.effort' }
    for (const reply of [
      Response.json({ error }, { status: 400 }),
      stream(frame('response.failed', { response: { error } })),
      stream(frame('error', error))
    ]) {
      const calls: unknown[] = []
      const responses = new Responses(async (_, init) => {
        calls.push(JSON.parse(String(init.body)).reasoning)
        return reply
      })
      const events = collect(responses.stream('fixture', 'future', [], signal, plan,
        explicit ? { effort: 'next-level' } : {}))
      if (reply.ok) {
        const result = await events
        const last = result.at(-1)
        assert.ok(last?.kind === 'end' && last.status === 'failed')
        assert.equal(last.failure, issue)
        assert.ok(!JSON.stringify(result).includes('private'))
      } else await assert.rejects(events, { issue })
      assert.deepEqual(calls, [explicit ? { effort: 'next-level' } : undefined])
    }
  }
})

test('reported model preserves valid future namespaces and rejects reflected credentials', async () => {
  const token = 'fixture-opaque-credential'
  for (const model of ['vendor/next-codex:rev+2', token, 'sk-private']) {
    const responses = new Responses(async () => stream(frame('response.completed', {
      response: { status: 'completed', model, output: [message('ok')] }
    })))
    const result = await collect(responses.stream(token, 'future', [], new AbortController().signal))
    assert.equal(result.at(-1)?.reportedModel, model.startsWith('vendor/') ? model : undefined)
  }
})

test('Responses SSE across byte boundaries, terminal reconciliation and sanitized errors', async () => {
  const prefix = frame('response.reasoning_text.delta', { delta: 'hidden' }) + delta('π🤖')
  const cases: [string, string, Issue | undefined][] = [
    [prefix + done('π🤖!') + done('duplicate'), 'π🤖!', undefined],
    [done('final only'), 'final only', undefined],
    [prefix + frame('response.failed', { response: { error: { code: 'insufficient_quota', message: 'private' } } }), 'π🤖', 'quota'],
    [prefix + frame('error', { code: 'rate_limit_exceeded' }), 'π🤖', 'rate'],
    [prefix + frame('response.incomplete', { response: { status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' } } }), 'π🤖', 'length'],
    [prefix + 'data: [DONE]\n\n', 'π🤖', 'disconnected'],
    [prefix + 'data: {"type":', 'π🤖', 'disconnected'],
    [frame('response.refusal.delta', { delta: 'No' }) + done('No', true), 'No', 'refused'],
    [done(''), '', 'empty'],
    [frame('response.completed', { response: { status: 'completed', output: [{ type: 'function_call' }] } }), '', 'tool']
  ]
  const signal = new AbortController().signal
  for (const [data, text, issue] of cases) {
    const responses = new Responses(async () => stream(data))
    const events = await collect(responses.stream('fixture', 'gpt-5-mini', [], signal))
    assert.equal(events.map(e => e.kind === 'text' ? e.text : '').join(''), text)
    const last = events.at(-1)
    assert.ok(last?.kind === 'end')
    assert.equal(last.failure, issue)
    assert.equal(last.status === 'completed', !issue)
    assert.ok(!JSON.stringify(events).includes('private'))
  }
  for (const data of [prefix + 'data: malformed\n\n', prefix + done('inconsistent')]) {
    const responses = new Responses(async () => stream(data))
    await assert.rejects(async () => {
      for await (const _ of responses.stream('fixture', 'gpt-5-mini', [], signal)) { /* consume */ }
    }, { issue: 'cloudStream' })
  }
  for (const [status, issue] of [[401, 'keyInvalid'], [403, 'apiDenied'], [404, 'cloudModel'], [429, 'rate']] as const) {
    const responses = new Responses(async () => Response.json({ detail: 'private' }, { status }))
    await assert.rejects(responses.models('fixture', signal), { issue })
  }
})

async function planStream(source: string, contentType: string | null = null, plan = true) {
  const responses = new Responses(async () => {
    const response = stream(source)
    if (contentType === null) response.headers.delete('content-type')
    else response.headers.set('content-type', contentType)
    return response
  })
  const events: StreamEvent[] = []
  for await (const event of responses.stream('fixture', 'gpt-6.3-astra', [], new AbortController().signal, plan)) {
    events.push(event)
  }
  const last = events.at(-1)
  assert.ok(last?.kind === 'end')
  return { text: events.map(e => e.kind === 'text' ? e.text : '').join(''), ...last }
}

const itemDone = (output_index: number, item: object) => frame('response.output_item.done', { output_index, item })
const message = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
const planDone = frame('response.completed', { response: { status: 'completed', model: 'gpt-6.3-astra', output: [] } })

test('ChatGPT plan accepts headerless SSE but still requires valid events and a terminal completion', async () => {
  assert.equal((await planStream(delta('ok') + done('ok'))).status, 'completed')
  assert.equal((await planStream(delta('partial') + 'data: [DONE]\n\n')).status, 'interrupted')
  assert.equal((await planStream(frame('response.failed', {
    response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } }
  }))).failure, 'planLimit')
  await assert.rejects(planStream(done('ok'), null, false), { issue: 'cloudStream' })
  await assert.rejects(planStream(done('ok'), 'text/html'), { issue: 'cloudStream' })
  await assert.rejects(planStream('data: malformed\n\n'), { issue: 'cloudStream' })
  await assert.rejects(planStream(delta('partial') + done('different')), { issue: 'cloudStream' })
})

test('ChatGPT plan reconciles output items and deltas when the completed response has no snapshot', async () => {
  const content = itemDone(0, { type: 'reasoning', summary: ['hidden'] }) +
    delta('π') + frame('response.metadata', {}) + itemDone(1, message('π🤖'))
  const reply = await planStream(content + planDone, 'text/event-stream')
  assert.equal(reply.status, 'completed')
  assert.equal(reply.reportedModel, 'gpt-6.3-astra')
  assert.equal(reply.text, 'π🤖')
  assert.equal((await planStream(content + done('π🤖'))).text, 'π🤖')
  assert.equal((await planStream(delta('ok') + planDone)).text, 'ok')
  assert.equal((await planStream(itemDone(0, message('item only')) + planDone)).text, 'item only')
  assert.equal((await planStream(itemDone(1, message('B')) + itemDone(0, message('A')) + planDone)).text, 'AB')
  const partial = await planStream(delta('A') + itemDone(0, message('A')) + delta('B') +
    frame('response.incomplete', { response: { status: 'incomplete', output: [], incomplete_details: { reason: 'max_output_tokens' } } }))
  assert.equal(partial.text, 'AB')
  assert.equal(partial.failure, 'length')
  assert.equal((await planStream(itemDone(0, message('unfinished')))).status, 'interrupted')
  assert.equal((await planStream(planDone)).failure, 'empty')
  assert.equal((await planStream(itemDone(0, { type: 'function_call' }) + planDone)).failure, 'tool')
  const refusal = itemDone(0, { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'No' }] })
  assert.equal((await planStream(refusal + planDone)).failure, 'refused')
  await assert.rejects(planStream(delta('a') + itemDone(0, message('b')) + planDone), { issue: 'cloudStream' })
  await assert.rejects(planStream(delta('a') + planDone, 'text/event-stream', false), { issue: 'cloudStream' })
})

test('actual serializers keep preview, input IDs and branches identical across connections', async t => {
  const { store, id, filename, reopen } = temporary(t)
  const vault = await Vault.open(dirname(filename), sessionOnly, 'linux')
  assert.equal(vault.mode, 'session')
  const key = randomUUID()
  const { oauth, state } = await planFixture()
  const calls: Input[][] = []
  let lookups = 0
  let reply = ''
  const local = new Ollama(async (path, body) => {
    async function* bytes(value: object) { yield Buffer.from(JSON.stringify(value)) }
    if (path === '/api/tags') return bytes({ models: [{ name: 'test:1', size: 1, digest: 'a'.repeat(64) }] })
    if (path === '/api/ps') return bytes({ models: [] })
    if (path === '/api/show') return bytes({ capabilities: ['completion'], serving_context_length: 8192 })
    calls.push((body as { messages: Input[] }).messages)
    return bytes({ done: true, done_reason: 'stop', message: { role: 'assistant', content: reply } })
  })
  const transport = new Responses(async (url, init) => {
    assert.equal(init.redirect, 'error')
    const auth = new Headers(init.headers).get('authorization')
    const plan = auth === 'Bearer ' + state.access
    assert.ok(plan || auth === 'Bearer ' + key)
    if (url === API + '/models') {
      assert.equal(init.method, 'GET')
      lookups++
      if (plan) return Response.json({ models: [
        { slug: 'gpt-6.2-sol', display_name: 'Sol', visibility: 'list', context_window: 500000 },
        { slug: 'gpt-5-mini', display_name: 'Hidden', visibility: 'hide' },
        { slug: 'gpt-6.1-sol', display_name: 'Earlier', visibility: 'list' }
      ] })
      return Response.json({ data: ['gpt-5-mini', 'gpt-4o-audio', 'unknown', 'text-embedding-3-small'].map(id => ({ id })) })
    }
    assert.equal(url, API + '/responses')
    assert.equal(init.method, 'POST')
    const body = JSON.parse(String(init.body))
    assert.deepEqual(body, { model: plan ? 'gpt-6.2-sol' : 'gpt-5-mini', input: body.input, stream: true, store: false })
    if (plan) assert.ok(body.input.every((m: Input) => m.role !== 'system'))
    // Normalize the plan-only instruction role for comparison to the preview.
    calls.push(body.input.map((m: { role: string; content: string }) =>
      m.role === 'developer' ? { ...m, role: 'system' } : m))
    if (plan) {
      const response = stream(delta(reply) + itemDone(0, message(reply)) + done(reply))
      response.headers.delete('content-type')
      return response
    }
    return stream(delta(reply) + done(reply))
  })
  const accounts = new Accounts(store, vault, oauth)
  const cloud = new OpenAIConnections(store, vault, transport, accounts)
  const connections = new Connections(store, local, cloud)
  const turns = new Turns(store, connections, () => {})
  const api = await cloud.saveKey({ profileId: null, label: 'Work', key })
  assert.deepEqual((await connections.catalog(api.id)).models, ['gpt-5-mini'])
  assert.equal(lookups, 1)
  assert.equal(calls.length, 0)
  assert.ok(!JSON.stringify(connections.profiles()).includes(key))
  const ids = new Map<string, string>()
  const texts = new Map<string, string>()
  async function step(profileId: string, target: string, prompt: string, answer: string,
                      action: TurnRequest['action'], expected: string[]) {
    const remote = profileId !== 'ollama'
    const model = remote ? profileId === api.id ? 'gpt-5-mini' : 'gpt-6.2-sol' : 'test:1'
    if (!texts.has(prompt)) texts.set(prompt, randomUUID())
    reply = randomUUID()
    texts.set(answer, reply)
    const req = { ...request(id, ids.get(target) ?? null, action === 'answer' ? '' : texts.get(prompt)!, action), profileId, model }
    const before = calls.length
    const preview = await turns.preview(req)
    const operationId = randomUUID()
    const send = { ...req, operationId, stamp: preview.stamp, ...(remote ? { confirmed: true as const } : {}) }
    validate('start', send)
    const ref = await turns.start(send)
    assert.deepEqual(await turns.start(send), ref)
    await t.waitFor(() => assert.equal(store.hasOpen(id), false))
    const attempt = store.byOperation(operationId)!
    assert.equal(attempt.status, 'completed')
    assert.equal(calls.length, before + 1)
    ids.set(prompt, attempt.promptId)
    ids.set(answer, ref.answerId)
    assert.deepEqual(attempt.inputIds, expected.map(label => ids.get(label)))
    assert.deepEqual(attempt.inputIds, preview.messages.map(m => m.id ?? attempt.promptId))
    assert.deepEqual(calls.at(-1), preview.messages.map(({ role, content }) => ({ role, content })))
    assert.deepEqual(calls.at(-1)!.map(m => m.content), expected.map(label => texts.get(label)))
    assert.ok(!JSON.stringify(attempt).includes(key))
  }
  await step('ollama', '', 'U1', 'A1', 'continue', ['U1'])
  const req = { ...request(id, ids.get('U1')!, '', 'answer'), profileId: api.id, model: 'gpt-5-mini' }
  const decline = await turns.preview(req)
  const unconfirmed = { ...req, stamp: decline.stamp, operationId: randomUUID() }
  assert.throws(() => validate('start', unconfirmed))
  await assert.rejects(turns.start(unconfirmed), { issue: 'consent' })
  turns.decline(decline.stamp)
  await assert.rejects(turns.start({ ...unconfirmed, confirmed: true }), { issue: 'consent' })
  assert.equal(lookups, 1)
  assert.equal(calls.length, 1)
  await step(api.id, 'U1', 'U1', 'A2', 'answer', ['U1'])
  const { profile } = await cloud.signIn(null, false)
  const catalog = await connections.catalog(profile.id)
  assert.deepEqual(catalog.models, ['gpt-6.2-sol', 'gpt-6.1-sol'])
  assert.equal(catalog.names?.['gpt-6.2-sol'], 'Sol')
  await step(profile.id, 'A1', 'U2', 'A3', 'continue', ['U1', 'A1', 'U2'])
  await step(api.id, 'U2', 'U2', 'A4', 'answer', ['U1', 'A1', 'U2'])
  await step('ollama', 'A2', 'U3', 'A5', 'continue', ['U1', 'A2', 'U3'])
  await step(api.id, 'U2', 'U2prime', 'A6', 'edit', ['U1', 'A1', 'U2prime'])
  for (const [profileId, model] of [[api.id, 'gpt-5-mini'], [profile.id, 'gpt-6.2-sol']] as const) {
    const handoff = { ...request(id, ids.get('A2')!, 'Compare both answers'), profileId, model,
      contextIds: ['U1','A1','A2'].map(label => ids.get(label)!) }
    const view = store.read(id).view
    store.saveView(id, { ...view, pinned: [ids.get('A3')!] })
    const preview = await turns.preview(handoff)
    const start = { ...handoff, operationId: randomUUID(), stamp: preview.stamp, confirmed: true as const }
    validate('start', start)
    await turns.start(start)
    await t.waitFor(() => assert.equal(store.hasOpen(id), false))
    assert.deepEqual(calls.at(-1), preview.messages.map(({ role, content }) => ({ role, content })))
    assert.equal(calls.at(-1)![0]!.role, 'system')
    const guide = calls.at(-1)![0]!.content
    assert.match(guide, /Message 2 in the numbered conversation tree is selected/)
    assert.match(guide, /Message 4 in the numbered conversation tree is pinned/)
    assert.match(guide, /4 → omitted/)
    assert.doesNotMatch(guide, /[a-f0-9]{8}-[a-f0-9]{4}/)
    assert.deepEqual(calls.at(-1)!.slice(1).map(m => m.content),
      [texts.get('U1'), texts.get('A1'), texts.get('A2'), texts.get('A3'), 'Compare both answers'])
    const attempt = store.byOperation(start.operationId)!
    assert.deepEqual(attempt.inputIds, [...handoff.contextIds, ids.get('A3'), attempt.promptId])
    store.saveView(id, view)

    const summaryRequest = { ...handoff, contextIds: [...handoff.contextIds, ids.get('U2')!, ids.get('A3')!],
      summaryIds: [ids.get('A1')!, ids.get('U2')!, ids.get('A3')!, ids.get('A2')!] }
    const summary = await turns.preview(summaryRequest)
    const summaries = summary.messages.filter(m => m.summaryOf)
    assert.deepEqual(summaries.map(m => m.summaryOf), [summaryRequest.summaryIds.slice(0, 3), [ids.get('A2')]])
    assert.match(summary.messages[0]!.content, /1 → root, 2 → 1, 3 → 1, 4 → 3/)
    assert.ok(!summaries[0]!.content.includes(texts.get('A2')!))
    const payload = { ...summaryRequest, stamp: summary.stamp, operationId: randomUUID(), confirmed: true as const }
    await turns.start(payload)
    await t.waitFor(() => assert.equal(store.hasOpen(id), false))
    assert.deepEqual(calls.at(-1), summary.messages.map(({ role, content }) => ({ role, content })))
    assert.ok(!JSON.stringify(calls.at(-1)).includes(texts.get('A4')!))
    assert.ok(!JSON.stringify(calls.at(-1)).includes(ids.get('A1')!))
    assert.deepEqual(store.byOperation(payload.operationId)!.inputIds.slice(0, -1).sort(), summaryRequest.contextIds.sort())

    store.saveView(id, { ...view, summaryMode: 'model' })
    const ai = { ...handoff, summaryIds: [ids.get('A1')!] }
    const before: number = calls.length
    let sources = await turns.preview(ai)
    if (profileId === profile.id) {
      // Changing destination reuses the saved text. Only an explicit
      // regeneration may send this source to the other connection.
      assert.equal(sources.summaryRequests, undefined)
      assert.ok(sources.messages.some(m => m.content === 'Branch summary\nA verified summary from the selected connection.'))
      sources = await turns.reviewRegeneration(sources.stamp, ids.get('A1')!)
      assert.equal(sources.regenerate, true)
    }
    assert.equal(sources.summaryRequests, 1)
    assert.equal(calls.length, before)
    reply = 'A verified summary from the selected connection.'
    const generated = await turns.generateSummaries(sources.stamp, true)
    assert.equal(calls.length, before + 1)
    assert.deepEqual(calls.at(-1)!.map(m => m.role), ['system', 'user'])
    assert.equal(calls.at(-1)![1]!.content, 'Assistant\n' + texts.get('A1'))
    assert.ok(!JSON.stringify(calls.at(-1)).includes(ai.text))
    assert.ok(!JSON.stringify(calls.at(-1)).includes(ids.get('A1')!))
    const final = { ...ai, stamp: generated.stamp, operationId: randomUUID() }
    await assert.rejects(turns.start(final), { issue: 'consent' })
    await turns.start({ ...final, confirmed: true })
    await t.waitFor(() => assert.equal(store.hasOpen(id), false))
    assert.equal(calls.length, before + 2)
    assert.deepEqual(calls.at(-1), generated.messages.map(({ role, content }) => ({ role, content })))
    assert.ok(calls.at(-1)!.some(m => m.content === 'Branch summary\n' + reply))
    assert.ok(!JSON.stringify(calls.at(-1)).includes(texts.get('A1')!))
    store.saveView(id, view)
  }
  const old = await turns.preview(req)
  await cloud.saveKey({ profileId: api.id, label: 'Updated', key })
  await connections.catalog(api.id)
  await assert.rejects(turns.start({ ...unconfirmed, stamp: old.stamp, confirmed: true }), { issue: 'changed' })
  assert.equal(calls.length, 14)
  cloud.removeKey(api.id)
  await cloud.signOut(profile.id)
  turns.shutdown()
  cloud.close()
  const { messages } = reopen().read(id)
  assert.equal(messages.filter(m => m.id === ids.get('U1')).length, 1)
  assert.equal(messages.find(m => m.id === ids.get('A2'))?.generation?.label, 'Work')
  assert.equal(messages.find(m => m.id === ids.get('A3'))?.generation?.usage, 'Using ChatGPT plan')
  assert.deepEqual(messages.filter(m => m.parentId === ids.get('U2')).map(m => m.id), [ids.get('A3'), ids.get('A4')])
})

test('P1B and P1C suppress reflected credentials across text deltas and the final snapshot', async () => {
  const token = 'fixture-opaque-credential'
  const prefix = 'Safe beginning 🌱 '
  for (const plan of [false, true]) {
    for (const data of [done(prefix + token), delta(prefix + token.slice(0, 12)) + done(prefix + token),
      delta(prefix) + [...token].map(delta).join('') + done(prefix + token)]) {
      const responses = new Responses(async () => stream(data))
      let visible = ''
      await assert.rejects(async () => {
        for await (const event of responses.stream(token, 'future', [], new AbortController().signal, plan))
          if (event.kind === 'text') visible += event.text
      }, { issue: 'cloudStream' })
      assert.ok(visible === '' || visible === prefix)
    }
    const text = prefix + 'fixture-opaque-symbol f'
    const responses = new Responses(async () => stream([...text].map(delta).join('') + done(text)))
    const events = await collect(responses.stream(token, 'future', [], new AbortController().signal, plan))
    assert.equal(events.map(e => e.kind === 'text' ? e.text : '').join(''), text)
  }
})

const complete=(output:unknown[])=>frame('response.completed',{response:{status:'completed',output,
  usage:{input_tokens:12,output_tokens:5,output_tokens_details:{reasoning_tokens:2}}}})
const answer=(text:string,annotations:unknown[]=[])=>({type:'message',role:'assistant',content:[{type:'output_text',text,annotations}]})
const enabled=(...native:import('../src/core/routing').Family[])=>({native,choices:[],revision:0})
const apiToken='test-only-credential-not-real'
test('ChatGPT sign-in reconciles item-only source annotations with multi-part deltas and empty final output',async()=>{
  const citation={type:'url_citation',start_index:0,end_index:4,url:'https://example.org/part',title:'Two'}
  const item=answer('First ')
  item.content.push({type:'output_text',text:'part',annotations:[citation]})
  const client=new Responses(async()=>stream(delta('First part')+
    frame('response.output_text.annotation.added',{output_index:0,content_index:1,
      annotation:{...citation,title:'Streamed',url:'https://example.org/stream'}})+
    frame('response.output_item.done',{output_index:0,item})+complete([])))
  const events=await collect(client.stream(apiToken,'model',[],new AbortController().signal,true,undefined,undefined,enabled('search')))
  const last=events.at(-1)!
  assert.equal(last.kind==='end' && last.status,'completed')
  assert.deepEqual(last.result?.sources?.map(s=>[s.title,s.start,s.end]),[['Two',6,10],['Streamed',6,10]])
})
test('Plan and API use hosted search once, reconcile annotations and suppress unselected tools',async()=>{
  for(const plan of [false,true]){
    let requests=0
    const hosted={type:'web_search_call',id:'ws_1',status:'completed',action:{sources:[{url:'https://evidence.example/new'}]}}
    const citation={type:'url_citation',start_index:0,end_index:5,url:'https://evidence.example/one',title:'Source'}
    const text=answer('Hello',[citation,{type:'url_citation',url:'javascript:alert(1)'}])
    const client=new Responses(async(url,init)=>{
      requests++
      const body=JSON.parse(String(init.body))
      assert.equal(url,API+'/responses')
      assert.deepEqual(body.tools,[{type:'web_search'}])
      assert.equal(body.store,false)
      return stream(frame('response.output_item.added',{output_index:0,item:hosted})+
        frame('response.output_item.done',{output_index:0,item:hosted})+delta('Hell')+
        frame('response.output_text.annotation.added',{output_index:1,annotation:citation})+
        frame('response.output_item.done',{output_index:1,item:text})+complete(plan?[]:[hosted,text]))
    })
    const events=await collect(client.stream(apiToken,'model',[],new AbortController().signal,plan,undefined,undefined,enabled('search')))
    assert.equal(events.flatMap(e=>e.kind==='text'?[e.text]:[]).join(''),'Hello')
    const last=events.at(-1)!
    assert.ok(last.kind==='end' && last.status==='completed' && !last.calls)
    assert.equal(last.result?.usage?.reasoning,2)
    assert.equal(last.result?.sources?.length,2)
    assert.equal(last.result?.sources?.find(s=>s.title==='Source')?.end,5)
    assert.equal(requests,1)
    if(plan)await assert.rejects(collect(client.stream(apiToken,'model',[],new AbortController().signal,true,undefined,undefined,enabled('images'))))
    assert.equal(requests,1)
  }
})

test('Hosted generation and container artifacts stay bound to one completed response',async()=>{
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'
  const file={type:'container_file_citation',container_id:'cntr_1',file_id:'cfile_2',filename:'example.csv'}
  let count=0
  const response=new Responses(async(url,init)=>{
    count++
    if(init.method==='GET'){
      assert.equal(url,API+'/containers/cntr_1/files/cfile_2/content')
      assert.equal(init.redirect,'error')
      return new Response('a,b\n1,2',{headers:{'Content-Type':'text/csv'}})
    }
    const payload=JSON.parse(String(init.body))
    assert.deepEqual(payload.tools,[{type:'image_generation'},{type:'code_interpreter',container:{type:'auto'}},
      {type:'shell',environment:{type:'container_auto'}},{type:'file_search',vector_store_ids:['vs_test']}])
    return stream(complete([{type:'image_generation_call',id:'img',result:png},
      {type:'code_interpreter_call',id:'ci',container_id:'cntr_1'},answer('',[file,file])]))
  })
  const events=await collect(response.stream(apiToken,'model',[],new AbortController().signal,false,undefined,undefined,
    {...enabled('images','code','shell','files'),resources:{stores:['vs_test']}}))
  const last=events.at(-1)!
  assert.ok(last.kind==='end' && last.status==='completed')
  assert.deepEqual(last.result?.files?.map(f=>f.mime),['image/png','text/csv'])
  assert.equal(count,2)
  const forged=new Responses(async()=>stream(complete([answer('text',[{...file,file_id:'../elsewhere'}])])))
  await assert.rejects(collect(forged.stream(apiToken,'model',[],new AbortController().signal,false,undefined,undefined,enabled('code'))))
})

test('Hosted MCP continuations require a separate approval and match the exact action',async()=>{
  for(const decision of ['allow','deny','lost','changed','wrong']){
    const log:string[]=[]
    const server_label='chatlas_hosted',id='mcpr_test'
    const approval={type:'mcp_approval_request',id,server_label,name:'lookup',arguments:'{"query":"public"}'}
    const client=new Responses(async(_url,init)=>{
      const payload=JSON.parse(String(init.body))
      assert.equal(payload.tools[0].require_approval,'always')
      assert.equal(payload.previous_response_id,undefined)
      log.push('request')
      if(log.length===1)return stream(complete([approval]))
      assert.deepEqual(payload.input.slice(-2),[approval,{type:'mcp_approval_response',approve:true,approval_request_id:id}])
      if(decision==='lost')throw new Error('connection interrupted')
      return stream(complete([{type:'mcp_call',id:'mcpc_test',server_label,name:'lookup',
        approval_request_id:decision==='wrong'?'old':id,output:'result'},answer('Done')]))
    },async question=>{
      assert.match(question.detail,/lookup[\s\S]*public/)
      assert.match(question.origin,/hosted\.example/)
      log.push('approve')
      return {allow:decision!=='deny'}
    })
    const result=collect(client.stream(apiToken,'model',[],new AbortController().signal,false,undefined,undefined,
      {...enabled('connectors'),resources:{endpoint:'https://hosted.example/mcp'}},()=>{
        if(decision==='changed' && log.includes('approve'))throw new Error('changed')
      }))
    if(decision==='allow'){
      const end=(await result).at(-1)!
      assert.ok(end.kind==='end' && end.status==='completed')
    }else await assert.rejects(result)
    assert.deepEqual(log,decision==='deny'||decision==='changed'?['request','approve']:['request','approve','request'])
  }
})

test('A local writer can use an API search and image endpoint without forwarding its transcript or image bytes',async t=>{
  const {store,id,filename}=temporary(t)
  const vault=await Vault.open(dirname(filename),sessionOnly,'linux')
  const {oauth}=await planFixture()
  const traffic:string[]=[],reviews:string[]=[]
  const {ToolRouter}=await import('../src/main/tools/router')
  const {ToolGateway}=await import('../src/main/tools/gateway')
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'
  const transport=new Responses(async(url,init)=>{
    assert.equal(init.redirect,'error')
    if(init.method==='GET')return Response.json({data:[{id:'gpt-5.4'},{id:'gpt-image-2'},{id:'gpt-image-1',eligible:false}]})
    const body=JSON.parse(String(init.body))
    traffic.push(url)
    assert.doesNotMatch(String(init.body),/NEVER_FORWARD|previous_response_id/)
    if(url===API+'/images/generations'){
      assert.deepEqual(body,{model:'gpt-image-2',prompt:'a lake',n:1})
      return Response.json({data:[{b64_json:png}]})
    }
    assert.equal(url,API+'/responses')
    assert.equal(body.tool_choice,'required')
    if(body.tools[0]?.type==='file_search'){
      assert.deepEqual(body.tools,[{type:'file_search',vector_store_ids:['vs_alpha']}])
      return stream(complete([{type:'file_search_call',id:'fs_test',status:'completed'},answer('File evidence')]))
    }
    assert.deepEqual(body.tools,[{type:'web_search'}])
    return stream(complete([{type:'web_search_call',id:'ws',status:'completed'},answer('Search evidence',
      [{type:'url_citation',url:'https://source.example',title:'Source'},
        {type:'url_citation',url:'https://source.example/report?signature=private-signed',title:'Signed'}])]))
  })
  const first=new OpenAIConnections(store,vault,transport,new Accounts(store,vault,oauth))
  const profile=await first.saveKey({profileId:null,label:'Image and web',key:apiToken})
  const listed=await first.catalog(profile.id)
  assert.deepEqual(listed.images,['gpt-image-2'])
  assert.deepEqual(listed.models,['gpt-5.4'])
  const cloud=new OpenAIConnections(store,vault,transport,new Accounts(store,vault,oauth))
  let allow=false
  const connections=new Connections(store,{functions:true,async models(){return ['test:1']},async inspect(){
    return {digest:'local-v1',context:64000,reserve:1024,overhead:0,capabilities:{tools:true,runtimeContext:64000}}
  },async *stream(_route,input,_signal,round){
    assert.match(input[0]!.content,/NEVER_FORWARD/)
    assert.ok(round)
    if(round.tools.some(t=>t.name==='chatlas_files')){
      if(!round.history.length){
        yield {kind:'end',status:'completed',calls:[{name:'chatlas_files',id:'file',arguments:'{"query":"file query"}'}]}
        return
      }
      assert.match(round.history[0]!.outputs[0]!,/File evidence/)
      yield {kind:'text',text:'Local file answer'}
      yield {kind:'end',status:'completed'}
      return
    }
    if(!round.history.length){
      yield {kind:'end',status:'completed',calls:[{name:'chatlas_search',id:'search',arguments:'{"query":"public topic"}'},
        {name:'chatlas_images',id:'image',arguments:'{"query":"a lake"}'}]}
      return
    }
    assert.match(round.history[0]!.outputs[0]!,/Search evidence/)
    assert.match(round.history[0]!.outputs[1]!,/attached/)
    assert.doesNotMatch(JSON.stringify(round.history),/iVBOR|private-signed/)
    yield {kind:'text',text:'Local answer'}
    yield {kind:'end',status:'completed'}
  }},cloud)
  const gateway=new ToolGateway(store)
  const router=new ToolRouter(store,connections,gateway,()=>({state:'idle'}),async r=>{
    reviews.push(r.origin)
    return {allow}
  })
  const turns=new Turns(store,connections,()=>{},gateway,undefined,router)
  t.after(()=>{turns.shutdown();gateway.close();cloud.close();first.close()})
  const choices=router.services(id)
  const external=(id:string)=>({kind:'service' as const,permission:'ask' as const,id})
  const search=choices.find(s=>s.family==='search')!,image=choices.find(s=>s.execution==='media')!
  assert.ok(search && image)
  const req={...request(id,null,'NEVER_FORWARD'),nodeSettings:{choices:{search:external(search.id),images:external(image.id)}}}
  const send=async()=>{
    const preview=await turns.preview(req)
    const started=await turns.start({...req,stamp:preview.stamp,operationId:randomUUID()})
    await t.waitFor(()=>assert.equal(turns.busy,false))
    return store.read(id).messages.find(m=>m.id===started.answerId)!
  }
  assert.equal((await send()).generation?.failure,'toolDenied')
  assert.equal(traffic.length,0)
  allow=true
  const reply=await send()
  assert.equal(reply.text,'Local answer')
  assert.deepEqual(traffic,[API+'/responses',API+'/images/generations'])
  assert.equal(reply.results?.files.length,1)
  assert.equal(reply.results?.sources[0]?.title,'Source')
  assert.equal(reply.results?.sources[1]?.temporary,true)
  assert.doesNotMatch(JSON.stringify(reply),/private-signed/)
  assert.equal(reviews.length,3)
  assert.ok(reviews.every(r=>r.includes('Additional') && r.includes('billed')))
  const settings=router.act({op:'read',chat:id})
  const scope=settings.accounts[0]!.scope
  const save={op:'saveResource' as const,chat:id,scope,revision:settings.revision}
  assert.throws(()=>router.act({...save,connection:{kind:'connectors',name:'bad',value:{endpoint:'https://user:pass@example.org/mcp'}}}))
  assert.throws(()=>router.act({...save,connection:{kind:'shell',name:'bad',value:{skills:['skill_demo@1','skill_demo@2']}}}))
  assert.throws(()=>router.act({...save,connection:{kind:'files',name:'bad',value:{stores:['vs_ok'],endpoint:'https://example.org/mcp'}}}))
  const legacy={stores:['vs_alpha'],endpoint:'https://example.org/mcp',skills:['skill_demo@3']}
  store.library.db.prepare('INSERT INTO service_rules VALUES (?,?)').run('resources/'+scope,JSON.stringify(legacy))
  const enabled=router.act({op:'read',chat:id})
  assert.deepEqual(enabled.accounts[0]!.value,legacy)
  assert.equal(enabled.accounts[0]!.connections.length,3)
  assert.deepEqual(enabled.accounts[0]!.value.skills,['skill_demo@3'])
  const files=enabled.services.find(s=>s.family==='files')!
  assert.match(files.destination,/vs_alpha/)
  assert.ok(enabled.services.some(s=>s.family==='connectors' && s.destination.includes('example.org')))
  assert.ok(enabled.services.some(s=>s.family==='shell' && s.destination.includes('skill_demo@3')))
  const fileReq={...req,nodeSettings:{choices:{files:external(files.id)}}}
  const before=await turns.preview(fileReq)
  const fileRef=await turns.start({...fileReq,stamp:before.stamp,operationId:randomUUID()})
  await t.waitFor(()=>assert.equal(turns.busy,false))
  assert.equal(store.read(id).messages.find(m=>m.id===fileRef.answerId)!.text,'Local file answer')
  assert.equal(traffic.length,3)
  const saved=router.act({...save,revision:enabled.revision,connection:{kind:'files',name:'Beta',value:{stores:['vs_beta']}}})
  assert.deepEqual(saved.accounts[0]!.value,legacy)
  assert.ok(saved.services.some(s=>s.id===files.id))
  const beta=saved.accounts[0]!.connections.find(c=>c.name==='Beta')!.id
  const update={op:'resources' as const,chat:id,scope,revision:saved.revision}
  assert.throws(()=>router.act({...update,selected:{connectors:beta}}))
  assert.throws(()=>router.act({...update,selected:{files:'0'.repeat(64)}}))
  const newResource=router.act({...update,selected:{...saved.accounts[0]!.selected,files:beta}})
  assert.deepEqual(newResource.accounts[0]!.value,{...legacy,stores:['vs_beta']})
  assert.throws(()=>router.act({...update,op:'removeResource',revision:newResource.revision,id:beta}))
  const edit={...save,revision:newResource.revision,connection:{kind:'files' as const,name:'New files',value:{stores:['vs_new']}}}
  assert.throws(()=>router.act({...edit,id:beta}),{issue:'toolAccess'})
  const edited=router.act({...edit,id:enabled.accounts[0]!.selected.files})
  const replacement=edited.accounts[0]!.connections.find(c=>c.name==='New files')!.id
  assert.notEqual(replacement,enabled.accounts[0]!.selected.files)
  const removed=router.act({...update,op:'removeResource',revision:edited.revision,id:replacement})
  assert.equal(removed.accounts[0]!.connections.length,3)
  assert.deepEqual(removed.accounts[0]!.value,newResource.accounts[0]!.value)
  assert.ok(!newResource.services.some(s=>s.id===files.id))
  assert.equal((await turns.preview(fileReq)).route.routing?.choices.find(c=>c.family==='files')?.state,'unavailable')
  const pending=await turns.preview(req)
  await cloud.saveKey({profileId:profile.id,label:profile.label,key:'new-credential-fixture'})
  await assert.rejects(turns.start({...req,stamp:pending.stamp,operationId:randomUUID()}),{issue:'changed'})
  assert.deepEqual(router.act({op:'read',chat:id}).accounts[0]?.value,{})
  assert.deepEqual(router.act({op:'read',chat:id}).accounts[0]?.connections,[])
})
