import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { button,desktop } from '../harness'
import { settleCanvas } from '../gestures'
import { choose,direct,environment,field,review } from '../runtimeHarness'

// Start with the ordinary blank renderer. Both placement and attachment use
// hit-tested pointer input. Only the system dialogs and the CLI are doubles.
export async function nativeJourney(t:TestContext) {
  const {app,page,dir,db,rows,log,service,scenario,close}=await environment(t)
  const text='Only in this editor'
  const run='Plan a reading corner'
  const note='Keep the west wall clear'
  const turns=()=>log().filter(row=>row.method==='turn/start')
  let answer,original
  try {
    const pane=(await page.locator('.graph').boundingBox())!
    await page.mouse.move(pane.x+pane.width-36,pane.y+70)
    await page.mouse.wheel(0,440)
    await page.waitForTimeout(260)
    await button(page,'New note').click()
    await field(page,'Note text').fill(note)
    await button(page,'Add note').click()
    await page.locator('.material-card').waitFor()
    await settleCanvas(page)
    const cards=page.locator('.floating-prompt')
    for(const [i,value] of [text,run].entries()) {
      await page.keyboard.down('Alt')
      await page.mouse.click(pane.x+45,pane.y+83+i*268,{button:'right'})
      await page.keyboard.up('Alt')
      await cards.nth(i).waitFor()
      assert.ok(await cards.nth(i).locator('textarea').evaluate(e=>e===document.activeElement))
      await page.keyboard.type(value)
    }
    const first=cards.first(),second=cards.last()
    const spot=await first.boundingBox()
    const start=(await page.locator('.material-card .source').boundingBox())!
    const end=(await second.locator('textarea').boundingBox())!
    await page.mouse.move(start.x+start.width/2,start.y+start.height/2)
    await page.mouse.down()
    await page.mouse.move(end.x+20,end.y+12,{steps:14})
    await page.mouse.up()
    await page.locator('.manual-wire').waitFor()
    assert.equal(await page.locator('dialog[open]').count(),0)
    scenario('approvals')
    await app.evaluate(({dialog})=>{
      const seen:string[]=[]
      dialog.showMessageBox=async(first:Electron.MessageBoxOptions|Electron.BaseWindow,second?:Electron.MessageBoxOptions)=>{
        const options=second ?? first as Electron.MessageBoxOptions
        if(options.defaultId!==0 || options.cancelId!==0 || options.buttons?.[0]!=='Deny' ||
          !options.detail?.includes('public.txt') || /SECRET|never execute/.test(options.detail))throw Error('Unsafe approval prompt')
        seen.push(options.message)
        if(seen.length!==1)throw Error('Unexpected permission review')
        return {response:1,checkboxChecked:false}
      }
    })
    await choose(second)
    await review(page,'Fresh thread',second)
    await t.waitFor(()=>assert.equal(rows()[1]?.status,'completed'))
    await t.waitFor(async()=>assert.equal(await cards.count(),1))
    await settleCanvas(page)
    assert.equal(await first.locator('textarea').inputValue(),text)
    assert.deepEqual(await first.boundingBox(),spot)
    assert.equal(await direct(page).locator('textarea').inputValue(),'')
    assert.equal(service.requests.length,0)
    assert.equal(turns().length,1)
    const sent=turns()[0].params
    assert.equal(sent.effort,'xhigh')
    assert.equal(sent.model,'atlas-v2')
    for(const word of [run,note])assert.equal(sent.input[0].text.split(word).length,2)
    assert.ok(!sent.input[0].text.includes(text))
    const replies=log().filter(m=>String(m.id).startsWith('review-'))
    assert.equal(replies.length,7)
    assert.ok(replies.at(-1).result.permissions.fileSystem)
    assert.equal(replies[0].result.decision,'decline')
    assert.equal(replies[1].result.decision,'decline')
    assert.equal(rows()[0]!.parentId,null)
    assert.equal(rows()[1]!.parentId,rows()[0]!.id)
    answer=rows()[1]!.id
    original=db.prepare('SELECT * FROM runtime_runs').get()
    assert.equal(original?.turnId,'turn-1')
    assert.equal(original?.branch,null)
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM effective_inputs').all()).includes(text))
    t.diagnostic('Two prompt editors, handle-to-body drop, model and effort, approved single-file read, six refused requests')
  }finally{await close()}
  const opened=await desktop(dir)
  try{
    await opened.page.locator('.tree-card').first().waitFor()
    assert.equal(await opened.page.locator('.floating-prompt').count(),0)
    assert.equal(opened.rows()[1]!.id,answer)
    assert.equal(opened.rows()[1]!.text,'Answer 1')
    assert.deepEqual(opened.db.prepare('SELECT * FROM runtime_runs').get(),original)
    assert.equal(turns().length,1)
    assert.equal(service.requests.length,0)
    t.diagnostic('Reopened with saved prompt, reply and runtime IDs, no unsent editor and no replay')
  }finally{await opened.close()}
}
