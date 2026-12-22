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

export type TreeShape = ReturnType<typeof topology>

export function positionCards(tree: TreeShape, measured: ReadonlyMap<string, Size>, gap = 34) {
  const result = new Map<string, Point>()
  if (!tree.visible.length) return result
  const start = performance.now()
  // Reserve horizontal space bottom-up. Creation order is parent-first even
  // for imported trees, so neither pass needs recursion or a depth limit.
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
    nextY.set(id, y + size.height + gap + 8)
  }
  performance.measure('chatvas:layout', { start })
  return result
}

// Creation order is parent-first, including imported conversations. Use the
// full structure here so a folded descendant keeps its offset on expansion.
export function branchIds(tree: TreeShape, root: string) {
  const ids = new Set([root])
  for (const { id, parentId } of tree.visible) {
    if (parentId && ids.has(parentId)) ids.add(id)
  }
  return ids
}

// Keep the orange dot exactly on the input. At low zoom the two 22px
// buttons may overlap, so move the selection the shortest distance needed.
export function selectionMarker(selected: Point, input: Point, width: number, height: number) {
  if (Math.abs(selected.x - input.x) >= 22 || Math.abs(selected.y - input.y) >= 22) return selected
  const candidates = [
    { x: selected.x, y: input.y - 22 }, { x: selected.x, y: input.y + 22 },
    { x: input.x - 22, y: selected.y }, { x: input.x + 22, y: selected.y }
  ]
  const distance = (p: Point) => Math.hypot(p.x - selected.x, p.y - selected.y)
  return candidates.filter(p => p.x >= 11 && p.x <= width - 11 && p.y >= 11 && p.y <= height - 11)
    .sort((a, b) => distance(a) - distance(b))[0] ?? selected
}

// Rebase the tidy subtree at its current root. If the area below that root
// is occupied by hand-placed cards, move just its children to the closest
// free horizontal interval. Unrelated cards remain exactly where they were.
export function arrangeBranch(tree: TreeShape, root: string, positions: ReadonlyMap<string, Point>,
                              sizes: ReadonlyMap<string, Size>, gap: number) {
  const ids = branchIds(tree, root)
  const subset = tree.visible.filter(n => ids.has(n.id)).map(n => n.id === root ? { ...n, parentId: null } : n)
  const result = positionCards({ visible: subset, counts: tree.counts }, sizes, gap)
  const anchor = positions.get(root)!
  const start = result.get(root)!
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
  for (const [id, point] of result) {
    const x = anchor.x + point.x - start.x, y = anchor.y + point.y - start.y
    result.set(id, { x, y })
    if (id === root) continue
    const size = sizes.get(id)!
    left = Math.min(left, x)
    right = Math.max(right, x + size.width)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y + size.height)
  }
  const ranges: [number, number][] = []
  for (const [id, { x, y }] of positions) {
    if (ids.has(id)) continue
    const size = sizes.get(id)!
    if (y + size.height + gap <= top || bottom + gap <= y) continue
    ranges.push([x - gap - right, x + size.width + gap - left])
  }
  let lo = 0, hi = 0
  ranges.sort((a, b) => a[0] - b[0])
  for (const [a, b] of ranges) if (a < hi && b > hi) hi = b
  for (const [a, b] of ranges.reverse()) if (a < lo && b > lo) lo = a
  const offset = -lo < hi ? lo : hi
  if (offset) for (const [id, point] of result) if (id !== root) point.x += offset
  return result
}
