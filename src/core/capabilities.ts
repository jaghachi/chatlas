import type { Capabilities, Catalog, ContextBudget, Issue, Route, Tuning } from './contracts'
import { isLocal } from './contracts'
import { check } from './errors'

export const framing = { message: 64, safety: 256 }
export const minimumInput = framing.message + framing.safety + 1
export const catalogLifetime = 24 * 60 * 60 * 1000

export function accessDenied(issue: Issue) {
  return ['signIn','signInExpired','signInDenied','signInAccount','planUnsupported','noPlan',
    'keyInvalid','apiDenied','keyRequired','studioKey','studioDenied','lmDenied'].includes(issue)
}

export function positive(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export function reasoningLevels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return
  const levels = new Set<string>()
  for (const entry of value) {
    const level: unknown = entry && typeof entry === 'object' ? entry.effort : entry
    if (typeof level === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(level) &&
        !/^sk-/i.test(level)) levels.add(level)
  }
  return levels.size || !value.length ? [...levels] : undefined
}

const windows = ['runtimeContext', 'defaultContext', 'connectionContext', 'providerContext', 'maxContext'] as const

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
    if (key === 'defaultEffort' && detected.efforts && !detected.efforts.includes(fallback.defaultEffort!)) continue
    if (key === 'vision' && detected.inputs) continue
    Object.assign(result, { [key]: fallback[key] })
    applied.push(key)
  }
  if (applied.length) {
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

// A manual value is a planning choice. It cannot change an already loaded
// runtime or lift a server cap. Only Ollama requests num_ctx explicitly.
export function contextCeiling(c: Capabilities) {
  return smallest(c.connectionContext, c.providerContext, c.maxContext,
    c.endpoint === 'ollama' ? c.architecture : c.runtimeContext,
    !positive(c.maxContext) && c.endpoint !== 'ollama' ? c.defaultContext : undefined)
}

function detectedWindow(c: Capabilities) {
  const detected = positive(c.runtimeContext) ?? positive(c.defaultContext) ??
    positive(c.connectionContext) ?? positive(c.providerContext) ??
    (c.endpoint === 'ollama' ? positive(c.architecture) : undefined)
  return detected && smallest(detected, contextCeiling(c))
}

export function contextSource(c: Capabilities, cached = false, manual?: number) {
  if (positive(manual)) return 'Manual'
  if (!detectedWindow(c)) return 'Unknown'
  if (cached) return 'Cached'
  return windows.some(k => c.fallback?.includes(k)) ? 'Verified fallback' : 'Detected'
}

// Only the requested limit is an output parameter. Without one we still
// plan space for a reply, bounded by the model's advertised output limit.
export function modelBudget(c: Capabilities, local: boolean, manual?: number, limit?: number) {
  const ceiling = contextCeiling(c)
  const detected = detectedWindow(c)
  const context = manual === undefined ? detected ?? 0 :
    positive(manual) && manual > minimumInput && (!ceiling || manual <= ceiling) ? manual : 0
  const maxOutput = positive(c.maxOutput)
  const reserve = limit === undefined
    ? Math.min(maxOutput ?? context, local ? 2048 : 8192, Math.floor(context / 4), Math.max(0, context - minimumInput))
    : positive(limit) && limit >= (c.endpoint === 'responses' ? 16 : 1) &&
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
  if (!c.efforts?.includes(tuning.effort ?? '')) delete applied.effort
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
  check(base.profile.id !== 'unsloth' || (settings.topK ?? 0) <= 100, 'tuning')
  const budget = c ? modelBudget(c, isLocal(base.profile.id), manual, settings.limit)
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
