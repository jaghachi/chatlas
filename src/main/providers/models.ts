import { check } from '../../core/errors'
import { object } from './http'

export interface Choice {
  id: string
  name: string
  context: number
  efforts?: string[]
}

// Reviewed text + streaming Responses families. The catalog alone also includes
// image, embedding, realtime, legacy chat and other incompatible endpoints.
// Use conservative working windows below the published limits, including room
// for a reply. A newly listed model must be reviewed before it can be used.
const limits = new Map([
  ['gpt-6.3-astra', 256000], ['gpt-6.2-sol', 256000], ['gpt-6.1-sol', 256000], ['gpt-6-luna', 256000],
  ['gpt-5.5', 256000], ['gpt-5.4', 256000], ['gpt-5.4-mini', 128000], ['gpt-5.4-nano', 128000],
  ['gpt-5.2', 128000], ['gpt-5.1', 128000], ['gpt-5', 128000], ['gpt-5-mini', 128000], ['gpt-5-nano', 128000],
  ['gpt-4.1', 128000], ['gpt-4.1-mini', 128000], ['gpt-4.1-nano', 128000],
  ['gpt-4o', 64000], ['gpt-4o-mini', 64000], ['o3', 64000], ['o4-mini', 64000]
])

export function effortOptions(id: string, advertised?: unknown) {
  const levels = ['none','minimal','low','medium','high','xhigh','max']
  if (Array.isArray(advertised)) {
    const options = advertised.map(item => object(item) ? item.effort : item)
    return levels.filter(level => options.includes(level))
  }
  const name = id.replace(/-\d{4}-\d{2}-\d{2}$/, '')
  if (/^gpt-6\.[123]-(astra|sol)$/.test(name)) return levels.slice(2)
  if (name === 'gpt-6-luna') return ['none','low','medium','high']
  if (/^gpt-5\.[245]/.test(name)) return ['none','low','medium','high','xhigh']
  if (name === 'gpt-5.1') return ['none','low','medium','high']
  if (/^gpt-5(-mini|-nano)?$/.test(name)) return levels.slice(1,5)
  if (/^(o3|o4-mini)$/.test(name)) return levels.slice(2,5)
  return []
}

function contextFor(id: string) {
  return limits.get(id.replace(/-\d{4}-\d{2}-\d{2}$/, ''))
}

export function apiModels(body: Record<string, unknown>): Choice[] {
  check(Array.isArray(body.data), 'catalog')
  const choices = new Map<string, Choice>()
  for (const entry of body.data) {
    if (!object(entry) || typeof entry.id !== 'string' || (entry.object && entry.object !== 'model')) continue
    if (entry.shutdown_date && !(Date.parse(String(entry.shutdown_date)) > Date.now())) continue
    const context = contextFor(entry.id)
    if (context) choices.set(entry.id, { id: entry.id, name: entry.id, context, efforts: effortOptions(entry.id) })
  }
  return [...choices.values()].sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }))
}

export function planModels(body: Record<string, unknown>): Choice[] {
  check(Array.isArray(body.models), 'catalog')
  const choices = new Map<string, Choice>()
  let unbounded = false
  for (const entry of body.models) {
    if (!object(entry) || entry.visibility !== 'list' || typeof entry.slug !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(entry.slug) || choices.has(entry.slug) ||
        typeof entry.display_name !== 'string' || !entry.display_name.trim() || entry.display_name.length > 120) continue
    if (Array.isArray(entry.input_modalities) && !entry.input_modalities.includes('text')) continue
    if (Array.isArray(entry.output_modalities) && !entry.output_modalities.includes('text')) continue
    if (entry.supports_streaming === false) continue
    const advertised = entry.context_window ?? entry.context_length
    const known = contextFor(entry.slug)
    const bound = typeof advertised === 'number' && Number.isSafeInteger(advertised) ? advertised : undefined
    if ((!known && !bound) || (bound !== undefined && bound < 10000)) {
      unbounded = true
      continue
    }
    const context = Math.min(known ?? 128000, bound ?? Infinity)
    choices.set(entry.slug, { id: entry.slug, name: entry.display_name, context,
      efforts: effortOptions(entry.slug, entry.supported_reasoning_levels ?? entry.supported_reasoning_efforts) })
  }
  check(choices.size || !unbounded, 'unknownBudget')
  return [...choices.values()]
}
