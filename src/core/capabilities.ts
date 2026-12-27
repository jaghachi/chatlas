import type { Capabilities, Catalog, ContextBudget, Issue, Route, Tuning } from './contracts'
import { isLocal } from './contracts'
import { check } from './errors'

export const framing = { message: 64, safety: 256 }
export const minimumInput = framing.message + framing.safety + 1
export const catalogLifetime = 24 * 60 * 60 * 1000
const fallbackWindow = 16_384

export function accessDenied(issue: Issue) {
  return ['signIn','signInExpired','signInDenied','signInAccount','planUnsupported','noPlan',
    'keyInvalid','apiDenied','keyRequired','studioKey','studioDenied','lmDenied'].includes(issue)
}

export function positive(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export function largestWindow(...values: unknown[]) {
  return Math.max(0, ...values.map(value => positive(value) ?? 0)) || undefined
}

export function reasoningLevels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return
  const levels = new Set<string>()
  for (const entry of value) {
    const level: unknown = entry && typeof entry === 'object' ? entry.effort : entry
    if (typeof level === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}_.+:-]{0,63}$/u.test(level) &&
        !/^sk-/i.test(level)) levels.add(level)
  }
  return levels.size || !value.length ? [...levels] : undefined
}

const windows = ['runtimeContext', 'defaultContext', 'connectionContext', 'providerContext', 'maxContext'] as const
const reasoningFields = ['efforts', 'advertisedEfforts', 'booleanEfforts', 'defaultEffort', 'reasoning', 'reasoningSource'] as const

export function reasoningState(c: Capabilities): NonNullable<Capabilities['reasoning']> {
  if (c.reasoning) return c.reasoning
  if (c.efforts?.length) return 'configurable'
  return c.defaultEffort ? 'fixed' : 'unknown'
}

export function reasoningSource(c: Capabilities, cached = false): NonNullable<Capabilities['reasoningSource']> {
  if (c.reasoningSource === 'rejected') return 'rejected'
  if (cached && hasReasoning(c)) return 'cache'
  if (c.reasoningSource) return c.reasoningSource
  if (c.fallback?.includes('efforts')) return 'registry'
  return hasReasoning(c) ? 'catalog' : 'default'
}

function hasReasoning(c: Capabilities) {
  return c.efforts !== undefined || c.advertisedEfforts !== undefined || reasoningState(c) !== 'unknown'
}

function withoutReasoning(c: Capabilities): Capabilities {
  const next = { ...c }
  for (const key of reasoningFields) delete next[key]
  delete next.reasoningAt
  if (next.fallback) {
    next.fallback = next.fallback.filter(key => !reasoningFields.some(field => field === key))
    if (!next.fallback.length) {
      delete next.fallback
      delete next.reference
      delete next.verifiedAt
    }
  }
  return next
}

// Only reuse model facts from a matching connection and inference interface.
// A second successful list without reasoning fields never renews their age.
export function resolveReasoning(current: Capabilities, previous: Capabilities | undefined,
                                 now: number, local: boolean, inspecting = false): Capabilities {
  const source = reasoningSource(current)
  const authoritative = source === 'detail' || source === 'catalog'
  if (source === 'rejected' || (authoritative && !inspecting)) return current
  if (!previous?.reasoningAt || previous.endpoint !== current.endpoint ||
      (local && !current.reasoningIdentity) || previous.reasoningIdentity !== current.reasoningIdentity ||
      now < previous.reasoningAt || now - previous.reasoningAt >= catalogLifetime) return current
  const from = reasoningSource(previous)
  if (from === 'rejected') return { ...withoutReasoning(current), reasoning: 'unknown',
    reasoningSource: 'rejected', reasoningAt: previous.reasoningAt, efforts: [] }
  if (authoritative || from === 'registry' || from === 'default') return current
  return { ...withoutReasoning(current), reasoning: reasoningState(previous), reasoningSource: 'cache',
    reasoningAt: previous.reasoningAt, efforts: previous.efforts, advertisedEfforts: previous.advertisedEfforts,
    defaultEffort: previous.defaultEffort, booleanEfforts: previous.booleanEfforts }
}

