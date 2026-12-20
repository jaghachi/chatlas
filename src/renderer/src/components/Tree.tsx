import { createContext, memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Background, BackgroundVariant, Handle, MiniMap, Position, ReactFlow,
  type Edge, type Node, type NodeChange, type ReactFlowInstance } from '@xyflow/react'
import { Crosshair, Maximize, Minus, Plus, UnfoldVertical } from 'lucide-react'
import type { Message, View } from '../../../core/contracts'
import { ancestry } from '../../../core/conversations'
import ChatNode, { type CardNode, type NodeActions } from './ChatNode'
import type { Selection } from './ContextPicker'
import { cardWidth, draftId, positionCards, topology, type Size } from './layout'

// Keep the composer mounted when its parent changes. Keystrokes update only
// the draft content, without rebuilding the graph or remeasuring history.
export const DraftContent = createContext<ReactNode>(null)
type DraftNode = Node<Record<string, never>, 'draft'>
type CanvasNode = CardNode | DraftNode

function Draft() {
  const content = useContext(DraftContent)
  return <section className="draft-node nodrag nopan nowheel" aria-label="Chat node" style={{ width: cardWidth }}>
    <Handle type="target" position={Position.Top}/>
    {content}
  </section>
}

const nodeTypes = { message: ChatNode, draft: Draft }
const flowOptions = { hideAttribution: true }

interface Props extends NodeActions {
  conversationId: string
  messages: Message[]
  selectedId: string | null
  view: View
  saveView: (id: string, view: View) => void
  select: (id: string) => void
  showTree: boolean
  parentId: string | null
  selection: Selection
}

