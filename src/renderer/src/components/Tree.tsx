import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties } from 'react'
import { Background, BackgroundVariant, Handle, MarkerType, Position, ReactFlow,
  type Edge, type Node, type NodeChange, type NodeProps, type ReactFlowInstance } from '@xyflow/react'
import type { CardSize, Message, Point, View } from '../../../core/contracts'
import { ancestry } from '../../../core/conversations'
import type { CanvasDefaults } from '../preferences'
import ChatNode, { type CardNode } from './ChatNode'
import { DraftContent, MaterialContent, MessageContent, type NodeActions } from './canvasContexts'
import { compactHistory } from './importGroups'
import type { Selection } from './ContextPicker'
import { arrangeBranch, draftId, placeMaterial, positionCards, topology, visibleIds, type Size } from './layout'
import { draftFor, Handles, MoveGrip, useCardGestures, type CardControls } from './CardControls'
import { CanvasMap } from './CanvasMap'
import { Timeline } from './Timeline'
import type { Graph, Landmark } from '../../../core/graph'
import { fitFrame, frameAround } from '../../../core/frames'
import { framePorts } from '../../../core/frameLinks'
import { MaterialNode, type Material } from './MaterialNode'
import { CanvasModes } from './CanvasModes'
import type { Canvas } from './useCanvas'
import { useCanvasGestures } from './useCanvasGestures'
import { FloatingPrompt, type FloatingNode } from './FloatingPrompt'
import { NodeEditor } from './NodeEditor'
import { ManualWire } from './ManualWire'
import { wireLabel } from './contextWires'
import { SelectionToolbar } from './SelectionToolbar'
import { CanvasTools } from './CanvasTools'

type DraftNode = Node<CardControls & { fixed: boolean }, 'draft'>
type CanvasNode = CardNode | DraftNode | Material | FloatingNode
type SavedViewport = NonNullable<View['viewport']>

// Preserve the world point under the center of the visible canvas, including
// when a view is restored on a different display or with the sidebar open.
function inCanvas({ x, y, zoom, canvas }: SavedViewport, size: Size) {
  return {
    x: x + (size.width - (canvas?.width ?? size.width)) / 2,
    y: y + (size.height - (canvas?.height ?? size.height)) / 2,
    zoom
  }
}

function Draft({ data }: NodeProps<DraftNode>) {
  const work=useContext(MaterialContent)!
  const content=useContext(DraftContent)
  return <section className="draft-node nodrag nopan nowheel" aria-label="Chat node" data-fixed={data.fixed}>
    <Handle type="target" position={Position.Top} isConnectableStart={false}/>
    {work.scope.endsWith('/continue') ? <NodeEditor id={draftId}>{content}</NodeEditor> :
      <><MoveGrip label="draft"/><div className="draft-scroll">{content}</div></>}
    <Handle type="source" position={Position.Bottom} className="draft-output"
      aria-label="Chatbox output" title="Drag to a prompt or drop on blank canvas to create one"
      isConnectableStart={work.drafts.promptSource(draftId)?.kind==='chat'}/>
    <Handles id={draftId} custom={data.custom} reset={data.reset}/>
  </section>
}

