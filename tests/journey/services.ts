import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { join } from 'node:path'
import { button,desktop } from '../harness'
import { settleCanvas } from '../gestures'
import { choose,direct,environment,field,review } from '../runtimeHarness'

export async function serviceJourney(t:TestContext,site:{url:string;secret:string}){
  const {page,dir,rows,log,service,scenario,close,db}=await environment(t,undefined,'test')
  const main=direct(page)
  const dialog=page.locator('.service-dialog')
  const preview=page.getByRole('dialog',{name:'Preview context'})
  const calls=()=>log().filter(m=>m.method==='turn/start').length
  const snap=async(name:string)=>{
    if(process.env.CHATLAS_EVIDENCE)await page.screenshot({path:join(process.env.CHATLAS_EVIDENCE,name+'.png'),scale:'css'})
  }
  async function change(level:string,choice:string){
    await main.getByRole('button',{name:'Tool services',exact:true}).click()
    await button(page,level).click()
    if(level==='Provider global')assert.equal(await dialog.getByLabel('Provider',{exact:true}).inputValue(),'codex')
    await field(dialog,'Web search service').selectOption(choice)
    if(level==='Provider global')await snap('tools-settings')
    await button(page,'Save choices').click()
    await dialog.waitFor({state:'detached'})
  }
  async function checkPreview(expected:string){
    await main.getByRole('button',{name:'Preview context'}).click()
    await preview.waitFor()
    assert.ok((await preview.locator('.service-summary').textContent())?.includes('Web search · '+expected))
    await button(page,'Cancel').click()
    assert.equal(calls(),0)
  }
  try{
    scenario('tool-journey')
    await choose(main)
    await button(page,'Recheck Codex').click()
    await t.waitFor(async()=>assert.equal(await field(main,'Codex model').isEnabled(),true))
    assert.equal(await main.locator('.run-path summary').innerText(),'test')
    assert.match(await main.locator('.run-policy').textContent() ?? '',/workspace-write.*node_repl/s)
    await main.locator('textarea').fill('Check the garden and prepare an illustration.')
    await snap('tools-composer')
    await change('Provider global','disabled')
    await checkPreview('Provider global · Disabled')
    await change('Global override','native')
    await checkPreview('Global override · Native')
    await change('This node','disabled')
    await checkPreview('Node · Disabled')
    await change('This node','')
    await checkPreview('Global override · Native')
    await change('Global override','')
    await checkPreview('Provider global · Disabled')
    await change('This node','native')
    await main.getByRole('button',{name:'Tool services',exact:true}).click()
    await button(page,'Codex run').click()
    await dialog.getByLabel('File access').selectOption('read-only')
    await button(page,'Save choices').click()
    await dialog.waitFor({state:'detached'})
    assert.match(await main.locator('.run-policy summary').innerText(),/read-only/)
    await review(page,'Fresh thread')
    const decision=page.locator('dialog.decision')
    await decision.getByText(/node --version/).waitFor()
    await snap('tools-approval')
    await button(page,'Allow once').click()
    await decision.getByText(/npm --version/).waitFor()
    await button(page,'Deny').click()
    await t.waitFor(()=>assert.equal(rows()[1]?.status,'completed'))
    await button(page,'Stop').waitFor({state:'detached'})
    await settleCanvas(page)
    assert.equal(log().find(m=>m.id==='first-check').result.decision,'accept')
    assert.equal(log().find(m=>m.id==='second-check').result.decision,'decline')
    assert.equal(log().find(m=>m.method==='thread/start').params.sandbox,'read-only')
    assert.equal(log().find(m=>m.method==='thread/start').params.config?.web_search,undefined)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM answer_files').get()!.n,1)
    await t.waitFor(async()=>assert.match(await main.locator('.run-policy summary').innerText(),/workspace-write/))
    await page.locator('.answer-sources').getByText(/Garden report/).waitFor()
    await page.locator('.answer-file img').waitFor()
    await snap('tools-result')
    await main.locator('textarea').fill('Use the inherited search choice.')
    await button(page,'Preview context').click()
    await preview.waitFor()
    assert.match(await preview.locator('.service-summary').innerText(),/Web search · Provider global · Disabled/)
    await button(page,'Run Codex').click()
    await t.waitFor(()=>assert.equal(rows()[3]?.status,'completed'))
    assert.equal(log().filter(m=>m.method==='thread/start').at(-1).params.config.web_search,'disabled')
    assert.equal(calls(),2)
    assert.equal(service.requests.length,0)
    // Continue in Direct chat with the same tool surface and model-owned answer.
    await button(page,'Stop').waitFor({state:'detached'})
    await button(page,'Direct chat').click()
    service.tools=true
    service.callBrowser=site.url
    const before=service.shows
    await button(page,'Refresh models').click()
    await t.waitFor(()=>assert.ok(service.shows>before))
    await button(page,'Browser panel').click()
    await button(page,'Use on this node').click()
    await main.locator('textarea').fill('Open the test site and read the public page')
    await main.getByRole('button',{name:'Send',exact:true}).click()
    await preview.waitFor()
    assert.match(await preview.innerText(),/Interactive browser · Node · Chatlas browser/)
    await preview.getByRole('button',{name:'Send',exact:true}).click()
    for(const step of ['open','read']){
      await decision.getByText(new RegExp('"action": "'+step+'"')).waitFor()
      await button(page,'Allow once').click()
    }
    await t.waitFor(()=>assert.equal(rows()[5]?.status,'completed'))
    await page.locator('.browser-panel').getByText('Guest visit').waitFor()
    await snap('tools-browser')
    await button(page,'Close browser panel').click()
    assert.equal(service.requests.length,3)
    assert.match(JSON.stringify(service.requests[2]),/Plant nursery/)
    assert.ok(!JSON.stringify(service.requests).includes(site.secret))
    assert.equal(calls(),2)
    t.diagnostic('test folder · workspace-write and node_repl, four priorities, one-turn read-only, one accepted and one declined command')
  }catch(error){
    t.diagnostic((await page.locator('body').innerText()).slice(-1100))
    throw error
  }finally{await close()}
  const opened=await desktop(dir)
  try{
    await opened.page.locator('.answer-sources').getByText(/Garden report/).waitFor()
    const media=opened.page.locator('.answer-file img')
    await t.waitFor(async()=>assert.ok(await media.evaluate(e=>(e as HTMLImageElement).naturalWidth>0)))
    const activity=opened.page.locator('.answer-results').first()
    assert.match(await activity.textContent() ?? '',/Terminal command · Declined/)
    assert.match(await activity.textContent() ?? '',/133 in/)
    assert.equal(opened.db.prepare("SELECT json_extract(route,'$.model') AS model FROM attempts LIMIT 1").get()?.model,'atlas-v2')
    assert.equal(calls(),2)
    assert.equal(service.requests.length,3)
    t.diagnostic('Sources, the selected model, a generated image and reviewed command history survived restart without replay')
  }finally{await opened.close()}
}
