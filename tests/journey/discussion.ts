import assert from 'node:assert/strict'
import { existsSync,readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join,resolve } from 'node:path'
import type { TestContext } from 'node:test'
import { versionOf } from '../../src/core/agents'
import { privateInput } from '../../src/core/rounds'
import { button,desktop } from '../harness'
import { peerReply,task } from '../debateFixture'
import { fixture } from './fixture'
import { fit,type Branches,type LocalService } from './branches'
import { isolate } from './sharing'
import { call } from './source'

async function prepare(s:Branches) {
  const {session:{page},orchard:projectId}=s
  const agent=versionOf(await call(page,'revise',{op:'save',data:{kind:'agent',name:'Field reviewer',expertise:'Review field storage',
    tools:[],memory:'off',profileId:'ollama',model:'test:1'}}))
  await call(page,'revise',{op:'save',data:{kind:'group',name:'Four peers',
    slots:fixture.participants.map((alias,i)=>({id:randomUUID(),alias,agent:i<2?agent:undefined,
      model:i>=2?'test:2':'test:1',profileId:'ollama',tools:[],memory:'off'}))}})
  const state=()=>call(page,'toolState',{projectId})
  await call(page,'toolAdmin',{op:'connect',name:'Controlled shelves',target:{command:process.execPath,
    args:[resolve('tests/fixtures/stdio.mjs')],cwd:s.sample.root,env:[]},confirmed:true})
  const id=(await state()).connectors[0]!.id
  const tool=(await call(page,'toolAdmin',{op:'inspect',id})).find(t=>t.name==='record')!
  await call(page,'toolAdmin',{op:'publish',id,name:'record',original:'record',effect:'write',resource:'Orchard',
    constraints:{shelf:'orchard'},limit:4096,digest:tool.digest,confirmed:true})
  const binding=(await state()).bindings.find(b=>b.name==='record')!
  await call(page,'toolAdmin',{op:'grant',projectId,subject:'owner',expires:Date.now()+600000,binding:'record',
    revision:binding.revision,permission:'request',sources:[]})
}

