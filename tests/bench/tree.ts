import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import type { Page } from 'playwright-core'
import { SQLiteStore } from '../../src/main/storage'
import { ancestry } from '../../src/core/conversations'
import { chronology,ticks } from '../../src/core/timeline'
import { button,desktop,send,temporaryProfile } from '../harness'
import { populate } from '../performanceFixture'
import { stub } from '../stub'
import { disk,generator,Samples } from './samples'
import { measureLocate } from './locate'

type Desktop=Awaited<ReturnType<typeof desktop>>
const locating=process.env.CHATLAS_BENCH_CASE==='locate'
const count=locating || process.env.CHATLAS_BENCH_CASE==='tree10000'?10000:1000
const data=new Samples(locating?'locate':'tree'+count)
function forest(filename:string) {
  // One 7,002-card spine and one balanced binary fork, with a common root turn.
  const store=new SQLiteStore(filename)
  const next=generator()
  try {
    const mapping:Record<string,unknown>={}
    for(let turn=0;turn<5000;turn++) {
      const parent=turn<=3500?turn-1:turn===3501?0:3501+Math.floor((turn-3502)/2)
      for(const role of ['user','assistant']) {
        const first=role==='user'
        const text=(first?'Q':'R')+turn+'END '+'detail '.repeat(Math.floor(next()*25))
        mapping[(first?'q':'r')+turn]={parent:first?(turn?'r'+parent:null):'q'+turn,
          message:{author:{role},content:{parts:[text]},create_time:1696118400+turn*300+(first?0:30)}}
      }
    }
    const result=store.importChats([{id:'large',title:'Forks',current_node:'r4998',mapping}])
    assert.equal(result.added,1)
    assert.equal(result.omitted,0)
    const id=store.list().conversations.find(c=>c.title==='Forks')!.id
    store.activate(id)
    const rows=store.read(id).messages
    const byId=new Map(rows.map(m=>[m.id,m]))
    const answer=(i:number)=>rows.find(m=>m.text.startsWith('R'+i+'END '))!.id
    assert.equal(ancestry(byId,answer(3500)).length,7002)
    return {id,initial:answer(4998),alternate:answer(4999),target:answer(3500),needle:'R3500END'}
  } finally {store.close()}
}
function prepare(dir:string) {
  if(count>1000) return forest(join(dir,'chatvas.sqlite'))
  const turns=populate(dir)
  return {id:turns[0]!.conversationId,initial:turns[5]!.answerId,alternate:turns[6]!.answerId,
    target:turns[499]!.answerId,needle:'Response 499'}
}
async function frames(page:Page) {
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
}
async function launch(dir:string,id:string,pass:string) {
  const started=performance.now()
  const session=await desktop(dir,{stressOpen:true})
  const {page}=session
  try {
    page.setDefaultTimeout(30000)
    await page.locator('.tree-card.current[data-message-id="'+id+'"]').waitFor()
    await page.locator('textarea').fill('Warm draft')
    await page.getByRole('meter').waitFor()
    await page.locator('.send:enabled').waitFor()
    await frames(page)
    data.since(pass+'Launch',started)
    data.add(pass+'PeakCards',await page.evaluate(()=>(window as Window & {peakCards?:number}).peakCards ?? 0))
    assert.equal(await page.inputValue('textarea'),'Warm draft')
    await page.locator('textarea').fill('')
    return session
  } catch(e) {await session.close();throw e}
}
async function metrics({app,page}:Desktop,label:string) {
  const info=await app.evaluate(({app,screen})=>({
    processes:app.getAppMetrics().map(p=>({type:p.type,cpu:p.cpu.percentCPUUsage,working:p.memory.workingSetSize})),
    heap:process.memoryUsage().heapUsed,resources:process.getActiveResourcesInfo().length,
    display:screen.getPrimaryDisplay().size,scale:screen.getPrimaryDisplay().scaleFactor,
    node:process.versions.node,electron:process.versions.electron,chrome:process.versions.chrome,
    accelerated:app.isHardwareAccelerationEnabled()
  }))
  const {processes,heap,resources,...setup}=info
  Object.assign(data.setup,setup,{viewport:await page.evaluate(()=>[innerWidth,innerHeight])})
  data.add(label+'MainHeapMiB',heap/1048576)
  data.add(label+'MainResources',resources)
  for(const p of processes.filter(p=>p.type==='Tab' || p.type==='Browser')) {
    data.add(label+p.type+'WorkingMiB',p.working/1024)
    data.add(label+p.type+'CpuPct',p.cpu)
  }
}
async function timeline(page:Page,target:string,needle:string) {
  await page.locator('textarea').fill('Intact draft')
  let start=performance.now()
  await page.keyboard.press('Control+Shift+t')
  await button(page,'Timeline overview').waitFor()
  await frames(page)
  data.since('rail',start)
  data.add('railTicks',await page.locator('.tick').count())
  start=performance.now()
  await button(page,'Timeline overview').press('Enter')
  const rows=page.locator('.time-list article')
  await rows.first().waitFor()
  await frames(page)
  data.since('overview',start)
  const visible=await rows.count()
  assert.ok(visible>0 && visible<=18)
  data.add('mountedRows',visible)
  const list=page.locator('.time-list')
  await list.evaluate(el=>{el.scrollTop=156*50.25})
  await frames(page)
  const visibleItem=()=>list.evaluate(el=>{
    const rect=el.getBoundingClientRect()
    const article=[...el.querySelectorAll('article')].find(row=>row.getBoundingClientRect().bottom>rect.top+2)!
    return {item:article.querySelector('strong')!.textContent,fraction:el.scrollTop/parseFloat(article.style.height)}
  })
  const first=await visibleItem()
  await page.getByLabel('Timeline detail').press('ArrowRight')
  await frames(page)
  const second=await visibleItem()
  data.add('scrollDriftRows',Math.abs(second.fraction-first.fraction))
  assert.equal(second.item,first.item)
  assert.ok(Math.abs(second.fraction-first.fraction)<0.01)
  start=performance.now()
  await page.getByLabel('Filter timeline').fill(needle)
  await page.waitForFunction(()=>document.querySelectorAll('.time-list article').length===1)
  await frames(page)
  data.since('filter',start)
  start=performance.now()
  await button(page,'Locate').press('Enter')
  await page.locator('.tree-card[data-message-id="'+target+'"]').waitFor()
  await frames(page)
  data.since('locate',start)
  await button(page,'Return to view').click()
  await button(page,'Close timeline').click()
  await page.locator('textarea').waitFor()
  assert.equal(await page.inputValue('textarea'),'Intact draft')
}