export function rejectReasoning(catalog: Catalog, model: string, catalogAt?: number): Catalog {
  const c = catalog.capabilities?.[model]
  if (!c || !catalog.models.includes(model) || catalog.refreshedAt !== catalogAt) return catalog
  const replacement: Capabilities = { ...withoutReasoning(c), reasoning: 'unknown', reasoningSource: 'rejected',
    reasoningAt: catalogAt, efforts: [] }
  return { ...catalog, capabilities: { ...catalog.capabilities, [model]: replacement },
    efforts: { ...catalog.efforts, [model]: [] } }
}

// A new catalog can have a later expiry than individual cached model fields.
// Drop only the stale controls, leaving availability and all window data intact.
export function freshReasoning(c: Capabilities, now: number): Capabilities {
  if (c.reasoningSource !== 'cache' || (c.reasoningAt && now >= c.reasoningAt &&
      now - c.reasoningAt < catalogLifetime)) return c
  return withoutReasoning(c)
}

export function catalogReasoning(catalog: Catalog, now: number, previous?: Catalog): Catalog {
  if (!catalog.capabilities) return catalog
  const capabilities = { ...catalog.capabilities }
  const efforts = { ...catalog.efforts }
  for (const model of catalog.models) {
    const current = capabilities[model]
    if (!current) continue
    const prior = previous?.capabilities?.[model]
    const c = resolveReasoning(freshReasoning(current, now), prior, now, isLocal(catalog.profile))
    const source = reasoningSource(c)
    capabilities[model] = (source === 'catalog' || source === 'detail') && !c.reasoningAt
      ? { ...c, reasoningAt: catalog.refreshedAt ?? now } : c
    efforts[model] = capabilities[model].efforts ?? []
  }
  return { ...catalog, capabilities, efforts }
}

// Published API figures describe one deployment. Mixing a published input cap
// with a different live window could reintroduce a ceiling under another name.
export function resolveCapabilities(detected: Capabilities, fallback?: Capabilities): Capabilities {
  if (!fallback) return detected
  const result = { ...detected }
  const hasWindow = windows.some(k => positive(detected[k]))
  const applied: string[] = []
  for (const key of Object.keys(fallback) as (keyof Capabilities)[]) {
    if (key === 'reference' || key === 'verifiedAt' || key === 'fallback' ||
        detected[key] !== undefined || fallback[key] === undefined) continue
    if (hasWindow && (windows.some(k => k === key) ||
        (key === 'maxInput' && detectedWindow(detected) !== detectedWindow(fallback)))) continue
    if (reasoningFields.some(field => field === key) && hasReasoning(detected)) continue
    if (key === 'vision' && detected.inputs) continue
    Object.assign(result, { [key]: fallback[key] })
    applied.push(key)
  }
  if (applied.length) {
    if (applied.includes('efforts')) {
      result.reasoningSource = 'registry'
      result.reasoning = result.efforts?.length ? 'configurable' : 'unsupported'
    }
    result.fallback = applied
    result.reference = fallback.reference
    result.verifiedAt = fallback.verifiedAt
  }
  return result
}

function smallest(...values: unknown[]) {
  const limits = values.map(positive).filter((n): n is number => n !== undefined)
  return limits.length ? Math.min(...limits) : undefined
}

// A fixed local instance and a connection limit still bound the usable
// maximum. Adjustable runtimes can request more than their current allocation.
export function contextCeiling(c: Capabilities) {
  const maximum = largestWindow(c.maxContext, c.providerContext)
  const runtimeLimit = c.adjustableContext ? c.architecture : c.runtimeContext
  return smallest(c.connectionContext, runtimeLimit, maximum) ??
    (c.adjustableContext ? undefined : positive(c.defaultContext))
}