const edgeTypes={ manual:ManualWire }
const nodeTypes = { prompt:FloatingPrompt,message: ChatNode, draft: Draft, material:MaterialNode }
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
function initialHandles(size: Size, isFrame=false): Node['handles'] {
  const x = (size.width - 1) / 2
  if (isFrame) return [
    { type:'target', id:'in', position:Position.Top, x, y:-.5 },
    { type:'source', id:'pull', position:Position.Bottom, x, y:55.5 },
    { type:'target', id:'publish', position:Position.Top, x, y:size.height-40.5 },
    { type:'source', id:'out', position:Position.Bottom, x, y:size.height-.5 }
  ]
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
    workRef.current.pick(previous => previous.length ? [] : previous)
    actions.current.select(id)
    setFocus(n => n + 1)
  }, [])
  const [peek,setPeek] = useState<{ id: string; read: boolean; removed: boolean; viewport: SavedViewport }>()
  const count = messages.length
  const prompts=work.drafts.placements
  const inputId = work.drafts.inputId
  const closed = work.drafts.closed && !work.workspace.snapshot?.live
  const sessionFrames=work.drafts.board.frames
  const views=useMemo(()=>({...graph?.cards,...sessionFrames}),[graph?.cards,sessionFrames])
  const materials=useMemo(()=>[...graph?.materials ?? [],...Object.keys(sessionFrames).map((id,index)=>({
    id,kind:'frame' as const,title:'Frame '+(index+1)
  }))],[graph?.materials,sessionFrames])
  const virtual = count + materials.length + prompts.length > 150
  const showing = showTree && (count > 0 || !!materials.length)
  const concealed = useMemo(() => {
    // A hidden selection needs a visible minimap anchor. Follow the same
    // validated frame membership as the canvas, including nested frames.
    const result = new Map<string,string>()
    for (const [owner, card] of Object.entries(views)) {
      if (card.collapsed && !card.archived) for (const id of card.members ?? []) result.set(id,owner)
    }
    for (const id of result.keys()) for (const child of views[id]?.members ?? []) result.set(child,id)
    for (const card of graph?.materials ?? []) {
      if (card.recipe?.operation !== 'Compress branch' || !graph?.cards[card.id]?.collapsed) continue
      for (const ref of card.sources) if (!ref.revision) result.set(ref.id,card.id)
    }
    return result
  },[views,graph?.materials])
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
  const [measurements, setMeasurements] = useState<Map<string, Size>>(new Map())
  // Repeatedly placing and discarding editors should not retain their
  // measurements for the lifetime of the conversation window.
  useLayoutEffect(() => {
    setMeasurements(previous => {
      if (previous.size <= count + prompts.length + materials.length + 1) return previous
      const present = new Set(prompts.map(p=>p.id))
      return new Map([...previous].filter(([id])=>id===draftId || byId.has(id) || views[id] || present.has(id)))
    })
  }, [prompts,materials,count])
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
  const [expandedGroups,expandGroups]=useState<Set<string>>(()=>new Set())
  const compact=useMemo(()=>{
    const keep=new Set([...view.collapsed,...hidden.keys(),...graph?.hiddenMessages??[],
      ...Object.keys(graph?.labels??{}),...Object.keys(view.positions),...work.picked])
    for(const link of graph?.links??[]){keep.add(link.source);keep.add(link.target)}
    for(const link of work.wires){keep.add(link.source);keep.add(link.target)}
    const reveal=new Set([selectedId,parentId,peek?.id,work.jump?.id].filter((id):id is string=>!!id))
    return compactHistory(messages,expandedGroups,keep,reveal)
  },[count,conversationId,expandedGroups,hidden,graph?.hiddenMessages,graph?.links,graph?.labels,view.positions,
    view.collapsed,work.picked,work.wires,work.jump,selectedId,parentId,peek?.id])
  const tree = useMemo(() => topology(compact.cards, parentId, defaults.width), [compact.cards,parentId,defaults.width])
  const revealId = view.collapsed.length ? peek?.id : undefined
  const visible = useMemo(() => {
    if (!showing) return new Set([draftId,...(showTree?prompts.map(p=>p.id):[])])
    const reveal = new Set(revealId && byId.has(revealId) ? ancestry(byId, revealId).map(m => m.id) : [])
    const ids = visibleIds(tree, revealId ? view.collapsed.filter(id => !reveal.has(id)) : view.collapsed)
    for (const card of materials) if (!hidden.has(card.id) && !views[card.id]?.archived) ids.add(card.id)
    for(const p of prompts) ids.add(p.id)
    return ids
  }, [tree, view.collapsed, showing, revealId, materials,hidden,prompts,showTree,views])
  // Compression removes the originals from display and hit testing only.
  // Their layout coordinates survive so expanding restores the same geometry.
  const displayed = useMemo(() => {
    if (!hidden.size && !graph?.hiddenMessages?.length && !closed) return visible
    const result = new Set(visible)
    for (const id of hidden.keys()) result.delete(id)
    for (const id of graph?.hiddenMessages ?? []) if (!peek?.removed || peek.id!==id) result.delete(id)
    if (closed) result.delete(draftId)
    return result
  },[visible,hidden,graph?.hiddenMessages,peek?.id,peek?.removed,closed])
  function visibleId(id: string | null) {
    if(id)id=compact.hidden.get(id)??id
    while (id && !visible.has(id)) id = byId.get(id)?.parentId ?? null
    return id
  }
  const anchor = showing ? visibleId(parentId) : null
  const draft = useMemo(() => draftFor(view, parentId), [view.draft, parentId])
  const baseSizes = useMemo(() => {
    const result = new Map<string, Size>()
    for (const { id, estimate } of tree.cards) {
      const manual = id === draftId ? draft.size : view.sizes?.[id]
      const measured = measurements.get(id)
      result.set(id, { width: manual?.width ?? estimate.width,
        height: manual?.height ?? measured?.height ?? estimate.height })
    }
    for (const [id,{ box }] of Object.entries(views)) result.set(id,{ width:box.width,height:box.height })
    for(const p of prompts) result.set(p.id,{width:p.size?.width ?? 500,height:p.size?.height ?? measurements.get(p.id)?.height ?? 260})
    return result
  }, [measurements, tree, draft.size, view.sizes,views,prompts])

  // An end card growing during streaming or typing can't shift a child.
  // Reuse the last layout until a width, an ancestor height or topology changes.
  const previousLayout = useRef<{ tree: typeof tree; sizes: Map<string, Size>; gap: number; points: Map<string, Point> } | null>(null)
  const coords = useMemo(() => {
    const sizes=baseSizes
    const saved = previousLayout.current
    if (saved && saved.tree === tree && saved.gap === defaults.spacing && tree.cards.every(({ id }) => {
      const size = sizes.get(id)!, old = saved.sizes.get(id)!
      return old.width === size.width && (old.height === size.height || (!tree.counts.has(id) && id !== parentId))
    })) return saved.points
    const points = positionCards(tree.cards, sizes, defaults.spacing)
    previousLayout.current = { tree, gap: defaults.spacing, sizes, points }
    return points
  }, [baseSizes, defaults.spacing, tree, parentId])
  const basePositions = useMemo(() => {
    const sizes=baseSizes
    const result = new Map(coords)
    if (showing && view.collapsed.length) {
      const open = tree.cards.filter(n => visible.has(n.id)).map(n => n.id === draftId ? { ...n, parentId: anchor } : n)
      const folded = positionCards(open, sizes, defaults.spacing)
      for (const [id, point] of folded) result.set(id, point)
    }
    for (const [id, pos] of Object.entries(view.positions)) if (coords.has(id)) result.set(id, pos)
    for (const [id,{ box }] of Object.entries(views)) result.set(id,{ x:box.x,y:box.y })
    for(const p of prompts) result.set(p.id,p.position)
    if (draft.position) result.set(draftId, draft.position)
    else if (anchor && (anchor !== parentId || view.positions[anchor])) {
      // Replies to floating prompts have saved positions outside the automatic
      // layout. Start their branch at the displayed reply, clear of other cards.
      const at = result.get(anchor)!, size = sizes.get(anchor)!, input = sizes.get(draftId)!
      const below = { x: at.x + (size.width - input.width) / 2, y: at.y + size.height + defaults.spacing + 8 }
      result.delete(draftId)
      result.set(draftId, view.positions[anchor] ? placeMaterial(below, input, result, sizes) : below)
    }
    // A material can replace the branch composer in place. Leave room for
    // both when the user opens the composer again.
    const at=result.get(draftId)!
    if (!closed && Object.values(graph?.cards ?? {}).some(({box,archived})=>!archived && box.x===at.x && box.y===at.y)) {
      result.delete(draftId)
      result.set(draftId,placeMaterial(at,sizes.get(draftId)!,result,sizes))
    }
    return result
  }, [prompts,coords, tree, visible, view.positions, draft.position, showing, anchor, parentId, baseSizes, defaults.spacing, views,view.collapsed,closed])

  // Keep released geometry visible while the graph or group move is being
  // saved. A new gesture must also start from the box shown on the canvas.
  const [pendingMove,setPendingMove]=useState<Partial<View>>()
  // Session prompts and messages have measured, changing heights. Keep their
  // window large enough without saving unsent content or layout to the graph.
  const {positions,sizes}=useMemo(()=>{
    if (!pendingMove && !Object.keys(sessionFrames).length) return {positions:basePositions,sizes:baseSizes}
    const positions=new Map(basePositions),sizes=new Map(baseSizes)
    for (const [id,frame] of Object.entries(sessionFrames)) {
      const box=fitFrame(frame.box,(frame.members ?? []).flatMap(key=>{
        const p=positions.get(key),s=sizes.get(key)
        return p && s?[{...p,...s}]:[]
      }))
      positions.set(id,{x:box.x,y:box.y})
      sizes.set(id,{width:box.width,height:box.height})
    }
    // Overlay the whole group after fitting frames so moving a frame and
    // its members together can't stretch the frame back to its old origin.
    for (const [id,point] of Object.entries(pendingMove?.positions ?? {})) {
      if (!positions.has(id) || point===view.positions[id]) continue
      positions.set(id,point)
      const size=pendingMove?.sizes?.[id]
      if (size) sizes.set(id,{...sizes.get(id)!,...size})
    }
    return {positions,sizes}
  },[basePositions,baseSizes,sessionFrames,pendingMove,view.positions])

  const [undo, setUndo] = useState<Pick<View, 'positions' | 'draft' | 'viewport'>>()
  const camera = useRef<{ mode: 'manual' | 'follow' | 'fit' | 'center'; target?: string }>(
    { mode: view.viewport && showing ? 'manual' : 'follow' })
  const lastCanvas = useRef(view.viewport?.canvas)
  const manual = useCallback(() => { camera.current = { mode: 'manual' } }, [])
  const [jump, setJump] = useState(0)
  const commit = useCallback((patch: Partial<View>) => {
    camera.current = { mode: 'manual' }
    setUndo(undefined)
    update(patch)
  }, [update])
  function descendants(roots:string[]) {
    const ids=new Set(roots)
    for(const key of ids) {
      for(const child of work.frames.get(key) ?? []) ids.add(child)
    }
    return [...ids]
  }
  function group(id:string) {
    if (!views[id] && !work.picked.includes(id)) return
    return descendants(work.picked.includes(id)?work.picked:[id])
  }
  async function moveCards(patch:Partial<View>) {
    camera.current={mode:'manual'}
    if(!patch.positions && !patch.draft && !patch.sizes) return
    const moves=Object.entries(patch.positions ?? {}).flatMap(([id,point])=>{
      const card=graph?.cards[id]
      return card ? [{id,box:{...card.box,...point,...patch.sizes?.[id]}}]:[]
    })
    const moved=prompts.some(p=>patch.positions?.[p.id]) || Object.keys(sessionFrames).some(id=>patch.positions?.[id])
    const messages=Object.entries(patch.positions ?? {}).filter(([id,p])=>byId.has(id) && view.positions[id]!==p)
    if (!moves.length && !moved && (messages.length<2 || patch.draft || patch.sizes)) {
      commit(patch)
      return
    }
    const delta=messages.length ? {
      before:Object.fromEntries(messages.map(([id])=>[id,view.positions[id] ?? null])),
      after:Object.fromEntries(messages)
    }:undefined
    if (!moves.length && !delta) {
      work.drafts.move(patch)
      return
    }
    setPendingMove(patch)
    try {
      const saved=moves.length?await work.editGraph({op:'arrange',moves},delta?.after):undefined
      if(!saved && delta) await work.workspace.moveMessages(delta.after)
      if(moved || delta) work.drafts.move(patch,saved,delta)
    } finally {
      // A failed save rolls back to the last confirmed box. A late response
      // must never clear a newer move.
      setPendingMove(current=>current===patch?undefined:current)
    }
  }
  const boundaries=useMemo(()=>new Map([...work.frames].filter(([id])=>!views[id]?.archived)),[work.frames,views])
  const gestures=useCardGestures({tree,positions,sizes,parentId,view,group,frames:boundaries},()=>flow?.getZoom() ?? 1,patch=>{
    void moveCards(patch).catch(work.failed)
  })
  const live = gestures.live
  const reset = useCallback((id: string) => {
    const members=work.frames.get(id)
    if (members?.length) {
      const boxes=members.flatMap(key=>positions.has(key) && sizes.has(key)?[{...positions.get(key)!,...sizes.get(key)!}]:[])
      if (!boxes.length) return
      const {x,y,width,height}=frameAround(boxes)
      if (sessionFrames[id]) work.drafts.move({positions:{[id]:{x,y}},sizes:{[id]:{width,height}}})
      else void work.editGraph({op:'arrange',moves:[{id,box:{x,y,width,height}}]}).catch(work.report)
      return
    }
    if (id.startsWith('prompt-')) {workRef.current.drafts.update(id,{size:undefined},true);return}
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
  }, [parentId, commit, graph?.cards, work.editGraph, work.report, work.frames, positions, sizes, sessionFrames])
  const toggle = useCallback((id: string) => {
    const collapsed = viewRef.current.collapsed
    camera.current = { mode: 'manual' }
    update({ collapsed: collapsed.includes(id) ? collapsed.filter(other => other !== id) : [...collapsed, id] })
  }, [update])

  const workRef = useRef(work)
  useLayoutEffect(() => { workRef.current = work },[work])
  const inspect = useCallback((id:string) => workRef.current.open(id),[])
  const picked = useMemo(() => new Set(work.picked),[work.picked])
  const groupAnchor=useRef<{id:string;point:Point}|null>(null)
  const toggleGroup=useCallback((id:string)=>{
    const point=positions.get(id)
    if(point)groupAnchor.current={id,point}
    expandGroups(old=>{
      const next=new Set(old)
      if(next.has(id))next.delete(id)
      else next.add(id)
      return next
    })
  },[positions])
  useLayoutEffect(()=>{
    const before=groupAnchor.current
    if(!before||!flow)return
    groupAnchor.current=null
    const after=positions.get(before.id)
    if(!after)return
    const {x,y,zoom}=flow.getViewport()
    void flow.setViewport({x:x+(before.point.x-after.x)*zoom,y:y+(before.point.y-after.y)*zoom,zoom})
  },[expandedGroups,flow,positions])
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
        inspect, landmark:graph?.labels[id], stale:!!graph?.stale[id],group:compact.groups.get(id),toggleGroup,
        ...controls, count: tree.counts.get(id) ?? 0, collapsed: view.collapsed.includes(id), toggle, choose
      }
    }
  }), [tree, displayed, live, draft, view.sizes, view.collapsed, positions, sizes, defaults, reset, virtual, measurements,
    toggle, choose, picked, inspect, graph?.stale,graph?.labels,compact,toggleGroup])
  const nodes = useMemo(() => {
    const all=messageNodes.slice()
    if (showTree) for(const p of prompts) {
      if (!displayed.has(p.id)) continue
      const size={...p.size,...live?.sizes?.[p.id]}
      all.push({id:p.id,type:'prompt',focusable:false,zIndex:work.drafts.active===p.id?4:3,
        position:live?.positions?.[p.id] ?? p.position,measured:sizes.get(p.id),className:picked.has(p.id)?'picked':'',
        style:frame({width:500,...size},defaults),data:{fixed:!!size.height,custom:!!p.size,reset}})
    }
    if (!materials.length || !showing) return all
    return all.concat(materials.filter(c => displayed.has(c.id)).map((card):Material => {
      const id = card.id, view = views[id]!, isFrame=card.kind==='frame'
      const size = { ...sizes.get(id)!,...live?.sizes?.[id] }
      if (isFrame && view.collapsed) size.height=104
      const style=frame(size,defaults)
      if(isFrame) style.pointerEvents='none'
      return { id, type:'material', className:picked.has(id)?'picked':'', measured:size, focusable:false,
        position:live?.positions?.[id] ?? positions.get(id)!,style,zIndex:isFrame?-1:0,
        handles: virtual && !measurements.has(id) ? initialHandles(size,isFrame) : undefined,
        data:{ card, view, label:graph?.labels[id], reset, custom:size.width !== 364 || size.height !== 244 } }
    }))
  },[messageNodes,materials,views,graph,showing,prompts,showTree,work.drafts.active,displayed,sizes,live,positions,defaults,virtual,measurements,reset,picked])
  const edges = useMemo(() => tree.cards.flatMap(({ id, parentId }): Edge[] => {
    const source = id === draftId ? anchor : parentId
    return source && displayed.has(source) && displayed.has(id) ? [{
      id: 'edge-' + id, source, target: id, type: 'default', selectable: false, reconnectable:false,
      style: { stroke: path.has(id) || id === draftId ? 'var(--accent)' : 'var(--dot)',
        strokeWidth: 2, strokeDasharray: id === draftId ? '6 5' : undefined }
    }] : []
  }), [tree, displayed, anchor, path])

  // A pending input changes style when its editor is filled or cleared.
  // Ordinary keystrokes and stream deltas leave the edge index untouched.
  const pendingWires=work.wires.filter(link=>(link.source===draftId || link.source.startsWith('prompt-')) && !work.eligible(link.source))
    .map(link=>link.id).join('/')
  const projected = useMemo(() => {
    if(!wires && !work.wires.length) return edges
    const lines = edges.slice()
    const manual=new Set<string>()
    const promptNames=new Map(prompts.map(({id},i)=>[id,'unsent prompt '+(i+1)]))
    const endpoint=(id:string)=>promptNames.get(id) ?? work.label(id)
    for (const link of work.wires) {
      if (!displayed.has(link.source) || !displayed.has(link.target)) continue
      if(link.target===draftId) {
        manual.add(link.source)
        for(const input of work.main.routes.get(link.id) ?? []) manual.add(input.source)
      }
      const label=wireLabel(work,link)
      const color=link.enabled ? (link.kind==='reference'?'var(--secondary)':'var(--accent)'):'var(--muted)'
      const selected=work.edge===link.id
      lines.push({ id:link.id,source:link.source,target:link.target,...framePorts(link,work.frames),type:'manual',reconnectable:true,focusable:true,
        selected,ariaLabel:label+' from '+endpoint(link.source)+' to '+endpoint(link.target),className:'manual-wire'+(selected?' active-wire':'')+
          (link.target===draftId?' context-wire':'')+(!link.enabled?' disabled-wire':''),
        markerEnd:{type:MarkerType.ArrowClosed,color,width:18,height:18},
        style:{stroke:color,strokeWidth:selected?3.4:2.4,opacity:link.enabled?1:.55,
          strokeDasharray:link.kind==='reference'?'2 6':label==='Pending'?'3 4':label!=='Full text'?'9 4':undefined} })
    }
    if (!wires) return lines
    for (const card of graph?.materials ?? []) for (const ref of card.sources) {
      if (!displayed.has(ref.id) || !displayed.has(card.id)) continue
      lines.push({ id:'used-' + card.id + ref.id, source:ref.id,target:card.id,type:'default',reconnectable:false,
        selectable:false, style:{ stroke:'var(--secondary)',strokeDasharray:'1 4' } })
    }
    for (const [source, label] of wires) if (displayed.has(draftId) && displayed.has(source) && !manual.has(source)) {
      lines.push({ id: 'context-' + source, source, target: draftId, type: 'smoothstep',
        selectable: false, reconnectable:false, label, labelStyle: { fill: 'var(--text)', fontSize: 12 },
        labelBgStyle: { fill: 'var(--surface)' }, className: 'context-wire',
        style: { stroke: 'var(--accent)', strokeWidth: 2, strokeDasharray: '4 5' } })
    }
    return lines
  }, [edges, wires, displayed,work.wires,work.frames,work.edge,graph?.materials,pendingWires,prompts])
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
    const id=work.jump.id
    // A linked editor can be taller than its estimate, especially while its
    // source is empty. Virtual nodes may need an initial pan to mount.
    const measuring=work.jump.reveal && id.startsWith('prompt-') && !measurements.has(id)
    if (measuring && !virtual) return
    if (!measuring) located.current=work.jump
    if(work.jump.reveal) {
      const point=positions.get(id),size=sizes.get(id)
      if(!size || !point) return
      const {x,y,zoom}=flow.getViewport()
      const left=x+point.x*zoom,top=y+point.y*zoom
      const dx=Math.max(16-left,Math.min(0,canvas.width-left-size.width*zoom-16))
      const dy=Math.max(18-top,Math.min(0,canvas.height-top-size.height*zoom-76))
      if(dx || dy) {camera.current={mode:'manual'};void flow.setViewport({x:x+dx,y:y+dy,zoom})}
    } else locate(id,true)
  },[work.jump,flow,positions,sizes,canvas,measurements,virtual])

  function locate(id: string, read = false) {
    if (!flow) return
    setPeek({ id, read, removed:!!graph?.hiddenMessages?.includes(id), viewport: peek?.viewport ?? { ...flow.getViewport(), canvas } })
    camera.current = { mode:'center', target:id }
    setJump(value => value + 1)
  }
  function returnFromPeek() {
    if (!peek) return
    camera.current = { mode:'manual' }
    setPeek(undefined)
    void flow?.setViewport(inCanvas(peek.viewport, canvas))
  }
  function center(id: string) {
    if(compact.hidden.has(id)) {locate(id);return}
    if (hidden.has(id)) { locate(id); return }
    if (!visible.has(id)) {
      const ancestors = new Set(ancestry(byId, id).slice(0, -1).map(n => n.id))
      update({ collapsed: view.collapsed.filter(key => !ancestors.has(key)) })
    }
    camera.current = { mode: 'center', target: id }
    setJump(value => value + 1)
  }
  function centerInput() {
    center(inputId)
    if (inputId === draftId) {
      if (closed) work.drafts.activateBranch()
      focusInput()
    }
    else work.drafts.arrive(inputId)
  }

  function organize(branch: boolean) {
    if (!flow) return
    setUndo({ positions: view.positions, draft, viewport: { ...flow.getViewport(), canvas } })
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
    if (undo.viewport) void flow?.setViewport(inCanvas(undo.viewport, canvas))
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
    const key = [selectedId, parentId, showTree, focus].join('/')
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
    const previous = lastCanvas.current
    lastCanvas.current = canvas
    const resized = previous && (previous.width !== canvas.width || previous.height !== canvas.height)
    const current = flow.getViewport()
    const saved = viewRef.current.viewport
    // Older releases saved the automatic camera as a fixed offset. Recover
    // ordinary chats without disturbing a hand-arranged board or custom zoom.
    if (first && saved && !saved.canvas && saved.zoom === defaults.zoom / 100 &&
        !materials.length && !draft.position && !Object.keys(viewRef.current.positions).length) {
      camera.current = { mode: 'follow' }
    }
    const { mode, target } = camera.current
    if (mode === 'manual') {
      // A legacy board has only a top-left offset. Keep that anchor until
      // the next deliberate move establishes the size of its viewport.
      if (resized && (!saved || saved.canvas)) void flow.setViewport(inCanvas({ ...current, canvas: previous }, canvas))
      // Moving a card can lock the view without firing a pan or zoom event.
      if (!saved && showing && !peek) update({ viewport: { ...current, canvas: previous ?? canvas } })
      return
    }
    if (mode === 'fit') { fit(); return }
    let x: number, y: number, zoom = current.zoom
    if (mode === 'center' && target) {
      const point = positions.get(target), size = sizes.get(target)
      if (!point || !size) return
      if (peek?.read && peek.id === target) zoom = Math.min(1, (canvas.width - 110) / size.width)
      x = canvas.width / 2 - (point.x + size.width / 2) * zoom
      y = canvas.height / 2 - (point.y + size.height / 2) * zoom
    } else {
      // Follow the measured layout again on reopen. Do not persist screen
      // offsets from intermediate frames while the user resizes the window.
      if (saved && showing && !peek) update({ viewport: null })
      const pos = positions.get(draftId)!, size = sizes.get(draftId)!
      const other = selectedId && visible.has(selectedId) ? selectedId : draftId
      const at = positions.get(other)!, box = sizes.get(other)!
      const left = Math.min(pos.x, at.x), right = Math.max(pos.x + size.width, at.x + box.width)
      // The toolbar also occupies the bottom of an empty conversation.
      let margin = showTree ? 78 : 24
      const preferred = defaults.zoom / 100
      zoom = Math.max(.01, Math.min(first || navigated || resized || !showing ? preferred : current.zoom,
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
      const centered = canvas.height / 2 - (pos.y + size.height / 2) * zoom
      const aboveTools = canvas.height - margin - (pos.y + size.height) * zoom
      y = showTree ? Math.min(showing ? 32 : centered, aboveTools) : centered
    }
    if (Math.abs(x - current.x) > .1 || Math.abs(y - current.y) > .1 || Math.abs(zoom - current.zoom) > .0001) {
      void flow.setViewport({ x, y, zoom })
    }
  }, [flow, canvas, selectedId, parentId, showTree, showing, focus, jump, visible, path, view.collapsed, update,
    positions, sizes, fit, defaults.zoom, gestures.active, live, mapWidth, materials.length, draft.position, peek])

  const cards = useMemo(() => nodes.map(n => ({ id:n.id, ...n.position,
    width:n.measured?.width ?? sizes.get(n.id)!.width, height:n.measured?.height ?? sizes.get(n.id)!.height })), [nodes, sizes])
  async function wrapSelection() {
    const members=work.picked
    if(members.some(key=>work.drafts.owners.has(key))) {
      work.say('Select the enclosing frame, or ungroup it first.')
      return
    }
    const boxes=cards.filter(c=>picked.has(c.id))
    if(boxes.length!==members.length) {work.say('Show all selected nodes before framing them.');return}
    const box=frameAround(boxes)
    camera.current={mode:'manual'}
    if(members.every(id=>graph?.cards[id])) {
      const names=new Set(materials.map(m=>m.title))
      let i=1
      while (names.has('Frame '+i)) i++
      await work.editGraph({op:'create',kind:'frame',title:'Frame '+i,box,members})
    } else work.drafts.group(members,box)
    work.pick([])
    // Keep the members at their current world coordinates and the heading reachable.
    if(flow) {
      const {x,y,zoom}=flow.getViewport()
      const left=x+box.x*zoom, top=y+box.y*zoom
      if(left<0 || top<10) void flow.setViewport({x:x+Math.max(0,4-left),y:y+Math.max(0,14-top),zoom})
    }
    work.say('Drag the title bar to move the frame. Drag a member to reposition it inside.')
  }
  // A canvas selection takes precedence over the saved reply branch. Project
  // folded cards onto their visible owners, but keep the real ID for reveal.
  const selected = useMemo(() => {
    const ids = work.picked.length && !(work.picked.length === 1 && picked.has(inputId))
      ? work.picked : selectedId ? [selectedId] : []
    if (!ids.length) return
    const anchors = new Set<string>()
    for (const id of ids) {
      let anchor = byId.has(id) ? visibleId(id) : id
      while (anchor && hidden.has(anchor)) anchor = hidden.get(anchor)!
      if (anchor) anchors.add(anchor)
    }
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    for (const card of cards) {
      if (!anchors.has(card.id)) continue
      left = Math.min(left, card.x)
      top = Math.min(top, card.y)
      right = Math.max(right, card.x + card.width)
      bottom = Math.max(bottom, card.y + card.height)
    }
    if (!Number.isFinite(left)) return
    const point = { x:(left + right) / 2, y:(top + bottom) / 2 }
    if (ids.length > 1) return {
      point, width:right-left, height:bottom-top, reveal:false,
      label:ids.length + ' selected nodes', legend:ids.length + ' selected'
    }
    const id = ids[0]!
    const item = work.items.get(id)
    const number = item && 'ordinal' in item ? '#' + item.ordinal : undefined
    const title = item && 'title' in item ? item.title : sessionFrames[id] ? work.label(id) : 'Prompt'
    return { id, point, reveal:!anchors.has(id), label:'Selected node ' + (number ?? title),
      legend:number ? (mapWidth >= 160 ? 'Selected ' : '') + number : work.frames.has(id) ? 'Frame' : item ? 'Card' : 'Prompt' }
  }, [work.picked, picked, inputId, selectedId, byId, visible, hidden, cards, work.items, mapWidth])
  function centerSelection() {
    if (!selected) return centerInput()
    if (selected.id !== undefined) return center(selected.id)
    if (!flow) return
    camera.current = { mode:'manual' }
    const zoom = Math.min(flow.getZoom(), (canvas.width-48)/selected.width, (canvas.height-120)/selected.height)
    void flow.setCenter(selected.point.x, selected.point.y, { zoom })
  }
  const interaction=useCanvasGestures(work,p=>flow?.screenToFlowPosition(p) ?? p,cards,manual)
  return <div className={'graph'+(work.mode==='connect'?' connecting':'')} ref={container}
    data-picked={picked.size > 0}
    role="region" aria-label="Conversation tree" {...gestures.handlers}
    onFocusCapture={event=>{
      if(event.target instanceof Element && event.target.closest<HTMLElement>('.react-flow__node')?.dataset.id===draftId)
        work.drafts.focus(draftId)
    }}
    onContextMenuCapture={event=>{
      if(event.target instanceof Element && !event.target.closest('input,textarea,[contenteditable=true],.message-text,pre')) event.preventDefault()
    }}
    onPointerDownCapture={e=>{interaction.down(e);gestures.handlers.onPointerDownCapture(e)}}
    onPointerMoveCapture={e=>{interaction.move(e);gestures.handlers.onPointerMoveCapture(e)}}
    onPointerUpCapture={e=>{interaction.move(e,true);gestures.handlers.onPointerUpCapture(e)}}
    onLostPointerCapture={e=>{interaction.lost(e);gestures.handlers.onLostPointerCapture(e)}}
    onClickCapture={e=>{
      gestures.handlers.onClickCapture(e)
      if(e.isPropagationStopped() || !(e.target instanceof Element) ||
        e.target.closest('input,label,button,textarea,select,a,summary,[contenteditable=true],.react-flow__handle,.resize-handle')) return
      const node=e.target.closest<HTMLElement>('.react-flow__node')
      const id=node?.dataset.id
      if(!id || id===draftId) return
      if(e.ctrlKey || e.metaKey) {e.preventDefault();e.stopPropagation();work.toggle(id);return}
      if(id===inputId || e.target.closest('.card-target')) return
      const text=window.getSelection()
      if(text && !text.isCollapsed && node.contains(text.anchorNode)) return
      work.pick([id])
    }}
    onKeyDown={event=>{
      if(!(event.target instanceof Element)) return
      const edge=event.target.closest<SVGGElement>('.react-flow__edge')?.dataset.id
      if(!edge || !work.editable(edge)) return
      if(event.key==='Enter' || event.key===' ') {event.preventDefault();work.selectEdge(edge)}
      if(event.key==='Delete'||event.key==='Backspace') {event.preventDefault();void work.cut([edge]).catch(work.failed)}
    }}>
    <MessageContent value={{ messages:byId, path, selectedId, selection, busy, edit, answer:answerHere,
      focusInput:()=>{work.drafts.activateBranch();focusInput()} }}>
    <MaterialContent value={work}>
    <ReactFlow<CanvasNode, Edge> nodes={nodes} edges={projected} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
      minZoom={.01} maxZoom={2} defaultViewport={view.viewport ?? { x: 0, y: 0, zoom: defaults.zoom / 100 }}
      zoomOnScroll={showTree} panOnDrag={[1,2]} zoomOnPinch={showTree} panActivationKeyCode={null}
      zoomOnDoubleClick={false} autoPanOnNodeFocus={false} nodesDraggable={false} selectionKeyCode={null}
      onInit={instance=>{
        container.current?.style.setProperty('--wire-scale',String(1/instance.getZoom()))
        setFlow(instance)
      }} onNodesChange={onNodesChange}
      {...interaction.flow} connectOnClick={false} autoPanOnConnect={false} connectionRadius={14} reconnectRadius={12}
      onEdgeClick={(e,edge)=>{
        if (!work.editable(edge.id)) return
        work.pick([]);work.selectEdge(edge.id)
        if (e.target instanceof Element) e.target.closest<SVGGElement>('.react-flow__edge')?.focus({preventScroll:true})
      }}
      onMove={(_event,v) => {
        container.current?.style.setProperty('--wire-scale',String(1/v.zoom))
        if (container.current) container.current.dataset.detail = v.zoom < .32 ? 'landmark' : v.zoom < .56 ? 'topic' : 'full'
      }}
      onMoveStart={event => { if (event) manual() }}
      onMoveEnd={(_event, viewport) => {
        if (!showing || peek || camera.current.mode === 'follow' || !canvas.width || !canvas.height) return
        const saved = viewRef.current.viewport
        const at = saved && inCanvas(saved, canvas)
        if (at?.x !== viewport.x || at.y !== viewport.y || at.zoom !== viewport.zoom) {
          update({ viewport: { ...viewport, canvas } })
        }
      }}
      nodesConnectable={showTree} edgesFocusable={false} elementsSelectable={false}
      edgesReconnectable={false}
      deleteKeyCode={null} proOptions={flowOptions} onlyRenderVisibleElements={virtual}>
      <Background variant={BackgroundVariant.Dots} color="var(--dot)" gap={20} size={1.25}/>
      {timeline && <Timeline journey={ids => work.synthesize(ids,'Journey summary')} messages={messages} graph={graph} path={path} selectedId={selectedId} choose={choose}
        canvas={canvas} revealed={peek?.id} positions={positions} sizes={sizes} visible={displayed}
        label={mark} hide={() => { returnFromPeek(); hideTimeline() }} locate={locate} restore={returnFromPeek}/>}
      {(showing || showTree && prompts.length>0) && !!canvas.width && <CanvasMap cards={cards} width={mapWidth} manual={manual}
        canvas={canvas} inputId={displayed.has(inputId) ? inputId : undefined} centerInput={centerInput} selected={selected} centerSelection={centerSelection}/>}
    </ReactFlow>
    </MaterialContent>
    </MessageContent>
    {!work.mode && !work.panel && work.picked.length>=2 && <SelectionToolbar work={work} group={wrapSelection} align={()=>{
      const selected=cards.filter(c=>picked.has(c.id)).sort((a,b)=>a.x-b.x || a.y-b.y)
      if(!selected.length) return
      if (selected.some(c=>work.drafts.owners.get(c.id)!==work.drafts.owners.get(selected[0]!.id))) {
        work.say('Select nodes in the same frame to align them.')
        return
      }
      const y=Math.min(...selected.map(c=>c.y))
      let x=selected[0]!.x
      const locations={...view.positions}
      for(const card of selected) {
        for(const id of descendants([card.id])) {
          const point=positions.get(id)
          if(point) locations[id]={x:point.x+x-card.x,y:point.y+y-card.y}
        }
        x+=card.width+32
      }
      void moveCards({positions:locations}).catch(work.failed)
    }}/>}
    {interaction.box && <div className="canvas-marquee" style={interaction.box}/>}
    {peek && !timeline && <button className="time-return" onClick={returnFromPeek}>Return to view</button>}
    {flow && <CanvasModes key={work.mode || 'normal'} work={work} local={flow.screenToFlowPosition} cards={cards}/>}
    {closed && <button className="resume-chat" onClick={()=>{
      work.drafts.activateBranch();center(draftId);focusInput()
    }}>Resume chat</button>}
    {showTree && <CanvasTools cut={()=>work.start('cut')} prompt={()=>work.newPrompt()} note={work.create}
      selected={!!selectedId} organize={organize} undo={undo ? restore : undefined}
      expand={view.collapsed.length ? () => update({ collapsed: [] }) : undefined}
      center={centerSelection} fit={fit}
      zoomOut={() => { camera.current = { mode: 'manual' }; void flow?.zoomOut() }}
      zoomIn={() => { camera.current = { mode: 'manual' }; void flow?.zoomIn() }}/>}
  </div>
}
export default memo(Tree)
