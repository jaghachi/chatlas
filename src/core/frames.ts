import type { Geometry } from './graph'

export const maxFrameSize = 1_000_000
const inset = { left:36, right:36, top:96, bottom:72 }
const minimum = { width:400, height:240 }
const epsilon = 1e-7

// The title bar, ports and resize handles stay clear of a member at any edge.
export function frameInside(box:Geometry):Geometry {
  return { x:box.x+inset.left, y:box.y+inset.top,
    width:box.width-inset.left-inset.right, height:box.height-inset.top-inset.bottom }
}

// Preserve a manually enlarged window as its contents change size. Avoid
// accumulating sub-pixel growth after moving the whole group at a low zoom.
export function fitFrame(box:Geometry, members:readonly Geometry[]):Geometry {
  let {x,y}=box
  let right=x+box.width, bottom=y+box.height
  for(const child of members) {
    x=Math.min(x,child.x-inset.left)
    y=Math.min(y,child.y-inset.top)
    right=Math.max(right,child.x+child.width+inset.right)
    bottom=Math.max(bottom,child.y+child.height+inset.bottom)
  }
  if(box.x-x<epsilon && box.y-y<epsilon && right-box.x-box.width<epsilon && bottom-box.y-box.height<epsilon) return box
  return {x,y,width:right-x,height:bottom-y}
}

// Seed the bounds at a member so a previous editor or viewport location
// can't affect the result. Leave room to drag immediately in every direction.
export function frameAround(boxes:readonly Geometry[]):Geometry {
  if(!boxes.length) return {x:0,y:0,...minimum}
  const {x,y,width,height}=fitFrame(boxes[0]!,boxes)
  return { x:x-20,y:y-24,width:Math.max(minimum.width,width+40),height:Math.max(minimum.height,height+72) }
}

const margins=()=>({left:Infinity,top:Infinity,right:Infinity,bottom:Infinity})
type Side=keyof ReturnType<typeof margins>
const clamp=(value:number,min:number,max:number)=>Math.max(min,Math.min(max,value))

// Measure only boundaries crossed by the gesture. A moving frame carries
// its descendants, while a resized frame leaves all of them in place.
export function frameConstraints(frames:ReadonlyMap<string,readonly string[]> | undefined,
  moving:{has(id:string):boolean}, boxFor:(id:string)=>Geometry|undefined) {
  const inward=margins(),outward=margins()
  for(const [id,members] of frames ?? []) {
    const frame=boxFor(id)
    if(!frame) continue
    const inside=frameInside(frame)
    const movingFrame=moving.has(id)
    const space=movingFrame?inward:outward
    for(const key of members) {
      if(movingFrame===moving.has(key)) continue
      const child=boxFor(key)
      if(!child) continue
      space.left=Math.min(space.left,Math.max(0,child.x-inside.x))
      space.top=Math.min(space.top,Math.max(0,child.y-inside.y))
      space.right=Math.min(space.right,Math.max(0,inside.x+inside.width-child.x-child.width))
      space.bottom=Math.min(space.bottom,Math.max(0,inside.y+inside.height-child.y-child.height))
    }
  }
  return {
    move(dx:number,dy:number) {
      return { x:clamp(dx,-outward.left,outward.right), y:clamp(dy,-outward.top,outward.bottom) }
    },
    resize(side:Side,length:number,delta:number,isFrame:boolean,minimumLength:number) {
      const horizontal=side==='left' || side==='right'
      const min=isFrame ? (horizontal?minimum.width:minimum.height) : minimumLength
      const lower=Math.max(min,length-inward[side])
      const upper=Math.min(isFrame?maxFrameSize:2400,length+outward[side])
      // The view stores integer sizes. An auto-sized message can be smaller
      // than the manual minimum, so leave it automatic if it cannot fit.
      const limit=isFrame ? upper : Math.floor(upper+epsilon)
      if(lower>limit) return undefined
      return clamp(Math.round(length+delta),lower,limit)
    }
  }
}
