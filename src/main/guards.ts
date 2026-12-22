export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function modelName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 240
    && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)*(:[a-zA-Z0-9][a-zA-Z0-9_.+-]*)?$/.test(value)
}

// Fine-tuned model IDs can contain multiple colon-separated fields,
// including an empty suffix. Local names still follow their own syntax.
export function cloudModelName(value: unknown): value is string {
  return modelName(value) || (typeof value === 'string' && value.length <= 512 &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.+-]*(?::[a-zA-Z0-9_.+-]*)+:[a-zA-Z0-9_.+-]+$/.test(value))
}

export function studioPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535
}
