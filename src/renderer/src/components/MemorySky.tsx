import { useEffect,useLayoutEffect,useMemo,useRef,useState } from 'react'
import { Maximize2,Minus,Plus } from 'lucide-react'
import type { MapPoint,MemoryLayout } from '../../../core/memoryLayout'

interface Camera {x:number;y:number;zoom:number}
interface Size {width:number;height:number}
export interface LayerEdge {from:string;to:string;kind:'agent'|'recorded'}
interface Props {
  layout:MemoryLayout
  detail:boolean
  selected?:string
  selection:Set<string>
  matched?:Set<string>
  layers:LayerEdge[]
  pick:(point:MapPoint,multiple?:boolean)=>void
  open:(point:MapPoint)=>void
  back:()=>void
  camera:React.MutableRefObject<Camera>
}
const colors=['#55e3c1','#83baff','#dc9aff','#ffab68','#ff82af','#b8db72','#88ddff','#ffee9d']
const cool=['#b7fff0','#9af9e8','#84e9e2','#75d8de','#76c7db','#73b8d4','#70a9cb','#719cc6']
const month=new Intl.DateTimeFormat(undefined,{month:'short',year:'numeric'})
const tint=(group:number)=>group<0?'#86ced4':colors[group%colors.length]!
const identity={x:0,y:0,zoom:1}
const clamp=(v:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,v))
const sprites=new Map<string,HTMLCanvasElement>()
function light(color:string,dot=false){
  const key=dot?color+'-dot':color
  let sprite=sprites.get(key)
  if(sprite)return sprite
  sprite=document.createElement('canvas')
  sprite.width=sprite.height=72
  const ctx=sprite.getContext('2d')!
  const g=ctx.createRadialGradient(36,36,0,36,36,36)
  for(const [n,a] of [[0,'ff'],[.14,'ea'],[.32,'38'],[.62,'0f'],[1,'00']] as const)g.addColorStop(n,color+a)
  ctx.fillStyle=g;ctx.fillRect(0,0,72,72)
  if(dot){
    ctx.fillStyle=color
    ctx.beginPath();ctx.arc(36,36,12,0,Math.PI*2);ctx.fill()
  }
  sprites.set(key,sprite)
  return sprite
}

