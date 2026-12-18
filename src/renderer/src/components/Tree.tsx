import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Background, BackgroundVariant, MiniMap, ReactFlow, type Edge, type NodeChange, type ReactFlowInstance } from '@xyflow/react'
import { Crosshair, GitFork, Maximize, Minus, PanelRightClose, Plus, UnfoldVertical } from 'lucide-react'
import type { Message, View } from '../../../core/contracts'
import { ancestry } from '../../../core/conversations'
import ChatNode, { type CardNode } from './ChatNode'
import { cardWidth, positionCards, topology, type Size } from './layout'

const nodeTypes = { message: ChatNode }
const flowOptions = { hideAttribution: true }

interface Props {
  conversationId: string
  messages: Message[]
  selectedId: string | null
  view: View
  saveView: (id: string, view: View) => void
  select: (id: string) => void
  hide: () => void
}

function Tree({ conversationId, messages, selectedId, view, saveView, select, hide }: Props) {
  const container = useRef<HTMLDivElement>(null)
  const [flow, setFlow] = useState<ReactFlowInstance<CardNode, Edge>>()
  const [sizes, setSizes] = useState<Map<string, Size>>(new Map())
  const [drag, setDrag] = useState<{ id: string; position: { x: number; y: number } } | null>(null)
  const viewRef = useRef(view)
  const selectRef = useRef(select)
  useLayoutEffect(() => { viewRef.current = view; selectRef.current = select }, [view, select])
  const update = useCallback((patch: Partial<View>) => {
    viewRef.current = { ...viewRef.current, ...patch }
    saveView(conversationId, viewRef.current)
  }, [conversationId, saveView])
  const choose = useCallback((id: string) => selectRef.current(id), [])
  const toggle = useCallback((id: string) => {
    const collapsed = viewRef.current.collapsed
    update({ collapsed: collapsed.includes(id) ? collapsed.filter(other => other !== id) : [...collapsed, id] })
  }, [update])

  // Messages are append-only and their roles and edges are immutable.
  const count = messages.length
  const tree = useMemo(() => topology(messages, view.collapsed), [count, view.collapsed])
  const coordinates = useMemo(() => positionCards(tree, sizes), [tree, sizes])
  const byId = useMemo(() => new Map(messages.map(m => [m.id, m])), [messages])
  const path = useMemo(() => new Set(ancestry(byId, selectedId).map(m => m.id)), [selectedId, count])
  const nodes = useMemo(() => tree.visible.map(({ id, estimate }): CardNode => ({
    id, type: 'message', initialWidth: estimate.width, initialHeight: estimate.height,
    measured: sizes.get(id), focusable: false,
    position: drag?.id === id ? drag.position : view.positions[id] ?? coordinates.get(id)!,
    data: {
      message: byId.get(id)!, active: path.has(id), current: selectedId === id,
      count: tree.counts.get(id) ?? 0, collapsed: view.collapsed.includes(id), toggle, choose
    }
  })), [tree, sizes, byId, coordinates, view.positions, view.collapsed, path, selectedId, drag, toggle, choose])
  const edges = useMemo(() => tree.visible.flatMap(({ id, parentId }): Edge[] => parentId ? [{
    id: 'edge-' + id, source: parentId, target: id, type: 'default', selectable: false,
    style: { stroke: path.has(id) ? 'var(--accent)' : 'var(--dot)', strokeWidth: path.has(id) ? 2 : 1.6 }
  }] : []), [tree, path])

  const onNodesChange = useCallback((changes: NodeChange<CardNode>[]) => {
    const dimensions = changes.filter(change => change.type === 'dimensions')
    if (dimensions.length) setSizes(previous => {
      let next = previous
      for (const { id, dimensions: size } of dimensions) {
        if (!size?.width || !size.height) continue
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

  const reveal = useCallback((force: boolean) => {
    if (!flow || !container.current || !selectedId) return
    const position = view.positions[selectedId] ?? coordinates.get(selectedId)
    if (!coordinates.has(selectedId) || !position) {
      if (force) update({ collapsed: view.collapsed.filter(id => !path.has(id)) })
      return
    }
    const { clientWidth: width, clientHeight: height } = container.current
    const { x, y, zoom } = flow.getViewport()
    // When two alternatives fit side by side, pan just enough to show both.
    // Zoom remains under the user's control.
    const parentId = byId.get(selectedId)?.parentId
    const siblings = tree.visible.filter(node => node.parentId === parentId)
    let start = position.x
    let end = start + cardWidth
    for (const sibling of siblings) {
      const siblingX = (view.positions[sibling.id] ?? coordinates.get(sibling.id)!).x
      start = Math.min(start, siblingX)
      end = Math.max(end, siblingX + cardWidth)
    }
    if ((end - start) * zoom > width - 24) {
      start = position.x
      end = start + cardWidth
    }
    const left = start * zoom + x
    const top = position.y * zoom + y
    if (!force && left > 10 && end * zoom + x < width - 10 && top > 12 && top + 120 * zoom < height - 56) return
    const next = {
      x: width / 2 - (start + end) / 2 * zoom,
      y: Math.min(44, height * 0.6 - (position.y + 54) * zoom),
      zoom
    }
    void flow.setViewport(next)
  }, [flow, byId, tree, coordinates, selectedId, path, update, view.collapsed, view.positions])

  // Initial positioning and explicit selections may reveal one card. Token
  // batches, manual drags and measurements must not change the camera.
  const lastReveal = useRef<string | null>(view.viewport ? selectedId : null)
  useLayoutEffect(() => {
    if (!flow || !selectedId || lastReveal.current === selectedId) return
    if (!coordinates.has(selectedId)) {
      update({ collapsed: view.collapsed.filter(id => !path.has(id)) })
      return
    }
    const initial = lastReveal.current === null
    lastReveal.current = selectedId
    reveal(initial)
  }, [flow, selectedId, coordinates, path, view.collapsed, update, reveal])

  return <aside className="tree" aria-label="Conversation tree">
    <header>
      <GitFork className="tree-symbol"/><h2>Conversation tree</h2>
      <span className="count">{count}</span>
      <button className="icon" title="Hide tree" aria-label="Hide tree" onClick={hide}><PanelRightClose/></button>
    </header>
    <div className="graph" ref={container}>
      <ReactFlow<CardNode, Edge> nodes={nodes} edges={edges} nodeTypes={nodeTypes}
        minZoom={0.01} maxZoom={2} defaultViewport={view.viewport ?? { x: 0, y: 0, zoom: 0.9 }}
        onInit={setFlow} onNodesChange={onNodesChange} onNodeDragStop={(_event, node) => {
          update({ positions: { ...viewRef.current.positions, [node.id]: node.position } })
          setDrag(null)
        }}
        onMoveEnd={(_event, viewport) => update({ viewport })}
        nodesConnectable={false} edgesFocusable={false} elementsSelectable={false}
        deleteKeyCode={null} proOptions={flowOptions} onlyRenderVisibleElements={count > 150}>
        <Background variant={BackgroundVariant.Dots} color="var(--dot)" gap={20} size={1.25}/>
        {count > 4 && <MiniMap nodeColor="var(--accent)" pannable zoomable maskColor="var(--surface-mask)"
          position="bottom-left" style={{ width: 104, height: 70, backgroundColor: 'var(--raised)' }}/>}
      </ReactFlow>
      {!count && <div className="empty-tree">
        <GitFork size={25} strokeWidth={1.7}/>
        <strong>Your tree will appear here</strong>
        <span>Each message adds a new card.</span>
      </div>}
      <div className="canvas-tools">
        {view.collapsed.length > 0 && <button className="icon" title="Expand all" aria-label="Expand all" onClick={() => update({ collapsed: [] })}><UnfoldVertical/></button>}
        <button className="icon" disabled={!count} title="Locate selection" aria-label="Locate selection" onClick={() => { lastReveal.current = null; reveal(true) }}><Crosshair/></button>
        <button className="icon" disabled={!count} title="Fit to view" aria-label="Fit to view" onClick={() => flow?.fitView({ padding: 0.18, maxZoom: 1.2, minZoom: 0.01 })}><Maximize/></button>
        <button className="icon" disabled={!count} title="Zoom out" aria-label="Zoom out" onClick={() => flow?.zoomOut()}><Minus/></button>
        <button className="icon" disabled={!count} title="Zoom in" aria-label="Zoom in" onClick={() => flow?.zoomIn()}><Plus/></button>
      </div>
    </div>
  </aside>
}
export default memo(Tree)
