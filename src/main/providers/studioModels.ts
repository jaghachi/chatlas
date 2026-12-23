import { createHash } from 'node:crypto'
import { positive } from '../../core/capabilities'
import type { Capabilities } from '../../core/contracts'
import { check, publicIssue } from '../../core/errors'
import { object } from '../guards'
import { studioJSON } from './studioHttp'
import { booleanField, chatControls, localLevels, publicLabel, supportsChat } from './localMetadata'

export interface StudioSession { port: number; key: string }
interface StudioModel { id: string; label: string; identifier: string }

const absolute = /^(?:[a-z]:[\\/]|\/)/i
const gguf = /\.gguf$/i

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
    !/[\x00-\x1f]|sk-unsloth-|:\/\/|^[/\\]{2}/i.test(value) && value.isWellFormed()
}

// Studio identifiers may be full paths. Only a stable opaque ID and a short
// display label may reach the renderer, saved settings and conversation history.
function entry(name: string, display?: unknown, variant = ''): StudioModel {
  const label = identifier(display) ? display : name
  const short = (/^[a-z]:[\\/]|^\/|\\/i.test(label) ? label.split(/[\\/]/).at(-1) : label) || 'Local model'
  // Studio infers gguf_variant *after* loading a specific local file. Its
  // exact path already identifies that variant. A repo can host several.
  if (absolute.test(name) && gguf.test(name)) variant = ''
  const id = createHash('sha256').update(JSON.stringify([name, variant])).digest('hex')
  const suffix = publicLabel(variant) && !/[\\/:]/.test(variant) ? ' · ' + variant.slice(0, 64) : ''
  return { id: 'studio-' + id, identifier: name, label: (publicLabel(short) ? short.slice(0, 180) : 'Local model') + suffix }
}

function compatible(row: Record<string, unknown>) {
  return !row.is_audio && supportsChat(row)
}

// Unsloth studio/backend/models/inference.py defines both the template
// style in InferenceStatusResponse and the narrower ChatCompletionRequest
// wire enum. Keep any unrecognized model levels visible in diagnostics.
const studioWireLevels = new Set(['none', 'minimal', 'low', 'medium', 'high', 'max', 'xhigh'])

function studioReasoning(status: Record<string, unknown>, active: StudioModel | null): Capabilities {
  if (!active) return { reasoning: 'unknown', reasoningSource: 'default' }
  const style = status.reasoning_style
  const identity = createHash('sha256').update(JSON.stringify([
    active.id, typeof status.native_load_id === 'string' ? status.native_load_id : null,
    typeof style === 'string' ? style : null
  ])).digest('hex')
  const advertisedEfforts = localLevels(status.reasoning_effort_levels)
  const supported = booleanField(status.supports_reasoning)
  const fixed = status.reasoning_always_on === true
  const facts: Capabilities = { reasoningIdentity: identity, advertisedEfforts, reasoningSource: 'detail' }
  if (supported === false) return { ...facts, reasoning: fixed ? 'fixed' : 'unsupported' }
  if (!supported) return { ...facts, reasoning: fixed ? 'fixed' : 'unknown',
    reasoningSource: fixed || advertisedEfforts ? 'detail' : 'default' }
  if (style === 'enable_thinking') {
    if (fixed) return { ...facts, reasoning: 'fixed' }
    const efforts = ['false', 'true']
    return { ...facts, reasoning: 'configurable', efforts, booleanEfforts: efforts }
  }
  if (style !== 'reasoning_effort' && style !== 'enable_thinking_effort') {
    return { ...facts, reasoning: fixed ? 'fixed' : 'unknown' }
  }
  // The plain Harmony style specifies low/medium/high. Studio documents
  // its level array as empty in that mode, unlike the gated effort style.
  const standard = style === 'reasoning_effort' && (status.reasoning_effort_levels == null ||
    Array.isArray(status.reasoning_effort_levels) && !status.reasoning_effort_levels.length)
  const allowed = standard ? ['low', 'medium', 'high'] : advertisedEfforts
  const efforts = allowed?.filter(level => studioWireLevels.has(level))
  const defaultEffort = allowed?.find(level => level === status.reasoning_effort_default)
  if (!efforts?.length) return { ...facts, defaultEffort, reasoning: fixed ? 'fixed' : 'unknown',
    reasoningSource: fixed || status.reasoning_effort_levels != null ? 'detail' : 'default' }
  return { ...facts, defaultEffort, reasoning: 'configurable', efforts }
}

