import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { Connections,type Provider } from '../../src/core/connections'
import { refOf,type CardRevision } from '../../src/core/graph'
import { Replay } from '../../src/core/replay'
import { Synthesis } from '../../src/core/synthesis'
import { Turns } from '../../src/core/turns'
import { request,route,temporary } from '../helpers'
import { disk,generator,Samples } from './samples'

test('reviewed summaries, cache checks, edit, save, cancellation and a shared dependency',async t=>{
  const {store,id,filename}=temporary(t)
  const data=new Samples('review')
  let calls=0
  const provider:Provider={
    async models(){return [route.model]},
    async inspect(){return route},
    async *stream(_route,_messages,signal) {
      const i=++calls
      const start=performance.now()
      await delay(15,undefined,{signal})
      data.since('providerDelay',start)
      yield {kind:'text',text:'Fixture '+i}
      yield {kind:'end',status:'completed'}
    }
  }
  const connections=new Connections(store,provider)
  const service=new Synthesis(store.graph,connections)
  const turns=new Turns(store,connections,()=>{})
  const box={x:40,y:40,width:366,height:230}
  const next=generator()
  const sources=Array.from({length:30},(_,i)=>store.graph.insert(id,i,{
    kind:'note',title:'Item '+i,body:('Datum '+Math.floor(next()*1000)+' ').repeat(i<2?4:160),sources:[]
  },box).materials.at(-1)!)
  const build=(cards:CardRevision[])=>({conversationId:id,profileId:route.profile.id,model:route.model,
    operation:'Synthesize' as const,method:'model' as const,sources:cards.map(refOf)})
  const review=async (key:string,rows:CardRevision[])=>{
    const input=build(rows)
    const cold=await data.during(key+'Plan',()=>service.preview(input))
    data.add(key+'Batches',cold.batches.length)
    const result=await data.during(key+'Generation',()=>service.generate(cold.stamp,true))
    assert.ok(result.result)
    const was=calls
    const ready=await data.during(key+'Reuse',()=>service.preview(input))
    assert.equal(ready.result,result.result)
    service.cancel(cold.stamp)
    const saved=data.timed(key+'Save',()=>service.save(ready.stamp,key,'Edited '+result.result,box))
    assert.equal(calls,was)
    const card=saved.materials.at(-1)!
    assert.equal(card.body,'Edited '+result.result)
    return card
  }
  try {
    data.node('initial')
    data.add('beforeBytes',disk(filename))
    await review('large',sources)
    data.node('large')
    const a=await review('small',sources.slice(0,2))
    const b=await review('left',[a])
    const c=await review('right',[a,sources[2]!])
    const d=await review('shared',[b,c])
    const input={...request(id),materials:[refOf(d)]}
    const original=await turns.start({...input,stamp:(await turns.preview(input)).stamp,operationId:randomUUID()})
    await t.waitFor(()=>assert.ok(!store.hasOpen(id)))
    const historic=store.graph.sent(id,original.answerId)!
    store.graph.edit({conversationId:id,expected:store.graph.head(id).revision,
      edit:{op:'revise',id:a.id,title:'Updated',body:'Authorized revision'}})
    const replay=new Replay(store,connections,turns,()=>{})
    const plan=()=>replay.plan({conversationId:id,ids:[original.answerId,d.id,b.id,c.id,b.id]})
    const before=calls
    const cancel=await plan()
    replay.cancel(cancel.stamp)
    await assert.rejects(replay.run(cancel.stamp,true),{issue:'consent'})
    assert.equal(calls,before)
    const ready=await data.during('replayPlan',plan)
    assert.deepEqual(ready.steps.map(s=>s.id),[b.id,c.id,d.id,original.answerId])
    const results=await data.during('replay',()=>replay.run(ready.stamp,true))
    assert.ok(results.every(x=>!x.issue))
    data.add('uniqueRecomputations',calls-before)
    assert.equal(calls-before,4)
    assert.deepEqual(store.graph.sent(id,original.answerId),historic)
    const large=await service.preview({...build(sources),operation:'Find contradictions'})
    const pending=service.generate(large.stamp,true)
    const start=performance.now()
    service.cancel(large.stamp)
    await assert.rejects(pending)
    data.since('cancel',start)
    assert.throws(()=>service.save(large.stamp,'Incomplete','No',box))
    data.node('final')
    data.add('finalBytes',disk(filename))
    data.finish()
  } finally {turns.shutdown()}
})