async function switches(page:Page,initial:string,alternate:string) {
  const cdp=await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const sample=async()=>Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m=>[m.name,m.value]))
  for(let i=0;i<30;i++) {
    const id=i%2?initial:alternate
    await page.evaluate(()=>{
      document.querySelector<HTMLButtonElement>('[aria-label="Zoom out"]')!.click()
    })
    await frames(page)
    if(!await page.locator('.tree-card[data-message-id="'+id+'"]').count()) {
      await button(page,'Zoom out').click()
    }
    const card=page.locator('.react-flow__node[data-id="'+id+'"] .card-target')
    await card.waitFor()
    const first=await sample()
    const click=await card.evaluate(async el=>{
      const id=el.closest<HTMLElement>('.react-flow__node')!.dataset.id
      const start=performance.mark('bench:branch-click').startTime
      ;(el as HTMLElement).click()
      for (;;) {
        await new Promise(requestAnimationFrame)
        if(document.querySelector<HTMLElement>('.tree-card.current')?.dataset.messageId===id) break
        if(performance.now()-start>8000) throw Error('Selection did not render')
      }
      const selected=performance.mark('bench:selection').startTime
      await new Promise(requestAnimationFrame)
      const current=document.querySelector<HTMLElement>('.tree-card.current')!
      const card=current.getBoundingClientRect()
      const pane=document.querySelector('.graph')!.getBoundingClientRect()
      const end=performance.mark('bench:second-frame').startTime
      return {first:selected-start,second:end-start,visible:current.dataset.messageId===id && card.left<pane.right &&
        card.right>pane.left && card.top<pane.bottom && card.bottom>pane.top}
    })
    assert.ok(click.visible)
    const last=await sample()
    data.add('firstFrameMs',click.first)
    data.add('selectionMs',click.second)
    for(const key of ['ScriptDuration','LayoutDuration','RecalcStyleDuration','TaskDuration']) {
      data.add(key+'Ms',(last[key]!-first[key]!)*1000)
    }
  }
  await cdp.detach()
}

