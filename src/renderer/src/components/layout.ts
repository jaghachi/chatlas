import { Graph, layout } from '@dagrejs/dagre'
import type { Message } from '../../../core/contracts'

export type Size = { width: number; height: number }
export type Point = { x: number; y: number }
export const cardWidth = 210

// Node identities and parentage never change. Content and selection are
// deliberately absent from the Dagre input.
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
    visible.push({ id, parentId, estimate: { width: cardWidth, height: role === 'user' ? 85 : 111 } })
  }
  return { visible, counts }
}

export function positionCards(tree: ReturnType<typeof topology>, measured: ReadonlyMap<string, Size>) {
  const graph = new Graph()
  graph.setGraph({ rankdir: 'TB', nodesep: 26, ranksep: 46, ranker: 'longest-path' })
  graph.setDefaultEdgeLabel(() => ({}))
  for (const { id, parentId, estimate } of tree.visible) {
    graph.setNode(id, { ...(measured.get(id) ?? estimate) })
    if (parentId) graph.setEdge(parentId, id)
  }
  const result = new Map<string, Point>()
  if (!tree.visible.length) return result
  const start = performance.now()
  layout(graph, { disableOptimalOrderHeuristic: true })
  performance.measure('chatvas:layout', { start })
  for (const { id } of tree.visible) {
    const { x, y, width, height } = graph.node(id)
    result.set(id, { x: x - width / 2, y: y - height / 2 })
  }
  return result
}
