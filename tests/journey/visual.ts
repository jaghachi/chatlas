import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { refOf,type GraphEdit,type Link } from '../../src/core/graph'
import { button } from '../harness'
import { linkCards,rewire,settleCanvas,sliceEdges } from '../gestures'
import { request } from '../helpers'
import { fit,type Branches,type LocalService } from './branches'
import { fixture } from './fixture'
import { call } from './source'

export async function visual(t:TestContext,s:Branches,service:LocalService) {
  const {a1,a2,u1,u2,u3,id,session:{page,db}}=s
  const current=()=>call(page,'activityGraph',id)
  const edit=async (edit:GraphEdit)=>call(page,'graph',{conversationId:id,expected:(await current()).revision,edit})
  const links=()=>JSON.parse(String(db.prepare('SELECT data FROM graph_states WHERE conversationId=?').get(id)!.data)).links as Link[]
  const relations=()=>db.prepare('SELECT id,parentId FROM messages WHERE conversationId=? ORDER BY ordinal').all(id)
  const before=relations()
  const calls=service.requests.length
  for(const source of [u1,a1,u2]) await linkCards(page,source,u3)
  await button(page,'Context connections').click()
  await settleCanvas(page)
  const first=links()[0]!
  await rewire(page,first.id,s.messages[3]!.id)
  const saved=links()
  assert.equal(saved.length,fixture.graph.cutEditableLinks)
  assert.equal(saved.find(l=>l.id===first.id)?.source,s.messages[3]!.id)
  await assert.rejects(edit({op:'wire',id:first.id,link:{kind:'context',source:a1,target:u3,enabled:true,order:0}}),{issue:'duplicate'})
  assert.deepEqual(links(),saved)
  const stroke=[...saved.map(e=>e.id),'edge-'+a1]
  await sliceEdges(page,stroke,true)
  assert.deepEqual(links(),saved)
  await sliceEdges(page,stroke,false)
  await t.waitFor(()=>assert.equal(links().length,0))
  await page.locator('.graph-bar').getByRole('button',{name:'Undo'}).click()
  await t.waitFor(()=>assert.deepEqual(links(),saved))
  assert.deepEqual(relations(),before)
  await button(page,'Context connections').click()
  await page.locator('textarea').fill('Preview approved path')
  assert.ok(await page.getByLabel('Include node 1',{exact:true}).isChecked())
  assert.ok(await page.getByLabel('Include node 2',{exact:true}).isChecked())
  assert.ok(!await page.getByLabel('Include node 5',{exact:true}).isChecked())
  const estimate=Number(await page.getByRole('meter').getAttribute('aria-valuenow'))
  await button(page,'Preview context').click()
  const dialog=page.getByRole('dialog',{name:'Preview context'})
  await dialog.waitFor()
  assert.ok((await dialog.innerText()).includes('Estimated input ≤ '+estimate.toLocaleString()+' tokens'))
  assert.ok(!(await dialog.innerText()).includes(fixture.markers.siblingOnly))
  await button(page,'Close preview').click()
  await page.locator('textarea').fill('')
  assert.equal(service.requests.length,calls)
  t.diagnostic('E2E-01b · invalid rewire, cancel, protected edges, undo, meter and preview')
  await edit({op:'cut',ids:saved.map(e=>e.id)})
  const box={x:-540,y:0,width:360,height:244}
  const note=async(title:string,body:string,x:number)=>(await edit({op:'create',kind:'note',title,body,box:{...box,x}})).materials.at(-1)!
  const n1=await note('N1','RAW_N1_FIELD',-500)
  const n2=await note('N2',fixture.graph.unselectedMaterial,-950)
  const raw=[s.messages[1]!.text,fixture.markers.siblingOnly,n1.body]
  const references=[s.messages[1]!,s.messages[4]!,n1].map(refOf)
  const preview=await call(page,'synthesis',{conversationId:id,method:'model',profileId:'ollama',model:'test:1',
    operation:'Synthesize',sources:references})
  assert.equal(preview.originals.length,3)
  assert.ok(!JSON.stringify(preview.originals).includes(n2.body))
  service.respond=()=> 'Initial draft for review'
  const review=await call(page,'generateCard',{stamp:preview.stamp,confirmed:true})
  assert.equal(review.result,'Initial draft for review')
  const batches=service.requests.slice(calls)
  assert.equal(batches.length,1)
  for(const text of raw) assert.ok(JSON.stringify(batches).includes(text))
  assert.ok(!JSON.stringify(batches).includes(n2.body))
  const graph=await call(page,'saveCard',{stamp:preview.stamp,title:'S1',text:fixture.graph.editedTextMarker,box:{...box,y:400}})
  const summary=graph.materials.find(c=>c.title==='S1')!
  assert.equal(summary.original,review.result)
  assert.deepEqual(summary.sources,references)
  assert.equal(service.requests.length,calls+1)
  assert.deepEqual((await call(page,'open',id)).messages,s.messages)
  assert.equal((await call(page,'revision',{conversationId:id,source:refOf(n1)})).body,n1.body)
  const clean={...request(id,null,'Use the reviewed decision.'),materials:[refOf(summary)]}
  const plan=await call(page,'preview',clean)
  assert.equal(plan.messages.filter(m=>m.content.includes(fixture.graph.editedTextMarker)).length,1)
  service.respond=()=> 'Historical response'
  const original=await call(page,'start',{...clean,stamp:plan.stamp,operationId:randomUUID()})
  await t.waitFor(()=>assert.equal(db.prepare('SELECT status FROM messages WHERE id=?').get(original.answerId)?.status,'completed'))
  const wire=JSON.stringify(service.requests.at(-1)!.messages)
  for(const text of [n1.body,n2.body,fixture.markers.siblingOnly]) assert.ok(!wire.includes(text))
  assert.equal(wire.split(fixture.graph.editedTextMarker).length,2)
  t.diagnostic('E2E-01c · selected originals, edited result and isolated root')
  const record=()=>call(page,'sent',{conversationId:id,answerId:original.answerId})
  const frozen=await record()
  const changed=await edit({op:'revise',id:n1.id,title:'N1',body:'RAW_N1_REVISED'})
  assert.deepEqual(Object.keys(changed.stale).sort(),[summary.id,original.answerId].sort())
  assert.deepEqual(await record(),frozen)
  const planReplay=()=>call(page,'planRefresh',{conversationId:id,ids:[original.answerId,summary.id]})
  const cancelled=await planReplay()
  await call(page,'cancelRefresh',cancelled.stamp)
  await assert.rejects(call(page,'runRefresh',{stamp:cancelled.stamp,confirmed:true}),{issue:'consent'})
  assert.equal(service.requests.length,calls+2)
  const authorized=await planReplay()
  assert.deepEqual(authorized.steps.map(s=>s.id),[summary.id,original.answerId])
  service.respond=messages=>JSON.stringify(messages).includes('RAW_N1_REVISED')?'Revised synthesis':'New response'
  const result=await call(page,'runRefresh',{stamp:authorized.stamp,confirmed:true})
  assert.ok(result.every(step=>step.output && !step.issue))
  assert.equal(service.requests.length,calls+4)
  assert.ok(JSON.stringify(service.requests.at(-2)).includes('RAW_N1_REVISED'))
  assert.ok(JSON.stringify(service.requests.at(-1)).includes('Revised synthesis'))
  for(const req of service.requests.slice(calls)) {
    assert.ok(!JSON.stringify(req).includes(n2.body))
    if(JSON.stringify(req).includes(fixture.markers.siblingOnly)) assert.ok(JSON.stringify(req).includes('RAW_N1'))
  }
  assert.deepEqual(await record(),frozen)
  assert.notEqual(result[1]!.output!.id,original.answerId)
  assert.equal(db.prepare('SELECT text FROM messages WHERE id=?').get(original.answerId)?.text,'Historical response')
  await call(page,'select',{conversationId:id,messageId:a1})
  await page.reload()
  await page.getByRole('meter').waitFor()
  await fit(page)
  const restored=await call(page,'open',id)
  assert.deepEqual(restored.graph!.links,[])
  const reset=await call(page,'preview',request(id,a1,'Path only'))
  assert.deepEqual(reset.messages.map(m=>m.content),[s.question,'A1','Path only'])
  await call(page,'decline',reset.stamp)
  t.diagnostic('E2E-01d · historical inputs, stale descendants, replay and clean path')
  return {n1,n2,summary,original,frozen,a2}
}
