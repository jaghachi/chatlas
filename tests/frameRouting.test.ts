import test from 'node:test'
import assert from 'node:assert/strict'
import type { CardRevision } from '../src/core/graph'
import { frameRouting, checkFrameLink, portMismatch } from '../src/renderer/src/components/frameRouting'
import type { Wire } from '../src/renderer/src/components/useCanvas'

const frames=new Map([['outer',['inner']],['inner',['a','b']]])
const wire=(source:string,target:string)=>({source,target,id:source+'-'+target,kind:'context' as const,enabled:true})
const instruction:CardRevision={
  kind:'instruction',id:'card',title:'User instruction',body:'Test',trusted:true,
  revision:4,createdAt:0,updatedAt:0,author:'Owner',sources:[]
}
const items=new Map([[instruction.id,instruction]])

test('frame inputs preserve order and revisions without forwarding draft-specific instruction permission',()=>{
  const wires:Wire[]=[
    {...wire('card','outer'),ref:{id:'card',revision:2,fixed:true,instruction:true}},
    {...wire('other','outer'),enabled:false},
    {...wire('navigation','outer'),kind:'reference'},
    wire('message','outer'),wire('outer','inner'),wire('card','inner'),
    wire('inner','a'),wire('a','b'),wire('b','inner'),wire('inner','outer')
  ]
  const resolve=frameRouting(frames,wires,items)
  const pulled=resolve(wire('inner','a'))
  assert.deepEqual(pulled.map(s=>s.source),['card','message'])
  assert.deepEqual(pulled[0]?.ref,{id:'card',revision:2,fixed:true})
  assert.deepEqual(resolve(wire('outer','destination')).map(s=>s.source),['b'])
  const disconnected=frameRouting(frames,wires.filter(s=>s.source!=='b'),items)
  assert.deepEqual(disconnected(wire('outer','destination')),[])
})

test('a valid internal chain is independent of the order of wiring, and feedback through a frame is blocked',()=>{
  const wires=[wire('outside','inner'),wire('inner','a'),wire('b','inner'),wire('inner','destination')]
  assert.equal(checkFrameLink(wire('a','b'),frames,wires,items),'')
  assert.match(checkFrameLink(wire('a','inner'),frames,wires,items),/output/)
  wires.push(wire('a','b'))
  assert.match(checkFrameLink(wire('destination','outside'),frames,wires,items),/cycle/)
  assert.ok(portMismatch(wire('inner','a'),frames,'out'))
  assert.ok(portMismatch(wire('outside','inner'),frames,null,'publish'))
  assert.equal(portMismatch(wire('outer','inner'),frames,'pull','in'),'')
  assert.equal(portMismatch(wire('inner','outer'),frames,'out','publish'),'')
})
