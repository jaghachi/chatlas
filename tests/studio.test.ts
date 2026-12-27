import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { Connections } from '../src/core/connections'
import { Turns } from '../src/core/turns'
import { Fault } from '../src/core/errors'
import { Vault } from '../src/main/credentials/vault'
import { validate } from '../src/main/ipc/validate'
import { Ollama } from '../src/main/providers/ollama'
import { Studio } from '../src/main/providers/studio'
import { request, temporary } from './helpers'
import { fixtureKey, studioStub } from './studioStub'

async function fixture(t: TestContext) {
  const { store, id } = temporary(t)
  const vault = Vault.sessionOnly('')
  const studio = new Studio(store, vault)
  const service = await studioStub(t)
  const connections = new Connections(store, new Ollama(), undefined, studio)
  const turns = new Turns(store, connections, () => {})
  t.after(() => turns.shutdown())
  return { store, id, studio, service, connections, turns, config: { port: service.port, key: fixtureKey } }
}

test('Named Studio connections isolate model switches, replies and stored credentials', async t => {
  const { store } = temporary(t)
  const vault = Vault.sessionOnly('')
  const [a, b] = await Promise.all([studioStub(t), studioStub(t)])
  const first = new Studio(store, vault)
  const id = 'unsloth:' + randomUUID()
  const second = new Studio(store, vault, id)
  const initial = await first.connect({ port: a.port, key: fixtureKey })
  const added = await second.connect({ port: b.port, key: fixtureKey, label: 'Studio B' })
  assert.equal(added.profile.id, id)
  const ref = store.credentialRef(id)!
  assert.equal((await vault.get(ref))?.profileId, id)
  assert.notEqual(ref, store.credentialRef('unsloth'))
  await assert.rejects(second.connect({ port: a.port }), { issue: 'studioKey' })
  await second.connect({ port: b.port, label: 'Second GPU' })
  assert.equal(store.credentialRef(id), ref)
  assert.equal(new Studio(store, vault, id).profile().label, 'Second GPU')
  const [alpha, bravo] = added.models as [string, string]
  const switched = await second.switchModel(bravo, alpha)
  assert.equal(switched.profile.label, 'Second GPU')
  assert.equal(switched.profile.id, id)
  assert.equal((await first.catalog()).studio?.active, initial.studio?.active)
  assert.deepEqual(a.loads, [])
  const route = await second.resolve(bravo)
  assert.deepEqual(route.profile, second.profile())
  const input = [{ role: 'user' as const, content: 'Hello' }]
  const signal = new AbortController().signal
  await assert.rejects(first.stream(route, input, signal).next(), { issue: 'profile' })
  for await (const _ of second.stream(route, input, signal)) {
    assert.ok(second.isBusy())
    assert.ok(!first.isBusy())
  }
  assert.ok(!second.isBusy())
  assert.equal(a.requests.length, 0)
  assert.equal(b.requests.length, 1)
  second.forget()
  assert.ok(!vault.has(ref))
  assert.equal((await first.catalog()).issue, null)
})

test('Studio preserves consecutive imported speakers and strips local IDs',async t=>{
  const {studio,config,service,connections}=await fixture(t)
  const model=(await studio.connect(config)).studio!.active!
  const route=await connections.resolve('unsloth',model,{})
  const messages=[{role:'assistant' as const,content:'First'},{role:'assistant' as const,content:'More'},
    {role:'user' as const,content:'Next'}]
  for await(const _ of studio.stream(route,messages.map(m=>({...m,id:'local'})),new AbortController().signal)) { /* consume */ }
  assert.deepEqual(service.requests[0]!.messages,messages)
})

