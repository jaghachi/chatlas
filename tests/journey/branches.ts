import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import type { Page } from 'playwright-core'
import { ancestry } from '../../src/core/conversations'
import { localDay } from '../../src/core/timeline'
import { button,desktop,send,settled } from '../harness'
import { fixture } from './fixture'
import { call,checkBudgets,legacy } from './source'
import { stub } from '../stub'
import { studioStub,fixtureKey } from '../studioStub'
import { settleCanvas } from '../gestures'

export type LocalService=Awaited<ReturnType<typeof stub>>
export async function fit(page:Page) {
  await button(page,'Fit to view').click()
  await settleCanvas(page)
}
export const node=(page:Page,id:string)=>page.locator('.tree-card[data-message-id="'+id+'"]')

export async function compatibility(t:TestContext,service:LocalService) {
  checkBudgets()
  for(const version of [3,10]) {
    const sample=legacy(t,version)
    service.context=version===3 ? null:320000
    const session=await desktop(sample.root)
    try {
      await sample.verify(session)
      const {page}=session
      if(service.context===null) {
        await page.locator('[role="meter"][aria-valuemax="14336"]').waitFor()
        await page.fill('textarea','Retained')
        assert.ok(await button(page,'Send').isEnabled())
        await fit(page)
        await button(page,'Select message 1').click()
        await button(page,'Select message 2').click()
        assert.equal(await page.inputValue('textarea'),'Retained')
        await button(page,'Model settings').click()
        await page.getByLabel('Manual context window').fill('32000')
        await button(page,'Done').click()
        await page.locator('[role="meter"][aria-valuemax="29952"]').waitFor()
        await page.getByLabel('Model',{exact:true}).selectOption('test:2')
        await page.locator('[role="meter"][aria-valuemax="14336"]').waitFor()
      } else {
        const input={model:'test:1',profileId:'ollama',limit:8000}
        assert.equal((await call(page,'budget',input)).context,320000)
        service.context=96000
        service.digest='4'
        await call(page,'models','ollama')
        assert.equal((await call(page,'budget',input)).context,96000)
      }
    } finally {await session.close()}
  }
  assert.equal(service.requests.length,0)
  service.context=32768
  service.digest='0'
}

