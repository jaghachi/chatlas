import { useRef, useState, type PointerEvent } from 'react'
import { X } from 'lucide-react'
import type { Point } from '../../../core/contracts'
import type { Canvas } from './useCanvas'
import { draftId } from './layout'
import { curves, scan } from './stroke'

type Bounds = Point & { width:number; height:number; id:string }
type Stroke = {
  pointer:number; start:Point; last:Point; eligible:Set<string>
  lines:ReturnType<typeof curves>; screen:Point[]; hits:Set<string>
}

export function CanvasModes({ work:w, local, cards }: { work:Canvas; local:(point:Point) => Point; cards:Bounds[] }) {
  const stroke = useRef<Stroke | null>(null)
  const [shape,draw] = useState('')
  const [count,display] = useState('')
  const mode = w.mode
  function reset() { stroke.current = null; draw(''); display('') }
  function down(e:PointerEvent<SVGSVGElement>) {
    if (!e.isPrimary || e.button !== 0 || stroke.current) return
    const svg = e.currentTarget
    const start = local({ x:e.clientX,y:e.clientY })
    svg.setPointerCapture(e.pointerId)
    const lines = mode === 'cut' ? curves(svg.parentElement!,local) : []
    const eligible = new Set(lines.filter(line => w.editable(line.id)).map(line => line.id))
    stroke.current = { pointer:e.pointerId,start,last:start,lines,screen:[],hits:new Set(),eligible }
    move(e)
  }
  function move(e:PointerEvent<SVGSVGElement>,end = false) {
    const s = stroke.current
    if (!s || e.pointerId !== s.pointer) return
    const rect = e.currentTarget.getBoundingClientRect()
    const point = local({ x:e.clientX,y:e.clientY })
    s.screen.push({ x:e.clientX-rect.left,y:e.clientY-rect.top })
    const a = s.screen[0]!, b = s.screen.at(-1)!
    if (mode === 'box') {
      const x = Math.min(s.start.x,point.x), right = Math.max(s.start.x,point.x)
      const y = Math.min(s.start.y,point.y), bottom = Math.max(s.start.y,point.y)
      s.hits = new Set(cards.filter(c => c.id !== draftId && c.x <= right && c.x+c.width >= x &&
        c.y <= bottom && c.y+c.height >= y).map(c => c.id))
      display(s.hits.size + ' selected')
      draw('M' + a.x + ',' + a.y + 'H' + b.x + 'V' + b.y + 'H' + a.x + 'Z')
      if (end) w.pick([...s.hits])
    } else {
      if (s.screen.length > 1) scan(s.lines,s.last,point,s.hits)
      draw('M' + s.screen.map(p => p.x + ',' + p.y).join('L'))
      const hits = [...s.hits].filter(id => s.eligible.has(id))
      const skipped = s.hits.size - hits.length
      display(hits.length + ' to cut · ' + skipped + ' protected')
      if (end) void w.cut(hits,skipped).catch(w.report)
    }
    s.last = point
    if (end) { reset(); w.setMode(undefined) }
  }
  if (!mode && !w.notice && !w.picked.length) return null
  return <>
    {(mode === 'cut' || mode === 'box') && <svg className="selection-surface" aria-label={mode === 'cut' ? 'Cut links' : 'Box selection'}
      onPointerDown={down} onPointerMove={e => move(e)} onPointerUp={e => move(e,true)} onPointerCancel={reset}
      onLostPointerCapture={reset}><path d={shape} fill={mode === 'cut' ? 'none' : 'var(--tint)'} fillOpacity=".5" stroke="var(--accent)" strokeWidth="3"/></svg>}
    <div className="graph-bar">
      <span role="status">{count || (mode === 'cut' ? 'Draw across links · Esc cancels' : mode === 'box' ?
        'Drag to select cards' : mode === 'connect' ? 'Drag from a handle to connect · Esc exits' : w.notice)}</span>
      {!mode && !!w.picked.length && <button onClick={() => w.synthesize(w.picked)}>Synthesize · {w.picked.length}</button>}
      {!mode && w.undo && <button onClick={() => void w.history(true).catch(w.report)}>Undo</button>}
      {!mode && w.redo && <button onClick={() => void w.history(false).catch(w.report)}>Redo</button>}
      <button aria-label="End canvas action" onClick={() => { reset(); w.setMode(undefined); w.pick([]); w.say('') }}><X/></button>
    </div>
  </>
}
