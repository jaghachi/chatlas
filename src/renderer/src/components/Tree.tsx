import { createContext, memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type ReactNode } from 'react'
import { Background, BackgroundVariant, Handle, Position, ReactFlow,
  type Edge, type Node, type NodeChange, type NodeProps, type ReactFlowInstance } from '@xyflow/react'
import type { CardSize, Message, View } from '../../../core/contracts'
import { ancestry } from '../../../core/conversations'
import type { CanvasDefaults } from '../preferences'
import ChatNode, { type CardNode, type NodeActions } from './ChatNode'
import type { Selection } from './ContextPicker'
import { arrangeBranch, draftId, positionCards, topology, type Point, type Size } from './layout'
import { draftFor, Handles, MoveGrip, useCardGestures, type CardControls } from './CardControls'
import { CanvasMap } from './CanvasMap'
import { CanvasTools } from './CanvasTools'

// Keep text, context and the reply target independent of camera navigation.
export const DraftContent = createContext<ReactNode>(null)
type DraftNode = Node<CardControls, 'draft'>
type CanvasNode = CardNode | DraftNode

function Draft({ data }: NodeProps<DraftNode>) {
  return <section className="draft-node nodrag nopan nowheel" aria-label="Chat node" data-fixed={data.fixed}>
    <Handle type="target" position={Position.Top}/>
    <MoveGrip label="draft"/>
    <div className="draft-scroll">{useContext(DraftContent)}</div>
    <Handles id={draftId} custom={data.custom} reset={data.reset}/>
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
  defaults: CanvasDefaults
}

function frame(manual: CardSize | undefined, defaults: CanvasDefaults): CSSProperties {
  return {
    pointerEvents: 'all', '--card-width': (manual?.width ?? defaults.width) + 'px',
    '--card-height': manual?.height ? manual.height + 'px' : 'auto',
    '--card-limit': (manual?.height ?? defaults.height) + 'px'
  } as CSSProperties
}