export async function branches(t:TestContext,service:LocalService,studio:Awaited<ReturnType<typeof studioStub>>) {
  const sample=legacy(t,1)
  const session=await desktop(sample.root)
  let id:string,orchard:string,harbor:string
  const question='U1 · '+fixture.question
  const chosen='U2 · Plan a local backup'
  const edit='U2′ · Validate the backup'
  const sibling='U3 · Follow the other approach'
  try {
    const {page}=session
    await sample.verify(session)
    orchard=await call(page,'project',{op:'create',name:'Orchard'})
    harbor=await call(page,'project',{op:'create',name:'Harbor'})
    id=await call(page,'projectChat',orchard)
    const catalog=await call(page,'connectStudio',{port:studio.port,key:fixtureKey})
    assert.ok(catalog.studio?.active)
    await page.reload()
    service.respond=messages=>messages.at(-1)?.content===question?'A1':'Selected response'
    await send(page,question)
    await settled(page,2)
    assert.deepEqual(service.requests[0]!.messages.map(m=>m.content),[question])
    await send(page,chosen)
    await settled(page,4)
    assert.deepEqual(service.requests[1]!.messages.map(m=>m.content),[question,'A1',chosen])
    await page.getByLabel('Connection',{exact:true}).selectOption('unsloth')
    await page.getByLabel('Model',{exact:true}).selectOption({label:'Alpha · Active'})
    await page.getByRole('meter').waitFor()
    studio.reply=fixture.markers.siblingOnly
    await fit(page)
    await page.locator('.tree-card').first().getByRole('button',{name:'Answer again'}).click()
    await settled(page,5)
    assert.deepEqual(studio.requests[0]!.messages.map(m=>m.content),[question])
    await button(page,'Select message 5').click()
    studio.reply='Studio continuation'
    await send(page,sibling)
    await settled(page,7)
    assert.deepEqual(studio.requests[1]!.messages.map(m=>m.content),[question,fixture.markers.siblingOnly+' from Studio',sibling])
    await page.getByLabel('Connection',{exact:true}).selectOption('inherit')
    await fit(page)
    await page.locator('.tree-card').nth(2).getByRole('button',{name:'Edit',exact:true}).click()
    await page.getByLabel('Edit prompt').fill(edit)
    await button(page,'Edit and send').click()
    await settled(page,9)
    assert.deepEqual(service.requests[2]!.messages.map(m=>m.content),[question,'A1',edit])
    assert.ok(!JSON.stringify(service.requests).includes(fixture.markers.siblingOnly))
    await fit(page)
    await button(page,'Select message 2').click()
    await t.waitFor(()=>assert.equal(session.db.prepare('SELECT selectedId FROM conversations WHERE id=?').get(id)!.selectedId,session.rows().find(m=>m.conversationId===id && m.ordinal===2)!.id))
  } finally {await session.close()}
  const reopened=await desktop(sample.root)
  try {
    const {page,db}=reopened
    const snapshot=await call(page,'open',id)
    const messages=snapshot.messages
    const byId=new Map(messages.map(m=>[m.id,m]))
    const path=(n:number)=>ancestry(byId,messages[n-1]!.id).map(m=>m.text)
    assert.equal(messages.filter(m=>m.text===question).length,1)
    assert.deepEqual(path(3),[question,'A1',chosen])
    assert.deepEqual(path(6),[question,fixture.markers.siblingOnly+' from Studio',sibling])
    assert.deepEqual(path(8),[question,'A1',edit])
    assert.equal(messages[4]!.generation?.profileId,'unsloth')
    assert.equal(messages[8]!.generation?.profileId,'ollama')
    assert.ok(messages[4]!.createdAt>messages[1]!.createdAt && messages[7]!.createdAt>messages[2]!.createdAt)
    assert.deepEqual(snapshot.view.pinned??[],[])
    const [u1,a1,u2,,a2,u3]=messages.map(m=>m.id) as [string,string,string,string,string,string]
    await fit(page)
    await node(page,a1).getByRole('button',{name:'Collapse branch'}).click()
    await node(page,u2).waitFor({state:'detached'})
    await page.fill('textarea','Preserved in-session draft')
    await page.keyboard.press('Control+Shift+t')
    await button(page,'Timeline overview').press('Enter')
    const day=localDay(messages[2]!.createdAt)
    await page.getByLabel('From',{exact:true}).fill(day)
    await page.getByLabel('To',{exact:true}).fill(day)
    await page.getByLabel('Filter timeline').fill(chosen)
    await button(page,'Locate').press('Enter')
    await node(page,u2).waitFor()
    await button(page,'Timeline overview').press('Enter')
    await page.getByLabel('Filter timeline').fill(chosen)
    await button(page,'Open').press('Enter')
    await button(page,'Return to view').click()
    await node(page,u2).waitFor({state:'detached'})
    assert.equal(await page.inputValue('textarea'),'Preserved in-session draft')
    assert.equal(await page.locator('.tree-card.current').getAttribute('data-message-id'),a1)
    assert.deepEqual(JSON.parse(String(db.prepare('SELECT data FROM views WHERE conversationId=?').get(id)!.data)).collapsed,[a1])
    assert.equal(service.requests.length+studio.requests.length,5)
    await button(page,'Close timeline').click()
    await button(page,'Expand all').click()
    await fit(page)
    await page.fill('textarea','')
    return {sample,session:reopened,id,orchard,harbor,question,chosen,sibling,u1,a1,u2,a2,u3,messages}
  } catch (error) {await reopened.close();throw error}
}

export type Branches=Awaited<ReturnType<typeof branches>>
