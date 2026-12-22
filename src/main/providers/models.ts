import { positive, reasoningLevels, resolveCapabilities } from '../../core/capabilities'
import type { Capabilities } from '../../core/contracts'
import { check } from '../../core/errors'
import { cloudModelName, object } from '../guards'
import { openAIFallback } from './openaiFallbacks'

export interface Choice {
  id: string
  name: string
  capabilities: Capabilities
  efforts: string[]
}

export interface Exclusion { id: string; reason: string; malformed?: true }

const sensitive = /\b(?:sk-|sess-|bearer\b|authorization\b|cookie\b|access[_-]?token|refresh[_-]?token|eyJ[\w-]+\.)/i

function displayName(value: unknown, id: string) {
  return typeof value === 'string' && value.trim() && value.length <= 180 && value.isWellFormed() &&
    !sensitive.test(value) && !/[\x00-\x1f\x7f@:=]/.test(value) ? value : id
}

// Only pass protocol identifiers through. Descriptions, owners, instructions,
// arbitrary object keys and raw error payloads do not belong in diagnostics.
function modalities(value: unknown) {
  if (!Array.isArray(value)) return
  const list = value.filter((s): s is string =>
    typeof s === 'string' && /^[a-z][\w.-]{0,31}$/i.test(s) && !sensitive.test(s))
  return list.length || !value.length ? [...new Set(list)] : undefined
}

function fields(entry: Record<string, unknown>, plan: boolean) {
  const nested = object(entry.capabilities) ? entry.capabilities : {}
  const read = (name: string) => entry[name] ?? nested[name]
  const parameters = read('supported_parameters')
  const features = read('supported_features') ?? entry.capabilities
  const support = (...names: string[]) => {
    for (const name of names) {
      const value = read('supports_' + name) ?? nested[name]
      if (typeof value === 'boolean') return value
      if (Array.isArray(features) && features.includes(name)) return true
      if (Array.isArray(parameters) && parameters.includes(name)) return true
    }
  }

  const endpoints = read('supported_endpoints') ?? read('endpoints')
  const responses = support('responses', 'responses_api')
  const hasEndpoint = Array.isArray(endpoints) ?
    endpoints.some(path => typeof path === 'string' && /^\/?(?:v1\/)?responses\/?$/.test(path)) : undefined
  const inputs = read('input_modalities')
  const outputs = read('output_modalities')
  const levels = reasoningLevels(read('supported_reasoning_levels')) ?? reasoningLevels(read('supported_reasoning_efforts'))
  const defaultLevel = read('default_reasoning_level') ?? read('default_reasoning_effort')
  const percent = positive(read('effective_context_window_percent'))
  const window = positive(read('context_window')) ?? positive(read('context_length'))
  const context = positive(read('default_context_window'))
  const maxContext = positive(read('max_context_window'))
  const detected: Capabilities = {
    // Plan visibility establishes the streaming Responses route. The API key
    // catalog mixes multiple endpoints, so bare API IDs need separate evidence.
    endpoint: plan || responses || hasEndpoint ? 'responses' : undefined,
    streaming: support('streaming') ?? (plan ? true : undefined),
    inputs: modalities(inputs), outputs: modalities(outputs),
    defaultContext: context ?? (plan || maxContext ? window : undefined),
    providerContext: !plan && !context && !maxContext ? window : undefined,
    maxContext,
    effectivePercent: percent && percent <= 100 ? percent : undefined,
    maxInput: positive(read('max_input_tokens')),
    maxOutput: positive(read('max_output_tokens')),
    advertisedEfforts: levels?.filter(level => !sensitive.test(level)),
    // Ultra orchestrates agents and Persistent requires another reasoning
    // mode. Neither can be sent as a fixed reasoning.effort on this transport.
    efforts: levels?.filter(level => !sensitive.test(level) && level !== 'ultra' && level !== 'persistent'),
    defaultEffort: reasoningLevels([defaultLevel])?.find(level => !sensitive.test(level)),
    // The direct ChatGPT plan transport forbids these fields even if the
    // underlying model accepts them on the separately billed API route.
    temperature: !plan && support('temperature'), topP: !plan && support('top_p'),
    outputLimit: !plan && (support('max_output_tokens') ?? (positive(read('max_output_tokens')) ? true : undefined)),
    tools: support('tools', 'function_calling', 'tool_calling'),
    structured: support('structured_outputs', 'structured_output'), vision: support('vision', 'image_input')
  }
  detected.vision ??= detected.inputs?.includes('image')
  const malformed = (endpoints != null && !Array.isArray(endpoints)) ||
    (inputs != null && !detected.inputs) || (outputs != null && !detected.outputs)
  return { detected, malformed, incompatible: responses === false || hasEndpoint === false }
}

function choices(rows: unknown, plan: boolean, excluded: Exclusion[]) {
  check(Array.isArray(rows), 'malformedCatalog')
  const selected = new Map<string, Choice>()
  for (const [index, row] of rows.entries()) {
    const raw: unknown = object(row) && (plan ? row.slug : row.id)
    if (!object(row) || !cloudModelName(raw) || sensitive.test(raw)) {
      excluded.push({ id: 'Entry ' + (index + 1), reason: 'Missing or invalid model identifier.', malformed: true })
      continue
    }
    const id = raw
    const reject = (reason: string, malformed = false) => {
      excluded.push({ id, reason, ...(malformed && { malformed: true as const }) })
    }
    if (selected.has(id)) {
      reject('Duplicate model identifier.')
      continue
    }
    if (!plan && row.object != null && row.object !== 'model') {
      reject('Not a model record.', true)
      continue
    }
    if (plan && row.visibility !== 'list') {
      reject('Not listed for this ChatGPT account.', typeof row.visibility !== 'string')
      continue
    }
    if (row.available === false || row.disabled === true || row.status === 'disabled' || row.status === 'retired') {
      reject('The provider marked this model unavailable.')
      continue
    }
    if (row.shutdown_date != null) {
      const date = typeof row.shutdown_date === 'string' ? Date.parse(row.shutdown_date) : NaN
      if (!Number.isFinite(date) || date <= Date.now()) {
        reject(Number.isFinite(date) ? 'Model has shut down.' : 'Invalid shutdown date.', !Number.isFinite(date))
        continue
      }
    }
    const { detected, malformed, incompatible } = fields(row, plan)
    if (malformed) {
      reject('Invalid endpoint or modality metadata.', true)
      continue
    }
    const capabilities = resolveCapabilities(detected, openAIFallback(plan ? 'oauth' : 'apiKey', id))
    const { inputs, outputs, streaming, endpoint, efforts } = capabilities
    if (incompatible) reject('The model does not support the Responses API.')
    else if (streaming === false) reject('The model does not support streaming.')
    else if (inputs && !inputs.includes('text')) reject('The model does not accept text.')
    else if (outputs && !outputs.includes('text')) reject('The model does not generate text.')
    else if (!endpoint) reject('Responses API compatibility is unverified. The catalog supplied no supported endpoint.')
    else if (!streaming) reject('Streaming support is unverified.')
    else if (!plan && (!inputs || !outputs)) reject('Text input and output support is unverified.')
    else selected.set(id, { id, name: displayName(row.display_name ?? row.name, id), capabilities, efforts: efforts ?? [] })
  }
  return [...selected.values()]
}

export function apiModels(body: Record<string, unknown>, excluded: Exclusion[] = []) {
  return choices(body?.data, false, excluded)
}

export function planModels(body: Record<string, unknown>, excluded: Exclusion[] = []) {
  return choices(body?.models, true, excluded)
}
