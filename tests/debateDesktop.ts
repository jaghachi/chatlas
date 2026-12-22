import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync,readFileSync } from 'node:fs'
import { join,resolve } from 'node:path'
import type { Page } from 'playwright-core'
import { SQLiteStore } from '../src/main/storage'
import { ToolGateway } from '../src/main/tools/gateway'
import { versionOf } from '../src/core/agents'
import { peerReply,task } from './debateFixture'
import { pending } from './helpers'
import { button,desktop,settled,temporaryProfile } from './harness'
import { stub } from './stub'

async function seed(dir:string) {
  const store=new SQLiteStore(join(dir,'chatvas.sqlite'))
  const gateway=new ToolGateway(store)
  try {
    const projectId=store.library.change({ op:'create',name:'Orchard' })
    const id=store.create(projectId)
    const ask=(parentId:string|null,text:string,reply:string)=>{
      const a=pending(id)
      store.commit({ attempt:a,selectionAtStart:null,newPrompt:{ text,parentId } })
      store.save({ ...a,status:'completed',text:reply })
      return a
    }
    const one=ask(null,'U1','A1')
    const two=ask(one.answerId,'How should we store field notes for offline work?','Existing answer')
    const other=ask(null,'Private prompt','A2_DO_NOT_SHARE')
    store.select(id,two.answerId)
    const a=store.graph.insert(id,0,{ kind:'summary',body:'SUMMARY_APPROVED_V2',title:'Merged decision',original:'RAW_ORIGINAL',
      sources:[{ id:one.answerId,revision:0 },{ id:other.answerId,revision:0 }] },{ x:-500,y:0,width:360,height:250 })
    const actor=versionOf(store.definitions.change({ op:'save',data:{ kind:'agent',expertise:'synthetic notes',name:'Quine',tools:[],memory:'off' } }))
    store.definitions.change({ op:'save',data:{ kind:'group',name:'Four peers',
      slots:['A','B','C','D'].map((alias,i)=>({ id:randomUUID(),alias,agent:i<2?actor:undefined })) } })
    await gateway.admin({ op:'policy',projectId,enabled:true })
    await gateway.admin({ op:'connect',name:'Controlled shelves',target:{ command:process.execPath,
      args:[resolve('tests/fixtures/stdio.mjs')],cwd:dir,env:[] },confirmed:true })
    const connector=gateway.rows('connector')[0]!
    const tool=(await gateway.inspect(connector.id)).find(t=>t.name==='record')!
    await gateway.admin({ op:'publish',id:connector.id,name:'record',original:'record',effect:'write',resource:'Orchard',
      constraints:{ shelf:'orchard' },limit:4096,digest:tool.digest,confirmed:true })
    const binding=gateway.bindings().find(b=>b.name==='record')!
    await gateway.admin({ op:'grant',projectId,subject:'owner',expires:Date.now()+300000,binding:'record',revision:binding.revision,
      permission:'request',sources:[] })
    return { two,id,summary:a.materials[0]! }
  } finally { gateway.close();store.close() }
}
async function authorize(page:Page) {
  const dialog=page.locator('.debate-dialog')
  await dialog.getByLabel('Debate group',{ exact:true }).selectOption({ label:'Four peers · v1' })
  await button(page,'Review debate').click()
  await dialog.getByText(/20 scheduled contributions/).waitFor()
  await button(page,'Authorize 20 contributions and peer sharing').click()
}
const active=(page:Page)=>page.locator('.debate-dialog')
async function openLatest(page:Page) {
  await button(page,'Debates').click()
  await page.locator('.debate-row').first().click()
}
async function dissent(page:Page) {
  await button(page,'Outcome').click()
  await active(page).locator('summary').filter({ hasText:/A2 · Enable remote/ }).click()
  await button(page,'Continue with dissent').click()
}
async function reply(page:Page) {
  await button(page,'Save excerpt and preview reply').click()
  const preview=page.locator('dialog[open]').last()
  await preview.getByRole('button',{ name:'Send',exact:true }).click()
  await active(page).waitFor({ state:'detached' })
}

