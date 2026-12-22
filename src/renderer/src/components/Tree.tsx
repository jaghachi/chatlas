import { createContext, memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type ReactNode } from 'react'
import { Background, BackgroundVariant, Handle, Position, ReactFlow,
  type Edge, type Node, type NodeChange, type NodeProps, type ReactFlowInstance } from '@xyflow/react'
import type { CardSize, Message, Point, View } from '../../../core/contracts'
import { ancestry } from '../../../core/conversations'
import type { CanvasDefaults } from '../preferences'
import ChatNode, { MessageContent, type CardNode, type NodeActions } from './ChatNode'
import type { Selection } from './ContextPicker'
import { arrangeBranch, draftId, placeMaterial, positionCards, topology, visibleIds, type Size } from './layout'
import { draftFor, Handles, MoveGrip, useCardGestures, type CardControls } from './CardControls'
import { CanvasMap } from './CanvasMap'
import { Timeline } from './Timeline'
import type { Graph, Landmark } from '../../../core/graph'
import { MaterialContent, MaterialNode, type Material } from './MaterialNode'
import { CanvasModes } from './CanvasModes'
import type { Canvas } from './useCanvas'
import { CanvasTools } from './CanvasTools'

// Keep text, context and the reply target independent of camera navigation.
export const DraftContent = createContext<ReactNode>(null)
type DraftNode = Node<CardControls & { fixed: boolean }, 'draft'>
type CanvasNode = CardNode | DraftNode | Material

function Draft({ data }: NodeProps<DraftNode>) {
  return <section className="draft-node nodrag nopan nowheel" aria-label="Chat node" data-fixed={data.fixed}>
    <Handle type="target" position={Position.Top}/>
    <MoveGrip label="draft"/>
    <div className="draft-scroll">{useContext(DraftContent)}</div>
    <Handles id={draftId} custom={data.custom} reset={data.reset}/>
  </section>
}

const nodeTypes = { message: ChatNode, draft: Draft, material:MaterialNode }
const flowOptions = { hideAttribution: true }