export async function discussion(t:TestContext,s:Branches,service:LocalService) {
  await prepare(s)
  const before=service.requests.length
  service.respond=peerReply
  service.suspended=messages=>task(messages)?.marker==='C3'
  const old=s.session
  const log=join(s.sample.root,'effects.log')
  await old.page.reload()
  await old.page.getByRole('meter').waitFor()
  await fit(old.page)
  await button(old.page,'Start debate at message 3').click()
  await old.page.getByLabel('Debate group',{exact:true}).selectOption({label:'Four peers · v1'})
  await button(old.page,'Review debate').click()
  await button(old.page,'Authorize 20 contributions and peer sharing').click()
  await t.waitFor(()=>assert.equal(old.db.prepare("SELECT count(*) n FROM debate_attempts WHERE status='streaming' AND round=3 AND text LIKE 'Partial %'").get()!.n,1),{timeout:20000})
  assert.equal(service.requests.length-before,11)
  assert.deepEqual(service.requests.slice(-3).map(r=>task(r.messages)!.marker),['A3','B3','C3'])
  const id=String(old.db.prepare('SELECT id FROM debate_runs').get()!.id)
  const ref={id,conversationId:s.id}
  const live=await call(old.page,'debate',ref)
  assert.equal(live.origin,s.u2)
  assert.equal(live.attempts.filter(a=>a.accepted).length,10)
  assert.equal(existsSync(log),false)
  const pid=await old.app.evaluate(()=>process.pid)
  const closed=old.app.waitForEvent('close')
  old.db.close()
  assert.ok(process.kill(pid,'SIGKILL'))
  await closed
  service.suspended=undefined
  s.session=await desktop(s.sample.root)
  const {page,db}=s.session
  const open=async()=>{
    await button(page,'Debates').click()
    await page.locator('.debate-row').first().click()
  }
  await open()
  const dialog=page.locator('.debate-dialog')
  await dialog.getByText(/Round 3 · interrupted/).waitFor()
  assert.equal(service.requests.length-before,11)
  await button(page,'Retry failed').click()
  await button(page,'Authorize fresh attempt').click()
  await dialog.getByText(/20\/20 accepted · 48 deliveries/).waitFor({timeout:25000})
  const run=await call(page,'debate',ref)
  assert.equal(run.state,'sealed')
  assert.equal(run.attempts.length,fixture.attemptsWithOneRetry)
  assert.equal(run.attempts.filter(a=>a.accepted).length,fixture.acceptedContributions)
  assert.equal(run.deliveries.length,fixture.logicalPeerDeliveries)
  assert.equal(new Set(run.deliveries.map(d=>[d.round,d.source,d.recipient].join('/'))).size,fixture.logicalPeerDeliveries)
  assert.deepEqual(run.attempts.slice(0,10),live.attempts.slice(0,10))
  const requests=service.requests.slice(before)
  assert.equal(requests.length,fixture.attemptsWithOneRetry)
  assert.deepEqual(requests.slice(10,13).map(r=>task(r.messages)!.marker),['C3','C3','D3'])
  const [a,b]=run.setup.members
  assert.equal(a!.route.model,b!.route.model)
  assert.notEqual(a!.participantId,b!.participantId)
  for(const row of requests) {
    isolate(row)
    const {peer,round}=task(row.messages)!
    const member=run.setup.members.find(m=>m.letter===peer)!
    assert.deepEqual(row.messages,privateInput(run,member,round))
    if(peer==='A') {
      const marks=[...row.messages.at(-1)!.content.matchAll(/WORK_(\w\d)_END/g)].map(m=>m[1])
      assert.deepEqual(marks,fixture.expectedNewPeerInputsForA[round-1])
    }
  }
  assert.equal(db.prepare('SELECT count(*) n FROM invocations WHERE effect=\'write\'').get()!.n,fixture.externalWritesDuringDebate)
  t.diagnostic('E2E-04 · interrupted C3, same-model isolation, 21 attempts, 20 accepted, 48 unique deliveries')
  const positions=run.positions.filter(p=>p.item==='A2')
  for(const position of ['agree','object'] as const) {
    const letters=positions.filter(p=>p.position===position).map(p=>run.setup.members.find(m=>m.participantId===p.participantId)!.letter)
    assert.deepEqual(letters.sort(),fixture.dissent[position])
  }
  assert.equal(run.actions.length,1)
  assert.equal(run.actions[0]!.authors.length,4)
  await button(page,'Outcome').click()
  await dialog.getByText(/4 participants · A, B, C, D/).waitFor()
  assert.ok(!existsSync(log))
  for(let i=0;i<2;i++) {
    await button(page,'Review proposed action').click()
    if(!i) await button(page,'Approve once').click()
    await page.locator('.run-details summary').filter({hasText:'success'}).waitFor()
    await button(page,'Close tools').click()
  }
  const effects=()=>readFileSync(log,'utf8').trim().split('\n').length
  assert.equal(effects(),fixture.fixtureWritesAfterOneApprovalAndDuplicateDelivery)
  const answer=async()=>{
    await button(page,'Save excerpt and preview reply').click()
    await page.locator('dialog[open]').last().getByRole('button',{name:'Send',exact:true}).click()
    await dialog.waitFor({state:'detached'})
    await t.waitFor(()=>assert.equal(db.prepare('SELECT status FROM attempts ORDER BY rowid DESC LIMIT 1').get()!.status,'completed'))
    const body=service.requests.at(-1)!.messages
    isolate(body)
    assert.doesNotMatch(JSON.stringify(body),/WORK_A1|WORK_D2|RAW_N1|DO_NOT_ATTACH_N2|SUMMARY_APPROVED_V2/)
    return JSON.stringify(body)
  }
  await button(page,'Outcome').click()
  await dialog.locator('summary').filter({hasText:/A2 · Enable remote/}).click()
  await button(page,'Continue with dissent').click()
  await button(page,'Another answer').waitFor()
  const dissent=await answer()
  assert.match(dissent,/DISSENT_ONLY/)
  assert.doesNotMatch(dissent,/WORK_A/)
  assert.equal(s.session.rows().at(-1)!.parentId,s.u2)
  await open()
  await button(page,'Continue with the outcome').click()
  await button(page,'Edited sibling prompt').click()
  await page.getByLabel('Follow-up').fill('Revise the backup question')
  const outcome=await answer()
  assert.match(outcome,/Unanimous/)
  assert.doesNotMatch(outcome,/DISSENT_ONLY.*DISSENT_ONLY/)
  assert.equal(s.session.rows().at(-2)!.parentId,s.a1)
  assert.equal(service.requests.length-before,23)
  assert.equal(effects(),1)
  t.diagnostic('E2E-05 · 3/1 position split, cited dissent and outcome, one reviewed write after duplicate delivery')
  return {run,effects}
}
