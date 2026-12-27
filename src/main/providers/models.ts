import type { Family } from '../../core/routing'
import { largestWindow, positive, reasoningLevels, resolveCapabilities } from '../../core/capabilities'
import type { Capabilities } from '../../core/contracts'
import { check } from '../../core/errors'
import { cloudModelName, incompatibleType, object, sensitiveModelText } from '../guards'
import { openAIFallback } from './openaiFallbacks'

export interface Choice {
  id: string
  name: string
  capabilities: Capabilities
  efforts: string[]
}

export interface Exclusion { id: string; reason: string; malformed?: true }

function displayName(value: unknown, id: string) {
  return typeof value === 'string' && value.trim() && value.length <= 180 && value.isWellFormed() &&
    !sensitiveModelText(value) && !/[\x00-\x1f\x7f=\\]|:\/|^\//.test(value) ? value : id
}

// Only pass protocol identifiers through. Descriptions, owners, instructions,
// arbitrary object keys and raw error payloads do not belong in diagnostics.
function modalities(value: unknown) {
  if (!Array.isArray(value)) return
  const list = value.filter((s): s is string =>
    typeof s === 'string' && /^[a-z][\w.-]{0,31}$/i.test(s) && !sensitiveModelText(s))
  return list.length || !value.length ? [...new Set(list)] : undefined
}

function reasoning(entry: Record<string, unknown>, nested: Record<string, unknown>): Capabilities {
  const rows = [entry, nested]
  const details = rows.map(row => row.reasoning).filter(object)
  // A disabled control takes precedence over an obsolete or contradictory list.
  const disabled = rows.some(row => row.supports_reasoning === false || row.reasoning === false ||
    row.reasoning === 'unsupported') || details.some(r => r.supported === false || r.enabled === false)
  const fixed = rows.some(row => row.supports_reasoning_effort === false || row.reasoning === 'fixed' ||
    row.reasoning_effort === false) || details.some(r => r.configurable === false)
  const lists = [...rows.flatMap(row => [row.supported_reasoning_levels, row.supported_reasoning_efforts,
    row.reasoning_efforts]), ...details.flatMap(r => [r.supported_efforts, r.efforts, r.levels])]
  let levels: string[] | undefined
  for (const list of lists) {
    const valid = reasoningLevels(list)
    if (!valid) continue
    const safe = valid.filter(s => !sensitiveModelText(s))
    if (safe.length || !valid.length) { levels = safe; break }
  }
  const defaults = [...rows.flatMap(row => [row.default_reasoning_level, row.default_reasoning_effort]),
    ...details.flatMap(r => [r.default_effort, r.default_level])]
  const defaultEffort = disabled ? undefined : reasoningLevels(defaults)?.find(s => !sensitiveModelText(s))
  if (!disabled && !fixed && !levels && !defaultEffort) return {}

  // Ultra coordinates agents and Persistent uses a different mode. Neither
  // is a fixed reasoning.effort for this direct Responses transport.
  const efforts = disabled || fixed ? [] : levels?.filter(s => s !== 'ultra' && s !== 'persistent') ?? []
  return {
    reasoning: disabled ? 'unsupported' : efforts.length ? 'configurable' :
      fixed || defaultEffort || levels?.length ? 'fixed' : 'unknown',
    reasoningSource: 'catalog', efforts, advertisedEfforts: levels, defaultEffort
  }
}

