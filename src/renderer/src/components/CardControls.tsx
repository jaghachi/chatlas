import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { GripVertical, RotateCcw } from 'lucide-react'
import type { CardSize, Point, View } from '../../../core/contracts'
import { frameConstraints } from '../../../core/frames'
import { branchIds, draftId, type Size, type TreeShape } from './layout'

export type CardControls = {
  custom: boolean
  reset: (id: string) => void
}

export function MoveGrip({ label }: { label: string }) {
  return <span className="move-grip nopan nodrag" tabIndex={0} role="button" aria-label={'Move ' + label}
    title="Drag or use arrow keys to move · Hold Shift to move the branch"><GripVertical/></span>
}

export function Handles({ id, custom, reset }: CardControls & { id: string }) {
  return <>
    {custom && <button className="reset-size nodrag nopan" title="Reset size" aria-label="Reset size"
      onClick={() => reset(id)}><RotateCcw/></button>}
    {['n','e','s','w','nw','ne','sw','se'].map(edge =>
      <span key={edge} data-resize={edge} className={'resize-handle nopan nodrag resize-' + edge}
        title="Drag to resize" {...(edge === 'se' ? { role: 'button', tabIndex: 0, 'aria-label': 'Resize node with arrow keys' } : {})}/>)}
  </>
}

type Gesture = {
  pointer: number; start: Point; zoom: number; moved: boolean
  id: string; edge: string; size: Size; positions: Map<string, Point>; view: View
  isFrame: boolean; constraints: ReturnType<typeof frameConstraints>
}

type Geometry = {
  group?: (id:string) => string[] | undefined
  frames?: ReadonlyMap<string, readonly string[]>
  tree: TreeShape
  positions: ReadonlyMap<string, Point>
  sizes: ReadonlyMap<string, Size>
  parentId: string | null
  view: View
}

export function draftFor(view: View, parentId: string | null): NonNullable<View['draft']> {
  // A new reply target gets a fresh location but keeps the chat's composer size.
  return view.draft?.parentId === parentId ? view.draft :
    { parentId, ...(view.draft?.size ? { size: view.draft.size } : {}) }
}

function calculate(gesture: Gesture, dx: number, dy: number, parentId: string | null) {
  const { view, positions, edge, size, id, constraints, isFrame } = gesture
  const draft = { ...draftFor(view, parentId) }
  const patch: Partial<View> = {}
  if (edge) {
    const manual: CardSize = { ...(id === draftId ? draft.size : view.sizes?.[id]) }
    const west = edge.includes('w'), north = edge.includes('n')
    const width = /[ew]/.test(edge) ?
      constraints.resize(west ? 'left' : 'right', size.width, west ? -dx : dx, isFrame, 400) : undefined
    const height = /[ns]/.test(edge) ?
      constraints.resize(north ? 'top' : 'bottom', size.height, north ? -dy : dy, isFrame, id === draftId ? 240 : 164) : undefined
    if ((width ?? size.width) === size.width && (height ?? size.height) === size.height) return patch
    if (width !== undefined) manual.width = width
    if (height !== undefined) manual.height = height
    dx = west && width !== undefined ? size.width - width : 0
    dy = north && height !== undefined ? size.height - height : 0
    if (id === draftId) { draft.size = manual; patch.draft = draft }
    else patch.sizes = { ...view.sizes, [id]: manual }
  } else {
    const offset = constraints.move(dx, dy)
    dx = offset.x
    dy = offset.y
  }
  if (edge || dx || dy) {
    for (const [key, point] of positions) {
      const position = { x: point.x + dx, y: point.y + dy }
      if (key === draftId) { draft.position = position; patch.draft = draft }
      else {
        patch.positions ??= { ...view.positions }
        patch.positions[key] = position
      }
    }
  }
  return patch
}

function target(element: EventTarget) {
  if (!(element instanceof Element) || element.closest('button,input,textarea,select,label,a,pre,.message-text,.react-flow__handle,summary,[contenteditable=true]')) return
  const handle = element.closest<HTMLElement>('.move-grip, .card-target, .draft-heading, .resize-handle, .tree-card, .material-card, .draft-node')
  const id = handle?.closest<HTMLElement>('.react-flow__node')?.dataset.id
  if (handle && id) return { id, handle, edge: handle.dataset.resize ?? '' }
}

