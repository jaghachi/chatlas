import { memo, useMemo, useRef } from 'react'
import { useReactFlow, useViewport } from '@xyflow/react'
import type { Point } from '../../../core/contracts'
import { selectionMarker, type Size } from './layout'

type MapCard = Size & Point & { id: string }
type Marker = { point: Point; label: string; legend: string; reveal: boolean }

interface Props {
  cards: MapCard[]
  width: number
  canvas: Size
  manual: () => void
  inputId?: string
  centerInput: () => void
  selected?: Marker
  centerSelection: () => void
}

// Draw the tree in world coordinates. Marker buttons live in screen pixels
// so they stay easy to see and activate even for thousand-message trees.
export const CanvasMap = memo(function CanvasMap({ cards, width, canvas, manual, inputId, centerInput, selected, centerSelection }: Props) {
  const flow = useReactFlow()
  const { x, y, zoom } = useViewport()
  const height = Math.round(width * .64)
  const map = useMemo(() => {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    let input = { x: 0, y: 0 }
    const shapes = []
    for (const { id, x, y, width, height } of cards) {
      left = Math.min(left, x)
      top = Math.min(top, y)
      right = Math.max(right, x + width)
      bottom = Math.max(bottom, y + height)
      if (id === inputId) input = { x: x + width / 2, y: y + height / 2 }
      shapes.push('M' + x + ' ' + y + 'h' + width + 'v' + height + 'h-' + width + 'z')
    }
    return { left, top, right, bottom, input, path: shapes.join('') }
  }, [cards, inputId])
  const viewport = { x: -x / zoom, y: -y / zoom, width: canvas.width / zoom, height: canvas.height / zoom }
  const left = Math.min(map.left, viewport.x), top = Math.min(map.top, viewport.y)
  const right = Math.max(map.right, viewport.x + viewport.width), bottom = Math.max(map.bottom, viewport.y + viewport.height)
  const scale = Math.min((width - 32) / (right - left), (height - 30) / (bottom - top))
  const dx = (width - (left + right) * scale) / 2
  const dy = (height - (top + bottom) * scale) / 2
  const drag = useRef<{ dx: number; dy: number; scale: number } | null>(null)
  function pan(event: React.PointerEvent<SVGSVGElement>) {
    if (!drag.current) return
    const rect = event.currentTarget.getBoundingClientRect()
    const { dx, dy, scale } = drag.current
    void flow.setCenter((event.clientX - rect.left - dx) / scale, (event.clientY - rect.top - dy) / scale, { zoom })
  }
  function point(p: Point) {
    return { x: p.x * scale + dx, y: p.y * scale + dy }
  }
  const input = point(map.input)
  const target = selected && (inputId ? selectionMarker(point(selected.point), input, width, height) : point(selected.point))
  return <aside className="canvas-map react-flow__minimap nopan nowheel" style={{ width }} aria-label="Conversation minimap"
    onWheel={e => { e.stopPropagation(); manual(); void flow.zoomTo(zoom * (e.deltaY > 0 ? .85 : 1.15)) }}>
    <svg width={width} height={height} aria-hidden="true" onPointerDown={e => {
      if (e.button !== 0) return
      manual()
      e.currentTarget.setPointerCapture(e.pointerId)
      drag.current = { dx, dy, scale }
      pan(e)
    }} onPointerMove={pan} onLostPointerCapture={() => { drag.current = null }}>
      <g transform={'translate(' + dx + ' ' + dy + ') scale(' + scale + ')'}>
        <path d={map.path} fill="var(--muted)" stroke="var(--muted)" strokeWidth=".55"
          vectorEffect="non-scaling-stroke" opacity=".45"/>
        <rect {...viewport} fill="var(--accent)" fillOpacity=".08" stroke="var(--accent)" strokeOpacity=".55"
          strokeWidth="1" vectorEffect="non-scaling-stroke"/>
      </g>
    </svg>
    {selected && target && <button className="map-marker selected" aria-label={selected.label}
      title={selected.label + (selected.reveal ? ' · Reveal branch' : '')}
      style={{ left: target.x, top: target.y }} onClick={centerSelection}/>}
    {inputId && <button className="map-marker input-marker" aria-label="Center message input" title="Center message input"
      style={{ left: input.x, top: input.y }} onClick={centerInput}/>}
    <div className="map-key" aria-hidden="true">
      {selected && <span>{selected.legend}</span>}
      {inputId && <span className="input-marker">Input</span>}
    </div>
  </aside>
})
