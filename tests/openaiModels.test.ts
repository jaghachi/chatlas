import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { contextSource, inputBudget, modelBudget, reasoningSource, reasoningState } from '../src/core/capabilities'
import { validate } from '../src/main/ipc/validate'
import { apiModels, planModels, type Exclusion } from '../src/main/providers/models'

const astra = { slug: 'gpt-6.3-astra', visibility: 'list', display_name: 'GPT-6.3 Astra' }
const future = {
  id: 'next-codex-v7', display_name: 'Next Codex', supported_endpoints: ['/v1/responses'],
  supports_streaming: true, input_modalities: ['text', 'image'], output_modalities: ['text']
}

test('affirmative endpoint evidence admits new IDs without guessing other capabilities', () => {
  const excluded: Exclusion[] = []
  const id = 'vendor/next+codex:release@v2'
  const [newModel, alias] = apiModels({ data: [
    { id, display_name: 'Next: Codex Edition', supported_endpoints: ['v1/responses'] },
    { id: 'other', capabilities: { responses: true } },
    { id: 'looks-like-codex' }, { id: 'nope', supported_endpoints: ['chat/completions'] },
    { ...future, model_type: 'embedding' }, { ...future, supports_responses: true, capabilities: { responses: false } },
    { ...future, capabilities: { streaming: false } }, { ...future, supported_in_api: false }
  ] }, excluded)
  assert.equal(newModel!.id, id)
  assert.equal(newModel!.name, 'Next: Codex Edition')
  assert.equal(alias!.id, 'other')
  const c = newModel!.capabilities
  assert.equal(c.endpoint, 'responses')
  assert.equal(c.streaming, undefined)
  assert.equal(c.inputs, undefined)
  assert.equal(c.outputs, undefined)
  assert.equal(reasoningState(c), 'unknown')
  assert.equal(reasoningSource(c), 'default')
  assert.equal(excluded.length, 6)
  assert.match(excluded[0]!.reason, /unverified/)
  assert.match(excluded[1]!.reason, /does not support/)
  assert.match(excluded[2]!.reason, /model type/)
  assert.match(excluded[3]!.reason, /does not support/)
  assert.match(excluded[4]!.reason, /streaming/)
  assert.match(excluded[5]!.reason, /eligible/)
})

test('account visibility and eligibility control discovery, independent of Codex and API naming', () => {
  const excluded: Exclusion[] = []
  const visible = { visibility: 'list', supported_in_api: false }
  const models = planModels({ models: [
    { ...visible, slug: 'test-codex+latest', display_name: 'Codex preview' },
    { ...visible, slug: 'codex-dev', visibility: 'hide' },
    { ...visible, slug: 'other', eligible: false }, { ...visible, slug: 'hidden', hidden: true },
    { ...visible, slug: 'test-codex+latest' },
    { slug: 'ambiguous' }, { ...visible, slug: 'unknown-reasoning' }
  ] }, excluded)
  assert.deepEqual(models.map(m => m.id), ['test-codex+latest', 'unknown-reasoning'])
  assert.equal(models[0]?.name, 'Codex preview')
  assert.deepEqual(models[1]?.efforts, [])
  assert.match(excluded[0]!.reason, /Hidden/)
  assert.match(excluded[1]!.reason, /eligible/)
  assert.match(excluded[3]!.reason, /Duplicate/)
  assert.equal(excluded[4]!.malformed, true)
})

test('safe namespace and fine-tune IDs cross IPC intact, unsafe IDs never enter diagnostics', () => {
  const profileId = randomUUID()
  for (const id of ['vendor/模型:next+2@beta', 'ft:future:lab::123', 'next+' + 'm'.repeat(400)]) {
    assert.equal(apiModels({ data: [{ id, supports_responses: true }] })[0]?.id, id)
    validate('budget', { profileId, model: id })
    validate('preview', { profileId, model: id, conversationId: randomUUID(), targetId: null, action: 'continue', text: 'Hi' })
  }
  for (const id of ['https://host', 'dir/../path', 'C:/path', 'bad\nline', 'user@example.com', 'sk-secret', 'a'.repeat(513)]) {
    const excluded: Exclusion[] = []
    assert.deepEqual(apiModels({ data: [{ id, supports_responses: true }] }, excluded), [])
    assert.equal(excluded[0]!.id, 'Entry 1')
    assert.throws(() => validate('budget', { profileId, model: id }), { issue: 'missing' })
  }
})

