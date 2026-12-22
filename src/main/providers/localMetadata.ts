import type { Capabilities } from '../../core/contracts'
import { reasoningLevels } from '../../core/capabilities'
import { object } from '../guards'

// Keep raw provider payloads (including paths, templates and errors) out of diagnostics.
export function publicLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 240 && !!value.trim() && value.isWellFormed() &&
    !/[\x00-\x1f\x7f\\]|\b(?:sk-|sess-|eyJ[\w-]+\.|bearer\b|cookie\b|authorization\b|(?:access|refresh)[_-]?token)|:\/\/|^[a-z]:\/|^\//i.test(value)
}

export function lmIdentifier(value: unknown): value is string {
  return publicLabel(value) && /^[a-z0-9][a-z0-9_.+@:-]*(\/[a-z0-9][a-z0-9_.+@:-]*)*$/i.test(value)
}

export function localLevels(value: unknown) {
  return reasoningLevels(value)?.filter(publicLabel)
}

// These adapters all target streaming local text chat protocols which define
// these controls. Explicit negative metadata still disqualifies an instance.
export function supportsChat(entry: Record<string, unknown>) {
  const features = object(entry.capabilities) ? entry.capabilities : {}
  return entry.supports_streaming !== false && features.streaming !== false &&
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
