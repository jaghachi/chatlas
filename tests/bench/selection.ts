import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import type { Link } from '../../src/core/graph'
import { SQLiteStore } from '../../src/main/storage'
import { linkCards,rewire,settleCanvas,sliceEdges } from '../gestures'
import { button,desktop,temporaryProfile } from '../harness'
import { pending,request } from '../helpers'
import { stub } from '../stub'
import { Samples } from './samples'

function dense(root:string) {
  const store=new SQLiteStore(join(root,'chatvas.sqlite'))
  try {
    const id=store.create()
    const answers:string[]=[]
    for(let i=0;i<41;i++) {
      const a=pending(id)
      store.commit({attempt:a,selectionAtStart:null,newPrompt:{text:'Prompt '+i,parentId:i ? answers[Math.floor((i-1)/4)]! : null}})
      store.save({...a,status:'completed',text:'Answer '+i})
      answers.push(a.answerId)
    }
    store.select(id,answers[0]!)
    return {id,ids:store.read(id).messages.map(m=>m.id)}
  } finally {store.close()}
}

test('dense box selection and one three-edge stroke',{timeout:90000},async t=>{
  const data=new Samples('selection')
  const root=temporaryProfile(t)
  const {id,ids}=dense(root)
  const service=await stub(t)
  const {page,db,close}=await desktop(root)
  const state=()=>db.prepare('SELECT revision,data FROM graph_states WHERE conversationId=?').get(id)!
  const links=()=>JSON.parse(String(state().data)).links as Link[]
  const selected=ids[1]!
  try {
    await button(page,'Fit to view').click()
    await settleCanvas(page)
    const history=db.prepare('SELECT id,parentId FROM messages ORDER BY ordinal').all()
    await button(page,'Canvas cards').click()
    await button(page,'Box select').click()
    const box=(await page.locator('.selection-surface').boundingBox())!
    const before=db.prepare('PRAGMA data_version').get()!.data_version
    const start=performance.now()
    await page.mouse.move(box.x+20,box.y+55)
    await page.mouse.down()
    await page.mouse.move(box.x+box.width-50,box.y+box.height-50,{steps:16})
    assert.equal(db.prepare('PRAGMA data_version').get()!.data_version,before)
    await page.mouse.up()
    await page.locator('.picked').first().waitFor()
    data.since('box',start)
    const selectedCount=await page.locator('.react-flow__node.picked').count()
    data.add('picked',selectedCount)
    assert.ok(selectedCount>=12)
    await button(page,'End canvas action').click()
    for(const i of [0,2,4]) await linkCards(page,ids[i]!,ids[7]!)
    await button(page,'Context connections').click()
    await settleCanvas(page)
    await data.during('reconnect',()=>rewire(page,links()[0]!.id,ids[6]!))
    const wired=links()
    assert.ok(wired.some(l=>l.source===ids[6]))
    const revision=state().revision
    const edges=[...wired.map(l=>l.id),'edge-'+selected]
    const verify=()=>assert.equal(state().revision,revision)
    await sliceEdges(page,edges,true,verify)
    assert.deepEqual(links(),wired)
    await data.during('cut',()=>sliceEdges(page,edges,false,verify))
    await t.waitFor(()=>assert.equal(links().length,0))
    for (const action of ['Undo','Redo','Undo'] as const) {
      const now=performance.now()
      await page.locator('.graph-bar').getByRole('button',{name:action}).click()
      await t.waitFor(()=>assert.equal(links().length,action==='Undo'?3:0))
      await settleCanvas(page)
      data.since(action.toLowerCase(),now)
    }
    assert.deepEqual(links(),wired)
    assert.deepEqual(db.prepare('SELECT id,parentId FROM messages ORDER BY ordinal').all(),history)
    for(let i=0;i<30;i++) {
      const input={...request(id,selected,'Preview '+i),contextIds:[ids[0]!,ids[1]!,ids[2]!]}
      const preview=await data.during('preview',()=>page.evaluate(arg=>window.chatlas.preview(arg),input))
      assert.ok(preview.ok)
      const text=preview.value.messages.map(m=>m.content)
      assert.equal(new Set(text).size,text.length)
      assert.equal(text.length,5)
      assert.deepEqual(preview.value.messages.filter(m=>m.id).map(m=>m.id),input.contextIds)
      assert.equal(preview.value.messages.filter(m=>m.role==='system').length,1)
      assert.equal(text.at(-1),input.text)
      await page.evaluate(stamp=>window.chatlas.decline(stamp),preview.value.stamp)
    }
    assert.equal(service.requests.length,0)
    data.finish()
  } finally {await close()}
})
