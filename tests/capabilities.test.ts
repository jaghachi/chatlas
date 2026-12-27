import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { configuredRoute, contextCeiling, contextSource, inputBudget, modelBudget, validTuning } from '../src/core/capabilities'
import { Connections, type Provider } from '../src/core/connections'
import { planContext } from '../src/core/contextPlan'
import type { Capabilities, Input, Route } from '../src/core/contracts'
import { buildContext, measureContext } from '../src/core/conversations'
import { summaryBatch } from '../src/core/modelSummaries'
import { combineServices,emptyPreferences,nativeOffer,resolveTools,type ToolChoices } from '../src/core/routing'
import { responseOptions } from '../src/main/providers/responseTools'
import { Turns } from '../src/core/turns'
import { validate } from '../src/main/ipc/validate'
import { planModels } from '../src/main/providers/models'
import { Responses } from '../src/main/providers/responses'
import { pending, request, route, temporary } from './helpers'

test('CW-01 the 320k account leaves 291k with 8k output, 1k overhead and 20k estimated input', () => {
  const budget = { ...modelBudget({ providerContext: 320000 }, false, undefined, 8000), overhead: 1000 }
  const history: Input[] = [{ role: 'user', content: 'a'.repeat(19680) }]
  assert.equal(inputBudget(budget) - measureContext(history, budget), 291000)
})

test('meter, preview, commit and provider agree at independent input and output boundaries', async t => {
  const { store, id } = temporary(t)
  const models: Record<string, Capabilities> = {
    small: { endpoint: 'ollama', defaultContext: 64000, maxInput: 420, maxOutput: 500, outputLimit: true },
    large: { endpoint: 'ollama', defaultContext: 1_000_000, outputLimit: true, efforts: ['future-high'] },
    unknown: { endpoint: 'ollama', outputLimit: true }
  }
  const sent: Route[] = []
  const provider: Provider = {
    async models() { return Object.keys(models) },
    async inspect(model) { return { ...route, overhead: 0, capabilities: models[model] } },
    async *stream(current) { sent.push(current); yield { kind: 'text', text: 'ok' }; yield { kind: 'end', status: 'completed' } }
  }
  const connections = new Connections(store, provider)
  const turns = new Turns(store, connections, () => {})
  t.after(() => turns.shutdown())
  const req = { ...request(id, null, 'a'.repeat(100)), model: 'small', tuning: { limit: 500 } }
  const budget = turns.budget(await connections.resolve('ollama', req.model, req.tuning))
  const plan = planContext(buildContext([], req), budget)
  assert.equal(plan.estimate, inputBudget(budget))
  assert.equal(plan.estimate, 420)
  const preview = await turns.preview(req)
  assert.equal(preview.estimate, plan.estimate)
  const excess = { ...req, text: req.text + 'a' }
  await assert.rejects(turns.preview(excess), { issue: 'budget' })
  await assert.rejects(turns.start({ ...excess, stamp: preview.stamp, operationId: randomUUID() }), { issue: 'budget' })
  await assert.rejects(turns.preview({ ...req, tuning: { limit: 501 } }), { issue: 'budget' })
  await assert.rejects(turns.preview({ ...req, tuning: { temperature: 0 } }), { issue: 'tuning' })
  const bigger = { ...excess, text: 'x'.repeat(300000), model: 'large', tuning: { effort: 'future-high', limit: 180000 } }
  validate('preview', bigger)
  assert.equal(inputBudget((await turns.preview(bigger)).route), 820000)
  const fallback = await turns.preview({ ...req, model: 'unknown' })
  assert.equal(fallback.route.context, 16_384)
  assert.equal(fallback.route.reserve, 500)
  await assert.rejects(turns.preview({ ...req, model: 'unknown', text: 'x'.repeat(16_384) }), { issue: 'budget' })
  const manual = { ...req, model: 'unknown', tuning: { context: 550000, limit: 20000 } }
  const configured = await turns.preview(manual)
  assert.equal(inputBudget(configured.route), 530000)
  assert.deepEqual(configured.route.tuning, { limit: 20000 })
  assert.equal(sent.length, 0)
  await turns.start({ ...req, stamp: preview.stamp, operationId: randomUUID() })
  await t.waitFor(() => assert.equal(store.hasOpen(id), false))
  assert.deepEqual(sent, [preview.route])
})

test('automatic context uses the largest usable window and respects fixed runtime and connection limits', () => {
  const caps = { defaultContext: 8192, maxContext: 128000, effectivePercent: 95, maxInput: 100000 }
  assert.equal(inputBudget(modelBudget(caps, false)), 100000)
  assert.equal(modelBudget({ ...caps, connectionContext: 64000 }, false).context, 64000)
  assert.equal(modelBudget({ ...caps, runtimeContext: 4096 }, true).context, 4096)
  assert.equal(modelBudget({ ...caps, adjustableContext: true, runtimeContext: 4096 }, true).context, 128000)
  assert.equal(modelBudget({ adjustableContext: true, runtimeContext: 4096, defaultContext: 8192 }, true).context, 8192)
  assert.equal(modelBudget({ runtimeContext: 4096, architecture: 128000 }, true).context, 4096)
  assert.equal(modelBudget({ maxContext: 4096 }, false).context, 4096)
  assert.equal(contextSource({ maxContext: 4096 }, true), 'Cached')
})