function fields(entry: Record<string, unknown>, plan: boolean) {
  const nested = object(entry.capabilities) ? entry.capabilities : {}
  const read = (name: string) => entry[name] ?? nested[name]
  const parameters = read('supported_parameters')
  const features = read('supported_features') ?? entry.capabilities
  const support = (...names: string[]) => {
    const flags = names.flatMap(name => [entry['supports_' + name], nested['supports_' + name], nested[name]])
    if (flags.includes(false)) return false
    if (flags.includes(true)) return true
    for (const name of names) {
      if (Array.isArray(features) && features.includes(name)) return true
      if (Array.isArray(parameters) && parameters.includes(name)) return true
    }
  }

  const endpoints = read('supported_endpoints') ?? read('endpoints') ?? read('supported_interfaces')
  const responses = support('responses', 'responses_api')
  const hasEndpoint = Array.isArray(endpoints) ?
    endpoints.some(path => typeof path === 'string' && /^\/?(?:v1\/)?responses\/?$/i.test(path)) : undefined
  const inputs = read('input_modalities')
  const outputs = read('output_modalities')
  const percent = positive(read('effective_context_window_percent'))
  const window = largestWindow(entry.context_window, nested.context_window, entry.context_length, nested.context_length)
  const context = largestWindow(entry.default_context_window, nested.default_context_window)
  const maxContext = largestWindow(entry.max_context_window, nested.max_context_window,
    entry.max_context_length, nested.max_context_length)
  const detected: Capabilities = {
    // Plan visibility establishes the streaming Responses route. The API key
    // catalog mixes multiple endpoints, so bare API IDs need separate evidence.
    endpoint: plan || responses || hasEndpoint ? 'responses' : undefined,
    minOutput: 16, streaming: support('streaming') ?? (plan ? true : undefined),
    inputs: modalities(inputs), outputs: modalities(outputs),
    defaultContext: plan || context || maxContext ? largestWindow(context, window) : undefined,
    providerContext: !plan && !context && !maxContext ? window : undefined,
    maxContext,
    effectivePercent: percent && percent <= 100 ? percent : undefined,
    maxInput: positive(read('max_input_tokens')),
    maxOutput: positive(read('max_output_tokens')),
    ...reasoning(entry, nested),
    // The direct ChatGPT plan transport forbids these fields even if the
    // underlying model accepts them on the separately billed API route.
    temperature: !plan && support('temperature'), topP: !plan && support('top_p'),
    outputLimit: !plan && (support('max_output_tokens') ?? (positive(read('max_output_tokens')) ? true : undefined)),
    tools: support('tools', 'function_calling', 'tool_calling'),
    structured: support('structured_outputs', 'structured_output'), vision: support('vision', 'image_input')
  }
  detected.vision ??= detected.inputs?.includes('image')
  const tools=read('supported_tools')
  const definitions:[Family,string][]=[['search','web_search'],['images','image_generation'],['code','code_interpreter'],
    ['files','file_search'],['connectors','mcp'],['shell','hosted_shell'],['discovery','tool_search']]
  const list=definitions.filter(([,name])=>support(name)===true || (support(name)!==false &&
    Array.isArray(tools) && tools.includes(name))).map(([family])=>family)
  if(Array.isArray(tools))detected.tools ??= tools.some(t=>t==='function_calling'||t==='function'||t==='functions')
  if(plan){
    detected.hosted=support('web_search')===false || (Array.isArray(tools) && !list.includes('search'))?[]:['search']
    detected.tools ??= true
    const only='Unavailable with ChatGPT sign-in. A separately configured service is required.'
    detected.limitations={images:only,code:only,files:only,connectors:only,shell:only,discovery:only}
  }else if(Array.isArray(tools))detected.hosted=list
  else {
    const fallback=typeof entry.id==='string'?openAIFallback('apiKey',entry.id)?.hosted:undefined
    if(list.length || fallback)detected.hosted=definitions.filter(([family,name])=>
      support(name) ?? fallback?.includes(family)).map(([family])=>family)
  }
  const malformed = (endpoints != null && (!Array.isArray(endpoints) ||
    (endpoints.length > 0 && !endpoints.some(path => typeof path === 'string' && path.trim())))) ||
    (inputs != null && !detected.inputs) || (outputs != null && !detected.outputs)
  return { detected, malformed, incompatible: responses === false || hasEndpoint === false }
}

function choices(rows: unknown, plan: boolean, excluded: Exclusion[]) {
  check(Array.isArray(rows), 'malformedCatalog')
  const selected = new Map<string, Choice>()
  for (const [index, row] of rows.entries()) {
    const raw: unknown = object(row) && (plan ? row.slug : row.id)
    if (!object(row) || !cloudModelName(raw)) {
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
    if (plan && typeof row.visibility !== 'string') {
      reject('Missing or invalid ChatGPT model visibility.', true)
      continue
    }
    if ((plan && row.visibility !== 'list') || row.hidden === true || row.visible === false ||
        row.visibility === 'hide' || row.visibility === 'hidden' || row.visibility === 'unlisted') {
      reject('Hidden or unlisted for this connection.')
      continue
    }
    if (row.eligible === false || row.is_eligible === false || row.has_access === false ||
        (!plan && row.supported_in_api === false)) {
      reject('This connection is not eligible for the model.')
      continue
    }
    if (row.available === false || row.disabled === true || row.enabled === false ||
        row.status === 'disabled' || row.status === 'retired' || row.status === 'unavailable') {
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
    if (incompatibleType(row)) {
      reject('Provider reports a model type incompatible with text chat.')
      continue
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