test('P5 desktop restarts at C3 and returns to the original question with dissent, outcome and one approved tool effect',async t=>{
  const service=await stub(t)
  service.context=32768
  service.respond=peerReply
  service.suspended=messages=>task(messages)?.marker==='C3'
  const dir=temporaryProfile(t)
  const { two }=await seed(dir)
  const log=join(dir,'effects.log')
  const session=await desktop(dir)
  let killed=false
  try {
    const { page,db }=session
    await button(page,'Fit to view').click()
    await button(page,'Start debate at message 3').click()
    await page.getByLabel('Debate group',{ exact:true }).selectOption({ label:'Four peers · v1' })
    await button(page,'Review debate').click()
    await active(page).getByText(/20 scheduled contributions/).waitFor()
    await button(page,'Close debates').click()
    assert.equal(service.requests.length,0)
    await button(page,'Start debate at message 3').click()
    await authorize(page)
    await t.waitFor(()=>assert.equal(db.prepare("SELECT count(*) n FROM debate_attempts WHERE status='streaming' AND round=3 AND text LIKE 'Partial %'").get()!.n,1),{ timeout:15000 })
    assert.equal(service.requests.length,11)
    const pid=await session.app.evaluate(()=>process.pid)
    const closed=session.app.waitForEvent('close')
    db.close()
    killed=process.kill(pid,'SIGKILL')
    await closed
  } finally { if (!killed) await session.close() }
  service.suspended=undefined
  const { page,db,close,rows }=await desktop(dir)
  try {
    await openLatest(page)
    await active(page).getByText(/Round 3 · interrupted/).waitFor()
    assert.equal(service.requests.length,11)
    await button(page,'Retry failed').click()
    await button(page,'Authorize fresh attempt').click()
    await active(page).getByText(/20\/20 accepted · 48 deliveries/).waitFor({ timeout:20000 })
    assert.equal(service.requests.length,21)
    assert.equal(db.prepare('SELECT count(*) n FROM debate_attempts').get()!.n,21)
    for (const r of service.requests) assert.doesNotMatch(JSON.stringify(r),/A2_DO_NOT_SHARE|Existing answer|Partial |INTERNAL_ONLY/)
    await button(page,'Participant').click()
    await page.getByLabel('Participant history').selectOption({ index:2 })
    assert.equal(await active(page).locator('.peer-column').count(),5)
    await button(page,'Outcome').click()
    await active(page).getByText(/4 participants · A, B, C, D/).waitFor()
    assert.ok(!existsSync(log))
    await button(page,'Review proposed action').click()
    await button(page,'Approve once').click()
    await page.locator('.run-details summary').filter({ hasText:'success' }).waitFor()
    await button(page,'Close tools').click()
    await button(page,'Review proposed action').click()
    await page.locator('.run-details summary').filter({ hasText:'success' }).waitFor()
    await button(page,'Close tools').click()
    assert.equal(readFileSync(log,'utf8').trim().split('\n').length,1)
    await dissent(page)
    await button(page,'Another answer').waitFor()
    await reply(page)
    await settled(page,7)
    assert.equal(rows()[6]?.parentId,two.promptId)
    assert.match(JSON.stringify(service.requests[21]),/DISSENT_ONLY/)
    assert.doesNotMatch(JSON.stringify(service.requests[21]),/WORK_A|Existing answer|A2_DO_NOT_SHARE/)
    await openLatest(page)
    await button(page,'Continue with the outcome').click()
    await button(page,'Edited sibling prompt').click()
    await page.getByLabel('Follow-up').fill('Revise my original question')
    await reply(page)
    await settled(page,9)
    assert.equal(rows()[7]?.parentId,rows()[2]?.parentId)
    assert.match(JSON.stringify(service.requests[22]),/Unanimous/)
    assert.doesNotMatch(JSON.stringify(service.requests[22]),/DISSENT_ONLY.*DISSENT_ONLY|WORK_A1|Existing answer|A2_DO_NOT_SHARE/)
    assert.equal(readFileSync(log,'utf8').trim().split('\n').length,1)
  } finally { await close() }
})

test('P5 desktop debates only a reviewed summary, navigates the timeline and continues both paths from an assistant',async t=>{
  const service=await stub(t)
  service.respond=peerReply
  service.context=32768
  const dir=temporaryProfile(t)
  const { two }=await seed(dir)
  const { page,close,rows }=await desktop(dir)
  try {
    await button(page,'Canvas cards').click()
    await page.locator('.item-name').filter({ hasText:'Merged decision' }).click()
    await button(page,'Start debate').click()
    await page.getByLabel('Debate question').fill('Review the combined plan')
    assert.ok(!await page.getByLabel('Include branch through origin').isChecked())
    await authorize(page)
    await active(page).getByText(/sealed · 20\/20 accepted · 48 deliveries/).waitFor({ timeout:20000 })
    assert.equal(service.requests.length,20)
    for (const request of service.requests) {
      assert.equal(JSON.stringify(request).split('SUMMARY_APPROVED_V2').length,2)
      assert.doesNotMatch(JSON.stringify(request),/Existing answer|A2_DO_NOT_SHARE|RAW_ORIGINAL/)
    }
    await button(page,'Collapse').click()
    await button(page,'Timeline').click()
    await button(page,'Timeline overview').click()
    await page.getByLabel('Timeline type').selectOption('debate')
    await page.locator('.timeline-overview').getByRole('button',{ name:'Open debate' }).click()
    await button(page,'A2 · D · object').click()
    await active(page).getByText(/Source · round 5/).waitFor()
    await button(page,'Back to outcome').click()
    await dissent(page)
    await page.getByLabel('Follow-up').fill('What about the objection?')
    await reply(page)
    await settled(page,8)
    assert.equal(rows()[6]?.parentId,two.answerId)
    assert.match(JSON.stringify(service.requests[20]),/DISSENT_ONLY/)
    assert.doesNotMatch(JSON.stringify(service.requests[20]),/A2_DO_NOT_SHARE|WORK_A|SUMMARY_APPROVED_V2/)
    await openLatest(page)
    await button(page,'Continue with the outcome').click()
    await page.getByLabel('Follow-up').fill('Review our outcome')
    await reply(page)
    await settled(page,10)
    assert.equal(rows()[8]?.parentId,two.answerId)
    assert.match(JSON.stringify(service.requests[21]),/Unanimous/)
    assert.doesNotMatch(JSON.stringify(service.requests[21]),/A2_DO_NOT_SHARE|WORK_A1|What about the objection/)
    assert.ok(!existsSync(join(dir,'effects.log')))
  } finally { await close() }
})
