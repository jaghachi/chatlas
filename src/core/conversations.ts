import type { Input, Message, Route, TurnRequest } from './contracts'
import { check } from './errors'

// Rows must be in creation order. A strictly earlier parent also proves acyclicity.
export function indexMessages(messages: readonly Message[], conversationId: string) {
  const byId = new Map<string, Message>()
  let previous = 0
  for (const m of messages) {
    check(m.conversationId === conversationId && !byId.has(m.id), 'history')
    check(Number.isSafeInteger(m.ordinal) && m.ordinal > previous, 'history')
    previous = m.ordinal
    check(m.role === 'user' || m.role === 'assistant', 'history')
    if (m.parentId === null) {
      check(m.role === 'user', 'history')
    } else {
      const parent = byId.get(m.parentId)
      check(parent && parent.role !== m.role && parent.status === 'completed', 'history')
    }
    check(m.role !== 'user' || m.status === 'completed', 'history')
    check(m.status !== 'completed' || m.text.trim(), 'history')
    byId.set(m.id, m)
  }
  return byId
}

export function ancestry(byId: ReadonlyMap<string, Message>, selected: string | null): Message[] {
  const path: Message[] = []
  while (selected !== null) {
    const item = byId.get(selected)
    check(item && path.length < byId.size, 'history')
    path.push(item)
    selected = item.parentId
  }
  return path.reverse()
}

export function buildContext(messages: readonly Message[], request: TurnRequest) {
  const byId = indexMessages(messages, request.conversationId)
  const target = request.targetId === null ? null : byId.get(request.targetId)
  check(target !== undefined, 'history')
  let parentId: string | null
  let existingPrompt: string | null = null
  switch (request.action) {
    case 'continue':
      check(target === null || target.role === 'assistant', 'history')
      check(target === null || target.status === 'completed', 'unfinished')
      parentId = request.targetId
      break
    case 'edit':
      check(target?.role === 'user', 'history')
      parentId = target.parentId
      break
    case 'answer':
      check(target?.role === 'user' && request.text === '', 'history')
      existingPrompt = target.id
      parentId = target.parentId
      break
    default:
      check(false)
  }

  const path = ancestry(byId, parentId)
  const inputs: (Input & { id: string | null })[] = path.map(m => {
    check(m.status === 'completed', 'unfinished')
    return { id: m.id, role: m.role, content: m.text }
  })
  const text = existingPrompt === null ? request.text : target!.text
  check(text.trim() && !text.includes('\0') && text.isWellFormed(), 'draft')
  inputs.push({ id: existingPrompt, role: 'user', content: text })
  return { parentId, existingPrompt, inputs }
}

const encoder = new TextEncoder()
export function estimateContext(inputs: readonly Input[], route: Route) {
  const { context, reserve, overhead } = route
  check([context, reserve, overhead].every(Number.isSafeInteger)
    && context > reserve && reserve > 0 && overhead >= 0, 'unknownBudget')
  // Conservative byte-level bound for text, plus role framing, model defaults
  // and a fixed safety margin. The adapter also disables server-side clipping.
  const estimate = inputs.reduce((total, m) => total + encoder.encode(m.content).length + 64, overhead + 256)
  check(estimate + reserve <= context, 'budget')
  return estimate
}