test('reasoning support distinguishes missing, malformed, explicitly empty, fixed, unsupported and configurable', () => {
  const [missing, malformed, empty, fixed, unsupported, configured, onlyDefault] = planModels({ models: [
    {}, { supported_reasoning_levels: [null, {}, 42, 'invalid level', 'sk-hidden'] },
    { supported_reasoning_levels: [] },
    { supports_reasoning: true, supports_reasoning_effort: false, default_reasoning_effort: 'medium',
      supported_reasoning_efforts: ['low', 'medium'] },
    { supported_reasoning_levels: ['high'], capabilities: { reasoning: false } },
    { capabilities: { reasoning: { default_effort: 'adaptive-2', supported_efforts: [
      { effort: 'adaptive-2' }, 'adaptive-2', 'off', null, { description: 'private' }] } } },
    { default_reasoning_level: 'balanced' }
  ].map((config, i) => ({ slug: 'future-' + i, visibility: 'list', ...config })) }).map(m => m.capabilities)
  for (const value of [missing!, malformed!]) {
    assert.equal(reasoningState(value), 'unknown')
    assert.equal(value.efforts, undefined)
  }
  assert.equal(empty!.reasoning, 'unknown')
  assert.equal(empty!.reasoningSource, 'catalog')
  assert.deepEqual(empty!.efforts, [])
  assert.equal(fixed!.reasoning, 'fixed')
  assert.equal(fixed!.defaultEffort, 'medium')
  assert.deepEqual(fixed!.efforts, [])
  assert.equal(unsupported!.reasoning, 'unsupported')
  assert.deepEqual(unsupported!.efforts, [])
  assert.deepEqual(unsupported!.advertisedEfforts, ['high'])
  assert.equal(configured!.reasoning, 'configurable')
  assert.equal(configured!.reasoningSource, 'catalog')
  assert.deepEqual(configured!.efforts, ['adaptive-2', 'off'])
  assert.equal(configured!.defaultEffort, 'adaptive-2')
  assert.equal(onlyDefault!.reasoning, 'fixed')
  assert.deepEqual(onlyDefault!.efforts, [])
})

test('explicit reasoning restrictions win over verified API efforts', () => {
  const [original, disabled, fixed, empty, dynamic] = apiModels({ data: [
    { id: astra.slug },
    { id: 'gpt-5.3-codex', supports_reasoning: false, supported_reasoning_efforts: ['high'] },
    { id: 'gpt-5.4', reasoning: { configurable: false } },
    { id: 'gpt-6-luna', supported_reasoning_efforts: [] },
    { id: 'gpt-5.2', supported_reasoning_efforts: ['dynamic'] }
  ] }).map(m => m.capabilities)
  assert.equal(reasoningSource(original!), 'registry')
  assert.equal(reasoningState(original!), 'configurable')
  assert.equal(disabled!.reasoning, 'unsupported')
  assert.equal(fixed!.reasoning, 'fixed')
  assert.equal(empty!.reasoning, 'unknown')
  for (const c of [disabled!, fixed!, empty!]) {
    assert.deepEqual(c.efforts, [])
    assert.equal(c.defaultEffort, undefined)
    assert.equal(c.reasoningSource, 'catalog')
  }
  assert.deepEqual(dynamic!.efforts, ['dynamic'])
  assert.equal(dynamic!.defaultEffort, undefined)
})

test('default and maximum, explicit unavailability and fine-tuned IDs remain distinct', () => {
  const id = 'ft:chat-model:workspace::example'
  const excluded: Exclusion[] = []
  const [first, second] = apiModels({ data: [
    { ...future, id, max_context_window: 450000 },
    { id: astra.slug, context_window: 1050000 },
    { ...future, available: false }
  ] }, excluded)
  assert.equal(first?.id, id)
  assert.equal(contextSource(first!.capabilities), 'Detected')
  assert.equal(modelBudget(first!.capabilities, false).context, 450000)
  assert.equal(modelBudget(first!.capabilities, false, 300000).context, 300000)
  assert.equal(second?.capabilities.maxInput, 922000)
  assert.match(excluded[0]!.reason, /unavailable/)
})

