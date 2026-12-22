import type { IncomingMessage } from 'node:http'
import type { Capabilities } from '../../core/contracts'
import { reasoningLevels } from '../../core/capabilities'
import { incompatibleType, object } from '../guards'

// Keep raw provider payloads (including paths, templates and errors) out of diagnostics.
export function publicLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 240 && !!value.trim() && value.isWellFormed() &&
    !/[\x00-\x1f\x7f\\]|\b(?:sk-|sess-|eyJ[\w-]+\.|bearer\b|cookie\b|authorization\b|(?:access|refresh)[_-]?token)|:\/\/|^[a-z]:\/|^\//i.test(value)
}

export function lmIdentifier(value: unknown): value is string {
  return publicLabel(value) && /^[a-z0-9][a-z0-9_.+@:-]*(\/[a-z0-9][a-z0-9_.+@:-]*)*$/i.test(value)
}

export function localLevels(value: unknown) {
  if (!Array.isArray(value)) return
  const levels = reasoningLevels(value.filter(publicLabel))
  return !value.length || levels?.length ? levels : undefined
}

// Only inspect validation errors for fields actually sent. Neither the body
// nor the provider's message belongs in a public issue or saved diagnostics.
function attempted(body: unknown, field: unknown) {
  return object(body) && (field === 'think' || field === 'enable_thinking' || field === 'reasoning_effort') &&
    body[field] !== undefined
}

export function rejectsEffort(body: unknown, response: unknown): boolean {
  if (!object(response)) return false
  // FastAPI validation errors identify the precise field in loc.
  if (Array.isArray(response.detail) && response.detail.some(item => object(item) && Array.isArray(item.loc) &&
    item.loc.length === 2 && item.loc[0] === 'body' && attempted(body, item.loc[1]))) return true
  const error = object(response.error) ? response.error : response
  if (error.param !== undefined && error.param !== null) {
    return attempted(body, error.param) && [error.code, error.type].some(code =>
      typeof code === 'string' && /^(?:invalid_request_error|invalid_value|unsupported_value|unsupported_parameter|invalid_parameter)$/.test(code))
  }
  const message = error.message ?? error.error ?? error.detail
  if (typeof message !== 'string') return false
  if (attempted(body, 'think') &&
      /\binvalid think value\b|\bthink must be a boolean or string\b|\bdoes not support thinking\b/i.test(message)) return true
  for (const field of ['reasoning_effort', 'enable_thinking']) {
    if (!attempted(body, field)) continue
    const words = message.toLowerCase().replace(/['"\x60]/g, '')
    if (words.includes('invalid ' + field) || words.includes('unsupported ' + field) ||
        words.includes('does not support ' + field) || words.includes(field + ' is not supported') ||
        words.includes(field + ' must be ')) return true
  }
  return false
}

export async function rejectedRequest(body: unknown, response: IncomingMessage) {
  try {
    if ((response.statusCode !== 400 && response.statusCode !== 422) ||
        !['think', 'enable_thinking', 'reasoning_effort'].some(field => attempted(body, field))) return false
    response.setTimeout(4000, () => response.destroy())
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response) {
      size += chunk.length
      if (size > 16 * 1024) return false
      chunks.push(chunk)
    }
    return rejectsEffort(body, JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch { return false }
  finally { response.destroy() }
}

// These adapters all target streaming local text chat protocols which define
// these controls. Explicit negative metadata still disqualifies an instance.
export function supportsChat(entry: Record<string, unknown>) {
  const features = object(entry.capabilities) ? entry.capabilities : {}
  return !incompatibleType(entry) &&
    entry.hidden !== true && entry.available !== false && entry.eligible !== false &&
    entry.supports_streaming !== false && features.streaming !== false &&
    [entry.input_modalities, entry.output_modalities, features.input_modalities, features.output_modalities]
      .every(v => !Array.isArray(v) || v.includes('text'))
}

export function chatControls(vision?: boolean, tools?: boolean, ...rows: Record<string, unknown>[]): Capabilities {
  const supports = (name: string) => rows.every(row => row['supports_' + name] !== false &&
    (!object(row.capabilities) || row.capabilities[name] !== false))
  return { endpoint: 'chat', streaming: true, temperature: supports('temperature'), topP: supports('top_p'),
    topK: supports('top_k'), outputLimit: supports('max_output_tokens'),
    inputs: vision ? ['text', 'image'] : ['text'], outputs: ['text'], vision, tools: supports('tools') ? tools : false }
}

export function booleanField(value: unknown) {
  return typeof value === 'boolean' ? value : undefined
}