function Tree({ conversationId, messages, selectedId, view, saveView, select, showTree, parentId, selection,
  defaults, busy, edit, answer, focusInput }: Props) {
  const container = useRef<HTMLDivElement>(null)
  const [flow, setFlow] = useState<ReactFlowInstance<CanvasNode, Edge>>()
  const [canvas, setCanvas] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCanvas({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(container.current!)
    return () => observer.disconnect()
  }, [])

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
  const count = messages.length
  const showing = showTree && count > 0
  const byId = useMemo(() => new Map(messages.map(m => [m.id, m])), [messages])
  const path = useMemo(() => new Set(ancestry(byId, selectedId).map(m => m.id)), [selectedId, count])
  const selected = selectedId ? byId.get(selectedId) : undefined
  const [measurements, setMeasurements] = useState<Map<string, Size>>(new Map())
  const onNodesChange = useCallback((changes: NodeChange<CanvasNode>[]) => {
    const dimensions = changes.filter(change => change.type === 'dimensions')
    if (dimensions.length) setMeasurements(previous => {
      let next = previous
      for (const { id, dimensions: size } of dimensions) {
        if (!size?.width || !size.height) continue
        const old = previous.get(id)
        if (old?.width === size.width && old.height === size.height) continue
        if (next === previous) next = new Map(previous)
        next.set(id, size)
      }
      return next
    })
  }, [])

  // Folding changes visibility only. The complete layout lets us move hidden
  // descendants and preserve the other branches when a fold opens again.
  const tree = useMemo(() => {
    // Hiding the tree hides the other cards without moving the draft into
    // a different coordinate system. A drag still belongs to this branch.
    const graph = topology(messages, [])
    graph.visible.push({ id: draftId, parentId,
      estimate: { width: defaults.width, height: count ? 232 : 408 } })
    return graph
  }, [count, parentId, defaults.width])
  const visible = useMemo(() => {
    if (!showing) return new Set([draftId])
    const result = new Set<string>()
    const folded = new Set(view.collapsed)
    for (const node of tree.visible) {
      if (node.id === draftId || !node.parentId || (result.has(node.parentId) && !folded.has(node.parentId))) result.add(node.id)
    }
    return result
  }, [tree, view.collapsed, showing])
  function visibleId(id: string | null) {
    while (id && !visible.has(id)) id = byId.get(id)?.parentId ?? null
    return id
  }
  const anchor = showing ? visibleId(parentId) : null
  const draft = useMemo(() => draftFor(view, parentId), [view.draft, parentId])
  const sizes = useMemo(() => {
    const result = new Map<string, Size>()
    for (const { id, estimate } of tree.visible) {
      const manual = id === draftId ? draft.size : view.sizes?.[id]
      const measured = measurements.get(id)
      result.set(id, { width: manual?.width ?? defaults.width,
        height: manual?.height ?? measured?.height ?? estimate.height })
    }
    return result
  }, [measurements, tree, defaults.width, draft.size, view.sizes])

  // An end card growing during streaming or typing can't shift a child.
  // Reuse the last layout until a width, an ancestor height or topology changes.
  const previousLayout = useRef<{ tree: typeof tree; sizes: Map<string, Size>; gap: number; points: Map<string, Point> } | null>(null)
  const coords = useMemo(() => {
    const saved = previousLayout.current
    if (saved && saved.tree === tree && saved.gap === defaults.spacing && tree.visible.every(({ id }) => {
      const size = sizes.get(id)!, old = saved.sizes.get(id)!
      return old.width === size.width && (old.height === size.height || (!tree.counts.has(id) && id !== parentId))
    })) return saved.points
    const points = positionCards(tree, sizes, defaults.spacing)
    previousLayout.current = { tree, gap: defaults.spacing, sizes, points }
    return points
  }, [sizes, defaults.spacing, tree, parentId])
  const positions = useMemo(() => {
    const result = new Map(coords)
    if (showing && visible.size < tree.visible.length) {
      const open = tree.visible.filter(n => visible.has(n.id)).map(n => n.id === draftId ? { ...n, parentId: anchor } : n)
      const folded = positionCards({ visible: open, counts: tree.counts }, sizes, defaults.spacing)
      for (const [id, point] of folded) result.set(id, point)
    }
    for (const [id, pos] of Object.entries(view.positions)) if (coords.has(id)) result.set(id, pos)
    if (draft.position) result.set(draftId, draft.position)
    else if (anchor && anchor !== parentId) {
      const at = result.get(anchor)!, size = sizes.get(anchor)!
      result.set(draftId, { x: at.x + (size.width - sizes.get(draftId)!.width) / 2,
        y: at.y + size.height + defaults.spacing + 8 })
    }
    return result
  }, [coords, tree, visible, view.positions, draft.position, showing, anchor, parentId, sizes, defaults.spacing])

  const [undo, setUndo] = useState<Pick<View, 'positions' | 'draft' | 'viewport'>>()
  const camera = useRef<{ mode: 'manual' | 'follow' | 'fit' | 'center'; target?: string }>(
    { mode: view.viewport && showing ? 'manual' : 'follow' })
  const [jump, setJump] = useState(0)
  const commit = useCallback((patch: Partial<View>) => {
    camera.current = { mode: 'manual' }
    setUndo(undefined)
    update(patch)
  }, [update])
  const gestures = useCardGestures({ tree, positions, sizes, parentId, view }, () => flow?.getZoom() ?? 1, commit)
  const live = gestures.live
  const reset = useCallback((id: string) => {
    if (id === draftId) {
      const next = { ...draftFor(viewRef.current, parentId) }
      delete next.size
      commit({ draft: next })
    } else {
      const next = { ...viewRef.current.sizes }
      delete next[id]
      commit({ sizes: next })
    }
  }, [parentId, commit])
  const toggle = useCallback((id: string) => {
    const collapsed = viewRef.current.collapsed
    camera.current = { mode: 'manual' }
    update({ collapsed: collapsed.includes(id) ? collapsed.filter(other => other !== id) : [...collapsed, id] })
  }, [update])

  const nodes = useMemo(() => tree.visible.filter(n => visible.has(n.id)).map(({ id }): CanvasNode => {
    const isDraft = id === draftId
    const manual = isDraft ? (live?.draft ?? draft).size : (live?.sizes ?? view.sizes)?.[id]
    const position = (isDraft ? live?.draft?.position : live?.positions?.[id]) ?? positions.get(id)!
    const common = { id, position, measured: sizes.get(id), focusable: false, style: frame(manual, defaults) }
    const controls = { reset, custom: !!manual, fixed: !!manual?.height }
    if (isDraft) return { ...common, type: 'draft', data: controls, zIndex: 2 }
    return {
      ...common, type: 'message', data: {
        ...controls, message: byId.get(id)!, active: path.has(id), current: selectedId === id, selection,
        count: tree.counts.get(id) ?? 0, collapsed: view.collapsed.includes(id), toggle, choose,
        busy, edit, answer: answerHere, focusInput
      }
    }
  }), [tree, visible, live, draft, view.sizes, view.collapsed, positions, sizes, defaults, reset, byId, path, selectedId,
    selection, toggle, choose, busy, edit, answerHere, focusInput])
  const edges = useMemo(() => tree.visible.flatMap(({ id, parentId }): Edge[] => {
    const source = id === draftId ? anchor : parentId
    return source && visible.has(id) ? [{
      id: 'edge-' + id, source, target: id, type: 'default', selectable: false,
      style: { stroke: path.has(id) || id === draftId ? 'var(--accent)' : 'var(--dot)',
        strokeWidth: 2, strokeDasharray: id === draftId ? '6 5' : undefined }
    }] : []
  }), [tree, visible, anchor, path])

  function center(id: string) {
    if (!visible.has(id)) {
      const ancestors = new Set(ancestry(byId, id).slice(0, -1).map(n => n.id))
      update({ collapsed: view.collapsed.filter(key => !ancestors.has(key)) })
    }
    camera.current = { mode: 'center', target: id }
    setJump(value => value + 1)
    if (id === draftId) focusInput()
  }

  function organize(branch: boolean) {
    if (!flow) return
    setUndo({ positions: view.positions, draft, viewport: flow.getViewport() })
    const nextDraft = { ...draft }
    const next = branch ? { ...view.positions } : {}
    if (branch && selectedId) {
      const result = arrangeBranch(tree, selectedId, positions, sizes, defaults.spacing)
      for (const [id, point] of result) {
        if (id === draftId) nextDraft.position = point
        else next[id] = point
      }
    } else {
      // Clear explicit locations to regain live size-aware layout. Keep sizes,
      // context, membership, selection and fold state exactly as they are.
      delete nextDraft.position
    }
    camera.current = { mode: branch ? 'manual' : 'fit' }
    update({ positions: next, draft: nextDraft })
    setJump(value => value + 1)
  }

  function restore() {
    if (!undo) return
    camera.current = { mode: 'manual' }
    update(undo)
    if (undo.viewport) void flow?.setViewport(undo.viewport)
    setUndo(undefined)
  }
  const fit = useCallback(() => {
    camera.current = { mode: 'manual' }
    void flow?.fitView({ padding: .16, maxZoom: 1, minZoom: .01 })
  }, [flow])

  const mapWidth = Math.round(Math.min(defaults.minimap, canvas.width * .35, canvas.height * .42))
  const lastNavigation = useRef('')
  useLayoutEffect(() => {
    if (!flow || !canvas.width || !canvas.height || gestures.active.current || live) return
    const key = [selectedId, parentId, showing, focus].join('/')
    const navigated = lastNavigation.current !== key
    if (navigated && lastNavigation.current) {
      camera.current = { mode: 'follow' }
      if (showing && selectedId && !visible.has(selectedId)) {
        update({ collapsed: view.collapsed.filter(id => !path.has(id)) })
        return
      }
    }
    const first = !lastNavigation.current
    lastNavigation.current = key
    const { mode, target } = camera.current
    if (mode === 'manual') return
    if (mode === 'fit') { fit(); return }
    const current = flow.getViewport()
    let x: number, y: number, zoom = current.zoom
    if (mode === 'center' && target) {
      const point = positions.get(target), size = sizes.get(target)
      if (!point || !size) return
      x = canvas.width / 2 - (point.x + size.width / 2) * zoom
      y = canvas.height / 2 - (point.y + size.height / 2) * zoom
    } else {
      const pos = positions.get(draftId)!, size = sizes.get(draftId)!
      const other = selectedId && visible.has(selectedId) ? selectedId : draftId
      const at = positions.get(other)!, box = sizes.get(other)!
      const left = Math.min(pos.x, at.x), right = Math.max(pos.x + size.width, at.x + box.width)
      let margin = showing ? 78 : 24
      const preferred = defaults.zoom / 100
      zoom = Math.max(.01, Math.min(first || navigated || !showing ? preferred : current.zoom,
        Math.max(Math.min(.72, preferred), (canvas.width - 32) / (right - left)),
        (canvas.width - 32) / size.width, (canvas.height - margin - 12) / size.height))
      let min = left, max = right
      for (const id of visible) {
        const point = positions.get(id)!
        min = Math.min(min, point.x)
        max = Math.max(max, point.x + sizes.get(id)!.width)
      }
      // Ordinary navigation keeps parallel answers in view when they fit.
      // The explicit Center command above always centers exactly one node.
      const middle = (max - min) * zoom <= canvas.width - 24 ? (max + min) / 2 :
        (right - left) * zoom <= canvas.width - 24 ? (right + left) / 2 : pos.x + size.width / 2
      if (showing && canvas.width / 2 + (pos.x - middle) * zoom < mapWidth + 30) {
        margin = Math.round(mapWidth * .64) + 55
        zoom = Math.min(zoom, (canvas.height - margin - 12) / size.height)
      }
      x = canvas.width / 2 - middle * zoom
      y = showing ? Math.min(32, canvas.height - margin - (pos.y + size.height) * zoom) :
        canvas.height / 2 - (pos.y + size.height / 2) * zoom
    }
    if (Math.abs(x - current.x) > .1 || Math.abs(y - current.y) > .1 || Math.abs(zoom - current.zoom) > .0001) {
      void flow.setViewport({ x, y, zoom })
    }
  }, [flow, canvas, selectedId, parentId, showing, focus, jump, visible, path, view.collapsed, update,
    positions, sizes, fit, defaults.zoom, gestures.active, live, mapWidth])

  const cards = useMemo(() => nodes.map(n => ({ id: n.id, ...n.position, ...sizes.get(n.id)! })), [nodes, sizes])
  const selectedAnchor = showing ? visibleId(selectedId) : null
  return <div className="graph" ref={container} role="region" aria-label="Conversation tree" {...gestures.handlers}>
    <ReactFlow<CanvasNode, Edge> nodes={nodes} edges={edges} nodeTypes={nodeTypes}
      minZoom={.01} maxZoom={2} defaultViewport={view.viewport ?? { x: 0, y: 0, zoom: defaults.zoom / 100 }}
      zoomOnScroll={showing} panOnDrag={showing || !!draft.position} zoomOnPinch={showing}
      zoomOnDoubleClick={false} autoPanOnNodeFocus={false} nodesDraggable={false} selectionKeyCode={null}
      onInit={setFlow} onNodesChange={onNodesChange}
      onMoveStart={event => { if (event) camera.current = { mode: 'manual' } }}
      onMoveEnd={(_event, viewport) => {
        if (!showing) return
        const saved = viewRef.current.viewport
        if (saved?.x !== viewport.x || saved.y !== viewport.y || saved.zoom !== viewport.zoom) update({ viewport })
      }}
      nodesConnectable={false} edgesFocusable={false} elementsSelectable={false}
      deleteKeyCode={null} proOptions={flowOptions} onlyRenderVisibleElements={count > 150}>
      <Background variant={BackgroundVariant.Dots} color="var(--dot)" gap={20} size={1.25}/>
      {showing && !!canvas.width && <CanvasMap cards={cards} width={mapWidth}
        canvas={canvas} center={center}
        selected={selected && selectedAnchor ? { message: selected, visibleId: selectedAnchor } : undefined}/>}
    </ReactFlow>
    {showing && <CanvasTools selected={!!selectedId} organize={organize} undo={undo ? restore : undefined}
      expand={view.collapsed.length ? () => update({ collapsed: [] }) : undefined}
      center={() => center(selectedId ?? draftId)} fit={fit}
      zoomOut={() => { camera.current = { mode: 'manual' }; void flow?.zoomOut() }}
      zoomIn={() => { camera.current = { mode: 'manual' }; void flow?.zoomIn() }}/>}
  </div>
}
export default memo(Tree)