// Take the starting geometry on pointer-down. React Flow's threshold can
// consume the entire first move on a fast drag. Use the release coordinates
// too, and persist one atomic view patch for the whole gesture.
export function useCardGestures(geometry: Geometry, zoom: () => number, commit: (patch: Partial<View>) => void) {
  const active = useRef<Gesture | null>(null)
  const suppress = useRef(false)
  const capture = useRef<HTMLElement | null>(null)
  const [live, setLive] = useState<Partial<View> | null>(null)
  useEffect(()=>{
    const abandon=()=>{
      const gesture=active.current
      if(!gesture)return
      active.current=null
      suppress.current=true
      const node=capture.current
      capture.current=null
      if(node?.hasPointerCapture(gesture.pointer))node.releasePointerCapture(gesture.pointer)
      setLive(null)
    }
    function escape(event:globalThis.KeyboardEvent){if(event.key==='Escape')abandon()}
    window.addEventListener('blur',abandon)
    window.addEventListener('keydown',escape)
    return ()=>{
      window.removeEventListener('blur',abandon)
      window.removeEventListener('keydown',escape)
    }
  },[])
  function begin(id: string, edge: string, branch: boolean) {
    const positions = new Map<string, Point>()
    const ids = edge ? [id] : branch && geometry.tree.cards.some(n=>n.id===id) ? branchIds(geometry.tree,id) : geometry.group?.(id) ?? [id]
    for (const key of ids) {
      const point = geometry.positions.get(key)
      if (point) positions.set(key, point)
    }
    const constraints = frameConstraints(geometry.frames, positions, key => {
      const point = geometry.positions.get(key), size = geometry.sizes.get(key)
      return point && size ? { ...point, ...size } : undefined
    })
    return { id, edge, positions, size: geometry.sizes.get(id)!, view: geometry.view, zoom: zoom(),
      constraints, isFrame: !!geometry.frames?.has(id) }
  }
  function onPointerDownCapture(event: PointerEvent) {
    suppress.current = false
    if (!event.isPrimary || event.button !== 0 || active.current) return
    const hit = target(event.target)
    if (!hit) return
    event.preventDefault()
    hit.handle.setPointerCapture(event.pointerId)
    capture.current=hit.handle
    active.current = { ...begin(hit.id, hit.edge, event.shiftKey), pointer: event.pointerId,
      start: { x: event.clientX, y: event.clientY }, moved: false }
  }
  function move(event: PointerEvent, finish = false) {
    const gesture = active.current
    if (!gesture || event.pointerId !== gesture.pointer) return
    if (finish) {active.current = null;capture.current=null}
    const dx = event.clientX - gesture.start.x, dy = event.clientY - gesture.start.y
    if (!gesture.moved && Math.hypot(dx, dy) < 3) return
    gesture.moved = true
    const patch = calculate(gesture, dx / gesture.zoom, dy / gesture.zoom, geometry.parentId)
    if (finish) {
      suppress.current = true
      if (patch.positions || patch.draft) commit(patch)
      setLive(null)
    } else setLive(patch)
  }
  function cancel(event: PointerEvent) {
    if (active.current?.pointer === event.pointerId) { active.current = null;capture.current=null;setLive(null) }
  }
  function onKeyDownCapture(event: KeyboardEvent) {
    const hit = target(event.target)
    if (!hit || !hit.handle.matches('.move-grip, .resize-handle') || !event.key.startsWith('Arrow')) return
    event.preventDefault()
    event.stopPropagation()
    const delta = event.altKey ? 1 : 12
    const dx = event.key === 'ArrowLeft' ? -delta : event.key === 'ArrowRight' ? delta : 0
    const dy = event.key === 'ArrowUp' ? -delta : event.key === 'ArrowDown' ? delta : 0
    const start = begin(hit.id, hit.edge ? dx ? 'e' : 's' : '', event.shiftKey)
    const patch = calculate({ ...start, pointer: -1, moved: true, start: { x: 0, y: 0 } }, dx, dy, geometry.parentId)
    if (patch.positions || patch.draft) commit(patch)
  }
  return {
    live, active,
    handlers: {
      onPointerDownCapture, onPointerMoveCapture: (event: PointerEvent) => move(event),
      onPointerUpCapture: (event: PointerEvent) => move(event, true),
      onPointerCancelCapture: cancel, onLostPointerCapture: cancel, onKeyDownCapture,
      onClickCapture: (event: React.MouseEvent) => {
        if (suppress.current && event.detail) { event.stopPropagation(); suppress.current = false }
      }
    }
  }
}
