import type { Page } from 'playwright-core'
import { button } from './harness'

export async function settleCanvas(page:Page) {
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
}

export async function linkCards(page:Page,source:string,target:string) {
  await button(page,'Canvas cards').click()
  await button(page,'Connect').click()
  await page.getByLabel('Link source').selectOption(source)
  await page.getByLabel('Link target').selectOption(target)
  await button(page,'Save link').press('Enter')
  await page.locator('.materials').waitFor({state:'detached'})
}

export async function rewire(page:Page,id:string,source:string) {
  await page.locator('.react-flow__edge[data-id="'+id+'"]').press('Enter')
  await button(page,'Inspect wire').press('Enter')
  await page.getByLabel('Link source').selectOption(source)
  await button(page,'Update link').press('Enter')
  await page.locator('.materials').waitFor({state:'detached'})
}

export async function sliceEdges(page:Page,edges:string[],cancel:boolean,during?:()=>void,preview?:()=>Promise<void>) {
  await button(page,'Cut links').click()
  await page.locator('.selection-surface').waitFor()
  await settleCanvas(page)
  const points=await page.evaluate(ids=>ids.map(id=>{
    const path=document.querySelector<SVGPathElement>('.react-flow__edge[data-id="'+id+'"] .react-flow__edge-path')!
    const pos=.43*path.getTotalLength()
    const hit=path.getPointAtLength(pos).matrixTransform(path.getScreenCTM()!)
    const next=path.getPointAtLength(pos+1).matrixTransform(path.getScreenCTM()!)
    const angle=Math.atan2(next.y-hit.y,next.x-hit.x)
    return {x:hit.x,y:hit.y,dx:10*Math.sin(angle),dy:-10*Math.cos(angle)}
  }),edges)
  for(const [i,p] of points.entries()) {
    await page.mouse.move(p.x-p.dx,p.y-p.dy)
    if(!i) await page.mouse.down()
    await page.mouse.move(p.x+p.dx,p.y+p.dy,{steps:3})
    during?.()
  }
  if(preview) await preview()
  if(cancel) await page.keyboard.press('Escape')
  await page.mouse.up()
  await page.locator('.selection-surface').waitFor({state:'detached'})
}
