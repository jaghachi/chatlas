import { check } from '../../core/errors'
import { object } from './http'

export interface Choice {
  id: string
  name: string
  context: number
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
    if (context) choices.set(entry.id, { id: entry.id, name: entry.id, context })
  }
  return [...choices.values()].sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }))
}