export async function studioStatus({ port, key }: StudioSession) {
  const [status, loaded] = await Promise.all([
    studioJSON(port, '/api/inference/status', key), studioJSON(port, '/v1/models', key)
  ])
  const name = status.active_model
  const variant = identifier(status.gguf_variant) ? status.gguf_variant : ''
  check((name === null || identifier(name)) && Array.isArray(loaded.data), 'studioService')
  const loading = status.load_in_flight === true || status.loading === true ||
    (Array.isArray(status.loading) && status.loading.length > 0)
  const local = loaded.data.find(item => object(item) && item.id === name && item.owned_by === 'local')
  if (!loading) {
    check(name ? local : loaded.data.length === 0, 'studioChanged')
  }
  // InferenceStatusResponse distinguishes the actual served window from a
  // requested load size and max_context_length (an advisory fit estimate).
  const active = name ? entry(name, undefined, variant) : null
  const gate = status.reasoning_style === 'enable_thinking_effort'
  const functions=status.supports_tools===true && status.is_gguf===true && !loading && !!active
  const limitations:Capabilities['limitations']={}
  if(!functions){
    const reason='Unsloth Studio requires a loaded GGUF model with server tool support.'
    limitations.search=reason;limitations.code=reason;limitations.shell=reason
  }
  const capabilities: Capabilities = {
    ...chatControls(booleanField(status.is_vision), functions, status, object(local) ? local : {}),
    nativeTools:functions,hosted:functions?['search','code','shell']:[],limitations,routeVersion:'v1/chat/completions',
    maxTopK: 100, structured: booleanField(status.supports_structured_outputs),
    runtimeContext: positive(status.context_length), architecture: positive(status.native_context_length),
    connectionContext: positive(status.mlx_context_budget),
    ...studioReasoning(status, loading ? null : active)
  }
  return {
    active, loading, capabilities, gate,
    supported: compatible(status) && (!object(local) || compatible(local))
  }
}

export async function studioDownloads({ port, key }: StudioSession) {
  const models = new Map<string, StudioModel>()
  const excluded: { id: string; reason: string }[] = []
  let malformed = false
  function eligible(row: Record<string, unknown>, model: StudioModel) {
    if (compatible(row)) return true
    excluded.push({ id: model.label, reason: 'This download does not support streaming text chat.' })
    return false
  }
  const add = (model: StudioModel) => models.set(model.id, model)
  // Older Studio versions may expose just the local catalog.
  async function cached(path: '/api/models/cached-gguf' | '/api/models/cached-models') {
    try {
      const rows = (await studioJSON(port, path, key)).cached
      check(Array.isArray(rows), 'studioService')
      return rows.filter(object)
    } catch (error) {
      if (publicIssue(error) === 'studioError') return []
      throw error
    }
  }
  const [local, regular, quantized] = await Promise.all([
    studioJSON(port, '/api/models/local', key), cached('/api/models/cached-models'), cached('/api/models/cached-gguf')
  ])
  check(Array.isArray(local.models), 'studioService')
  const folders = new Map<string, { label: string; fallback?: StudioModel }>()
  for (const row of local.models) {
    // The raw HF cache also contains partial downloads and tokenizers.
    if (!object(row) || !identifier(row.id)) {
      malformed = true
      excluded.push({ id: '(invalid model)', reason: 'Missing or invalid Studio identifier.' })
      continue
    }
    const model = entry(row.id, row.display_name)
    if (row.source === 'hf_cache') {
      excluded.push({ id: model.label, reason: 'Unverified cache entry. Only complete downloads are listed.' })
      continue
    }
    if (!eligible(row, model)) continue
    if (absolute.test(row.id) && !gguf.test(row.id)) folders.set(row.id, { label: model.label, fallback: model })
    else add(model)
  }
  for (const row of regular) {
    if (!identifier(row.repo_id)) continue
    const model = entry(row.repo_id)
    if (eligible(row, model)) add(model)
  }
  for (const row of quantized) {
    const root = row.cache_path
    if (!identifier(row.repo_id) || !identifier(root) || !absolute.test(root)) continue
    const model = entry(row.repo_id)
    if (eligible(row, model)) folders.set(root, { label: model.label })
  }
  // Query only directories reported by Studio, never remote repositories.
  // A single local folder can contain several quantizations or split files.
  const queue = folders.entries()
  async function listVariants() {
    for (const [root, { label, fallback }] of queue) {
      let variants: unknown
      try {
        const path = `/api/models/gguf-variants?repo_id=${encodeURIComponent(root)}` as const
        variants = (await studioJSON(port, path, key)).variants
      } catch (error) {
        if (publicIssue(error) !== 'studioError') throw error
      }
      if (!Array.isArray(variants) || !variants.length) {
        if (fallback) add(fallback)
        continue
      }
      for (const part of variants) {
        if (!object(part) || part.downloaded !== true || !identifier(part.filename) || !gguf.test(part.filename) ||
          !identifier(part.quant) || /[\\/:]/.test(part.quant)) continue
        const pieces = part.filename.split(/[\\/]/)
        if (pieces.some(p => !p || p === '..' || p === '.' || p.includes(':'))) continue
        const name = [root, ...pieces].join(root.includes('\\') ? '\\' : '/')
        add(entry(name, label + ' · ' + part.quant))
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, folders.size) }, listVariants))
  return { models, excluded, malformed }
}