function bounds(layout:MemoryLayout,size:Size,detail:boolean){
  let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity
  for(const p of layout.points){
    left=Math.min(left,p.x);right=Math.max(right,p.x);top=Math.min(top,p.y);bottom=Math.max(bottom,p.y)
  }
  if(!layout.points.length)return {x:0,y:0,scale:1}
  const scale=Math.min(layout.reply?3.5:layout.points.length<=8?8:detail?3:4,Math.max(size.width-110,60)/Math.max(1,right-left),
    Math.max(size.height-85,50)/Math.max(1,bottom-top))
  return {x:(left+right)/2,y:(top+bottom)/2,scale}
}
type CanvasPoint={x:number;y:number;p:MapPoint}
function transform(layout:MemoryLayout,size:Size,camera:Camera,detail:boolean){
  const fit=bounds(layout,size,detail),s=fit.scale*camera.zoom
  const x=size.width/2+camera.x-fit.x*s,y=size.height/2+camera.y-fit.y*s
  const points=new Map(layout.points.map(p=>[p.id,{p,x:p.x*s+x,y:p.y*s+y}]))
  return {points,x,y,s}
}
type Drawing=Pick<Props,'layout'|'selected'|'matched'|'detail'|'selection'|'layers'>
function paint(canvas:HTMLCanvasElement,props:Drawing,size:Size,camera:Camera,hover?:string){
  const {layout,selected,matched,detail,selection,layers}=props
  const {width:w,height:h}=size
  const ratio=Math.min(2,window.devicePixelRatio||1)
  if(canvas.width!==Math.round(w*ratio)||canvas.height!==Math.round(h*ratio)){
    canvas.width=Math.round(w*ratio);canvas.height=Math.round(h*ratio)
  }
  const ctx=canvas.getContext('2d')!
  ctx.setTransform(ratio,0,0,ratio,0,0)
  ctx.clearRect(0,0,w,h)
  const {points,x,y,s}=transform(layout,size,camera,detail)
  const dense=points.size>600&&camera.zoom<2
  const scale=clamp(Math.sqrt(s),.34,2)
  const focus=hover??selected
  const linked=new Set<string>()
  const guides:{x:number;y:number;text:string}[]=[]
  const labels:{x:number;y:number;width:number}[]=[]
  // Check label clearance against only the visible rows it could cover.
  // Scanning every dot for every candidate stalls zoom on large archives.
  const rows=new Map<number,CanvasPoint[]>()
  function label(text:string,cx:number,cy:number,color:string,force=false,spread=false){
    if(cx<0||cx>w||cy<11||cy>h-11||w<=16)return
    const shown=text.replace(/\s+/g,' ').trim()
    const len=force?40:23
    const short=shown.length>len?shown.slice(0,len)+'…':shown
    ctx.font=(force?'600 ':'500 ')+'12px "Geist Variable", sans-serif'
    const width=Math.min(w-16,ctx.measureText(short).width+16)
    const ax=clamp(cx-width/2,6,w-width-6)
    const gap=spread?Math.min(58,h/8):25
    if(!force&&labels.some(l=>Math.abs(l.y-cy)<gap&&ax+width+gap/3>l.x&&ax<l.x+l.width+gap/3))return
    const clear=(y:number)=>{
      if(y<12||y>h-12||ax<54&&y>h-114)return false
      const row=Math.floor(y/32)
      for(let i=row-1;i<=row+1;i++){
        for(const pt of rows.get(i)??[]){
          if(Math.abs(pt.y-y)<(detail?27:19)&&pt.x>ax-12&&pt.x<ax+width+12)return false
        }
      }
      return true
    }
    if(!force&&!clear(cy))return
    if(force&&!clear(cy)){
      const center=focus&&points.get(focus)
      if(center)cy=[-31,31,-53,53,-79,79].map(d=>center.y+d).find(clear)??cy
    }
    labels.push({x:ax,y:cy,width})
    ctx.fillStyle='#041a24e8'
    ctx.beginPath();ctx.roundRect(ax,cy-11,width,22,5);ctx.fill()
    ctx.fillStyle=color;ctx.textAlign='center';ctx.textBaseline='middle'
    ctx.fillText(short,ax+width/2,cy+.5,width-9)
  }
  function inside(p:CanvasPoint,d=15){return p.x>=-d&&p.x<=w+d&&p.y>=-d&&p.y<=h+d}
  for(const g of layout.groups){
    const cx=x+g.x*s,cy=y+g.y*s,r=Math.max(6,g.radius*s*1.28)
    if(cx+r<0||cx-r>w||cy+r<0||cy-r>h)continue
    const grad=ctx.createRadialGradient(cx,cy,0,cx,cy,r)
    grad.addColorStop(0,tint(g.id)+(g.id<0?'0c':'1e'))
    grad.addColorStop(1,tint(g.id)+'00')
    ctx.fillStyle=grad;ctx.fillRect(cx-r,cy-r,r*2,r*2)
    if(!detail&&g.id<0&&g.members.length>=60&&r>150){
      // Ungrouped dots are sorted by latest visible message, with radius
      // proportional to sqrt(rank). Label only dates from that ordering.
      ctx.strokeStyle='#98d8ea55';ctx.lineWidth=.85
      ctx.setLineDash([2,4])
      const used=new Set<string>()
      for(const f of [.17,.43,.69,.96]){
        const at=points.get(g.members[Math.floor(g.members.length*f*f)]!)?.p.at
        if(!at)continue
        const text=month.format(at)
        if(used.has(text))continue
        used.add(text)
        const radius=g.radius*s*.94*f
        ctx.beginPath();ctx.arc(cx,cy,radius,0,Math.PI*2);ctx.stroke()
        const right=Math.min(w-51,cx+g.radius*s+63)
        const top=cy-radius
        if(top<12||top>h-14||right<cx+78||matched?.size)continue
        ctx.beginPath();ctx.moveTo(cx,top);ctx.lineTo(right-39,top);ctx.stroke()
        guides.push({x:right,y:top,text})
      }
      ctx.setLineDash([])
    }
  }
  ctx.lineCap='round'
  function line(from:string,to:string,color:string,width:number,dash:number[]=[]){
    const a=points.get(from),b=points.get(to)
    if(!a||!b||a.x<0&&b.x<0||a.x>w&&b.x>w||a.y<0&&b.y<0||a.y>h&&b.y>h)return
    ctx.beginPath();ctx.moveTo(a.x,a.y);ctx.strokeStyle=color;ctx.lineWidth=width;ctx.setLineDash(dash)
    if(layout.reply)ctx.bezierCurveTo((a.x+b.x)/2,a.y,(a.x+b.x)/2,b.y,b.x,b.y)
    else if(dash.length)ctx.quadraticCurveTo((a.x+b.x)/2+(a.y-b.y)*.14,(a.y+b.y)/2+(b.x-a.x)*.14,b.x,b.y)
    else ctx.lineTo(b.x,b.y)
    ctx.stroke()
  }
  // Batch the background web by color at overview scale. Keep the focused
  // links and the recorded / suggested overlays individually styled.
  const paths=new Map<string,Path2D>()
  for(const e of layout.edges){
    const hot=e.from===focus||e.to===focus
    if(hot){linked.add(e.to);linked.add(e.from)}
    const a=points.get(e.from)!,from=a.p
    if(dense&&!hot){
      const b=points.get(e.to)!
      if(a.x<0&&b.x<0||a.x>w&&b.x>w||a.y<0&&b.y<0||a.y>h&&b.y>h)continue
      const color=tint(from.group)
      let path=paths.get(color)
      if(!path){path=new Path2D();paths.set(color,path)}
      path.moveTo(a.x,a.y);path.lineTo(b.x,b.y)
      continue
    }
    ctx.globalAlpha=hot ? .95 : layout.reply ? .66 : (matched?.size||focus) ? detail ? .24 : .1 : .18+.34*e.score
    line(e.from,e.to,hot?'#dcfff9':layout.reply?'#96c6e9':tint(from.group),hot?1.9:layout.reply?1.35:.85)
  }
  if(paths.size){
    ctx.globalAlpha=matched?.size||focus ? .1 : .32
    ctx.lineWidth=.65
    for(const [color,path] of paths){ctx.strokeStyle=color;ctx.stroke(path)}
  }
  ctx.globalAlpha=1
  for(const edge of layers){
    const hot=edge.from===focus||edge.to===focus
    if(hot){linked.add(edge.from);linked.add(edge.to)}
    ctx.globalAlpha=hot ? 1 : focus ? .22 : dense ? .44 : .8
    line(edge.from,edge.to,edge.kind==='agent'?'#ffba77':'#c5a5ff',hot?2.2:dense?1:1.6,edge.kind==='agent'?[5,4]:[2,4])
  }
  ctx.globalAlpha=1
  ctx.setLineDash([])
  const radius=(p:MapPoint)=>detail?clamp(6.6*scale,2,12):
    clamp((1.3+Math.log2(1+p.count)*.55)*scale*(dense&&p.group>=0 ? .65 : 1),.8,10)
  let loose=0
  for(const pt of points.values()){
    const shade=pt.p.group<0&&!detail&&layout.ungrouped>=60?cool[Math.floor(loose++*cool.length/layout.ungrouped)]:undefined
    if(!inside(pt))continue
    const row=Math.floor(pt.y/32)
    const bucket=rows.get(row)
    if(bucket)bucket.push(pt)
    else rows.set(row,[pt])
    const {p,x:cx,y:cy}=pt
    const picked=p.id===focus||p.id===selected||selection.has(p.id),match=matched?.has(p.id)
    const color=match?'#ffdb8d':p.other?'#c4b1fe':shade??tint(p.group)
    const r=radius(p)*(picked?1.25:1),d=r*(picked||match?detail?9:13:dense?6:8)
    ctx.globalAlpha=picked||match||linked.has(p.id)?1:matched?.size ? detail ? .54 : .22 : focus ? .63 : .89
    const sprite=dense&&!picked&&!match
    ctx.drawImage(light(color,sprite),cx-d/2,cy-d/2,d,d)
    if(!sprite){
      ctx.beginPath();ctx.arc(cx,cy,r,0,Math.PI*2)
      ctx.fillStyle=picked?'#ffffff':color;ctx.fill()
    }
    if(!detail&&!picked&&p.group>=0&&layout.groups[p.group]?.members[0]===p.id){
      ctx.fillStyle='#fff'
      ctx.beginPath();ctx.arc(cx,cy,r*.72,0,Math.PI*2);ctx.fill()
    }
    if(picked||match||p.other){
      ctx.lineWidth=picked?1.85:1.1;ctx.strokeStyle=picked?'#f4fffd':color
      ctx.beginPath();ctx.arc(cx,cy,r+(picked?4:2.8),0,Math.PI*2);ctx.stroke()
    }
    if(p.ordinal!=null&&r>7.4&&p.ordinal<1000){
      ctx.font='bold '+(p.ordinal<100?11:9)+'px sans-serif';ctx.fillStyle='#06202b'
      ctx.textBaseline='middle';ctx.textAlign='center';ctx.fillText(String(p.ordinal),cx,cy+.5)
    }
  }
  ctx.globalAlpha=1
  const selectedPoint=focus&&points.get(focus)
  if(selectedPoint&&inside(selectedPoint))label(selectedPoint.p.title,selectedPoint.x,selectedPoint.y>53?selectedPoint.y-29:selectedPoint.y+29,'#fff',true)
  for(const guide of guides)label(guide.text,guide.x,guide.y,'#adcfdb')
  // At close range transition to individual titles. Group radii describe
  // the initial layout and can be much larger than the settled point cloud.
  if(!detail&&!matched?.size&&camera.zoom<2&&points.size>24){
    const limit=clamp(Math.floor(w*h/38000),3,12)
    for(const g of layout.groups){
      if(labels.length>=limit)break
      if(g.id<0&&layout.groups.length===1||g.members.length<3)continue
      const cx=x+g.x*s
      if(cx<15||cx>w-15||g.members[0]===focus)continue
      let top=Infinity
      for(const id of g.members)top=Math.min(top,points.get(id)!.y)
      if(top<30||top>h)continue
      label(g.label,cx,Math.max(14,top-22),tint(g.id),false,points.size>60)
    }
  }
  if(!detail&&points.size<=24||camera.zoom>=2||detail&&points.size<20||matched&&matched.size<=8){
    for(const pt of points.values()){
      if(labels.length>38)break
      if(matched?.size&&!matched.has(pt.p.id)&&points.size>24)continue
      if(pt.p.id!==focus&&inside(pt,0))label(pt.p.title,pt.x,pt.y+(detail?31:24),pt.p.other?'#dacaff':'#cde2e6')
    }
  }
  return points
}

