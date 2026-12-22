export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Only match explicit classifications, never a model ID or a family name.
const nonChat = new Set(['embedding', 'embeddings', 'text_embedding', 'rerank', 'reranker', 'moderation',
  'image', 'image_generation', 'image_only', 'audio', 'audio_only', 'speech', 'transcription',
  'text_to_speech', 'tts', 'video', 'video_generation', 'realtime'])

export function incompatibleType(row: Record<string, unknown>) {
  const kind = row.model_type ?? row.type
  return row.is_image_only === true || row.is_audio_only === true || row.is_embedding === true ||
    typeof kind === 'string' && nonChat.has(kind.toLowerCase().replaceAll('-', '_'))
}

export function modelName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 240
    && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)*(:[a-zA-Z0-9][a-zA-Z0-9_.+-]*)?$/.test(value)
}

export function sensitiveModelText(value: string) {
  return /\b(?:sk-|sess-|bearer\b|authorization\b|cookie\b|(?:access|refresh)[_-]?token|eyJ[\w-]+\.)|@[\w.-]+\.[a-z]{2,}\b/i.test(value)
}

// Catalog IDs go in a JSON string, never in a path. Allow provider namespaces,
// fine-tune fields (including empty suffixes) and version tags without
// permitting URLs, traversal segments, whitespace or credential-like values.
export function cloudModelName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && !sensitiveModelText(value) &&
    !value.includes(':/') && !value.endsWith(':') &&
    value.split('/').every(part => /^[\p{L}\p{N}][\p{L}\p{N}_.+@:-]*$/u.test(part))
}

export function studioPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535
}
