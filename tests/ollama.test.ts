import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Ollama, OllamaInstance, parseOllama } from '../src/main/providers/ollama'
import { type Transport } from '../src/main/providers/loopback'
import { Connections, LOCAL, type StreamEvent } from '../src/core/connections'
import { configuredRoute } from '../src/core/capabilities'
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
    if (path === '/api/ps') return chunks(JSON.stringify({ models: [] }))
    assert.deepEqual(body, { model: 'test:1:local' })
    return chunks(JSON.stringify({ ...details, serving_context_length: 4096, system: 'hello', template: '💡' }))
  }
  const model = new Ollama(transport)
  assert.deepEqual(await model.models(), ['test:1'])
  for (const name of ['a:cloud', 'a:b-cloud', 'xx:cloud:local', 'https://evil.test']) {
    await assert.rejects(model.inspect(name), { issue: 'remote' })
  }
  assert.deepEqual(requests, ['/api/tags','/api/ps','/api/show'])
  await assert.rejects(model.inspect('missing:1'), { issue: 'missing' })
  const info = await model.inspect('test:1')
  assert.equal(info.context, 32768)
  assert.equal(info.reserve, 2048)
  assert.equal(info.overhead, 5)
  assert.equal(info.digest, valid.digest)
  assert.equal(info.capabilities.architecture, 32768)
  assert.equal(info.capabilities.defaultContext, 4096)
  assert.equal(configuredRoute({ ...route, ...info }, { context: 24576 }).context, 24576)
  assert.throws(() => configuredRoute({ ...route, ...info }, { context: 65536 }), { issue: 'tuning' })
  assert.deepEqual(requests, ['/api/tags','/api/ps','/api/show','/api/tags','/api/tags','/api/ps','/api/show'])
})

test('remote alias, incompatible model and implicit model history blocked before dispatch', async () => {
  for (const [info, issue] of [
    [{ ...details, remote_host: 'cloud' }, 'remote'], [{ ...details, remote_model: 'x' }, 'remote'],
    [{ ...details, capabilities: ['embedding'] }, 'unsupported'],
    [{ ...details, messages: [{ role: 'user' }] }, 'unsupported']
  ] as const) {
    const provider = new Ollama(async path => {
      assert.notEqual(path, '/api/chat')
      return chunks(JSON.stringify(path === '/api/tags' ? { models: [valid] } : info))
    })
    await assert.rejects(provider.inspect(valid.name), { issue })
  }
})

test('A named Ollama connection sends to its own loopback port and rechecks tool routes', async t => {
  let digest = valid.digest
  let chats = 0
  const server = createServer((req, res) => {
    req.resume()
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ ...valid, digest }] }))
    if (req.url === '/api/ps') return res.end('{"models":[]}')
    if (req.url === '/api/show') return res.end(JSON.stringify({ ...details, capabilities: ['completion', 'tools'] }))
    if (req.url !== '/api/chat') return res.writeHead(404).end()
    chats++
    res.end(token('Hello') + '\n' + end('stop'))
  })
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const profile = { ...LOCAL, id: 'ollama:' + randomUUID(), label: 'Second GPU', destination: 'http://127.0.0.1:' + address.port }
  const connection = new OllamaInstance(profile)
  assert.deepEqual((await connection.catalog()).profile, { ...profile, available: true })
  const selected = await connection.resolve(valid.name)
  assert.deepEqual(selected.profile, connection.profile())
  await assert.rejects(collect(connection.stream({ ...selected, profile: LOCAL }, [], signal())), { issue: 'profile' })
  const tools = [{ name: 'lookup', description: 'Read', inputSchema: { type: 'object' } }]
  const round = { tools, history: [] }
  const stop = () => { throw new Fault('changed') }
  await assert.rejects(collect(connection.stream(selected, [], signal(), round, stop)), { issue: 'changed' })
  await collect(connection.stream(selected, [], signal(), round))
  digest = 'a'.repeat(64)
  await assert.rejects(collect(connection.stream(selected, [], signal(), round)), { issue: 'changed' })
  assert.equal(chats, 1)
  for (const destination of ['http://localhost:11434', 'http://127.0.0.1:80', 'http://127.0.0.1:1234/path', 'https://example.com:11434']) {
    assert.throws(() => new OllamaInstance({ ...profile, destination }), { issue: 'profile' })
  }
})