export function MemorySky(props:Props){
  const {layout,selected,camera,detail,matched,selection,layers}=props
  const ref=useRef<HTMLCanvasElement>(null)
  const points=useRef(new Map<string,CanvasPoint>())
  const [size,resize]=useState({width:0,height:0})
  const [hover,over]=useState<string>()
  const [frame,render]=useState(0)
  const drag=useRef<{x:number;y:number;start:Camera;moved:boolean}|null>(null)
  const draw=useMemo(()=>()=>{
    if(ref.current&&size.width&&size.height)
      points.current=paint(ref.current,{layout,selected,detail,matched,selection,layers},size,camera.current,hover)
  },[layout,selected,detail,matched,selection,layers,size,camera,hover])
  useLayoutEffect(()=>{
    const node=ref.current!
    const watcher=new ResizeObserver(entries=>{
      const {width,height}=entries[0]!.contentRect
      resize({width,height})
    })
    watcher.observe(node)
    return ()=>watcher.disconnect()
  },[])
  useLayoutEffect(()=>{
    const token=requestAnimationFrame(draw)
    return ()=>cancelAnimationFrame(token)
  },[frame,draw])
  function nearest(x:number,y:number,limit=16){
    let best:MapPoint|undefined,dist=limit*limit
    for(const pt of points.current.values()){
      const d=(pt.x-x)**2+(pt.y-y)**2
      if(d<dist){dist=d;best=pt.p}
    }
    return best
  }
  function pan(next:Camera){camera.current=next;render(n=>n+1)}
  const magnify=(factor:number,cx?:number,cy?:number)=>{
    const old=camera.current
    const chosen=selected?points.current.get(selected):undefined
    const x=cx??chosen?.x??size.width/2,y=cy??chosen?.y??size.height/2
    // Dense neighborhoods need room to separate before the wheel opens a
    // message view. The toolbar can always zoom in on an explicit choice.
    if(!detail&&factor>1){
      if(cx==null&&chosen){props.open(chosen.p);return}
      const threshold=clamp(Math.sqrt(layout.points.length/90),2.5,8)
      const point=cx==null?undefined:nearest(x,y,12)
      if(point&&old.zoom*factor>=(point.id===selected?2.5:threshold)){props.open(point);return}
    }
    if(detail&&factor<1&&old.zoom<=1){props.back();return}
    const zoom=clamp(old.zoom*factor,.55,20)
    const dx=x-size.width/2,dy=y-size.height/2
    pan({zoom,x:dx-(dx-old.x)*zoom/old.zoom,y:dy-(dy-old.y)*zoom/old.zoom})
  }
  useEffect(()=>{
    const node=ref.current!
    function wheel(e:WheelEvent){
      const box=node.getBoundingClientRect()
      e.preventDefault()
      magnify(Math.exp(-clamp(e.deltaY,-125,125)*.0035),e.clientX-box.left,e.clientY-box.top)
    }
    node.addEventListener('wheel',wheel,{passive:false})
    return ()=>node.removeEventListener('wheel',wheel)
  })
  useLayoutEffect(()=>{
    if(!selected||!size.width)return
    const point=transform(layout,size,camera.current,detail).points.get(selected)
    if(point&&(point.x<14||point.x>size.width-14||point.y<20||point.y>size.height-20)){
      pan({...camera.current,x:camera.current.x+size.width/2-point.x,y:camera.current.y+size.height/2-point.y})
    }
  },[selected,layout,size,camera,detail])
  return <div className="mem-sky">
    <canvas tabIndex={0} ref={ref} aria-label={detail?'Message map':'Conversation map'}
      aria-description="Use arrow keys to move, Enter to explore, plus and minus to zoom, and Home to fit the map."
      data-points={layout.points.length} data-ungrouped={layout.ungrouped} data-lines={layout.edges.length}
      data-stored-lines={layout.recorded.length}
      data-zoom={camera.current.zoom.toFixed(2)} data-hover={!!hover}
      onPointerDown={e=>{
        if(e.button!==0)return
        drag.current={x:e.clientX,y:e.clientY,start:camera.current,moved:false}
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={e=>{
        const d=drag.current
        if(d){
          const dx=e.clientX-d.x,dy=e.clientY-d.y
          if(!d.moved&&Math.hypot(dx,dy)<4)return
          d.moved=true
          pan({...d.start,x:d.start.x+dx,y:d.start.y+dy});over(undefined)
        }else over(nearest(e.nativeEvent.offsetX,e.nativeEvent.offsetY)?.id)
      }}
      onPointerLeave={()=>over(undefined)}
      onPointerCancel={()=>{drag.current=null}}
      onPointerUp={e=>{
        const d=drag.current
        drag.current=null
        if(!d||d.moved)return
        const point=nearest(e.nativeEvent.offsetX,e.nativeEvent.offsetY)
        if(point)props.pick(point,e.ctrlKey||e.metaKey||e.shiftKey)
      }}
      onDoubleClick={e=>{
        const point=nearest(e.nativeEvent.offsetX,e.nativeEvent.offsetY)
        if(point)props.open(point)
      }}
      onKeyDown={e=>{
        if(e.key==='Home')pan(identity)
        else if(['+','='].includes(e.key))magnify(1.5)
        else if(e.key==='-')magnify(1/1.5)
        else if(e.key==='Backspace'&&detail)props.back()
        else if(layout.points.length){
          const i=layout.points.findIndex(p=>p.id===selected)
          const forward=e.key==='ArrowRight'||e.key==='ArrowDown'
          if(forward||e.key==='ArrowLeft'||e.key==='ArrowUp'){
            props.pick(layout.points[clamp(i+(forward?1:-1),0,layout.points.length-1)]!,e.shiftKey)
          }else if(e.key==='Enter')props.open(layout.points[Math.max(0,i)]!)
          else return
        }else return
        e.preventDefault()
      }}/>
    <div className="sky-controls">
      <button aria-label="Zoom in" title="Zoom in" onClick={()=>magnify(1.55)}><Plus/></button>
      <button aria-label="Zoom out" title="Zoom out" onClick={()=>magnify(1/1.55)}><Minus/></button>
      <button aria-label="Fit map" title="Fit map" onClick={()=>pan(identity)}><Maximize2/></button>
    </div>
  </div>
}