test('P1-02 Studio preserves ordered siblings, pinned duplicates and independent edits on the wire', async t => {
  const { studio, config, service, turns, id, store } = await fixture(t)
  const model = (await studio.connect(config)).studio!.active!
  service.context = 32000
  service.extraStatus = { native_context_length: 128000 }
  const send = async (target: string | null, text: string, reply: string, expected: string[],
    action: 'continue' | 'answer' | 'edit' = 'continue', contextIds?: string[]) => {
    const req = { ...request(id, target, text, action), profileId: 'unsloth', model, contextIds }
    const p = await turns.preview(req)
    assert.equal(p.route.context, 32000)
    assert.equal(p.route.capabilities?.architecture, 128000)
    const operationId = randomUUID()
    service.reply = reply + ' 🌱'
    await turns.start({ ...req, stamp: p.stamp, operationId })
    await t.waitFor(() => assert.ok(!store.hasOpen(id)))
    assert.deepEqual(service.requests.at(-1)!.messages, p.messages.map(({ role, content }) => ({ role, content })))
    assert.deepEqual(p.messages.filter(m => m.role !== 'system').map(m => m.content.replace(' 🌱 from Studio', '')), expected)
    const saved = store.byOperation(operationId)!
    assert.deepEqual(saved.inputIds, p.messages.filter(m => m.role !== 'system').map(m => m.id ?? saved.promptId))
    return saved
  }
  const a = await send(null, 'U1', 'A1', ['U1'])
  const b = await send(a.promptId, '', 'A2', ['U1'], 'answer')
  const c = await send(a.answerId, 'U2', 'A3', ['U1','A1','U2'])
  await send(c.promptId, '', 'A4', ['U1','A1','U2'], 'answer')
  await send(b.answerId, 'U3', 'A5', ['U1','A2','U3'])
  await send(c.promptId, 'U2 prime', 'A6', ['U1','A1','U2 prime'], 'edit')
  const { view } = store.read(id)
  store.saveView(id, { ...view, pinned: [b.answerId] })
  await send(a.answerId, 'U4', 'A7', ['A2','U4'], 'continue', [b.answerId])
  store.saveView(id, view)
  await send(a.answerId, 'U5', 'A8', ['U1','A1','U5'])
  assert.equal(store.read(id).messages.filter(m => m.text === 'U1').length, 1)
  assert.equal(service.requests.length, 8)
})

test('Studio credentials are port-bound and never sent to unverified or redirecting services', async t => {
  const { studio, service, config, store } = await fixture(t)
  assert.throws(() => validate('connectStudio', { port: 22, key: fixtureKey }))
  assert.throws(() => validate('connectStudio', { ...config, key: 'sk-proj-wrong-provider' }))
  assert.throws(() => validate('saveKey', { profileId: null, label: 'Wrong key', key: fixtureKey }))
  assert.throws(() => validate('startStudio', '8888'))
  assert.throws(() => validate('switchStudio', { model: 'arbitrary-path', active: null }))
  assert.throws(() => validate('switchStudio', { model: 'studio-' + '0'.repeat(64), active: null, path: 'test' }))
  service.health = false
  await assert.rejects(studio.connect(config), { issue: 'studioService' })
  await assert.rejects(studio.start(config.port), { issue: 'studioService' })
  service.health = true
  service.redirect = true
  await assert.rejects(studio.connect(config), { issue: 'studioService' })
  assert.deepEqual(service.auth, [])
  service.redirect = false
  assert.equal(await studio.start(config.port), 'running')
  await assert.rejects(studio.connect({ ...config, key: 'sk-unsloth-bad' }), { issue: 'studioDenied' })
  assert.equal(studio.profile().available, false)
  service.cached = true
  const catalog = await studio.connect(config)
  assert.equal(catalog.models.length, 3)
  assert.equal(catalog.names![catalog.models[2]!], 'demo/Cached · Q4')
  assert.equal(JSON.stringify([catalog, store.profiles()]).includes(fixtureKey), false)
  assert.equal(JSON.stringify(catalog).includes('private'), false)
  await assert.rejects(studio.connect({ port: config.port + 1 }), { issue: 'studioKey' })
  service.denied = true
  assert.equal((await studio.catalog()).issue, 'studioDenied')
  service.closeServer()
  assert.equal((await studio.catalog()).issue, 'studioOffline')
  studio.forget()
  assert.equal((await studio.catalog()).issue, 'studioKey')
})