test('loopback request format pins execution, ordered input, non-truncation and cancellation signal', async () => {
  const input = [{ role: 'user' as const, content: 'hello' }]
  const s = signal()
  const provider = new Ollama(async (path, body, requestSignal) => {
    assert.equal(path, '/api/chat')
    assert.deepEqual(body, {
      model: 'test:1:local', messages: input, stream: true, truncate: false, shift: false,
      options: { num_ctx: route.context }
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
    if (path === '/api/ps') return chunks(JSON.stringify({ models: [] }))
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

test('Ollama discovers runtime, configured and architectural context separately and sends only advertised thinking options', async () => {
  const sent: object[] = []
  let loaded = true
  const local = new Ollama(async (path, body) => {
    const reply = (value: unknown) => chunks(JSON.stringify(value))
    if (path === '/api/tags') return reply({ models: [valid, valid, { ...valid, name: 'embed', model: 'embed' }] })
    if (path === '/api/ps') return reply({ models: [
      { ...valid, digest: 'a'.repeat(64), context_length: 1000 },
      ...(loaded ? [{ ...valid, context_length: 8192 }] : [])
    ] })
    if (path === '/api/show') return reply((body as { model: string }).model === 'embed:local'
      ? { capabilities: ['embedding'] }
      : { ...details, capabilities: ['completion', 'vision', 'tools', 'thinking'], parameters: 'num_ctx 24576',
        thinking: { values: [false, true, 'very-high', 'very-high'], default: 'very-high' }, system: 'private' })
    sent.push(JSON.parse(JSON.stringify(body)))
    return reply({ done: true, done_reason: 'stop', prompt_eval_count: 462 })
  })
  const list = await local.catalog()
  assert.equal(list.returned, 3)
  assert.deepEqual(list.models, [valid.name])
  assert.equal(list.excluded?.length, 2)
  assert.ok(list.excluded?.some(item => item.id === 'embed'))
  assert.ok(list.excluded?.some(item => item.id === valid.name && /Duplicate/.test(item.reason)))
  assert.ok(!JSON.stringify(list).includes('private'))
  const data = list.capabilities![valid.name]!
  assert.equal(data.architecture, 32768)
  assert.equal(data.defaultContext, 24576)
  assert.equal(data.runtimeContext, 8192)
  assert.deepEqual(data.efforts, ['false','true','very-high'])
  assert.equal(data.defaultEffort, 'very-high')
  assert.ok(data.tools && data.vision && data.streaming)
  const found = { ...route, ...await local.inspect(valid.name), model: valid.name }
  assert.equal(found.context, 32768)
  const opts = { context: 16384, limit: 3500, effort: 'very-high' }
  const events = await collect(local.stream(configuredRoute(found, opts), [], signal()))
  assert.deepEqual(events.at(-1), { kind: 'end', reportedModel: undefined, status: 'completed', inputTokens: 462 })
  assert.deepEqual(sent[0], { model: 'test:1:local', messages: [], stream: true, think: 'very-high', shift: false, truncate: false,
    options: { num_ctx: 16384, num_predict: 3500 } })
  await collect(local.stream(configuredRoute(found, { effort: 'false' }), [], signal()))
  assert.equal((sent[1] as { think: unknown }).think, false)
  assert.equal((sent[1] as { options: { num_ctx: number } }).options.num_ctx, 32768)
  loaded = false
  assert.equal((await local.inspect(valid.name)).context, 32768)
})

test('Ollama uses a safe default for missing capacity and accepts a verified manual window', async () => {
  const provider = new Ollama(async path => {
    if (path === '/api/tags') return chunks(JSON.stringify({ models: [valid] }))
    if (path === '/api/ps') throw new Fault('provider')
    return chunks(JSON.stringify({ capabilities: ['completion'], serving_context_length: -1 }))
  })
  assert.deepEqual((await provider.catalog()).models, [valid.name])
  const found = { ...route, ...await provider.inspect(valid.name), model: valid.name }
  assert.equal(configuredRoute(found).context, 16_384)
  assert.equal(configuredRoute(found, { context: 500000 }).context, 500000)
})

test('Ollama keeps missing, disabled, fixed, toggle and model-defined thinking distinct, including exact wire types', async () => {
  const sent: object[] = []
  let thinking: unknown
  let error: string | undefined
  const local = new Ollama(async (path, body) => {
    const reply = (value: unknown) => chunks(JSON.stringify(value))
    if (path === '/api/tags') return reply({ models: [valid] })
    if (path === '/api/ps') return reply({ models: [] })
    if (path === '/api/show') return reply({ ...details, thinking })
    sent.push(body!)
    return reply(error ? { error } : { done: true, done_reason: 'stop' })
  })
  async function inspect() {
    const catalog = await local.catalog()
    assert.deepEqual(catalog.models, [valid.name])
    return catalog.capabilities![valid.name]!
  }
  async function send(effort?: string) {
    const found = { ...route, ...await local.inspect(valid.name), model: valid.name }
    return collect(local.stream(configuredRoute(found, effort ? { effort } : {}), [], signal()))
  }
  for (const [descriptor, state] of [
    [undefined, 'unknown'], [null, 'unknown'], [{ values: [false], default: false }, 'unsupported'],
    [{ values: [true], default: true }, 'fixed'], [{ values: [null, 1, 'sk-hidden', { effort: 'unsafe' }] }, 'unknown']
  ] as const) {
    thinking = descriptor
    const caps = await inspect()
    assert.equal(caps.reasoning, state)
    assert.equal(caps.efforts, undefined)
    assert.ok(!JSON.stringify(caps).includes('hidden'))
    await send()
    assert.ok(!Object.hasOwn(sent.at(-1)!, 'think'))
  }
  thinking = { values: ['true', 'false', 'Level-42', 'Level-42'], default: 'false' }
  const named = await inspect()
  assert.equal(named.reasoning, 'configurable')
  assert.equal(named.reasoningSource, 'detail')
  assert.deepEqual(named.efforts, ['true', 'false', 'Level-42'])
  await send('false')
  assert.equal((sent.at(-1) as { think: unknown }).think, 'false')
  thinking = { values: ['Level-42'] }
  await send('Level-42')
  assert.equal((sent.at(-1) as { think: unknown }).think, 'Level-42')
  thinking = { values: [true, false], default: true }
  await send('true')
  assert.equal((sent.at(-1) as { think: unknown }).think, true)
  error = 'invalid think value: private-data'
  const before = sent.length
  await assert.rejects(send('true'), error => error instanceof Fault && error.issue === 'reasoningRejected' &&
    !error.message.includes('private-data'))
  assert.equal(sent.length, before + 1)
  await assert.rejects(send(), { issue: 'provider' })
  error = 'invalid temperature'
  await assert.rejects(send('false'), { issue: 'provider' })
})

test('Ollama reuses validated cached thinking only for the same model digest', async t => {
  const { store } = temporary(t)
  let digest = valid.digest
  let thinking: unknown = { values: [true, false] }
  const sent: object[] = []
  const local = new Ollama(async (path, body) => {
    const reply = (value: unknown) => chunks(JSON.stringify(value))
    if (path === '/api/tags') return reply({ models: [{ ...valid, digest }] })
    if (path === '/api/ps') return reply({ models: [] })
    if (path === '/api/show') return reply({ ...details, thinking })
    sent.push(body!)
    return reply({ done: true, done_reason: 'stop' })
  })
  const connections = new Connections(store, local)
  const first = await connections.catalog('ollama')
  thinking = undefined
  const cached = await connections.catalog('ollama')
  const caps = cached.capabilities![valid.name]!
  assert.equal(caps.reasoningSource, 'cache')
  assert.equal(caps.reasoningAt, first.refreshedAt)
  const next = await connections.resolve('ollama', valid.name, { effort: 'false' })
  await collect(connections.stream(next, [], signal()))
  assert.equal((sent[0] as { think: unknown }).think, false)
  digest = 'd'.repeat(64)
  const replaced = await connections.resolve('ollama', valid.name)
  assert.equal(replaced.capabilities?.reasoning, 'unknown')
  assert.equal(replaced.capabilities?.efforts, undefined)
  digest = valid.digest
  thinking = { values: [false] }
  const disabled = await connections.resolve('ollama', valid.name)
  assert.equal(disabled.capabilities?.reasoning, 'unsupported')
  assert.equal(disabled.capabilities?.efforts, undefined)
})

test('Tool-enabled Ollama requests recheck the local digest before dispatch and reject duplicate action IDs',async t=>{
  const {store}=temporary(t)
  const requested:string[]=[]
  let digest=valid.digest
  const ollama=new Ollama(async(path)=>{
    requested.push(path)
    if(path==='/api/tags')return chunks(JSON.stringify({models:[{...valid,digest}]}))
    if(path==='/api/show')return chunks(JSON.stringify({...details,capabilities:['completion','tools'],serving_context_length:8192}))
    if(path==='/api/ps')return chunks(JSON.stringify({models:[]}))
    return chunks(token('literal {"tool_calls":[]}')+'\n'+end('stop'))
  })
  const connections=new Connections(store,ollama)
  const selected=await connections.resolve('ollama',valid.name)
  const tools=[{name:'lookup',description:'Read',inputSchema:{type:'object'}}]
  const events=await collect(connections.stream(selected,[],signal(),{tools,history:[]}))
  assert.equal(events[0]?.kind,'text')
  assert.ok(requested.every(path=>['/api/tags','/api/ps','/api/show','/api/chat'].includes(path)))
  digest='c'.repeat(64)
  await assert.rejects(collect(connections.stream(selected,[],signal(),{tools,history:[]})),{issue:'changed'})
  assert.equal(requested.filter(p=>p==='/api/chat').length,1)
  const call={id:'same',function:{name:'lookup',arguments:{}}}
  await assert.rejects(collect(parseOllama(chunks(token('',{tool_calls:[call,call]})+'\n'+end('stop')),{tools})),{issue:'tool'})
})

test('Ollama online services require an explicit selection, independent key and scoped permission',async t=>{
  const {ToolRouter}=await import('../src/main/tools/router')
  const {ToolGateway}=await import('../src/main/tools/gateway')
  const {OllamaWeb}=await import('../src/main/tools/ollamaWeb')
  const {Vault}=await import('../src/main/credentials/vault')
  const {id,store}=temporary(t)
  const key='ollama-test-fixture'
  const vault=Vault.sessionOnly('')
  const urls:string[]=[]
  const web=new OllamaWeb(store,vault,async(url,init)=>{
    urls.push(url)
    assert.equal(new Headers(init.headers).get('Authorization'),'Bearer '+key)
    assert.deepEqual(JSON.parse(String(init.body)),{query:'one',max_results:5})
    return Response.json({results:[{url:'https://one.example/article?sig=private-signed',content:'Answer',title:'One'}]})
  })
  const connections=new Connections(store,{functions:true,async inspect(){return {...route,
    capabilities:{tools:true,runtimeContext:32000}}},async models(){return [route.model]},async *stream(_r,_msg,_s,round){
    if(round && !round.history.length){
      yield {kind:'end',status:'completed',calls:[{id:'lookup',name:'chatlas_search',arguments:'{"query":"one"}'}]}
      return
    }
    if(round){
      assert.match(round.history[0]!.outputs[0]!,/Answer/)
      assert.doesNotMatch(round.history[0]!.outputs[0]!,/private-signed/)
    }
    yield {kind:'text',text:round?'Used external result':'Offline'}
    yield {kind:'end',status:'completed'}
  }})
  let allow=false
  const gateway=new ToolGateway(store)
  const router=new ToolRouter(store,connections,gateway,()=>({state:'idle'}),async()=>({allow}),undefined,web)
  const turns=new Turns(store,connections,()=>{},gateway,undefined,router)
  t.after(()=>{turns.shutdown();gateway.close()})
  const send=async(body:import('../src/core/contracts').TurnRequest)=>{
    const preview=await turns.preview(body)
    const answer=await turns.start({...body,stamp:preview.stamp,operationId:randomUUID()})
    await t.waitFor(()=>assert.equal(turns.busy,false))
    return store.read(id).messages.find(m=>m.id===answer.answerId)!
  }
  const prefs=await router.act({op:'web',chat:id,revision:0,key})
  assert.equal(prefs.web?.connected,true)
  assert.ok(!JSON.stringify(prefs).includes(key))
  assert.equal((await send(request(id))).text,'Offline')
  const search=prefs.services.find(s=>s.family==='search')!
  const req={...request(id,null,'Only local'),nodeSettings:{choices:{search:{id:search.id,kind:'service',permission:'ask'}}}} as const
  assert.equal((await send(req)).generation?.failure,'toolDenied')
  assert.equal(urls.length,0)
  allow=true
  assert.equal((await send(req)).results?.sources.length,1)
  const stamp=(await turns.preview(req)).stamp
  await router.act({op:'web',chat:id,revision:prefs.revision,key:null})
  await assert.rejects(turns.start({...req,stamp,operationId:randomUUID()}),{issue:'changed'})
  assert.deepEqual(urls,['https://ollama.com/api/web_search'])
  assert.equal(web.status().connected,false)
})