function Tree({ conversationId, messages, selectedId, view, saveView, select, showTree, parentId, selection,
  busy, edit, answer, focusInput }: Props) {
  const container = useRef<HTMLDivElement>(null)
  const [flow, setFlow] = useState<ReactFlowInstance<CanvasNode, Edge>>()
  const [draftHeight, setDraftHeight] = useState(messages.length ? 225 : 430)
  const [canvas, setCanvas] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCanvas({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(container.current!)
    return () => observer.disconnect()
  }, [])
  const [sizes, setSizes] = useState<Map<string, Size>>(new Map())
  const [drag, setDrag] = useState<{ id: string; position: { x: number; y: number } } | null>(null)
  const viewRef = useRef(view)
  const actions = useRef({ select, answer })
  useLayoutEffect(() => { viewRef.current = view; actions.current = { select, answer } }, [view, select, answer])
  const update = useCallback((patch: Partial<View>) => {
    viewRef.current = { ...viewRef.current, ...patch }
    saveView(conversationId, viewRef.current)
  }, [conversationId, saveView])
  const [focus, setFocus] = useState(0)
  const answerHere = useCallback((id: string) => actions.current.answer(id), [])
  const choose = useCallback((id: string) => {
    actions.current.select(id)
    setFocus(n => n + 1)
  }, [])
  const toggle = useCallback((id: string) => {
    const collapsed = viewRef.current.collapsed
    update({ collapsed: collapsed.includes(id) ? collapsed.filter(other => other !== id) : [...collapsed, id] })
  }, [update])

  const count = messages.length
  const showing = showTree && count > 0
  const byId = useMemo(() => new Map(messages.map(m => [m.id, m])), [messages])
  const path = useMemo(() => new Set(ancestry(byId, selectedId).map(m => m.id)), [selectedId, count])
  // The temporary leaf takes the same space as a message. It never enters
  // the archive, persisted positions, branch counts or the context picker.
  const tree = useMemo(() => {
    const graph = topology(showing ? messages : [], view.collapsed)
    const visible = new Set(graph.visible.map(m => m.id))
    let anchor = showing ? parentId : null
    while (anchor && !visible.has(anchor)) anchor = byId.get(anchor)?.parentId ?? null
    graph.visible.push({ id: draftId, parentId: anchor, estimate: { width: cardWidth, height: 225 } })
    return graph
  }, [count, view.collapsed, parentId, showing])
  const coordinates = useMemo(() => positionCards(tree, sizes), [tree, sizes])
  const nodes = useMemo(() => tree.visible.map(({ id, parentId, estimate }): CanvasNode => {
    const position = drag?.id === id ? drag.position : view.positions[id] ?? coordinates.get(id)!
    if (id === draftId) {
      const moved = parentId && (drag?.id === parentId ? drag.position : view.positions[parentId])
      return {
        id, type: 'draft', data: {}, draggable: false, focusable: false, zIndex: 2,
        measured: { width: cardWidth, height: draftHeight }, style: { pointerEvents: 'all' },
        position: moved ? { x: moved.x, y: moved.y + (sizes.get(parentId!)?.height ?? 166) + 42 } : position
      }
    }
    return {
      id, type: 'message', initialWidth: estimate.width, initialHeight: estimate.height,
      measured: sizes.get(id), focusable: false, position, dragHandle: '.card-target',
      data: {
        message: byId.get(id)!, active: path.has(id), current: selectedId === id, selection,
        count: tree.counts.get(id) ?? 0, collapsed: view.collapsed.includes(id), toggle, choose,
        busy, edit, answer: answerHere, focusInput
      }
    }
  }), [tree, sizes, byId, coordinates, view.positions, view.collapsed, path, selectedId, drag, toggle, choose,
    selection, draftHeight, busy, edit, answerHere, focusInput])
  const edges = useMemo(() => tree.visible.flatMap(({ id, parentId }): Edge[] => parentId ? [{
    id: 'edge-' + id, source: parentId, target: id, type: 'default', selectable: false,
    style: { stroke: path.has(id) || id === draftId ? 'var(--accent)' : 'var(--dot)',
      strokeWidth: 2, strokeDasharray: id === draftId ? '6 5' : undefined }
  }] : []), [tree, path])

  const onNodesChange = useCallback((changes: NodeChange<CanvasNode>[]) => {
    const dimensions = changes.filter(change => change.type === 'dimensions')
    const draft = dimensions.find(change => change.id === draftId)?.dimensions
    if (draft?.height) setDraftHeight(draft.height)
    if (dimensions.length) setSizes(previous => {
      let next = previous
      for (const { id, dimensions: size } of dimensions) {
        if (id === draftId || !size?.width || !size.height) continue
        const old = previous.get(id)
        if (old && Math.abs(old.width - size.width) < 2 && Math.abs(old.height - size.height) < 2) continue
        if (next === previous) next = new Map(previous)
        next.set(id, size)
      }
      return next
    })
    for (const change of changes) {
      if (change.type === 'position' && change.position && change.dragging) {
        setDrag({ id: change.id, position: change.position })
      }
    }
  }, [])

  const draft = nodes.at(-1)!.position
  const reveal = useCallback((force: boolean) => {
    const { width, height } = canvas
    if (!flow || !width || !height) return
    const current = flow.getViewport()
    const margin = showing ? 70 : 24
    const selected = nodes.find(n => n.id === selectedId)?.position ?? draft
    const pairWidth = Math.abs(draft.x - selected.x) + cardWidth
    const zoom = Math.min(force || !showing || current.zoom < 0.7 ? 1 : current.zoom,
      Math.max(0.72, (width - 32) / pairWidth), (width - 32) / cardWidth, (height - margin - 12) / draftHeight)
    let left = draft.x
    let right = draft.x + cardWidth
    // Keep short, parallel alternatives in view when they fit.
    for (const node of nodes) {
      if (node.id === draftId) continue
      left = Math.min(left, node.position.x)
      right = Math.max(right, node.position.x + cardWidth)
    }
    const center = (right - left) * zoom <= width - 24 ? (left + right) / 2 :
      pairWidth * zoom <= width - 24 ? (selected.x + draft.x + cardWidth) / 2 : draft.x + cardWidth / 2
    const x = width / 2 - center * zoom
    const y = showing ? Math.min(32, height - margin - (draft.y + draftHeight) * zoom)
      : (height - draftHeight * zoom) / 2
    void flow.setViewport({ x, y, zoom })
  }, [canvas, flow, showing, draft.x, draft.y, draftHeight, nodes, selectedId])

  // Pan on navigation and when the active leaf needs more room. Never follow
  // token updates, a manual drag, or an unrelated measurement on another path.
  const lastReveal = useRef({ key: '', y: 0, height: 0, focus: 0 })
  useLayoutEffect(() => {
    if (!flow || !canvas.width || !canvas.height || drag) return
    const key = [selectedId, parentId, showing, canvas.width, canvas.height, focus].join('/')
    const last = lastReveal.current
    const changed = key !== last.key
    if (changed && showing && selectedId && !coordinates.has(selectedId)) {
      update({ collapsed: view.collapsed.filter(id => !path.has(id)) })
      return
    }
    lastReveal.current = { key, y: draft.y, height: draftHeight, focus }
    if (!last.key && showing && view.viewport) return
    if (changed || draftHeight !== last.height || draft.y < last.y) {
      reveal(focus !== last.focus)
    } else if (draft.y > last.y) {
      const { zoom, y } = flow.getViewport()
      if ((draft.y + draftHeight) * zoom + y > canvas.height - 16) reveal(false)
    }
  }, [flow, selectedId, parentId, showing, canvas, coordinates, view, path, update, reveal, draft.y, draftHeight, focus, drag])

  return <div className="graph" ref={container} role="region" aria-label="Conversation tree">
    <ReactFlow<CanvasNode, Edge> nodes={nodes} edges={edges} nodeTypes={nodeTypes}
      minZoom={0.01} maxZoom={2} defaultViewport={view.viewport ?? { x: 0, y: 0, zoom: 1 }}
      zoomOnScroll={showing} panOnDrag={showing} zoomOnPinch={showing} zoomOnDoubleClick={false} autoPanOnNodeFocus={false}
      onInit={setFlow} onNodesChange={onNodesChange} onNodeDragStop={(_event, node) => {
        update({ positions: { ...viewRef.current.positions, [node.id]: node.position } })
        setDrag(null)
      }}
      onMoveEnd={(_event, viewport) => { if (showing) update({ viewport }) }}
      nodesConnectable={false} edgesFocusable={false} elementsSelectable={false}
      deleteKeyCode={null} proOptions={flowOptions} onlyRenderVisibleElements={count > 150}>
      <Background variant={BackgroundVariant.Dots} color="var(--dot)" gap={20} size={1.25}/>
      {showing && count > 4 && <MiniMap nodeColor="var(--accent)" pannable zoomable maskColor="var(--surface-mask)"
        position="bottom-left" style={{ width: 104, height: 70, backgroundColor: 'var(--raised)' }}/>}
    </ReactFlow>
    {showing && <div className="canvas-tools">
      {view.collapsed.length > 0 && <button className="icon" title="Expand all" aria-label="Expand all" onClick={() => update({ collapsed: [] })}><UnfoldVertical/></button>}
      <button className="icon" title="Locate draft" aria-label="Locate selection" onClick={() => setFocus(n => n + 1)}><Crosshair/></button>
      <button className="icon" title="Fit to view" aria-label="Fit to view" onClick={() => flow?.fitView({ padding: 0.1, maxZoom: 1, minZoom: 0.01 })}><Maximize/></button>
      <button className="icon" title="Zoom out" aria-label="Zoom out" onClick={() => flow?.zoomOut()}><Minus/></button>
      <button className="icon" title="Zoom in" aria-label="Zoom in" onClick={() => flow?.zoomIn()}><Plus/></button>
    </div>}
  </div>
}
export default memo(Tree)