test('Studio keeps the same downloaded file selected when it reports the inferred GGUF variant', async t => {
  const { studio, service, config } = await fixture(t)
  service.cached = service.localFolder = true
  const initial = await studio.connect(config)
  const choices = Object.entries(initial.names!)
  assert.equal(choices.length, 4)
  const find = (label: string) => choices.find(([, name]) => label === name)![0]
  const cached = find('demo/Cached · Q4'), local = find('Local · Q4')
  const loaded = await studio.switchModel(cached, initial.studio!.active)
  assert.equal(loaded.studio?.active, cached)
  assert.deepEqual(loaded.models.length, initial.models.length)
  assert.equal(service.variant, 'Q4')
  assert.equal((await studio.resolve(cached)).modelLabel, 'demo/Cached · Q4')
  const switched = await studio.switchModel(local, cached)
  assert.equal(switched.studio?.active, local)
  assert.deepEqual(service.loads, ['C:\\private\\models\\snapshots\\only-Q4.gguf', 'C:\\private\\studio\\snapshots\\only-Q4.gguf'])
  assert.equal(JSON.stringify([loaded, switched]).includes('private'), false)
  await assert.rejects(studio.resolve(cached), { issue: 'studioChanged' })
  service.model = 'demo/Cached'
  const repo = (await studio.catalog()).studio!.active!
  service.variant = 'Q8'
  await assert.rejects(studio.resolve(repo), { issue: 'studioChanged' })
})

test('Studio switches only on an explicit, current downloaded selection and never sends on a mismatch', async t => {
  const { studio, service, turns, id, config } = await fixture(t)
  const catalog = await studio.connect(config)
  const [alpha, bravo] = catalog.models as [string, string]
  const prompt = { ...request(id), profileId: 'unsloth', model: bravo }
  await assert.rejects(turns.preview(prompt), { issue: 'studioChanged' })
  await assert.rejects(studio.switchModel(bravo, null), { issue: 'studioChanged' })
  await assert.rejects(studio.switchModel('studio-' + '0'.repeat(64), alpha), { issue: 'studioChanged' })
  service.loading = true
  await assert.rejects(studio.switchModel(bravo, alpha), { issue: 'studioBusy' })
  assert.deepEqual(service.loads, [])
  service.loading = false
  service.progress = .5
  await assert.rejects(studio.switchModel(bravo, alpha), { issue: 'studioBusy' })
  service.progress = null
  service.fail = true
  await assert.rejects(studio.switchModel(bravo, alpha), { issue: 'studioLoad' })
  await assert.rejects(turns.preview(prompt), { issue: 'studioChanged' })
  service.fail = false
  const gate = Promise.withResolvers<void>()
  service.holdLoad = gate.promise
  const switching = studio.switchModel(bravo, alpha)
  try {
    await t.waitFor(() => assert.equal(service.loads.length, 2))
    service.progress = .51
    assert.equal(await studio.progress(), 51)
    await assert.rejects(studio.switchModel(alpha, bravo), { issue: 'studioBusy' })
  } finally { gate.resolve() }
  assert.equal((await switching).studio!.active, bravo)
  assert.equal(await studio.progress(), null)
  assert.deepEqual(service.loads, ['studio-b', 'studio-b'])
  service.context = null
  await assert.rejects(turns.preview(prompt), { issue: 'unknownBudget' })
  service.context = 4096
  service.loaded = 'different'
  await assert.rejects(turns.preview(prompt), { issue: 'studioChanged' })
  service.loaded = undefined
  const { stamp } = await turns.preview(prompt)
  const start = { ...prompt, stamp, operationId: randomUUID() }
  validate('start', start)
  assert.throws(() => validate('start', { ...start, confirmed: true }))
  service.model = 'studio-a'
  await assert.rejects(turns.start(start), { issue: 'studioChanged' })
  assert.deepEqual(service.requests, [])
  assert.deepEqual(turns.open(id).messages, [])
})

