import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { unassigned } from '../src/core/library'
import { SQLiteStore } from '../src/main/storage'
import { button,desktop,temporaryProfile } from './harness'
import { stub,stubPort } from './stub'
import { route } from './helpers'
import { mapFixture } from './mapFixture'

test('Browse another project without leaving the draft, inspect reply branches and review optional agent evidence',{timeout:100000},async t=>{
  const dir=temporaryProfile(t)
  const model=await stub(t,0)
  const store=new SQLiteStore(join(dir,'chatvas.sqlite'))
  store.saveProfile({...route.profile,destination:'http://127.0.0.1:'+stubPort,usage:'Ollama · loopback'},null)
  const {project,empty,remote,connection,service}=await mapFixture(t,store,join(dir,'fixture.json'))
  const active=store.create(unassigned)
  service.close()
  store.close()
  remote.calls.length=0
  model.respond=messages=>{
    const {passages}=JSON.parse(messages.at(-1)!.content)
    return JSON.stringify({answer:'Two ways to power the freezer [1] [2].',links:[
      {from:1,to:2,fromQuote:passages[0].text,toQuote:passages[1].text,explanation:'The panels recharge the battery.'}
    ]})
  }
  const {app,page,db,close}=await desktop(dir)
  const snap=async(name:string)=>{
    const folder=process.env.MEMORY_MAP_SHOTS
    if(!folder)return
    mkdirSync(folder,{recursive:true})
    await page.screenshot({path:join(folder,'explore-'+name+'.png'),scale:'css',animations:'disabled'})
  }
  const resize=(width:number,height:number)=>app.evaluate(({BrowserWindow},s)=>
    BrowserWindow.getAllWindows()[0]!.setContentSize(s.width,s.height),{width,height})
  try{
    await resize(1250,840)
    await page.getByRole('meter').waitFor()
    const unlocked=await page.evaluate(async({id,secret})=>{
      const status=await window.chatlas.memoryAdmin({op:'unlock',id,secret,confirmed:true})
      return status.ok||status.issue
    },{id:connection,secret:remote.secret})
    assert.equal(unlocked,true)
    const composer=page.locator('.composer textarea')
    const draft='Unsent private note'
    await composer.fill(draft)
    await page.waitForTimeout(350)
    const settings=page.locator('dialog.preferences')
    const map=page.getByRole('dialog',{name:'Memory map',exact:true})
    const tool=(name:string)=>map.getByRole('button',{name,exact:true})
    const mem=(name:string)=>settings.getByRole('button',{name,exact:true})
    const projectPick=settings.getByLabel('Memory project')
    const search=settings.getByLabel('Search GBrain',{exact:true})
    const before=()=>({
      current:db.prepare('SELECT currentId FROM workspace').get()!.currentId,
      chats:db.prepare('SELECT id,mainId,selectedId,projectId FROM conversations ORDER BY id').all(),
      configs:db.prepare('SELECT scope,revision FROM memory_bindings ORDER BY scope').all(),
      projections:db.prepare('SELECT localId,state,revision FROM memory_projections ORDER BY localId').all()
    })
    const original=before()
    assert.equal(original.current,active)
    await button(page,'Memory').click()
    await projectPick.waitFor()
    assert.equal(await projectPick.inputValue(),unassigned)
    await projectPick.selectOption(project)
    await settings.getByText('2 conversations · 5 messages').waitFor()
    await settings.getByText('No saved facts.').waitFor()
    await settings.locator('.mem-title').filter({hasText:'Solar reserve'}).getByText(/Power/).waitFor()
    await snap('browse')
    assert.equal(await settings.getByLabel('GBrain search type').inputValue(),'everything')
    assert.equal(await mem('New memory').count(),0)
    const folder=settings.getByLabel('Memory folder')
    await folder.selectOption({label:'Power'})
    await settings.getByText('1 conversation · 3 messages').waitFor()
    await folder.selectOption('')
    await settings.getByText('No saved facts.').waitFor()
    const count=remote.calls.length
    await search.fill('solar reserve')
    await page.waitForTimeout(300)
    assert.equal(remote.calls.length,count)
    await search.press('Enter')
    await settings.getByText(/1 conversation matching/).waitFor()
    await settings.getByText('Solar reserve',{exact:true}).first().waitFor()
    assert.equal(await settings.getByText('Oil paintings',{exact:true}).count(),0)
    remote.facts.set('one',{fact:'Inverter is violet.'})
    await search.fill('violet')
    await search.press('Enter')
    await settings.locator('.mem-fact').filter({hasText:'Inverter is violet.'}).waitFor()
    await settings.getByLabel('GBrain search type').selectOption('synthesize')
    await settings.locator('.knowledge-header').getByText(/answer model is unavailable/).waitFor()
    assert.ok(await mem('Ask GBrain').isDisabled())
    assert.equal(remote.calls.filter(c=>c.name==='synthesize').length,0)
    await mem('Show all').click()
    const hold=Promise.withResolvers<void>()
    remote.state.delay=hold.promise
    await search.fill('mural')
    await search.press('Enter')
    await t.waitFor(()=>assert.ok(remote.calls.some(call=>call.args.grep==='mural')))
    await projectPick.selectOption(empty)
    hold.resolve()
    remote.state.delay=undefined
    await settings.getByText('0 conversations · 0 messages').waitFor()
    assert.doesNotMatch(await settings.innerText(),/Oil paintings|violet|Solar reserve/)
    await projectPick.selectOption(project)
    await settings.getByText('2 conversations · 5 messages').waitFor()
    await search.fill('blackout')
    await search.press('Enter')
    await settings.getByText('1 matching message').first().waitFor()
    await settings.locator('.mem-title').first().click()
    await settings.locator('.mem-pass mark').filter({hasText:'blackout'}).waitFor()
    await snap('search')
    await settings.locator('.mem-messages').getByRole('button',{name:'Show message on map'}).first().click()
    const dots=map.locator('canvas[aria-label="Message map"]')
    await dots.waitFor()
    assert.equal(await map.getByLabel('Memory project').inputValue(),project)
    // Existing links appear without clicking Find or requiring vectors.
    // The first native batch can already include both neighboring messages
    // while additional directed relationships are still arriving.
    await t.waitFor(async()=>assert.match(await tool('GBrain links').innerText(),/20$/))
    assert.equal(await dots.getAttribute('data-points'),'5')
    assert.equal(await dots.getAttribute('data-stored-lines'),'9')
    assert.equal(await dots.getAttribute('data-lines'),'0')
    await map.locator('.sky-records').getByText(/mentions/).first().waitFor()
    assert.ok(remote.calls.some(c=>c.name==='list_link_sources'))
    assert.ok(remote.calls.some(c=>c.name==='traverse_graph'))
    await snap('stored')
    await map.getByText(/does not expose message similarities/).waitFor()
    await map.locator('.sky-inspect .mem-pass').filter({hasText:'blackout'}).waitFor()
    assert.equal(await tool('By topic').getAttribute('aria-pressed'),'true')
    await tool('By reply').click()
    assert.equal(await dots.getAttribute('data-lines'),'2')
    assert.equal(await dots.getAttribute('data-stored-lines'),'3')
    await map.locator('.sky-inspect .mem-pass').filter({hasText:'blackout'}).waitFor()
    await snap('replies')
    await tool('Go to parent message').click()
    await map.locator('.sky-inspect .mem-pass').filter({hasText:'freezer'}).waitFor()
    await tool('Find GBrain links').click()
    await tool('GBrain links').waitFor()
    await tool('GBrain links').click()
    await tool('Overview').click()
    const sky=map.locator('canvas[aria-label="Conversation map"]')
    assert.equal(await sky.getAttribute('data-points'),'2')
    assert.equal(await sky.getAttribute('data-stored-lines'),'0')
    await tool('GBrain links').click()
    assert.equal(await sky.getAttribute('data-stored-lines'),'1')
    assert.equal(await sky.getAttribute('data-ungrouped'),'0')
    await tool('GBrain links').click()
    await sky.press('Enter')
    await dots.waitFor()
    await tool('Zoom out').click()
    await sky.waitFor()
    await tool('Show all').click()
    await tool('Analyze selection').click()
    await tool('Preview request').click()
    await tool('Send reviewed request').waitFor()
    assert.equal(model.requests.length,0)
    assert.doesNotMatch(await map.locator('.sky-analysis').innerText(),/Unsent private note|museum|mural/)
    await snap('review')
    await tool('Send reviewed request').click()
    await map.getByText('The panels recharge the battery.').waitFor()
    assert.equal(model.requests.length,1)
    assert.ok(!('tools' in model.requests[0]!))
    assert.doesNotMatch(JSON.stringify(model.requests),/Unsent private note|museum|mural/)
    await tool('Suggestions').click()
    assert.equal(await map.getByLabel('Agent suggestions').count(),0)
    await tool('All conversations').click()
    remote.state.neighbors=true
    remote.state.embedded=4
    await map.getByLabel('Memory project').selectOption('all')
    await map.locator('.mem-status summary').click()
    await tool('Check connections').click()
    await map.locator('.mem-status summary').click()
    await map.getByText(/4 \/ 5 messages with verified embeddings/).waitFor()
    assert.equal(await sky.getAttribute('data-lines'),'1')
    await t.waitFor(async()=>assert.equal(await sky.getAttribute('data-stored-lines'),'1'))
    const batch=Promise.withResolvers<void>()
    const stages=()=>remote.calls.filter(c=>c.name==='chatlas_neighbors'&&c.args.phase==='stage').length
    const ranks=()=>remote.calls.filter(c=>c.name==='chatlas_neighbors'&&c.args.phase==='rank').length
    const previousStages=stages(),previousRanks=ranks()
    remote.state.delayOp='chatlas_neighbors'
    remote.state.delay=batch.promise
    try{
      await tool('Refresh memories').click()
      await t.waitFor(()=>assert.ok(stages()>previousStages))
      await tool('Pause mapping').click()
      batch.resolve()
      await map.getByText(/Paused · Checking GBrain pages · 5 \/ 5/).waitFor()
      assert.equal(ranks(),previousRanks)
      assert.equal(await sky.getAttribute('data-points'),'2')
      await tool('Resume mapping').click()
      await map.getByText(/4 \/ 5 messages with verified embeddings/).waitFor()
      assert.equal(ranks(),previousRanks+1)
    }finally{batch.resolve();remote.state.delay=undefined}
    await sky.press('ArrowRight')
    await tool('Explore messages').waitFor()
    await sky.press('Enter')
    await dots.waitFor()
    await dots.press('Home')
    await dots.press('Backspace')
    await sky.waitFor()
    await resize(875,640)
    await snap('narrow')
    assert.ok(await map.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
    await tool('Close memory map').click()
    assert.equal(await composer.inputValue(),draft)
    assert.deepEqual(before(),original)
    assert.ok(!remote.calls.some(c=>/put_page|delete_page|remember|forget/.test(c.name)))
  }catch(e){
    await snap('failure')
    console.error('Synthetic fixture', (await page.locator('dialog[open]').last().innerText({timeout:800}).catch(()=>'' )).slice(-850))
    throw e
  }finally{await close()}
})
