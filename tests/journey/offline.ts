import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { localRequest } from '../../src/bridge/local'
import { refOf } from '../../src/core/graph'
import { request } from '../helpers'
import { desktop,button } from '../harness'
import { fit,type Branches,type LocalService } from './branches'
import { projectFile,type handoff,type CanvasResult,type Outcome } from './handoff'
import { fixture } from './fixture'
import { isolate,type Notes } from './sharing'
import { call } from './source'

export async function offline(t:TestContext,s:Branches,notes:Notes,canvas:CanvasResult,outcome:Outcome,
    hub:Awaited<ReturnType<typeof handoff>>,service:LocalService) {
  const {id,orchard:projectId,sample:{root}}=s
  const n=service.requests.length
  const {paired,workspace,original,record,profile}=hub
  service.offline=true
  service.respond=()=> 'Local after reconnect'
  s.session=await desktop(root)
  const {page}=s.session
  const host=await call(page,'execution',undefined)
  assert.equal(host.mode,'standalone')
  assert.equal(host.workspace,workspace)
  const offline=page.getByText('Can’t reach Ollama.',{exact:false})
  await offline.waitFor()
  await call(page,'removeKey',profile.id)
  const snapshot=await call(page,'open',id)
  assert.deepEqual(snapshot.messages,original.messages)
  assert.equal(snapshot.conversation.selectedId,original.conversation.selectedId)
  assert.deepEqual(await call(page,'debate',{conversationId:id,id:record.id}),record)
  await fit(page)
  await button(page,'Select message 2').press('Enter')
  const draft='What about offline field notes and local backup?'
  await page.fill('textarea',draft)
  assert.ok(await button(page,'Send').isDisabled())
  assert.equal(service.requests.length,n)
  await page.keyboard.press('Control+Shift+t')
  await button(page,'Timeline overview').press('Enter')
  await page.getByLabel('Filter timeline').fill(s.chosen)
  await button(page,'Locate').press('Enter')
  await button(page,'Return to view').click()
  await button(page,'Close timeline').click()
  assert.equal(await page.inputValue('textarea'),draft)
  service.offline=false
  await button(page,'Reconnect').click()
  await page.getByRole('meter').waitFor()
  assert.equal(await page.inputValue('textarea'),draft)
  assert.equal(service.requests.length,n)
  assert.equal(outcome.effects(),1)
  t.diagnostic('E2E-07 · history, saved debate, timeline and draft with hub stopped and loopback model offline')
  const plain=request(id,s.a1,draft)
  const review=await call(page,'preview',plain)
  assert.ok(review.messages.some(m=>m.content.includes(fixture.markers.projectDecision)))
  const fresh='ORCHARD_REVISED_ON_DEVICE'
  const change=(await call(page,'memory',{op:'correct',id:notes.decision.id,revision:notes.decision.revision,
    conversationId:notes.notes,scope:'project',kind:'decision',text:'Offline field notes local backup '+fresh,sources:[],accepted:true}))!
  assert.equal(change.revision,2)
  await assert.rejects(call(page,'start',{...plain,stamp:review.stamp,operationId:randomUUID()}),{issue:'changed'})
  const next=await call(page,'preview',plain)
  assert.equal(next.messages.filter(m=>m.content.includes(fresh)).length,1)
  assert.ok(!JSON.stringify(next).includes(fixture.markers.projectDecision))
  isolate(next)
  const excluded=await call(page,'preview',{...plain,recall:{exclude:[change.id]}})
  assert.ok(!JSON.stringify(excluded.messages).includes(fresh))
  await call(page,'decline',excluded.stamp)
  const selected={...plain,materials:[refOf(canvas.n2)]}
  const attached=await call(page,'preview',selected)
  assert.ok(JSON.stringify(attached).includes(fixture.graph.unselectedMaterial))
  const head=await call(page,'activityGraph',id)
  const changed=await call(page,'graph',{conversationId:id,expected:head.revision,edit:{op:'remove',id:canvas.n2.id}})
  assert.equal(changed.cards[canvas.n2.id],undefined)
  assert.ok(changed.activity.some(a=>a.action==='remove' && a.affected.includes(canvas.n2.id)))
  await assert.rejects(call(page,'start',{...selected,stamp:attached.stamp,operationId:randomUUID()}),{issue:'changed'})
  await call(page,'memory',{op:'forget',id:change.id,revision:change.revision,conversationId:notes.notes})
  await assert.rejects(call(page,'start',{...plain,stamp:next.stamp,operationId:randomUUID()}),{issue:'changed'})
  await call(page,'rebuild',undefined)
  assert.equal(service.requests.length,n)
  await s.session.close()
  s.session=await desktop(root)
  const {page:again,db}=s.session
  await again.getByRole('meter').waitFor()
  assert.equal((await call(again,'profiles',undefined)).find(p=>p.id===profile.id)?.available ?? false,false)
  assert.equal(db.prepare('SELECT credentialRef FROM profiles WHERE id=?').get(profile.id)?.credentialRef ?? null,null)
  await assert.rejects(localRequest(paired.ownerFile,paired.key,{op:'list'}))
  const state=await call(again,'toolState',{projectId})
  assert.ok(!state.clients.some(c=>c.id===paired.subject && c.enabled))
  assert.ok(!state.grants.some(g=>g.subject===paired.subject && g.enabled))
  assert.ok(state.audit.some(a=>a.subject===paired.subject && a.status==='success' && !a.text))
  assert.equal(state.approvals.length,0)
  const graph=await call(again,'activityGraph',id)
  const restored=await call(again,'preview',plain)
  const data=await projectFile(s,notes,'after-removal')
  for(const query of [fresh,fixture.graph.unselectedMaterial,fixture.markers.projectDecision,fixture.markers.revoked,
    fixture.markers.otherProject,fixture.markers.credential]) {
    assert.ok(!data.includes(query))
    assert.ok(!JSON.stringify([restored,graph.activity,state.audit]).includes(query))
    assert.equal((await call(again,'search',{query,projectId})).matches.length,0)
  }
  for(const id of [notes.retired.id,change.id]) {
    assert.equal(db.prepare('SELECT 1 ok FROM forgotten WHERE id=?').get(id)!.ok,1)
    assert.equal(db.prepare("SELECT 1 ok FROM deletion_log WHERE kind='memory' AND id=?").get(id)!.ok,1)
    assert.equal(db.prepare("SELECT * FROM memory WHERE id=? AND (text!='' OR status!='forgotten')").get(id),undefined)
  }
  assert.ok(!graph.materials.some(c=>c.id===canvas.n2.id))
  assert.deepEqual(await call(again,'sent',{conversationId:id,answerId:canvas.original.answerId}),canvas.frozen)
  assert.equal(service.requests.length,n)
  const attempt=await call(again,'start',{...plain,stamp:restored.stamp,operationId:randomUUID()})
  await t.waitFor(()=>assert.equal(db.prepare('SELECT text FROM messages WHERE id=? AND status=?')
    .get(attempt.answerId,'completed')?.text,'Local after reconnect'))
  assert.equal(service.requests.length,n+1)
  assert.deepEqual(service.requests.at(-1)!.messages.map(m=>m.content),[s.question,'A1',draft])
  assert.equal(outcome.effects(),1)
  t.diagnostic('E2E-08 · revision and removal invalidate reviews, restart preserves tombstones, limited audit and clean export')
}