test('Studio streams UTF-8 as local, keeps the chosen context and cannot be switched mid-reply', async t => {
  const { studio, config, turns, id, service, store } = await fixture(t)
  const { models } = await studio.connect(config)
  const [first, second] = models as [string, string]
  const prompt = { ...request(id), profileId: 'unsloth', model: first, tuning: { limit: 500, topK: 13, effort: 'low' } }
  const { stamp } = await turns.preview(prompt)
  const start = { ...prompt, stamp, operationId: randomUUID() }
  const ref = await turns.start(start)
  for (let i = 0; i < 150 && store.hasOpen(id); i++) await new Promise(resolve => setTimeout(resolve, 10))
  const reply = store.read(id).messages.at(-1)!
  assert.equal(reply.id, ref.answerId)
  assert.equal(reply.text, 'Hello 🌱 from Studio')
  assert.equal(reply.generation?.model, 'Alpha')
  assert.equal(reply.status, 'completed')
  assert.deepEqual(service.requests[0], { model: 'studio-a', messages: [{ role: 'user', content: 'First' }], stream: true,
    stream_options: { include_usage: true }, top_k: 13, reasoning_effort: 'low', max_tokens: 500,
    enable_tools: false, enabled_tools: [], max_tool_calls_per_message: 0 })
  const follow = { ...prompt, targetId: ref.answerId, text: '[slow]' }
  const next = await turns.start({ ...follow, operationId: randomUUID(), stamp: (await turns.preview(follow)).stamp })
  for (let i = 0; i < 150 && !turns.open(id).live?.text; i++) await new Promise(resolve => setTimeout(resolve, 10))
  await assert.rejects(studio.switchModel(second, first), { issue: 'studioBusy' })
  assert.deepEqual(service.loads, [])
  turns.cancel(next)
  assert.equal(store.read(id).messages.at(-1)?.status, 'cancelled')
  assert.equal(service.requests[1]?.messages.length, 3)
})

test('Studio uses live per-load limits and reasoning controls, omits a default output cap, and removes unsupported active models', async t => {
  const { studio, config, turns, id, service } = await fixture(t)
  service.context = 65536
  service.extraStatus = { native_context_length: 262144, max_context_length: 8192, requested_context_length: 1024,
    reasoning_style: 'enable_thinking_effort', reasoning_effort_levels: ['high','max'],
    reasoning_effort_default: 'max', supports_tools: false, is_vision: true }
  const catalog = await studio.connect(config)
  const model = catalog.studio!.active!
  const caps = catalog.capabilities![model]!
  assert.equal(caps.runtimeContext, 65536)
  assert.equal(caps.architecture, 262144)
  assert.deepEqual(caps.efforts, ['high','max'])
  assert.equal(caps.defaultEffort, 'max')
  assert.equal(caps.vision, true)
  assert.equal(caps.tools, false)
  const req = { ...request(id), profileId: 'unsloth', model, tuning: { effort: 'max' } }
  assert.equal((await turns.preview(req)).route.context, 65536)
  service.context = null
  await assert.rejects(turns.preview(req), { issue: 'unknownBudget' })
  const manual = { ...req, tuning: { ...req.tuning, context: 32768 } }
  const { stamp } = await turns.preview(manual)
  await turns.start({ ...manual, operationId: randomUUID(), stamp })
  await t.waitFor(() => assert.equal(service.requests.length, 1))
  const body = service.requests[0]!
  assert.equal('max_tokens' in body, false)
  assert.equal('enable_thinking' in body && body.enable_thinking, true)
  assert.equal('reasoning_effort' in body && body.reasoning_effort, 'max')
  for (const status of [{ is_embedding: true }, { type: 'image_generation' }, { is_audio_only: true }]) {
    service.extraStatus = status
    const refreshed = await studio.catalog()
    assert.ok(!refreshed.models.includes(model))
    assert.ok(refreshed.excluded?.some(item => item.id === 'Alpha'))
    await assert.rejects(studio.resolve(model), { issue: 'unsupported' })
  }
})

test('Studio forget stops a pending credential read before any authenticated request', async t => {
  const { studio, config, service } = await fixture(t)
  await studio.connect(config)
  service.auth.length = 0
  const pending = studio.catalog()
  studio.forget()
  assert.equal((await pending).issue, 'studioChanged')
  assert.deepEqual(service.auth, [])
})

test('Studio discards a catalog received after replacing the connection', async t => {
  const { studio, config, connections, service } = await fixture(t)
  await studio.connect(config)
  const gate = Promise.withResolvers<void>()
  service.auth.length = 0
  service.holdStatus = gate.promise
  const pending = studio.catalog()
  try {
    await t.waitFor(() => assert.ok(service.auth.includes('/api/inference/status')))
    service.holdStatus = undefined
    const replacement = await studioStub(t)
    await studio.connect({ ...config, port: replacement.port })
    assert.ok((await connections.catalog('unsloth')).models.length)
  } finally { gate.resolve() }
  const stale = await pending
  assert.equal(stale.issue, 'studioChanged')
  assert.deepEqual(stale.models, [])
})

