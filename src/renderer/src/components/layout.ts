import type { Message } from '../../../core/contracts'

export type Size = { width: number; height: number }
export type Point = { x: number; y: number }
export const cardWidth = 544
export const draftId = 'draft'

// Folding is a view preference. Context selection always uses the full tree.
export function topology(messages: readonly Message[], collapsed: readonly string[]) {
  const hidden = new Set(collapsed)
  const counts = new Map<string, number>()
  const visible: { id: string; parentId: string | null; estimate: Size }[] = []
  for (const { id, parentId, role } of messages) {
    if (parentId) {
      counts.set(parentId, (counts.get(parentId) ?? 0) + 1)
      if (hidden.has(parentId)) {
        hidden.add(id)
        continue
      }
    }
    visible.push({ id, parentId, estimate: { width: cardWidth, height: role === 'user' ? 144 : 166 } })
  }
  return { visible, counts }
}

export function positionCards(tree: ReturnType<typeof topology>, measured: ReadonlyMap<string, Size>) {
  const result = new Map<string, Point>()
  if (!tree.visible.length) return result
  const start = performance.now()
  // Reserve horizontal space bottom-up. Creation order is parent-first even
  // for imported trees, so neither pass needs recursion or a depth limit.
  const gap = 34
  const spans = new Map<string, number>()
  const children = new Map<string | null, number>()
  for (let i = tree.visible.length - 1; i >= 0; i--) {
    const { id, parentId, estimate } = tree.visible[i]!
    const span = Math.max(measured.get(id)?.width ?? estimate.width, children.get(id) ?? 0)
    spans.set(id, span)
    children.set(parentId, (children.has(parentId) ? children.get(parentId)! + gap : 0) + span)
  }
  // Only the parent determines a card's vertical position. In particular, a
  // longer sibling never pulls an earlier branch down to align their leaves.
  const nextX = new Map<string | null, number>([[null, 0]])
  const nextY = new Map<string | null, number>([[null, 0]])
  for (const { id, parentId, estimate } of tree.visible) {
    const span = spans.get(id)!
    const x = nextX.get(parentId)!
    const y = nextY.get(parentId)!
    const size = measured.get(id) ?? estimate
    result.set(id, { x: x + (span - size.width) / 2, y })
    nextX.set(parentId, x + span + gap)
    nextX.set(id, x + (span - (children.get(id) ?? 0)) / 2)
    nextY.set(id, y + size.height + 42)
  }
  performance.measure('chatvas:layout', { start })
  return result
}