test('plan catalog preserves account order and separates default, maximum and usable context', () => {
  const [first, second] = planModels({ models: [
    { ...astra, context_window: 272000, max_context_window: 872000,
      effective_context_window_percent: 95, default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'ultra' }, { effort: 'persistent' },
        { effort: 'new-level' }, 'medium'] },
    { slug: 'different', visibility: 'list', context_length: 12288, supported_reasoning_efforts: [] }
  ] })
  assert.equal(first!.name, 'GPT-6.3 Astra')
  const c = first!.capabilities
  assert.equal(c.defaultContext, 272000)
  assert.equal(c.maxContext, 872000)
  assert.equal(c.providerContext, undefined)
  assert.equal(c.maxInput, undefined)
  assert.equal(c.defaultEffort, 'medium')
  assert.deepEqual(c.advertisedEfforts, ['medium', 'ultra', 'persistent', 'new-level'])
  assert.deepEqual(first!.efforts, ['medium', 'new-level'])
  assert.equal(modelBudget(c, false).context, 872000)
  assert.equal(inputBudget(modelBudget(c, false)), 828400)
  assert.equal(modelBudget(c, false, 872000).context, 872000)
  assert.equal(modelBudget(c, false, 872001).context, 0)
  assert.deepEqual(second!.efforts, [])
  assert.equal(modelBudget(second!.capabilities, false).context, 12288)
})

test('OpenAI discovery checks both catalog and nested window fields and ignores malformed values', () => {
  const [plan] = planModels({ models: [{ ...astra, default_context_window: 32000, context_length: 64000,
    context_window: 'invalid', capabilities: { context_window: 128000 } }] })
  assert.equal(modelBudget(plan!.capabilities, false).context, 128000)
  const [api] = apiModels({ data: [{ id: astra.slug, context_window: 64000, max_context_window: 128000,
    capabilities: { max_context_window: 256000, max_context_length: 320000 } }] })
  assert.equal(modelBudget(api!.capabilities, false).context, 320000)
  assert.equal(api!.capabilities.maxInput, undefined)
})

test('API metadata overrides larger and smaller documented windows, including a separate input limit', () => {
  const [large, small] = apiModels({ data: [
    { id: astra.slug, context_window: 2_000_000, max_output_tokens: 4000, supported_reasoning_levels: [],
      input_modalities: ['text'], supports_tools: false, supports_max_output_tokens: false },
    { id: 'gpt-5.3-codex', context_window: 20000, max_input_tokens: 10000, max_output_tokens: 1500 }
  ] })
  const c = large!.capabilities
  assert.equal(contextSource(c), 'Detected')
  assert.equal(modelBudget(c, false).context, 2_000_000)
  assert.equal(inputBudget(modelBudget(c, false)), 1_996_000)
  assert.equal(c.maxInput, undefined)
  assert.equal(c.defaultEffort, undefined)
  assert.equal(c.vision, false)
  assert.equal(c.tools, false)
  assert.equal(c.outputLimit, false)
  assert.deepEqual(large!.efforts, [])
  const budget = modelBudget(small!.capabilities, false)
  assert.equal(budget.context, 20000)
  assert.equal(budget.reserve, 1500)
  assert.equal(inputBudget(budget), 10000)
})

test('API documentation is a per-field fallback for exact returned API IDs only', () => {
  const [api, codex] = apiModels({ data: [{ id: astra.slug }, { id: 'gpt-5.3-codex' }, { id: 'gpt-5.3-codex-2099-01-01' }] })
  const c = api!.capabilities
  assert.equal(contextSource(c), 'Verified fallback')
  assert.equal(c.providerContext, 1_050_000)
  assert.equal(c.maxInput, 922_000)
  assert.equal(c.maxOutput, 128_000)
  assert.match(c.reference!, /developers\.openai\.com.+gpt-6\.3-astra/)
  assert.match(c.verifiedAt!, /^\d{4}-\d\d-\d\d$/)
  assert.equal(codex!.id, 'gpt-5.3-codex')
  assert.equal(codex!.capabilities.providerContext, 400_000)
  assert.equal(codex!.capabilities.maxInput, 272_000)
  assert.deepEqual(codex!.efforts, ['low', 'medium', 'high', 'xhigh'])
  const [plan] = planModels({ models: [astra] })
  assert.equal(contextSource(plan!.capabilities), 'Safe default')
  assert.equal(plan!.capabilities.maxOutput, undefined)
  assert.equal(plan!.capabilities.efforts, undefined)
  assert.equal(plan!.capabilities.outputLimit, false)
  assert.equal(modelBudget(plan!.capabilities, false).context, 16_384)
})