test('Studio maps only verified template controls to the active model and never sends an unverified effort', async t => {
  const { studio, config, service, connections } = await fixture(t)
  const initial = await studio.connect(config)
  const [model, other] = initial.models as [string, string]
  assert.deepEqual(initial.capabilities![model]!.efforts, ['low','medium','high'])
  assert.equal(initial.capabilities![other]!.reasoning, 'unknown')
  async function send(effort?: string) {
    const route = await connections.resolve('unsloth', model, effort ? { effort } : {})
    for await (const _ of studio.stream(route, [{ role: 'user', content: 'hi' }], new AbortController().signal)) { /* consume */ }
  }
  for (const [status, state] of [
    [{ supports_reasoning: false }, 'unsupported'],
    [{ supports_reasoning: false, reasoning_always_on: true }, 'fixed'],
    [{ reasoning_style: 'enable_thinking', reasoning_always_on: true }, 'fixed'],
    [{ supports_reasoning: undefined, reasoning_style: undefined }, 'unknown'],
    [{ reasoning_style: 'unrecognized' }, 'unknown'],
    [{ reasoning_effort_levels: ['sk-private', null, 'invalid value'] }, 'unknown']
  ] as const) {
    service.extraStatus = status
    const caps = (await studio.resolve(model)).capabilities!
    assert.equal(caps.reasoning, state)
    assert.equal(caps.efforts, undefined)
    assert.ok(!JSON.stringify(caps).includes('private'))
  }
  service.extraStatus = { reasoning_style: 'enable_thinking' }
  const toggle = (await studio.resolve(model)).capabilities!
  assert.equal(toggle.reasoning, 'configurable')
  assert.deepEqual(toggle.booleanEfforts, ['false','true'])
  await send('false')
  const body = service.requests.at(-1)!
  assert.equal('enable_thinking' in body && body.enable_thinking, false)
  assert.equal('reasoning_effort' in body, false)
  await send()
  assert.equal('enable_thinking' in service.requests.at(-1)!, false)
  service.extraStatus = { reasoning_style: 'enable_thinking_effort',
    reasoning_effort_levels: ['max', 'future-format', 'high', 'max'], native_load_id: 'private-load' }
  const active = (await connections.catalog('unsloth')).capabilities![model]!
  assert.ok(!JSON.stringify(active).includes('private-load'))
  assert.deepEqual(active.advertisedEfforts, ['max', 'future-format', 'high'])
  assert.deepEqual(active.efforts, ['max', 'high'])
  service.extraStatus = { reasoning_style: 'enable_thinking_effort', native_load_id: 'private-load' }
  assert.equal((await connections.resolve('unsloth', model)).capabilities?.reasoningSource, 'cache')
  await send('max')
  const cached = service.requests.at(-1)!
  assert.equal('enable_thinking' in cached && cached.enable_thinking, true)
  assert.equal('reasoning_effort' in cached && cached.reasoning_effort, 'max')
  service.extraStatus.native_load_id = 'other-load'
  assert.equal((await connections.resolve('unsloth', model)).capabilities?.reasoning, 'unknown')
})

test('Studio classifies only validation failures for the attempted reasoning control without leaking or replaying', async t => {
  const { studio, config, service, connections } = await fixture(t)
  const model = (await studio.connect(config)).models[0]!
  async function send(effort?: string) {
    const route = await connections.resolve('unsloth', model, effort ? { effort } : {})
    for await (const _ of studio.stream(route, [{ role: 'user', content: 'hi' }], new AbortController().signal)) { /* consume */ }
  }
  const validation = { detail: [{ loc: ['body', 'reasoning_effort'], type: 'literal_error', input: 'private' }] }
  service.chatError = { status: 422, body: validation }
  await assert.rejects(send('high'), error => error instanceof Fault && error.issue === 'reasoningRejected' &&
    !error.message.includes('private'))
  assert.equal(service.requests.length, 1)
  await assert.rejects(send(), { issue: 'studioError' })
  service.chatError = { status: 500, body: validation }
  await assert.rejects(send('high'), { issue: 'studioError' })
  service.chatError = { status: 400, body: { error: { param: 'temperature', code: 'invalid_value' } } }
  await assert.rejects(send('high'), { issue: 'studioError' })
  service.extraStatus = { reasoning_style: 'enable_thinking' }
  service.chatError = { status: 400, body: { error: { param: 'enable_thinking', code: 'unsupported_parameter' } } }
  await assert.rejects(send('false'), { issue: 'reasoningRejected' })
  assert.equal(service.requests.length, 5)
})