test('safe default is only a planning budget and never becomes a discovered cap', () => {
  const caps = { maxContext: NaN, runtimeContext: -1, defaultContext: 0.5, maxInput: 3000, maxOutput: 500 }
  assert.equal(contextSource(caps, true), 'Safe default')
  assert.equal(contextCeiling(caps), undefined)
  assert.deepEqual(modelBudget(caps, false), { context: 16_384, reserve: 500, maxInput: 3000 })
  assert.equal(modelBudget(caps, true, 50000).context, 50000)
  assert.equal(modelBudget(caps, true, -1).context, 0)
})

test('summary chunks use the same model window and independent input cap', t => {
  const { store, id } = temporary(t)
  const attempt = pending(id)
  store.commit({ attempt, newPrompt: { parentId: null, text: 'source' }, selectionAtStart: null })
  store.save({ ...attempt, status: 'completed', text: 'Long summary source. '.repeat(500) })
  const { messages } = store.read(id)
  const budget = configuredRoute({ ...route, capabilities: { endpoint: 'chat', maxInput: 1800, maxOutput: 300 } },
    { context: 50000 })
  const batch = summaryBatch([{ id: null, role: 'assistant', content: '', modelSummary: true,
    summaryOf: [attempt.answerId] }], messages, budget)!
  assert.ok(batch.groups[0]!.length > 1)
  for (const chunk of batch.groups[0]!) assert.ok(measureContext(chunk, budget) <= 1800)
})

test('official plan transport omits forbidden options even when a model advertises them', async () => {
  const caps = planModels({ models: [{ slug: 'test', visibility: 'list', context_window: 272000,
    supports_temperature: true, supports_top_p: true, supports_max_output_tokens: true,
    supported_reasoning_levels: ['new-level', 'persistent'] }] })[0]!.capabilities
  const tuning = { temperature: 0, topP: 0.8, limit: 100, effort: 'new-level' }
  assert.deepEqual(validTuning(caps, tuning), { effort: 'new-level' })
  assert.deepEqual(validTuning(caps, { effort: 'persistent' }), {})
  const payloads: unknown[] = []
  const client = new Responses(async (_, init) => {
    payloads.push(JSON.parse(String(init.body)))
    return new Response('data: ' + JSON.stringify({ type: 'response.completed',
      response: { status: 'completed', output: [], usage: { input_tokens: 37 } } }) + '\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const input: Input[] = [{ role: 'system', content: 'Help' }, { role: 'user', content: 'Hello' }]
  const received = []
  for await (const event of client.stream('fixture', 'test', input, new AbortController().signal, true, tuning)) received.push(event)
  assert.deepEqual(payloads, [{ model: 'test', input: [{ role: 'developer', content: 'Help' }, input[1]],
    stream: true, store: false, reasoning: { effort: 'new-level' } }])
  assert.equal(received[0]?.kind === 'end' && received[0].inputTokens, 37)
})

test('malformed manual settings fail closed and neither input nor output headroom is counted twice', () => {
  const caps = { defaultContext: 10000, effectivePercent: 90, maxInput: 9400, outputLimit: true }
  assert.equal(inputBudget(modelBudget(caps, false, undefined, 200)), 9000)
  assert.equal(inputBudget(modelBudget(caps, false, undefined, 1500)), 8500)
  assert.equal(inputBudget(modelBudget(caps, false, 5000, 100)), 4500)
  for (const bad of [NaN, Infinity, -1, 0, 3.1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(inputBudget(modelBudget(caps, false, bad)), 0)
    assert.equal(inputBudget(modelBudget(caps, false, undefined, bad)), 0)
    assert.throws(() => validate('preview', { ...request(randomUUID()), tuning: { context: bad } }))
  }
})


test('Hosted combinations resolve before sending. Explicit native choices outrank incompatible implicit defaults',()=>{
  const gemini=(model:string,choices:ToolChoices={},functions=false)=>{
    const routing=resolveTools(emptyPreferences(),'gemini',{native:['search','maps','fetch','files','code'],functions},{choices})
    combineServices('gemini',model,routing,functions)
    return routing
  }
  const basic=gemini('gemini-3-flash-preview')
  assert.deepEqual(basic.native,['search','fetch','code'])
  assert.match(basic.choices.find(c=>c.family==='maps')!.reason!,/3.5/)
  assert.deepEqual(gemini('gemini-3-flash-preview',{maps:{kind:'native'}}).native,['fetch','code','maps'])
  assert.deepEqual(gemini('gemini-3.8-flash',{},true).native,['search','fetch','code','maps'])
  assert.deepEqual(gemini('gemini-3.8-flash',{files:{kind:'native'}},true).native,['files'])
  assert.deepEqual(gemini('gemini-2.5-flash-lite',{},true).native,[])
  const api:Route={...route,profile:{...route.profile,provider:'openai',authorization:'apiKey'},model:'gpt-5',
    tuning:{effort:'minimal'},capabilities:{hosted:['code','search','files','connectors']}}
  const result=nativeOffer(api,true)
  assert.deepEqual(result.native,['code'])
  assert.match(result.reasons?.search ?? '',/minimal/)
  assert.match(result.reasons?.files ?? '',/store/)
  assert.match(result.reasons?.connectors ?? '',/public MCP/)
  const routing={native:['shell' as const],choices:[],revision:1,resources:{skills:['skill_example@2']}}
  const {options}=responseOptions('openai',undefined,routing)
  assert.deepEqual(options.tools,[{type:'shell',environment:{type:'container_auto',
    skills:[{type:'skill_reference',skill_id:'skill_example',version:'2'}]}}])
  assert.throws(()=>responseOptions('plan',undefined,routing))
})
