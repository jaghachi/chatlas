import { createHash } from 'node:crypto'
import { check, publicIssue } from '../../core/errors'
import { object } from './loopback'
import { studioJSON } from './studioHttp'

export interface StudioSession { port: number; key: string }
export interface StudioModel { id: string; label: string; identifier: string }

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
  const suffix = variant && !/[\\/:]/.test(variant) ? ' · ' + variant.slice(0, 64) : ''
  return { id: 'studio-' + id, identifier: name, label: short.slice(0, 180) + suffix }
}

export async function studioStatus({ port, key }: StudioSession) {
  const [status, loaded] = await Promise.all([
    studioJSON(port, '/api/inference/status', key), studioJSON(port, '/v1/models', key)
  ])
  const name = status.active_model
  const variant = identifier(status.gguf_variant) ? status.gguf_variant : ''
  check((name === null || identifier(name)) && Array.isArray(loaded.data), 'studioService')
  const loading = status.loading === true || (Array.isArray(status.loading) && status.loading.length > 0)
  if (!loading) {
    check(name ? loaded.data.some(item => object(item) && item.id === name && item.owned_by === 'local') :
      loaded.data.length === 0, 'studioChanged')
  }
  const context = status.context_length
  return {
    active: name ? entry(name, undefined, variant) : null, loading, audio: status.is_audio === true,
    context: typeof context === 'number' && Number.isSafeInteger(context) && context >= 64 ? context : null,
    efforts: status.supports_reasoning === true && status.reasoning_style === 'reasoning_effort'
      ? ['low', 'medium', 'high'] : []
  }
}

export async function studioDownloads({ port, key }: StudioSession) {
  const models = new Map<string, StudioModel>()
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
    if (!object(row) || row.source === 'hf_cache' || !identifier(row.id)) continue
    const model = entry(row.id, row.display_name)
    if (absolute.test(row.id) && !gguf.test(row.id)) folders.set(row.id, { label: model.label, fallback: model })
    else add(model)
  }
  for (const row of regular) {
    if (identifier(row.repo_id)) add(entry(row.repo_id))
  }
  for (const row of quantized) {
    const root = row.cache_path
    if (!identifier(row.repo_id) || !identifier(root) || !absolute.test(root)) continue
    folders.set(root, { label: entry(row.repo_id).label })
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
  return models
}