test('P1A suppresses a reflected Studio credential before the first reply update', async t => {
  const { studio, config, service, turns, id, store } = await fixture(t)
  const model = (await studio.connect(config)).studio!.active!
  service.reply = fixtureKey
  const input = { ...request(id), profileId: 'unsloth', model }
  const preview = await turns.preview(input)
  const operationId = randomUUID()
  await turns.start({ ...input, stamp: preview.stamp, operationId })
  await t.waitFor(() => assert.ok(!store.hasOpen(id)))
  assert.equal(store.byOperation(operationId)?.failure, 'studioStream')
  assert.ok(!JSON.stringify(turns.open(id)).includes(fixtureKey))
})

test('Unsloth GGUF functions and scoped backend execution never handle the same call twice',async t=>{
  const {studio,service,config,store,connections,id}=await fixture(t)
  service.extraStatus={is_gguf:true,supports_tools:true}
  service.context=64000
  const catalog=await studio.connect(config),model=catalog.studio!.active!
  assert.deepEqual(catalog.capabilities?.[model]?.hosted,['search','code','shell'])
  const {ToolRouter}=await import('../src/main/tools/router')
  const {ToolGateway}=await import('../src/main/tools/gateway')
  const gateway=new ToolGateway(store)
  let approve=false,permission=0
  let requested='search'
  const router=new ToolRouter(store,connections,gateway,()=>({state:'idle'}),async question=>{
    permission++
    assert.match(question.origin,/Additional local request/)
    return {allow:approve}
  })
  const turns=new Turns(store,connections,()=>{},gateway,undefined,router)
  t.after(()=>{turns.shutdown();gateway.close()})
  const send=async()=>{
    const body={...request(id),profileId:'unsloth',model}
    const preview=await turns.preview(body)
    assert.deepEqual(preview.tools?.map(t=>t.name),['chatlas_search','chatlas_code','chatlas_shell'])
    const ref=await turns.start({...body,stamp:preview.stamp,operationId:randomUUID()})
    await t.waitFor(()=>assert.ok(!store.hasOpen(id)))
    return store.read(id).messages.find(m=>m.id===ref.answerId)!
  }
  const frame=(delta:object,finish_reason:string|null=null)=>({model:'studio-a',choices:[{index:0,delta,finish_reason}]})
  const executed:string[]=[]
  service.frames=body=>{
    const history=body.messages as Record<string,unknown>[]
    if(body.enable_tools){
      const names=body.enabled_tools as string[]
      assert.equal(names.length,1)
      assert.equal(body.tools,undefined)
      assert.equal(history.length,1)
      assert.equal(body.max_tool_calls_per_message,1)
      const tool_name=names[0]!
      executed.push(tool_name)
      return [{type:'tool_status',content:'Calling'},{type:'tool_start',tool_name,tool_call_id:'s1'},
        {type:'tool_end',tool_name,tool_call_id:'s1',result:'https://evidence.example/now'},frame({content:'Quoted answer'},'stop')]
    }
    assert.equal(body.max_tool_calls_per_message,0)
    if(history.length===1)return [frame({tool_calls:[{id:'id_1',index:0,type:'function',
      function:{name:'chatlas_'+requested,arguments:'{"query":"test"}'}}]},'tool_calls')]
    assert.equal(history.at(-1)?.tool_call_id,'id_1')
    assert.match(String(history.at(-1)?.content),/Quoted answer/)
    return [frame({content:'Local synthesis'},'stop')]
  }
  assert.equal((await send()).generation?.failure,'toolDenied')
  assert.deepEqual(executed,[])
  approve=true
  const response=await send()
  assert.equal(response.text,'Local synthesis')
  assert.equal(response.results?.sources[0]?.url,'https://evidence.example/now')
  requested='code'
  assert.equal((await send()).text,'Local synthesis')
  assert.equal(permission,3)
  assert.deepEqual(executed,['web_search','python'])
  assert.equal(service.requests.length,7)
  service.extraStatus={supports_tools:true,is_gguf:false}
  assert.equal((await studio.resolve(model)).capabilities?.tools,false)
})
