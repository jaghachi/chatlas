import { useEffect, useRef, useState, type PointerEvent } from 'react'
import type { Connection, Edge, OnConnectEnd, OnConnectStart, ReactFlowProps } from '@xyflow/react'
import type { Point } from '../../../core/contracts'
import { draftId, type Size } from './layout'
import type { Canvas, Wire } from './useCanvas'

type PaneGesture={pointer:number;start:Point;alt:boolean;right:boolean;moved:boolean;previous:string[];pane:Element}
type CableDrag={from:string;reverse:boolean;old?:Wire;revision:number;scope:string;board:Canvas['drafts']['board'];connection?:Connection}
type Bounds=Point & Size & {id:string}
const at=(e:{clientX:number;clientY:number})=>({x:e.clientX,y:e.clientY})
const pane=(target:EventTarget|null)=>target instanceof Element && target.classList.contains('react-flow__pane')

// React Flow handles the viewport and native connections. Keep marquee membership
// separate from its node selection (which otherwise moves and retargets cards).
export function useCanvasGestures(work:Canvas,local:(p:Point)=>Point,cards:Bounds[],manual:()=>void) {
  const [box,draw]=useState<{left:number;top:number;width:number;height:number}>()
  const gesture=useRef<PaneGesture|null>(null)
  const drag=useRef<CableDrag|null>(null)
  const reconnect=useRef<Wire|undefined>(undefined)
  const hovered=useRef<Element|null>(null)
  const live=useRef(work)
  live.current=work
  function highlight(node:Element|null,reason='') {
    hovered.current?.classList.remove('link-valid','link-invalid')
    hovered.current=node
    node?.classList.add(reason?'link-invalid':'link-valid')
  }
  function cancel() {
    const g=gesture.current
    if (g?.pane.hasPointerCapture(g.pointer)) g.pane.releasePointerCapture(g.pointer)
    gesture.current=null;drag.current=null;reconnect.current=undefined
    highlight(null);draw(undefined)
  }
  useEffect(()=>{
    function escape(event:KeyboardEvent) { if(event.key==='Escape') cancel() }
    function hover(event:globalThis.PointerEvent) {
      const d=drag.current
      if(!d) return
      const node=document.elementFromPoint(event.clientX,event.clientY)?.closest('.react-flow__node') ?? null
      const key=node?.getAttribute('data-id')
      const reason=key?live.current.invalid(d.reverse?key:d.from,d.reverse?d.from:key,d.old):''
      highlight(node,reason)
      live.current.say(reason)
    }
    window.addEventListener('keydown',escape)
    window.addEventListener('blur',cancel)
    window.addEventListener('pointercancel',cancel)
    window.addEventListener('pointermove',hover)
    return ()=>{
      window.removeEventListener('keydown',escape)
      window.removeEventListener('blur',cancel)
      window.removeEventListener('pointercancel',cancel)
      window.removeEventListener('pointermove',hover)
    }
  },[])
  function down(e:PointerEvent) {
    if (!e.isPrimary || work.mode==='cut' || work.mode==='box' || !(e.target instanceof Element)) return
    const node=e.target.closest<HTMLElement>('.react-flow__node')?.dataset.id
    if(!e.target.closest('.react-flow__edge,.wire-controls')) work.selectEdge(undefined)
    if(e.target.closest('.react-flow__edge')) work.say('')
    if(node===draftId || node?.startsWith('prompt-')) {
      if(!e.ctrlKey && !e.metaKey && !e.target.closest('.react-flow__handle')) work.drafts.focus(node)
    }
    if(!pane(e.target) || (e.button!==0 && e.button!==2)) return
    const right=e.button===2
    gesture.current={pointer:e.pointerId,start:at(e),alt:e.altKey,right,moved:false,
      previous:e.ctrlKey || e.metaKey?work.picked:[],pane:e.target}
    if (!right) {
      e.target.setPointerCapture(e.pointerId)
      if(document.activeElement instanceof HTMLElement) document.activeElement.blur()
      window.getSelection()?.removeAllRanges()
    }
    manual()
  }
  function move(e:PointerEvent,end=false) {
    const g=gesture.current
    if(!g || g.pointer!==e.pointerId) return
    const point=at(e)
    if(Math.hypot(point.x-g.start.x,point.y-g.start.y)>=4) g.moved=true
    if (end) gesture.current=null
    if(g.right) {
      if(end && !g.moved && g.alt && pane(e.target)) work.spawn(local(point))
      return
    }
    if(!g.moved) {
      if(end) work.clear()
      return
    }
    const rect=g.pane.getBoundingClientRect()
    const a=local(g.start),b=local(point)
    const left=Math.min(a.x,b.x),top=Math.min(a.y,b.y)
    const right=Math.max(a.x,b.x),bottom=Math.max(a.y,b.y)
    const hits=cards.filter(c=>c.id!==draftId && c.x<=right && c.x+c.width>=left && c.y<=bottom && c.y+c.height>=top)
    work.pick([...new Set([...g.previous,...hits.map(c=>c.id)])])
    draw(end?undefined:{left:Math.min(g.start.x,point.x)-rect.left,top:Math.min(g.start.y,point.y)-rect.top,
      width:Math.abs(point.x-g.start.x),height:Math.abs(point.y-g.start.y)})
  }
  const onReconnectStart:ReactFlowProps['onReconnectStart']=(_,edge)=>{reconnect.current=work.wires.find(l=>l.id===edge.id)}
  const onConnectStart:OnConnectStart=(_,{nodeId,handleType})=>{
    if(!nodeId) return
    manual()
    window.getSelection()?.removeAllRanges()
    drag.current={from:nodeId,reverse:handleType==='target',old:reconnect.current,revision:work.graph?.revision ?? 0,
      scope:work.scope,board:work.drafts.board}
    reconnect.current=undefined
  }
  function capture(connection:Connection) { if(drag.current) drag.current.connection=connection }
  const onConnectEnd:OnConnectEnd=(event)=>{
    const d=drag.current
    const w=live.current
    cancel()
    if(!d) return
    if(w.scope!==d.scope || w.drafts.board!==d.board || (w.graph?.revision ?? 0)!==d.revision ||
      d.old && !w.wires.some(l=>l.id===d.old!.id)) {
      w.say('The canvas changed. Try again.')
      return
    }
    const pointer='changedTouches' in event?event.changedTouches[0]:event
    if(!pointer) return
    const point=at(pointer)
    const hit=document.elementFromPoint(point.x,point.y)
    const key=hit?.closest<HTMLElement>('.react-flow__node')?.dataset.id
    const from=d.connection?.source ?? (d.reverse?key:d.from)
    const to=d.connection?.target ?? (d.reverse?d.from:key)
    if(from && to) {
      if (hit?.closest('.react-flow__handle') && !d.connection && !hit.closest(d.reverse?'.source':'.target')) {
        w.say('Choose the opposite handle or drop on the card.');return
      }
      void w.wire(from,to,d.old).catch(w.failed)
    } else if(!d.old && !d.reverse && pane(hit)) {
      if (w.drafts.prompt(d.from)?.kind!=='chat' && !w.eligible(d.from)) { w.say('This card cannot supply context.');return }
      w.spawn(local(point),[d.from])
    }
  }
  return {box,down,move,lost:(e:PointerEvent)=>{if(gesture.current?.pointer===e.pointerId) cancel()},
    flow:{onConnectStart,onConnectEnd,onReconnectStart,onConnect:capture,
      onReconnect:(_:Edge,connection:Connection)=>capture(connection),
      isValidConnection:({source,target}:Connection|Edge)=>!live.current.invalid(source,target,drag.current?.old)}}
}
