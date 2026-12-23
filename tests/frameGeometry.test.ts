import assert from 'node:assert/strict'
import test from 'node:test'
import { fitFrame, frameAround, frameConstraints, frameInside, maxFrameSize } from '../src/core/frames'

const a={x:-320.5,y:90,width:500,height:300}
const b={x:450,y:380,width:480,height:260}
const frame=frameAround([a,b])
const outer=frameAround([frame])
const boxes=new Map(Object.entries({a,b,frame,outer}))
const frames=new Map([['outer',['frame']],['frame',['a','b']]])
const gesture=(...keys:string[])=>frameConstraints(frames,new Set(keys),key=>boxes.get(key))

test('framing preserves world coordinates and leaves room for members to move in every direction',()=>{
  assert.deepEqual(frameAround([b,a]),frame)
  const inside=frameInside(frame)
  for(const child of [a,b]) {
    assert.ok(child.x>inside.x && child.y>inside.y)
    assert.ok(child.x+child.width<inside.x+inside.width)
    assert.ok(child.y+child.height<inside.y+inside.height)
  }
  assert.equal(fitFrame(frame,[a,b]),frame)
  const grown=fitFrame(frame,[a,{...b,height:b.height+150}])
  assert.ok(grown.height>frame.height)
  assert.deepEqual(grown,{...frame,height:grown.height})
  assert.equal(fitFrame(grown,[a,b]),grown)
  assert.equal(fitFrame(grown,[]),grown)
})

test('member and multi-selection drags stop at the nearest boundary, including nested frames',()=>{
  const inside=frameInside(frame)
  assert.deepEqual(gesture('a').move(-10000,-10000),{x:inside.x-a.x,y:inside.y-a.y})
  assert.deepEqual(gesture('a').move(10000,10000),{
    x:inside.x+inside.width-a.x-a.width,y:inside.y+inside.height-a.y-a.height
  })
  const selection=gesture('a','b').move(10000,10000)
  assert.deepEqual(selection,gesture('b').move(10000,10000))
  assert.deepEqual(gesture('frame','a','b').move(-10000,10000),{
    x:frameInside(outer).x-frame.x,y:frameInside(outer).y+frameInside(outer).height-frame.y-frame.height
  })
  assert.deepEqual(gesture('outer','frame','a','b').move(7000,-400),{x:7000,y:-400})
})

test('all edge and corner resizes keep members inside and preserve space for the ports',()=>{
  const inner=frameInside(frame)
  const parent=frameInside(outer)
  const limits=gesture('frame')
  for(const [side,length,shrink,grow] of [
    ['left',frame.width,a.x-inner.x,frame.x-parent.x],
    ['right',frame.width,inner.x+inner.width-b.x-b.width,parent.x+parent.width-frame.x-frame.width],
    ['top',frame.height,a.y-inner.y,frame.y-parent.y],
    ['bottom',frame.height,inner.y+inner.height-b.y-b.height,parent.y+parent.height-frame.y-frame.height]
  ] as const) {
    assert.equal(limits.resize(side,length,-10000,true,0),length-shrink)
    assert.equal(limits.resize(side,length,10000,true,0),length+grow)
  }
  assert.equal(gesture('a').resize('left',a.width,10000,false,400),a.width+a.x-inner.x)
  assert.equal(gesture('a').resize('top',a.height,10000,false,164),a.height+a.y-inner.y)
  assert.equal(gesture('b').resize('right',b.width,10000,false,400),inner.x+inner.width-b.x)
  assert.equal(gesture('b').resize('bottom',b.height,10000,false,164),inner.y+inner.height-b.y)
  assert.equal(gesture('outer').resize('right',outer.width,6000,true,0),Math.round(outer.width+6000))
  assert.equal(gesture('outer').resize('left',outer.width,1e8,true,0),maxFrameSize)
})

test('automatic sizes stay valid when the available space is fractional or below the manual minimum',()=>{
  const inside=frameInside(frame)
  const short={...a,y:inside.y+2.2,height:140}
  const limits=frameConstraints(frames,new Set(['a']),key=>key==='a'?short:boxes.get(key))
  assert.equal(limits.resize('top',short.height,100,false,164),undefined)
  assert.equal(limits.resize('bottom',short.height,900,false,164),Math.floor(inside.y+inside.height-short.y))
  assert.equal(limits.resize('bottom',short.height,-100,false,164),164)
})
