import type { Message, Point } from '../../../core/contracts'

export type Size = { width: number; height: number }
export const draftId = 'draft'

// Keep folded descendants in the layout for subtree moves. The draft moves
// with its parent but never counts as a saved branch.
export function topology(messages: readonly Message[], draftParent: string | null, width: number) {
  const counts = new Map<string, number>()
  const cards = messages.map(({ id, parentId, role }) => {
    if (parentId) counts.set(parentId, (counts.get(parentId) ?? 0) + 1)
    return { id, parentId, estimate: { width, height: role === 'user' ? 144 : 166 } }
  })
  cards.push({ id: draftId, parentId: draftParent, estimate: { width, height: messages.length ? 232 : 408 } })
  return { cards, counts }
}

export type TreeShape = ReturnType<typeof topology>

export function visibleIds(tree: TreeShape, collapsed: readonly string[]) {
  const folded = new Set(collapsed)
  const visible = new Set<string>()
  for (const { id, parentId } of tree.cards) {
    if (id === draftId || !parentId || (visible.has(parentId) && !folded.has(parentId))) visible.add(id)
  }
  return visible
}

export function positionCards(cards: TreeShape['cards'], measured: ReadonlyMap<string, Size>, gap: number) {
  const result = new Map<string, Point>()
  const start = performance.now()
  // Reserve horizontal space bottom-up. Creation order is parent-first even
  // for imported trees, so neither pass needs recursion or a depth limit.
  const spans = new Map<string, number>()
  const children = new Map<string | null, number>()
  for (let i = cards.length - 1; i >= 0; i--) {
    const { id, parentId, estimate } = cards[i]!
    const span = Math.max(measured.get(id)?.width ?? estimate.width, children.get(id) ?? 0)
    spans.set(id, span)
    children.set(parentId, (children.has(parentId) ? children.get(parentId)! + gap : 0) + span)
  }
  // Only the parent determines a card's vertical position. In particular, a
  // longer sibling never pulls an earlier branch down to align their leaves.
  const nextX = new Map<string | null, number>([[null, 0]])
  const nextY = new Map<string | null, number>([[null, 0]])
  for (const { id, parentId, estimate } of cards) {
    const span = spans.get(id)!
    const x = nextX.get(parentId)!
    const y = nextY.get(parentId)!
    const size = measured.get(id) ?? estimate
    result.set(id, { x: x + (span - size.width) / 2, y })
    nextX.set(parentId, x + span + gap)
    nextX.set(id, x + (span - (children.get(id) ?? 0)) / 2)
    nextY.set(id, y + size.height + gap + 8)
  }
  performance.measure('chatlas:layout', { start })
  return result
}

// Creation order is parent-first, including imported conversations. Use the
// full structure here so a folded descendant keeps its offset on expansion.
export function branchIds(tree: TreeShape, root: string) {
  const ids = new Set([root])
  for (const { id, parentId } of tree.cards) {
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

function freeOffset(ranges: [number, number][]) {
  let lo = 0, hi = 0
  ranges.sort((a, b) => a[0] - b[0])
  for (const [a, b] of ranges) if (a < hi && b > hi) hi = b
  for (const [a, b] of ranges.reverse()) if (a < lo && b > lo) lo = a
  return -lo < hi ? lo : hi
}

// Keep automatic placements clear of the draft, originals and other cards.
// An explicit point from the canvas bypasses this calculation.
export function placeMaterial(origin: Point, size: Size, positions: ReadonlyMap<string, Point>, sizes: ReadonlyMap<string, Size>) {
  const horizontal: [number, number][] = [], vertical: [number, number][] = []
  const gap = 24
  for (const [id, point] of positions) {
    const other = sizes.get(id)!
    const x = point.x - origin.x, y = point.y - origin.y
    if (y + other.height + gap > 0 && y < size.height + gap) horizontal.push([x - size.width - gap, x + other.width + gap])
    if (x + other.width + gap > 0 && x < size.width + gap) vertical.push([y - size.height - gap, y + other.height + gap])
  }
  const dx = freeOffset(horizontal), dy = freeOffset(vertical)
  return Math.abs(dx) <= Math.abs(dy) ? { x: origin.x + dx, y: origin.y } : { x: origin.x, y: origin.y + dy }
}

// Rebase the tidy subtree at its current root. If the area below that root
// is occupied by hand-placed cards, move just its children to the closest
// free horizontal interval. Unrelated cards remain exactly where they were.
export function arrangeBranch(tree: TreeShape, root: string, positions: ReadonlyMap<string, Point>,
                              sizes: ReadonlyMap<string, Size>, gap: number) {
  const ids = branchIds(tree, root)
  const subset = tree.cards.filter(n => ids.has(n.id)).map(n => n.id === root ? { ...n, parentId: null } : n)
  const result = positionCards(subset, sizes, gap)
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
  const offset = freeOffset(ranges)
  if (offset) for (const [id, point] of result) if (id !== root) point.x += offset
  return result
}