test('measured source canvas '+count,{timeout:480000},async t=>{
  const dir=temporaryProfile(t)
  const {id,initial,alternate,target,needle}=prepare(dir)
  const filename=join(dir,'chatvas.sqlite')
  const store=new SQLiteStore(filename)
  try {
    const rows=data.timed('storageRead',()=>store.read(id).messages)
    assert.equal(rows.length,count)
    const graph=data.timed('graph',()=>store.graphState(id))
    const mapped=new Map(rows.map(m=>[m.id,m]))
    for(let i=0;i<30;i++) {
      const path=data.timed('ancestry',()=>ancestry(mapped,target))
      assert.equal(path.at(-1)!.id,target)
      const entries=data.timed('chronology',()=>chronology(rows,graph))
      assert.equal(entries.length,count)
      assert.ok(data.timed('group',()=>ticks(entries,60)).length<=60)
    }
  } finally {store.close()}
  data.add('initialBytes',disk(filename))
  const service=await stub(t)
  const cold=await launch(dir,initial,'cold')
  await cold.close()
  const session=await launch(dir,initial,'warm')
  const {page,rows}=session
  try {
    const layouts=()=>page.evaluate(()=>performance.getEntriesByName('chatlas:layout').map(m=>m.duration))
    const camera=()=>page.locator('.react-flow__viewport').getAttribute('style')
    const mounted=await page.locator('.tree-card').count()
    data.add('visible',mounted)
    assert.ok(mounted>1 && mounted<150)
    assert.equal(await page.locator('.count').textContent(),String(count))
    await metrics(session,'open')
    await page.waitForTimeout(1200)
    await metrics(session,'idle')
    if (locating) {
      const messages=rows()
      const targets=Array.from({length:30},(_,index)=>{
        const needle='R'+(3500-60*index)+'END'
        return {needle,id:String(messages.find(m=>String(m.text).startsWith(needle+' '))!.id)}
      })
      await measureLocate(page,data,initial,targets)
      assert.equal(service.requests.length,0)
      data.finish()
      return
    }
    const toggle=page.locator('.tree-card.ancestor [aria-label="Collapse branch"]').last()
    const start=performance.now()
    await toggle.evaluate(el=>(el as HTMLElement).click())
    await button(page,'Expand all').waitFor()
    await frames(page)
    data.since('fold',start)
    await button(page,'Expand all').click()
    await page.locator('.tree-card.current').waitFor()
    const view=()=>JSON.parse(String(session.db.prepare('SELECT data FROM views WHERE conversationId=?').get(id)?.data ?? '{}'))
    await frames(page)
    const positions=view().positions
    await timeline(page,target,needle)
    assert.deepEqual(view().positions,positions)
    assert.equal(await page.locator('.tree-card.current').getAttribute('data-message-id'),initial)
    const ipc=await page.evaluate(async id=>{
      const start=performance.now()
      const result=await window.chatlas.open(id)
      return {ms:performance.now()-start,count:result.ok?result.value.messages.length:0}
    },id)
    assert.equal(ipc.count,count)
    data.add('openIpcRoundTripMs',ipc.ms)
    await switches(page,initial,alternate)
    assert.equal(await page.inputValue('textarea'),'Intact draft')
    assert.equal(service.requests.length,0)
    await send(page,'[slow] timed stream')
    await button(page,'Stop').waitFor()
    const zoomed=performance.now()
    await button(page,'Zoom out').click()
    await button(page,'Zoom out').click()
    await frames(page)
    data.since('zoomTwice',zoomed)
    await page.locator('.tree-card.ancestor:not(.current)').getByRole('button',{name:'Branch here'}).last().click()
    await page.locator('textarea').waitFor()
    await page.waitForTimeout(800)
    const before=await layouts()
    const transform=await camera()
    const selected=await page.locator('.tree-card.current').getAttribute('data-message-id')
    const draft=await page.inputValue('textarea')
    for(let i=0;i<30;i++) {
      const typed=performance.now()
      await page.locator('textarea').press('z')
      await frames(page)
      data.since('keyToFrames',typed)
    }
    await page.waitForTimeout(800)
    const after=await layouts()
    assert.equal(await camera(),transform)
    assert.equal(after.length,before.length)
    data.add('streamLayouts',after.length-before.length)
    assert.equal(await page.locator('.tree-card.current').getAttribute('data-message-id'),selected)
    const pane=(await page.locator('.graph').boundingBox())!
    const pan=performance.now()
    await page.mouse.move(pane.x+12,pane.y+14)
    await page.mouse.down({button:'right'})
    await page.mouse.move(pane.x+84,pane.y+61,{steps:8})
    await page.mouse.up({button:'right'})
    await frames(page)
    assert.notEqual(await camera(),transform)
    data.since('pan',pan)
    const stop=performance.now()
    await button(page,'Stop').click()
    await button(page,'Stop').waitFor({state:'detached'})
    await frames(page)
    data.since('stop',stop)
    assert.equal(await page.inputValue('textarea'),draft+'z'.repeat(30))
    assert.equal(service.requests.length,1)
    const answer=rows().at(-1)!
    assert.equal(answer.status,'cancelled')
    assert.ok(String(answer.text).length>64)
    data.add('partialCharacters',String(answer.text).length)
    const all=await layouts()
    data.add('layouts',all.length)
    for(const ms of all) data.add('layoutMs',ms)
    await metrics(session,'final')

    // Benchmark a floating root while the large branch stays open.
    const blank = await page.evaluate(() => {
      const r=document.querySelector('.graph')!.getBoundingClientRect()
      for(let y=r.y+100;y<r.y+350;y+=22) for(let x=r.x+50;x<r.x+500;x+=22)
        if(document.elementFromPoint(x,y)?.classList.contains('react-flow__pane')) return {x,y}
    })
    assert.ok(blank)
    await page.keyboard.down('Alt')
    await page.mouse.click(blank.x,blank.y,{button:'right'})
    await page.keyboard.up('Alt')
    await page.locator('.floating-prompt textarea').waitFor()
    await page.waitForTimeout(350)
    const atStart=await layouts()
    for(let i=0;i<30;i++){
      const typed=performance.now()
      await page.keyboard.press('g')
      await frames(page)
      data.since('floatingKey',typed)
    }
    assert.equal(await page.locator('.floating-prompt textarea').inputValue(),'g'.repeat(30))
    data.add('floatingLayouts',(await layouts()).length-atStart.length)
    assert.equal((await layouts()).length,atStart.length)
    assert.equal(await page.locator('.draft-node:not(.floating-prompt) textarea').inputValue(),draft+'z'.repeat(30))
    assert.equal(service.requests.length,1)
  } finally {await session.close()}
  data.add('finalBytes',disk(filename))
  data.finish()
})