interface Props extends NodeActions {
  work: Canvas
  graph?: Graph
  timeline: boolean
  hideTimeline: () => void
  mark: (id: string, label: Landmark | null) => void
  wires?: ReadonlyMap<string, string>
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

// React Flow renders unmeasured handles even outside the viewport. Seed the
// two centered ports from layout, then let the first visible mount measure them.
function initialHandles(size: Size): Node['handles'] {
  const x = (size.width - 1) / 2
  return [
    { type: 'target', position: Position.Top, x, y: -.5 },
    { type: 'source', position: Position.Bottom, x, y: size.height - .5 }
  ]
}

function Tree({ work, graph, timeline, hideTimeline, mark, wires, conversationId, messages, selectedId, view, saveView, select, showTree, parentId, selection,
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
  const [peek,setPeek] = useState<{ id: string; read: boolean; viewport: NonNullable<View['viewport']> }>()
  const count = messages.length
  const materials = graph?.materials
  const virtual = count + (materials?.length ?? 0) > 150
  const showing = showTree && (count > 0 || !!materials?.length)
  const concealed = useMemo(() => {
    // A hidden selection needs a visible minimap anchor. Follow the same
    // validated frame membership as the canvas, including nested frames.
    const result = new Map<string,string>()
    for (const [owner, card] of Object.entries(graph?.cards ?? {})) {
      if (card.collapsed) for (const id of card.members ?? []) result.set(id,owner)
    }
    for (const id of result.keys()) for (const child of graph?.cards[id]?.members ?? []) result.set(child,id)
    for (const card of materials ?? []) {
      if (card.recipe?.operation !== 'Compress branch' || !graph?.cards[card.id]?.collapsed) continue
      for (const ref of card.sources) if (!ref.revision) result.set(ref.id,card.id)
    }
    return result
  },[graph?.cards,materials])
  // A timeline jump normally moves only the camera. Preserve node and edge
  // references unless a fold or a collapsed material needs to be revealed.
  const hidden = useMemo(() => {
    if (!peek || !concealed.has(peek.id)) return concealed
    const result = new Map(concealed)
    result.delete(peek.id)
    return result
  },[concealed,peek])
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

  // Parentage and roles are immutable. Streaming changes text without
  // changing topology, and hiding the tree keeps the draft in world coordinates.
  const tree = useMemo(() => topology(messages, parentId, defaults.width), [count, parentId, defaults.width])
  const revealId = view.collapsed.length ? peek?.id : undefined
  const visible = useMemo(() => {
    if (!showing) return new Set([draftId])
    const reveal = new Set(revealId && byId.has(revealId) ? ancestry(byId, revealId).map(m => m.id) : [])
    const ids = visibleIds(tree, revealId ? view.collapsed.filter(id => !reveal.has(id)) : view.collapsed)
    for (const card of materials ?? []) if (!hidden.has(card.id)) ids.add(card.id)
    return ids
  }, [tree, view.collapsed, showing, revealId, materials,hidden])
  // Compression removes the originals from display and hit testing only.
  // Their layout coordinates survive so expanding restores the same geometry.
  const displayed = useMemo(() => {
    if (!hidden.size) return visible
    const result = new Set(visible)
    for (const id of hidden.keys()) result.delete(id)
    return result
  },[visible,hidden])
  function visibleId(id: string | null) {
    while (id && !visible.has(id)) id = byId.get(id)?.parentId ?? null
    return id
  }
  const anchor = showing ? visibleId(parentId) : null
  const draft = useMemo(() => draftFor(view, parentId), [view.draft, parentId])
  const sizes = useMemo(() => {
    const result = new Map<string, Size>()
    for (const { id, estimate } of tree.cards) {
      const manual = id === draftId ? draft.size : view.sizes?.[id]
      const measured = measurements.get(id)
      result.set(id, { width: manual?.width ?? estimate.width,
        height: manual?.height ?? measured?.height ?? estimate.height })
    }
    for (const [id,{ box }] of Object.entries(graph?.cards ?? {})) result.set(id,{ width:box.width,height:box.height })
    return result
  }, [measurements, tree, draft.size, view.sizes,graph?.cards])

  // An end card growing during streaming or typing can't shift a child.
  // Reuse the last layout until a width, an ancestor height or topology changes.
  const previousLayout = useRef<{ tree: typeof tree; sizes: Map<string, Size>; gap: number; points: Map<string, Point> } | null>(null)
  const coords = useMemo(() => {
    const saved = previousLayout.current
    if (saved && saved.tree === tree && saved.gap === defaults.spacing && tree.cards.every(({ id }) => {
      const size = sizes.get(id)!, old = saved.sizes.get(id)!
      return old.width === size.width && (old.height === size.height || (!tree.counts.has(id) && id !== parentId))
    })) return saved.points
    const points = positionCards(tree.cards, sizes, defaults.spacing)
    previousLayout.current = { tree, gap: defaults.spacing, sizes, points }
    return points
  }, [sizes, defaults.spacing, tree, parentId])
  const positions = useMemo(() => {
    const result = new Map(coords)
    if (showing && view.collapsed.length) {
      const open = tree.cards.filter(n => visible.has(n.id)).map(n => n.id === draftId ? { ...n, parentId: anchor } : n)
      const folded = positionCards(open, sizes, defaults.spacing)
      for (const [id, point] of folded) result.set(id, point)
    }
    for (const [id, pos] of Object.entries(view.positions)) if (coords.has(id)) result.set(id, pos)
    if (draft.position) result.set(draftId, draft.position)
    else if (anchor && anchor !== parentId) {
      const at = result.get(anchor)!, size = sizes.get(anchor)!
      result.set(draftId, { x: at.x + (size.width - sizes.get(draftId)!.width) / 2,
        y: at.y + size.height + defaults.spacing + 8 })
    }
    for (const [id,{ box }] of Object.entries(graph?.cards ?? {})) result.set(id,{ x:box.x,y:box.y })
    return result
  }, [coords, tree, visible, view.positions, draft.position, showing, anchor, parentId, sizes, defaults.spacing, graph?.cards,view.collapsed])

  const [undo, setUndo] = useState<Pick<View, 'positions' | 'draft' | 'viewport'>>()
  const camera = useRef<{ mode: 'manual' | 'follow' | 'fit' | 'center'; target?: string }>(
    { mode: view.viewport && showing ? 'manual' : 'follow' })
  const [jump, setJump] = useState(0)
  const commit = useCallback((patch: Partial<View>) => {
    camera.current = { mode: 'manual' }
    setUndo(undefined)
    update(patch)
  }, [update])
  function group(id:string) {
    if (!graph?.cards[id]) return
    const ids = new Set(work.picked.includes(id) ? work.picked.filter(k => graph.cards[k]) : [id])
    for (const key of ids) for (const child of graph.cards[key]?.members ?? []) ids.add(child)
    return [...ids]
  }
  const gestures = useCardGestures({ tree, positions, sizes, parentId, view,group }, () => flow?.getZoom() ?? 1, patch => {
    const moves = Object.entries(patch.positions ?? {}).flatMap(([id,point]) => {
      const card = graph?.cards[id]
      return card ? [{ id,box:{ ...card.box,...point,...patch.sizes?.[id] } }] : []
    })
    if (!moves.length) commit(patch)
    else {
      camera.current = { mode:'manual' }
      void work.editGraph({ op:'arrange',moves }).catch(work.report)
    }
  })
  const live = gestures.live
  const reset = useCallback((id: string) => {
    const box = graph?.cards[id]?.box
    if (box) {
      void work.editGraph({ op:'arrange',moves:[{ id,box:{ ...box,width:364,height:244 } }] }).catch(work.report)
    } else if (id === draftId) {
      const next = { ...draftFor(viewRef.current, parentId) }
      delete next.size
      commit({ draft: next })
    } else {
      const next = { ...viewRef.current.sizes }
      delete next[id]
      commit({ sizes: next })
    }
  }, [parentId, commit, graph?.cards, work.editGraph, work.report])
  const toggle = useCallback((id: string) => {
    const collapsed = viewRef.current.collapsed
    camera.current = { mode: 'manual' }
    update({ collapsed: collapsed.includes(id) ? collapsed.filter(other => other !== id) : [...collapsed, id] })
  }, [update])

  const workRef = useRef(work)
  useLayoutEffect(() => { workRef.current = work },[work])
  const inspect = useCallback((id:string) => workRef.current.open(id),[])
  const picked = useMemo(() => new Set(work.picked),[work.picked])
  const messageNodes = useMemo(() => tree.cards.filter(n => displayed.has(n.id)).map(({ id }): CanvasNode => {
    const isDraft = id === draftId
    const manual = isDraft ? (live?.draft ?? draft).size : (live?.sizes ?? view.sizes)?.[id]
    const position = (isDraft ? live?.draft?.position : live?.positions?.[id]) ?? positions.get(id)!
    const common = { id, position, measured: sizes.get(id), focusable: false, style: frame(manual, defaults) }
    const controls = { reset, custom: !!manual }
    if (isDraft) return { ...common, type: 'draft', data: { ...controls, fixed: !!manual?.height }, zIndex: 2 }
    return {
      ...common, type: 'message', className:picked.has(id) ? 'picked' : '',
      handles: virtual && !measurements.has(id) ? initialHandles(sizes.get(id)!) : undefined,
      data: {
        inspect, landmark:graph?.labels[id], stale:!!graph?.stale[id],
        ...controls, count: tree.counts.get(id) ?? 0, collapsed: view.collapsed.includes(id), toggle, choose
      }
    }
  }), [tree, displayed, live, draft, view.sizes, view.collapsed, positions, sizes, defaults, reset, virtual, measurements,
    toggle, choose, picked, inspect, graph?.stale,graph?.labels])
  const nodes = useMemo(() => {
    if (!materials?.length || !graph || !showing) return messageNodes
    return messageNodes.concat(materials.filter(c => displayed.has(c.id)).map((card):Material => {
      const id = card.id, view = graph.cards[id]!
      const size = { ...sizes.get(id)!,...live?.sizes?.[id] }
      return { id, type:'material', className:picked.has(id) ? 'picked' : '', measured:size, focusable:false,
        position:live?.positions?.[id] ?? positions.get(id)!,style:frame(size,defaults),
        handles: virtual && !measurements.has(id) ? initialHandles(size) : undefined,
        data:{ card, view, label:graph.labels[id], reset, custom:size.width !== 364 || size.height !== 244 } }
    }))
  },[messageNodes,materials,graph,showing,displayed,sizes,live,positions,defaults,virtual,measurements,reset,picked])
  const edges = useMemo(() => tree.cards.flatMap(({ id, parentId }): Edge[] => {
    const source = id === draftId ? anchor : parentId
    return source && displayed.has(source) && displayed.has(id) ? [{
      id: 'edge-' + id, source, target: id, type: 'default', selectable: false, reconnectable:false,
      style: { stroke: path.has(id) || id === draftId ? 'var(--accent)' : 'var(--dot)',
        strokeWidth: 2, strokeDasharray: id === draftId ? '6 5' : undefined }
    }] : []
  }), [tree, displayed, anchor, path])

  const projected = useMemo(() => {
    if (!wires) return edges
    const lines = edges.slice()
    for (const link of graph?.links ?? []) {
      if (!displayed.has(link.source) || !displayed.has(link.target)) continue
      lines.push({ id:link.id,source:link.source,target:link.target,type:'default',reconnectable:true,
        label:link.kind + (link.enabled ? '' : ' · Off'), labelStyle:{ fill:'var(--text)' }, labelBgStyle:{ fill:'var(--surface)' },
        style:{ stroke:'var(--accent)',strokeWidth:2,opacity:link.enabled ? 1 : .5,
          strokeDasharray:link.kind === 'reference' ? '2 6' : '9 4' } })
    }
    for (const card of materials ?? []) for (const ref of card.sources) {
      if (!displayed.has(ref.id) || !displayed.has(card.id)) continue
      lines.push({ id:'used-' + card.id + ref.id, source:ref.id,target:card.id,type:'default',reconnectable:false,
        selectable:false, style:{ stroke:'var(--secondary)',strokeDasharray:'1 4' } })
    }
    for (const [source, label] of wires) if (displayed.has(source)) {
      lines.push({ id: 'context-' + source, source, target: draftId, type: 'smoothstep',
        selectable: false, reconnectable:false, label, labelStyle: { fill: 'var(--text)', fontSize: 12 },
        labelBgStyle: { fill: 'var(--surface)' }, className: 'context-wire',
        style: { stroke: 'var(--accent)', strokeWidth: 2, strokeDasharray: '4 5' } })
    }
    return lines
  }, [edges, wires, displayed,graph?.links,materials])
  useLayoutEffect(() => {
    work.viewpoint.current = size => {
      const pos = flow?.getViewport()
      if (!pos) return { x:0, y:0 }
      const origin = { x:(canvas.width/2-pos.x)/pos.zoom + defaults.width/2 + 32,
        y:(canvas.height/2-pos.y)/pos.zoom - size.height/2 }
      return placeMaterial(origin, size, positions, sizes)
    }
  },[flow,canvas,defaults.width,positions,sizes,work.viewpoint])
  const located = useRef(work.jump)
  useLayoutEffect(() => {
    if (!work.jump || !flow || located.current === work.jump) return
    located.current = work.jump
    locate(work.jump.id,true)
  },[work.jump,flow])

  function locate(id: string, read = false) {
    if (!flow) return
    setPeek({ id, read, viewport: peek?.viewport ?? flow.getViewport() })
    camera.current = { mode:'center', target:id }
    setJump(value => value + 1)
  }
  function returnFromPeek() {
    if (!peek) return
    camera.current = { mode:'manual' }
    setPeek(undefined)
    void flow?.setViewport(peek.viewport)
  }
  function center(id: string) {
    if (hidden.has(id)) { locate(id); return }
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
      if (peek) setPeek(undefined)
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
      if (peek?.read && peek.id === target) zoom = Math.min(1, (canvas.width - 110) / size.width)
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
  let selectedAnchor = showing ? visibleId(selectedId) : null
  while (selectedAnchor && hidden.has(selectedAnchor)) selectedAnchor = hidden.get(selectedAnchor)!
  return <div className={'graph' + (work.mode === 'connect' ? ' connecting' : '')} ref={container}
    onKeyDown={event => {
      if (event.key !== 'Delete' || !(event.target instanceof Element)) return
      const edge = event.target.closest<HTMLElement>('.react-flow__edge')?.dataset.id
      if (edge && work.editable(edge)) { event.preventDefault(); void work.cut([edge]).catch(work.report) }
    }} role="region" aria-label="Conversation tree" {...gestures.handlers}>
    <MessageContent value={{ messages:byId, path, selectedId, selection, busy, edit, answer:answerHere, focusInput }}>
    <MaterialContent value={work}>
    <ReactFlow<CanvasNode, Edge> nodes={nodes} edges={projected} nodeTypes={nodeTypes}
      minZoom={.01} maxZoom={2} defaultViewport={view.viewport ?? { x: 0, y: 0, zoom: defaults.zoom / 100 }}
      zoomOnScroll={showing} panOnDrag={showing || !!draft.position} zoomOnPinch={showing}
      zoomOnDoubleClick={false} autoPanOnNodeFocus={false} nodesDraggable={false} selectionKeyCode={null}
      onInit={setFlow} onNodesChange={onNodesChange}
      onNodeClick={(e,node) => { if (node.id !== draftId && (e.ctrlKey || e.metaKey)) work.toggle(node.id) }}
      onPaneContextMenu={e => { e.preventDefault(); work.create(flow?.screenToFlowPosition({ x:e.clientX,y:e.clientY })) }}
      onConnect={({ source,target }) => work.connect({ source,target })}
      onReconnect={(edge, { source,target }) => {
        const old = graph?.links.find(l => l.id === edge.id)
        if (old && target !== draftId) work.connect({ old,source,target })
      }}
      onEdgeClick={(_e,edge) => work.editEdge(edge.id)}
      onMove={(_event,v) => {
        if (container.current) container.current.dataset.detail = v.zoom < .32 ? 'landmark' : v.zoom < .56 ? 'topic' : 'full'
      }}
      onMoveStart={event => { if (event) camera.current = { mode: 'manual' } }}
      onMoveEnd={(_event, viewport) => {
        if (!showing || peek) return
        const saved = viewRef.current.viewport
        if (saved?.x !== viewport.x || saved.y !== viewport.y || saved.zoom !== viewport.zoom) update({ viewport })
      }}
      nodesConnectable={work.mode === 'connect'} edgesFocusable={!!wires} elementsSelectable={false}
      edgesReconnectable={work.mode === 'connect'}
      deleteKeyCode={null} proOptions={flowOptions} onlyRenderVisibleElements={virtual}>
      <Background variant={BackgroundVariant.Dots} color="var(--dot)" gap={20} size={1.25}/>
      {timeline && <Timeline journey={ids => work.synthesize(ids,'Journey summary')} messages={messages} graph={graph} path={path} selectedId={selectedId} choose={choose}
        canvas={canvas} revealed={peek?.id} positions={positions} sizes={sizes} visible={displayed}
        label={mark} hide={() => { returnFromPeek(); hideTimeline() }} locate={locate} restore={returnFromPeek}/>}
      {showing && !!canvas.width && <CanvasMap cards={cards} width={mapWidth}
        canvas={canvas} center={center}
        selected={selected && selectedAnchor ? { message: selected, visibleId: selectedAnchor } : undefined}/>}
    </ReactFlow>
    </MaterialContent>
    </MessageContent>
    {peek && !timeline && <button className="time-return" onClick={returnFromPeek}>Return to view</button>}
    {flow && <CanvasModes key={work.mode || 'normal'} work={work} local={flow.screenToFlowPosition} cards={cards}/>}
    {showing && <CanvasTools selected={!!selectedId} organize={organize} undo={undo ? restore : undefined}
      expand={view.collapsed.length ? () => update({ collapsed: [] }) : undefined}
      center={() => center(selectedId ?? draftId)} fit={fit}
      zoomOut={() => { camera.current = { mode: 'manual' }; void flow?.zoomOut() }}
      zoomIn={() => { camera.current = { mode: 'manual' }; void flow?.zoomIn() }}/>}
  </div>
}
export default memo(Tree)
