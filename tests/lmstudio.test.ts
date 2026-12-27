import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import test, { type TestContext } from 'node:test'
import { configuredRoute } from '../src/core/capabilities'
import { Connections } from '../src/core/connections'
import { validate } from '../src/main/ipc/validate'
import { LMStudio } from '../src/main/providers/lmstudio'
import { Ollama } from '../src/main/providers/ollama'
import { temporary } from './helpers'

async function fixture(t: TestContext) {
  const state = { frames:undefined as object[]|undefined,catalog: {} as object, status: 200, requests: [] as Record<string, unknown>[], headers: [] as unknown[] }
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
    if(state.frames){
      for(const row of state.frames)res.write('data: '+JSON.stringify(row)+'\n\n')
      return res.end('data: [DONE]\n\n')
    }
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
test('LM Studio sends consecutive imported speakers in order without local IDs',async t=>{
  const {lm,state}=await fixture(t)
  state.catalog={models:[loaded]}
  const route=await lm.resolve(id)
  const messages=[{role:'assistant' as const,content:'First'},{role:'assistant' as const,content:'More'},
    {role:'user' as const,content:'Next'}]
  for await(const _ of lm.stream(route,messages.map(m=>({...m,id:'local'})),new AbortController().signal)) { /* consume */ }
  assert.deepEqual(state.requests[0]!.messages,messages)
})
const loaded = {
  type: 'llm', key: 'sample/chat', display_name: 'Example', max_context_length: 524288,
  capabilities: { trained_for_tool_use: false, vision: true,
    reasoning: { allowed_options: ['off','on'], default: 'off' } },
  loaded_instances: [instance]
}

test('Named LM Studio profiles bind the selected port and reject routes for another connection', async t => {
  const { lm, state } = await fixture(t)
  state.catalog = { models: [loaded] }
  const port = Number(new URL(lm.profile().destination).port)
  const name = 'lmstudio:' + randomUUID()
  const named = new LMStudio(port, name, 'Studio B')
  const catalog = await named.catalog()
  assert.equal(catalog.profile.id, name)
  assert.equal(catalog.profile.label, 'Studio B')
  const route = await named.resolve(id)
  assert.deepEqual(route.profile, catalog.profile)
  const signal = new AbortController().signal
  await assert.rejects(lm.stream(route, [], signal).next(), { issue: 'profile' })
  for await (const _ of named.stream(route, [], signal)) { /* consume */ }
  assert.equal(state.requests.length, 1)
  assert.throws(() => new LMStudio(65536), { issue: 'profile' })
})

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

test('LM Studio handles malformed or empty catalogs and uses a maximum when the loaded window is missing', async t => {
  const { lm, state } = await fixture(t)
  assert.equal((await lm.catalog()).issue, 'malformedCatalog')
  state.catalog = { models: [null] }
  assert.equal((await lm.catalog()).issue, 'malformedCatalog')
  state.catalog = { models: [] }
  assert.equal((await lm.catalog()).issue, 'lmEmpty')
  state.catalog = { models: [{ ...loaded, loaded_instances: [{ id, config: { context_length: -1 } }] }] }
  const found = await lm.resolve(id)
  assert.equal(found.capabilities?.runtimeContext, undefined)
  assert.equal(configuredRoute(found).context, 524288)
  assert.equal(configuredRoute(found, { context: 8192 }).context, 8192)
  state.catalog = { models: [{ ...loaded, max_context_length: null, loaded_instances: [{ id }] }] }
  assert.equal((await lm.resolve(id)).context, 16_384)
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

test('LM Studio associates interleaved fragments by ID on the same loaded instance and rejects incomplete JSON',async t=>{
  const {lm,state}=await fixture(t)
  state.catalog={models:[loaded]}
  const route=await lm.resolve(id)
  const tools=[{name:'lookup',description:'Read',inputSchema:{type:'object'}}]
  const delta=(tool_calls:unknown[],finish_reason:string|null=null)=>({model:id,choices:[{index:0,delta:{tool_calls},finish_reason}]})
  const open=(index:number,id:string)=>({index,id,type:'function',function:{name:'lookup',arguments:'{"text":'}})
  const tail=(index:number,args:string)=>({index,function:{arguments:args}})
  const a=delta([open(0,'call_a'),open(1,'call_b')])
  const b=delta([tail(1,'"🌱"}'),tail(0,'"first"}')],'tool_calls')
  const run=async(history:import('../src/core/toolLoop').Step[]=[])=>{
    const events=[]
    for await(const event of lm.stream(route,[],new AbortController().signal,{tools,history}))events.push(event)
    return events
  }
  state.frames=[a,b]
  const end=(await run()).at(-1)!
  assert.ok(end.kind==='end' && end.calls)
  assert.deepEqual(end.calls.map(c=>[c.id,JSON.parse(c.arguments).text]),[['call_a','first'],['call_b','🌱']])
  state.frames=undefined
  await run([{text:'',calls:end.calls,outputs:['one','two']}])
  const messages=state.requests[1]!.messages as Record<string,unknown>[]
  assert.deepEqual(messages.slice(1),[{role:'tool',tool_call_id:'call_a',content:'one'},{role:'tool',tool_call_id:'call_b',content:'two'}])
  state.frames=[a,delta([tail(1,'invalid'),tail(0,'"first"}')],'tool_calls')]
  await assert.rejects(run(),{issue:'toolSchema'})
  state.frames=[delta([open(0,'same'),open(1,'same')]),b]
  await assert.rejects(run(),{issue:'toolSchema'})
  state.frames=[{model:id,choices:[{delta:{content:'{"tool_calls":[{"name":"lookup"}]}'},finish_reason:'stop'}]}]
  const text=(await run()).at(-1)!
  assert.ok(text.kind==='end' && !text.calls)
  state.catalog={models:[]}
  await assert.rejects(run(),{issue:'lmChanged'})
})
