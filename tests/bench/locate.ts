import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'
import { button } from '../harness'
import type { Samples } from './samples'

// Separate the Playwright keyboard and locator waits in the full workload
// from time spent in the renderer. Visit each remote branch point only once.
export async function measureLocate(page:Page,data:Samples,initial:string,targets:{id:string;needle:string}[]) {
  const cdp=await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const script=async()=>(await cdp.send('Performance.getMetrics')).metrics.find(m=>m.name==='ScriptDuration')!.value
  await page.locator('textarea').fill('Timeline draft')
  await page.keyboard.press('Control+Shift+t')
  for(const {id,needle} of targets) {
    await button(page,'Timeline overview').press('Enter')
    await page.getByLabel('Filter timeline').fill(needle)
    await page.waitForFunction(()=>document.querySelectorAll('.time-list article').length===1)
    const locate=button(page,'Locate')
    await locate.waitFor()
    const start=await script()
    const result=await locate.evaluate(async(el,target)=>{
      const pane=document.querySelector('.graph')!.getBoundingClientRect()
      const before=performance.getEntriesByName('chatlas:layout').length
      const t=performance.mark('bench:locate').startTime
      ;(el as HTMLElement).click()
      let first=0
      for(;;) {
        await new Promise(requestAnimationFrame)
        const elapsed=performance.now()-t
        if(elapsed>8000) throw Error('Timeline target did not render')
        const card=document.querySelector<HTMLElement>('.tree-card[data-message-id="'+target+'"]')
        const box=card?.getBoundingClientRect()
        if(!box || !card?.checkVisibility({checkVisibilityCSS:true,checkOpacity:true}) ||
          !box.width || !box.height || box.left>=pane.right || box.right<=pane.left ||
          box.top>=pane.bottom || box.bottom<=pane.top) first=0
        else if(!first) first=elapsed
        else return {first,second:elapsed,layouts:performance.getEntriesByName('chatlas:layout').length-before}
      }
    },id)
    data.add('scriptMs',((await script())-start)*1000)
    data.add('firstFrameMs',result.first)
    data.add('secondFrameMs',result.second)
    data.add('layouts',result.layouts)
    await button(page,'Return to view').evaluate(el=>(el as HTMLElement).click())
    await page.waitForFunction(expected=>document.querySelector<HTMLElement>('.tree-card.current')?.dataset.messageId===expected,initial)
    assert.equal(await page.inputValue('textarea'),'Timeline draft')
  }
  await cdp.detach()
}
