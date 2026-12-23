import type { Family } from '../../core/routing'
import type { Capabilities } from '../../core/contracts'

// /v1/models for API keys typically supplies identity and lifecycle only.
// These are *capabilities*, never a list of models to offer. Only look up a
// returned ID after checking visibility and shutdown. Match exact snapshots,
// not arbitrary dated suffixes. Plan grants have a different catalog.
const registry = new Map<string, Capabilities>()

// Account eligibility comes from discovery. These rows describe only the
// documented Responses hosted tools for those exact API snapshots.
function hosted(id:string):Family[]{
  if(id.endsWith('-codex'))return ['search','shell']
  const supported:Family[]=['files','connectors']
  if(id!=='gpt-5.4-nano' && /^gpt-(6|5\.[456])/.test(id))supported.push('discovery')
  if(id!=='gpt-4.1-nano')supported.push('search')
  if(!['gpt-5-mini','gpt-5-nano','o4-mini'].includes(id))supported.push('images')
  if(!id.endsWith('-pro')){
    supported.push('code')
    if(/^gpt-(6|5\.[2456])/.test(id))supported.push('shell')
  }
  return supported
}

function register(id: string, values: Capabilities, ...aliases: string[]) {
  const record: Capabilities = {
    endpoint: 'responses', streaming: true, inputs: ['text', 'image'], outputs: ['text'],
    vision: true, tools: true, structured: true, outputLimit: true, maxOutput: 128_000,
    hosted:hosted(id),...values,
    // The Markdown editions include the separate maximum input where published.
    reference: 'https://developers.openai.com/api/docs/models/' + id + '.md',
    verifiedAt: '2026-12-23'
  }
  for (const model of [id, ...aliases]) registry.set(model, record)
}

// Fixed effort support is also documented in /api/docs/guides/reasoning
// and /api/docs/guides/latest-model. Omit conditional sampling parameters.
const fixed = ['low', 'medium', 'high', 'xhigh', 'max']
const large = { providerContext: 1_050_000, maxInput: 922_000, efforts: fixed }
register('gpt-6.3-astra', { ...large, defaultEffort: 'medium', inputs: ['text', 'image', 'audio'] })
register('gpt-6.2-astra', large)
register('gpt-6.2-sol', large)
register('gpt-6.1-sol', { ...large, defaultEffort: 'medium' })
register('gpt-6-astra', large)
const adaptive = { ...large, efforts: ['none', ...fixed], defaultEffort: 'medium' }
for (const id of ['gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
  register(id, adaptive)
}
register('gpt-5.6-sol', adaptive, 'gpt-5.6')

const standard = { providerContext: 400_000, efforts: ['none', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'none' }
register('gpt-5.5', { ...standard, providerContext: 1_050_000, defaultEffort: 'medium' }, 'gpt-5.5-2026-04-23')
register('gpt-5.4', { ...standard, providerContext: 1_050_000 }, 'gpt-5.4-2026-03-05')
for (const id of ['gpt-5.4-mini', 'gpt-5.4-nano']) register(id, { ...standard, maxInput: 272_000 }, id + '-2026-03-17')
register('gpt-5.2', standard, 'gpt-5.2-2025-12-11')
register('gpt-5.1', { ...standard, efforts: ['none', 'low', 'medium', 'high'] }, 'gpt-5.1-2025-11-13')
const pro = { structured: false, efforts: ['medium', 'high', 'xhigh'] }
register('gpt-5.4-pro', { ...pro, providerContext: 1_050_000, defaultEffort: 'medium' }, 'gpt-5.4-pro-2026-03-05')
register('gpt-5.2-pro', { ...pro, providerContext: 400_000 }, 'gpt-5.2-pro-2025-12-11')
for (const id of ['gpt-5.3-codex', 'gpt-5.2-codex']) {
  register(id, { providerContext: 400_000, maxInput: 272_000, efforts: ['low', 'medium', 'high', 'xhigh'] })
}

// Preserve legacy routes when explicitly returned by the account.
for (const id of ['gpt-5', 'gpt-5-mini', 'gpt-5-nano']) {
  register(id, { providerContext: 400_000, maxInput: 272_000, efforts: ['minimal', 'low', 'medium', 'high'] }, id + '-2025-08-07')
}
for (const id of ['o3', 'o4-mini']) {
  register(id, { providerContext: 200_000, maxOutput: 100_000, efforts: ['low', 'medium', 'high'] }, id + '-2025-04-16')
}
const sampling = { temperature: true, topP: true, efforts: [] }
for (const id of ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano']) {
  register(id, { ...sampling, providerContext: 1_047_576, maxOutput: 32_768 }, id + '-2025-04-14')
}
const omni = { ...sampling, providerContext: 128_000, maxOutput: 16_384 }
register('gpt-4o', omni, 'gpt-4o-2024-08-06', 'gpt-4o-2024-11-20')
register('gpt-4o-mini', omni, 'gpt-4o-mini-2024-07-18')

export function openAIFallback(authorization: 'apiKey' | 'oauth', id: string) {
  return authorization === 'apiKey' ? registry.get(id) : undefined
}