function detectedWindow(c: Capabilities) {
  // Without a published ceiling an adjustable runtime can still report
  // a default and a different allocation for the running model.
  return contextCeiling(c) ?? largestWindow(c.runtimeContext, c.defaultContext)
}

export function contextSource(c: Capabilities, cached = false, manual?: number) {
  if (positive(manual)) return 'Manual'
  if (!detectedWindow(c)) return 'Safe default'
  if (cached) return 'Cached'
  return windows.some(k => c.fallback?.includes(k)) ? 'Verified fallback' : 'Detected'
}

// Only the requested limit is an output parameter. Without one we still
// plan space for a reply, bounded by the model's advertised output limit.
export function modelBudget(c: Capabilities, local: boolean, manual?: number, limit?: number) {
  // The fallback is a planning choice only. Never cache it as a model fact
  // or use it to reject a larger, explicitly supplied manual window.
  const context = manual === undefined ? detectedWindow(c) ?? fallbackWindow :
    positive(manual) && manual > minimumInput && manual <= (contextCeiling(c) ?? Number.MAX_SAFE_INTEGER) ? manual : 0
  const maxOutput = positive(c.maxOutput)
  const reserve = limit === undefined
    ? Math.min(maxOutput ?? context, local ? 2048 : 8192, Math.floor(context / 4), Math.max(0, context - minimumInput))
    : positive(limit) && limit >= (c.minOutput ?? 1) &&
      (!maxOutput || limit <= maxOutput) && limit < context ? limit : 0
  // The provider's percentage is already an input allowance after
  // headroom. Never subtract the output reserve from that allowance again.
  const percent = positive(c.effectivePercent)
  const allowance = percent && percent <= 100 ?
    Math.floor(context / 100) * percent + Math.floor((context % 100) * percent / 100) : undefined
  const maxInput = allowance === 0 && context ? 0 : smallest(c.maxInput, allowance)
  return { context, reserve, ...(maxInput !== undefined && { maxInput }) }
}

export function inputBudget(b: Pick<ContextBudget, 'context' | 'reserve' | 'maxInput'>) {
  if (!positive(b.context) || !positive(b.reserve) || b.maxInput === 0) return 0
  return Math.max(0, Math.min(b.context - b.reserve, positive(b.maxInput) ?? b.context))
}

export function validTuning(c: Capabilities, tuning: Tuning): Tuning {
  const applied = { ...tuning }
  if (reasoningState(c) !== 'configurable' || !c.efforts?.includes(tuning.effort ?? '')) delete applied.effort
  if (!c.outputLimit) delete applied.limit
  if (!c.temperature) delete applied.temperature
  if (!c.topP) delete applied.topP
  if (!c.topK) delete applied.topK
  return applied
}

export function configuredRoute(base: Route, tuning: Tuning = {}): Route {
  const { context: manual, instructions: _instructions, ...options } = tuning
  const c = base.capabilities
  const settings = c ? validTuning(c, options) : options
  check(Object.keys(settings).length === Object.keys(options).length, 'tuning')
  check((settings.topK ?? 0) <= (c?.maxTopK ?? 1000), 'tuning')
  const budget = c ? modelBudget(c, isLocal(base.profile), manual, settings.limit)
    : { context: base.context, reserve: settings.limit ?? base.reserve }
  check(positive(budget.context), manual === undefined ? 'unknownBudget' : 'tuning')
  check(inputBudget(budget) > 0, 'budget')
  return { ...base, ...budget, ...(Object.keys(settings).length && { tuning: settings }) }
}

export function excludeModel(catalog: Catalog, model: string): Catalog {
  if (!catalog.models.includes(model)) return catalog
  const models = catalog.models.filter(id => id !== model)
  return { ...catalog, models, issue: models.length ? catalog.issue : 'cloudModel',
    excluded: [...catalog.excluded ?? [], { id: model, reason: 'Model no longer available to this connection.' }] }
}
