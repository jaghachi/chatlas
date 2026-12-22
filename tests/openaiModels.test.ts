import assert from 'node:assert/strict'
import test from 'node:test'
import { contextSource, inputBudget, modelBudget } from '../src/core/capabilities'
import { apiModels, planModels, type Exclusion } from '../src/main/providers/models'

const astra = { slug: 'gpt-6.3-astra', visibility: 'list', display_name: 'GPT-6.3 Astra' }
const future = {
  id: 'next-codex-v7', display_name: 'Next Codex', supported_endpoints: ['/v1/responses'],
  supports_streaming: true, input_modalities: ['text', 'image'], output_modalities: ['text']
}

test('default and maximum, explicit unavailability and fine-tuned IDs remain distinct', () => {
  const id = 'ft:chat-model:workspace::example'
  const excluded: Exclusion[] = []
  const [first, second] = apiModels({ data: [
    { ...future, id, max_context_window: 450000 },
    { id: astra.slug, context_window: 1050000 },
    { ...future, available: false }
  ] }, excluded)
  assert.equal(first?.id, id)
  assert.equal(contextSource(first!.capabilities), 'Unknown')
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
  assert.equal(inputBudget(modelBudget(c, false)), 258400)
  assert.equal(modelBudget(c, false, 872000).context, 872000)
  assert.equal(modelBudget(c, false, 872001).context, 0)
  assert.deepEqual(second!.efforts, [])
  assert.equal(modelBudget(second!.capabilities, false).context, 12288)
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
  assert.equal(contextSource(plan!.capabilities), 'Unknown')
  assert.equal(plan!.capabilities.maxOutput, undefined)
  assert.equal(plan!.capabilities.efforts, undefined)
  assert.equal(plan!.capabilities.outputLimit, false)
  assert.equal(modelBudget(plan!.capabilities, false).context, 0)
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
  assert.equal(contextSource(c), 'Unknown')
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
    assert.equal(contextSource(c), 'Unknown')
    assert.equal(c.maxInput, undefined)
    assert.equal(c.maxOutput, undefined)
    assert.equal(c.effectivePercent, undefined)
    assert.deepEqual(model!.efforts, ['new'])
    assert.ok(!JSON.stringify(model).includes('private'))
  }
})