test('new compatible models are deduplicated and stay visible without a context window', () => {
  const excluded: Exclusion[] = []
  const models = apiModels({ data: [
    { ...future, capabilities: { supports_structured_outputs: true, supports_tools: true,
      supported_parameters: ['temperature', 'top_p', 'max_output_tokens'] } }, future,
    { id: 'another', endpoints: ['responses'], input_modalities: ['text'], output_modalities: ['text'],
      supports_streaming: true, supports_temperature: false }
  ] }, excluded)
  assert.deepEqual(models.map(m => m.id), [future.id, 'another'])
  assert.equal(models[0]!.name, 'Next Codex')
  const c = models[0]!.capabilities
  assert.equal(contextSource(c), 'Safe default')
  assert.equal(c.tools, true)
  assert.equal(c.structured, true)
  assert.equal(c.vision, true)
  assert.equal(c.temperature, true)
  assert.equal(c.topP, true)
  assert.equal(c.outputLimit, true)
  assert.equal(models[1]!.capabilities.temperature, false)
  assert.equal(models[1]!.capabilities.topP, undefined)
  assert.match(excluded[0]!.reason, /Duplicate/)
  assert.deepEqual(planModels({ models: [{ slug: 'brand-new', visibility: 'list' }] }).map(m => m.name), ['brand-new'])
})

test('catalog diagnostics distinguish confirmed incompatibility, missing evidence and malformed metadata', () => {
  const excluded: Exclusion[] = []
  assert.deepEqual(apiModels({ data: [
    { id: 'unknown' }, { id: 'gpt-4o', supports_streaming: false },
    { id: 'gpt-5.3-codex', supported_endpoints: ['/v1/chat/completions'] },
    { ...future, output_modalities: ['audio'] }, { id: 'gpt-5.4', shutdown_date: '2001-05-01' },
    { ...future, input_modalities: [{}] }, null, { id: 'sk-example' }
  ] }, excluded), [])
  assert.equal(excluded.length, 8)
  assert.match(excluded[0]!.reason, /unverified/)
  assert.match(excluded[1]!.reason, /streaming/)
  assert.match(excluded[2]!.reason, /Responses/)
  assert.match(excluded[3]!.reason, /text/)
  assert.match(excluded[4]!.reason, /shut down/)
  assert.ok(excluded.slice(5).every(e => e.malformed))
  assert.ok(!JSON.stringify(excluded).includes('sk-example'))
  assert.deepEqual(planModels({ models: [
    { ...astra, visibility: 'hide' }, { ...astra, supports_responses: false },
    { ...astra, input_modalities: ['audio'] }
  ] }), [])
  assert.throws(() => planModels({ models: null }), { issue: 'malformedCatalog' })
  assert.deepEqual(apiModels({ data: [] }), [])
})

test('invalid provider values never become limits, labels or raw diagnostics', () => {
  for (const value of [0, -1, null, undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '4200', 0.5, {}, []]) {
    const [model] = planModels({ models: [{ ...astra, context_window: value, max_context_window: value,
      max_input_tokens: value, max_output_tokens: value, effective_context_window_percent: value,
      display_name: 'Authorization: Bearer private', owner: 'private', supported_reasoning_levels: [
        null, {}, 'sk-private', { effort: 'new', description: 'private' }
      ] }] })
    const c = model!.capabilities
    assert.equal(model!.name, astra.slug)
    assert.equal(contextSource(c), 'Safe default')
    assert.equal(modelBudget(c, false).context, 16_384)
    assert.equal(c.maxInput, undefined)
    assert.equal(c.maxOutput, undefined)
    assert.equal(c.effectivePercent, undefined)
    assert.deepEqual(model!.efforts, ['new'])
    assert.ok(!JSON.stringify(model).includes('private'))
  }
})


test('Direct hosted tools reflect the connection, exact API version and catalog restrictions',()=>{
  const caps=(id:string,extra:Record<string,unknown>={})=>apiModels({data:[{id,...extra}]})[0]!.capabilities
  assert.deepEqual(caps('gpt-5.3-codex').hosted,['search','shell'])
  assert.equal(caps('gpt-5-mini').hosted?.includes('images'),false)
  assert.equal(caps('gpt-5.4-mini-2026-03-17').hosted?.includes('discovery'),true)
  assert.equal(caps('gpt-5.4-nano').hosted?.includes('discovery'),false)
  assert.equal(caps('gpt-4.1-nano').hosted?.includes('search'),false)
  assert.equal(caps('gpt-5.4',{supports_web_search:false}).hosted?.includes('search'),false)
  assert.deepEqual(caps('gpt-5.4',{supported_tools:[]}).hosted,[])
  assert.equal(caps('gpt-5.4',{supported_tools:[]}).tools,false)
  const futureTools=caps(future.id,{...future,supported_tools:['function','web_search','computer_use']})
  assert.deepEqual(futureTools.hosted,['search'])
  assert.equal(futureTools.tools,true)
  const plan=planModels({models:[{...astra,supported_tools:['function','image_generation','file_search','web_search','mcp']}]})[0]!
  assert.deepEqual(plan.capabilities.hosted,['search'])
  assert.match(plan.capabilities.limitations?.images ?? '',/ChatGPT sign-in/)
})
