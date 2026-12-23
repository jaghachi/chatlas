import { useEffect, useRef, useState } from 'react'
import { StickyNote, Scissors, MessageSquarePlus, ChevronDown, Crosshair, GitFork, Maximize, Minus, Plus, Undo2, UnfoldVertical } from 'lucide-react'

interface Props {
  cut:()=>void
  prompt:()=>void
  note:()=>void
  selected: boolean
  organize: (branch: boolean) => void
  undo?: () => void
  expand?: () => void
  center: () => void
  fit: () => void
  zoomIn: () => void
  zoomOut: () => void
}

export function CanvasTools({ cut,prompt,note,selected, organize, undo, expand, center, fit, zoomIn, zoomOut }: Props) {
  const [menu, setMenu] = useState(false)
  const holder = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!menu) return
    const click = (event: PointerEvent) => {
      if (!holder.current?.contains(event.target as Element)) setMenu(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setMenu(false); trigger.current?.focus() }
    }
    window.addEventListener('pointerdown', click)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('pointerdown', click)
      window.removeEventListener('keydown', escape)
    }
  }, [menu])
  function arrange(branch: boolean) {
    setMenu(false)
    organize(branch)
  }
  return <div className="canvas-tools">
    <button className="icon" title="New prompt · Alt + right-click" aria-label="New prompt" onClick={prompt}><MessageSquarePlus/></button>
    <button className="icon" title="New note" aria-label="New note" onClick={note}><StickyNote/></button>
    <button className="icon" title="Cut links" aria-label="Cut links" onClick={cut}><Scissors/></button>
    <div ref={holder} className="arrange" onBlur={e => {
      if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false)
    }}>
      <button title="Auto-organize the whole tree" aria-label="Auto-organize" onClick={() => arrange(false)}>
        <GitFork/><span>Auto-organize</span>
      </button>
      <button className="icon" title="Choose what to organize" aria-label="Auto-organize options"
        aria-expanded={menu} ref={trigger} onClick={() => setMenu(!menu)}><ChevronDown/></button>
      {menu && <div className="arrange-options">
        <button onClick={() => arrange(false)}>Whole tree</button>
        <button disabled={!selected} onClick={() => arrange(true)}>Selected branch</button>
      </div>}
    </div>
    {undo && <button className="icon" title="Undo layout" aria-label="Undo layout" onClick={undo}><Undo2/></button>}
    {expand && <button className="icon" title="Expand all" aria-label="Expand all" onClick={expand}><UnfoldVertical/></button>}
    <button className="icon" title="Center node" aria-label="Center node" onClick={center}><Crosshair/></button>
    <button className="icon" title="Fit to view" aria-label="Fit to view" onClick={fit}><Maximize/></button>
    <button className="icon" title="Zoom out" aria-label="Zoom out" onClick={zoomOut}><Minus/></button>
    <button className="icon" title="Zoom in" aria-label="Zoom in" onClick={zoomIn}><Plus/></button>
  </div>
}
