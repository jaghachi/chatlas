import assert from 'node:assert/strict'
import test,{type TestContext} from 'node:test'
import { appendFileSync,mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { button,desktop,temporaryProfile } from './harness'
import {simulatedMemory} from './memoryFixture'
import {mockProvisioning} from './provisioningFixture'
import {defaults,initialPolicy} from '../src/core/memory'
import {stub} from './stub'

test('Import wizard · folder, project selection, Recovery, expandable history and local media', {timeout:100000},async t=>{
  const dir=temporaryProfile(t),source=join(dir,'export')
  mkdirSync(source)
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=','base64')
  const message=(parent:string|null,role:string,text:string)=>({parent,message:{author:{role},content:{parts:[text]}}})
  writeFileSync(join(source,'file-one.dat'),image)
  writeFileSync(join(source,'conversations-000.json'),JSON.stringify([
    {id:'one',title:'Forecast',conversation_template_id:'g-p-climate',current_node:'a2',mapping:{
      q:{parent:null,message:{author:{role:'user'},content:{content_type:'multimodal_text',
        parts:['Where is the rain?',{content_type:'image_asset_pointer',asset_pointer:'file-service://file-one',size_bytes:image.length}]}}},
      a:message('q','assistant','Checking the radar.'),
      a2:message('a','assistant','It is east of the mountains.'),
      lost:message('absent','user','I lost my link'),child:message('lost','assistant','Follow up')}},
    {id:'two',title:'Water cycle',conversation_template_id:'g-p-ocean',mapping:{q:message(null,'user','A question')}}
  ]))
  const session=await desktop(dir)
  const {app,page,db}=session
  async function shot(name:string) {
    if(process.env.CHATLAS_IMPORT_SHOTS)await page.screenshot({scale:'css',path:join(process.env.CHATLAS_IMPORT_SHOTS,name+'.png')})
  }
  try {
    await app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})},source)
    if(!await page.locator('.sidebar').isVisible())await button(page,'Toggle conversations').click()
    await button(page,'Import conversations').click()
    await page.getByRole('button',{name:/Extracted folder/}).click()
    await shot('source')
    await page.getByText('Use a universal JSON template').click()
    const example=page.getByLabel('Universal JSON example')
    assert.equal(JSON.parse(await example.inputValue()).conversations[0].mode,'transcript')
    await button(page,'Branching chat').click()
    await button(page,'Select JSON').click()
    assert.equal(await example.evaluate(e=>(e as HTMLTextAreaElement).selectionEnd),(await example.inputValue()).length)
    assert.equal(JSON.parse(await example.inputValue()).conversations[0].mode,'tree')
    await page.getByText('Use a universal JSON template').click()
    await button(page,'Choose folder and preview').click()
    await button(page,'Review detected projects').waitFor()
    const transfer=page.getByLabel('Transfer imported conversations to GBrain')
    assert.equal(await transfer.isChecked(),false)
    await transfer.check()
    for(const name of ['Include eligible user messages','Include eligible assistant responses','Include all completed branches'])
      assert.equal(await page.getByLabel(name).isChecked(),true)
    assert.equal(await page.getByRole('button',{name:/Automatic preparation/}).getAttribute('aria-pressed'),'true')
    await page.getByRole('button',{name:/Guided setup/}).click()
    assert.equal(await page.getByLabel('Automatically create missing GBrain project sources').isChecked(),false)
    await button(page,'Configure GBrain and provisioning').click()
    await page.getByText('GBrain connections',{exact:true}).waitFor()
    assert.equal(await page.locator('.import-settings input[type=password]').count(),0)
    await button(page,'Return to import').click()
    assert.equal(await transfer.isChecked(),true)
    await transfer.uncheck()
    await shot('options')
    assert.equal(await button(page,'Review import').isDisabled(),true)
    await button(page,'Review detected projects').click()
    await page.getByLabel('Name for Project 01').fill('Weather')
    const total=page.locator('.import-section p[aria-live] strong')
    const before=await total.textContent()
    await page.getByLabel('Destination for Project 02').selectOption('skip')
    assert.notEqual(await total.textContent(),before)
    await shot('review')
    await button(page,'Review import').click()
    await button(page,'Apply import').waitFor()
    await shot('confirm')
    assert.equal(db.prepare('SELECT count(*) n FROM import_receipts').get()!.n,0)
    appendFileSync(join(source,'conversations-000.json'),' ')
    await button(page,'Apply import').click()
    await page.getByText(/Check the refreshed preview/).waitFor()
    assert.equal(await page.getByLabel('Name for Project 01').inputValue(),'Weather')
    assert.equal(await page.getByLabel('Destination for Project 02').inputValue(),'skip')
    assert.equal(db.prepare('SELECT count(*) n FROM import_receipts').get()!.n,0)
    await button(page,'Review import').click()
    await button(page,'Apply import').click()
    await page.getByText('Import complete',{exact:true}).waitFor()
    await shot('done')
    await button(page,'Open Recovery').click()
    await page.locator('.recovery-row').first().waitFor()
    assert.equal(await page.locator('.recovery-row').count(),2)
    await page.locator('.recovery-row').filter({hasText:'I lost my link'}).click()
    await page.getByRole('button',{name:/known follow-ups/}).click()
    await page.waitForFunction(()=>document.querySelectorAll('.recovery-row').length===1)
    await shot('recovery')
    await button(page,'Close settings').click()
    await button(page,'Forecast').click()
    await button(page,'Expand 2 messages by Assistant').click()
    await page.waitForFunction(()=>document.querySelectorAll('.tree-card.message').length===3)
    await button(page,'Fit to view').click()
    await button(page,'Preview').first().click()
    await page.locator('.imported-file img').waitFor()
    await shot('history')
    await button(page,'Collapse 2 messages by Assistant').click()
    await page.waitForFunction(()=>document.querySelectorAll('.tree-card.message').length===2)
    assert.equal(db.prepare('SELECT count(*) n FROM messages').get()!.n,3)
    assert.equal(db.prepare('SELECT count(*) n FROM import_files').get()!.n,1)
    assert.equal(db.prepare('SELECT count(*) n FROM import_groups').get()!.n,1)
  } catch(e) {
    await shot('failure')
    throw e
  } finally {await session.close()}
})

test('Project name suggestions · check the titles, accept a hint, edit and review before creating folders',async t=>{
  const dir=temporaryProfile(t),file=join(dir,'conversations.json')
  const source=[
    ['garden','Planning the garden'],['garden','Rose garden watering'],['garden','Garden lighting'],
    ['garden','Winter garden'],['garden','Watering schedule'],['garden','Mulching'],
    ['garden','Soil samples'],['garden','Growing mint'],['garden','Gravel path'],['garden','Fence costs'],
    ['garden','Grafting'],['garden','Landscaping'],['garden','Strawberries'],['ocean','Tidal currents'],
    ['solar','Solar panel cost'],['solar','Solar panel efficiency'],['solar','Solar panel installation']
  ]
  writeFileSync(file,JSON.stringify(source.map(([group,title],index)=>({id:'chat-'+index,title,
    conversation_template_id:'g-p-'+group,create_time:1700000000+index*2592000,
    mapping:{q:{parent:null,message:{author:{role:'user'},content:{parts:['Sample message']}}}}}))))
  const session=await desktop(dir)
  const {app,page,db}=session
  try {
    await app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})},file)
    if(!await page.locator('.sidebar').isVisible())await button(page,'Toggle conversations').click()
    await button(page,'Import conversations').click()
    await button(page,'Choose files and preview').click()
    const suggestions=page.getByRole('checkbox',{name:/Use suggested names/})
    await suggestions.waitFor()
    assert.equal(await suggestions.isChecked(),true)
    await page.getByRole('button',{name:/Separate Chatlas projects/}).click()
    await button(page,'Review detected projects').click()
    assert.equal(await page.getByLabel('Destination for Project 01').inputValue(),'project')
    await button(page,'Auto import').click()
    await page.getByRole('button',{name:/Folders in one project/}).click()
    await button(page,'Review import').click()
    await page.getByText('Garden · Folder · 13 chats').waitFor()
    await page.getByText('Project 02 · Folder · 1 chat').waitFor()
    await page.getByText('Solar panel · Folder · 3 chats').waitFor()
    await button(page,'Change choices').click()
    await button(page,'Review detected projects').click()
    const name=(n:number)=>page.getByLabel('Name for Project 0'+n)
    assert.equal(await name(1).inputValue(),'Garden')
    if(process.env.CHATLAS_IMPORT_SHOTS)await page.screenshot({scale:'css',animations:'disabled',path:join(process.env.CHATLAS_IMPORT_SHOTS,'choices.png')})
    await page.locator('.import-group').nth(2).scrollIntoViewIfNeeded()
    if(process.env.CHATLAS_IMPORT_SHOTS)await page.screenshot({scale:'css',path:join(process.env.CHATLAS_IMPORT_SHOTS,'hints.png')})
    await suggestions.uncheck()
    assert.equal(await name(1).inputValue(),'Project 01')
    await button(page,'Use “Watering” for Project 01 · 2 titles').click()
    await page.getByText('Watering schedule',{exact:true}).waitFor()
    await page.getByRole('button',{name:/Use chat title “Tidal currents”/}).click()
    await suggestions.check()
    assert.equal(await name(1).inputValue(),'Watering')
    assert.equal(await name(2).inputValue(),'Tidal currents')
    assert.equal(await name(3).inputValue(),'Solar panel')
    await button(page,'View all 13 titles').click()
    await page.getByText('Garden lighting',{exact:true}).waitFor()
    await button(page,'Next titles').click()
    await page.getByText('Strawberries',{exact:true}).waitFor()
    await button(page,'Previous titles').click()
    await page.getByText('Garden lighting',{exact:true}).waitFor()
    await button(page,'Hide list').click()
    await page.getByLabel('Filter detected projects').fill('Tidal')
    await page.getByLabel('Filter detected projects').fill('LIGHTING')
    await page.getByText('Garden lighting',{exact:true}).waitFor()
    assert.equal(await page.locator('.import-group').count(),1)
    await page.getByLabel('Filter detected projects').fill('No such title')
    await page.getByText('No groups match your filters.').waitFor()
    assert.equal(await button(page,'Skip filtered').isDisabled(),true)
    await page.getByLabel('Filter detected projects').fill('')
    await page.getByLabel('Project evidence').selectOption('numbered')
    assert.equal(await page.locator('.import-group').count(),1)
    await name(2).fill('Ocean research')
    await page.getByLabel('Destination for Project 02').selectOption('project')
    assert.equal(await name(2).inputValue(),'Ocean research')
    await page.getByLabel('Destination for Project 02').selectOption('folder')
    await button(page,'Skip filtered').click()
    assert.equal(await page.getByLabel('Destination for Project 02').inputValue(),'skip')
    await page.getByLabel('Destination for Project 02').selectOption('folder')
    assert.equal(await name(2).inputValue(),'Ocean research')
    await button(page,'Auto import').click()
    await button(page,'Review detected projects').click()
    await page.getByLabel('Project evidence').selectOption('all')
    assert.equal(await name(1).inputValue(),'Watering')
    assert.equal(await name(2).inputValue(),'Ocean research')
    await button(page,'Review import').click()
    await page.getByText('Watering · Folder · 13 chats').waitFor()
    await page.getByText('Ocean research · Folder · 1 chat').waitFor()
    assert.equal(db.prepare('SELECT count(*) n FROM import_groups').get()!.n,0)
    await button(page,'Apply import').click()
    await page.getByText('Import complete',{exact:true}).waitFor()
    const org=JSON.parse(String(db.prepare('SELECT organizer FROM workspace').get()!.organizer))
    assert.deepEqual(Object.values(org.folders as Record<string,{name:string}>).map(f=>f.name).sort(),
      ['Ocean research','Solar panel','Watering'])
  } catch(e) {
    if(process.env.CHATLAS_IMPORT_SHOTS)await page.screenshot({scale:'css',path:join(process.env.CHATLAS_IMPORT_SHOTS,'hints-error.png')})
    throw e
  } finally {await session.close()}
})

test('Large import sidebar reaches the last chat and keeps search and archive filters usable',async t=>{
  const dir=temporaryProfile(t),file=join(dir,'conversations.json')
  const rows=Array.from({length:620},(_,i)=>({id:'c'+i,title:'Trial '+i,create_time:1700000000+i,update_time:1700000000+i,
    is_archived:i===619,mapping:{m:{parent:null,message:{author:{role:'user'},content:{parts:['Question '+i]}}}}}))
  writeFileSync(file,JSON.stringify(rows))
  const session=await desktop(dir)
  const {app,page}=session
  try {
    await app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})},file)
    if(!await page.locator('.sidebar').isVisible())await button(page,'Toggle conversations').click()
    await button(page,'Import conversations').click()
    await button(page,'Choose files and preview').click()
    await button(page,'Review import').click()
    await button(page,'Apply import').click()
    await button(page,'Done').click({timeout:30000})
    await button(page,'Trial 618').waitFor()
    assert.ok(await page.locator('nav .file-row').count()<180)
    await page.getByLabel('Search conversations').fill('Trial')
    await button(page,'Trial 618').click({modifiers:['ControlOrMeta']})
    await page.locator('nav').evaluate(el=>{el.scrollTop=el.scrollHeight})
    await button(page,'Trial 0').click({modifiers:['Shift']})
    await button(page,'Organize selected (619)').waitFor()
    await button(page,'Clear all').click()
    await button(page,'Select all').click()
    await button(page,'Organize selected (619)').waitFor()
    assert.ok(await page.locator('nav .file-row').count()<180)
    await button(page,'Select chats').click()
    await page.getByLabel('Search conversations').fill('')
    await page.locator('nav').evaluate(el=>{el.scrollTop=el.scrollHeight})
    await button(page,'Trial 0').click()
    await page.locator('.tree-card.message').filter({hasText:'Question 0'}).waitFor()
    const search=page.getByLabel('Search conversations',{exact:true})
    await search.fill('Trial 313')
    await button(page,'Trial 313').click()
    await page.locator('.tree-card.message').filter({hasText:'Question 313'}).waitFor()
    await search.fill('')
    await page.getByLabel('Conversation filter').selectOption('Archived')
    await button(page,'Trial 619').waitFor()
    assert.equal(await page.locator('nav .file-row').count(),1)
    await page.getByLabel('Conversation filter').selectOption('Chats')
    await button(page,'Trial 618').waitFor()
    assert.ok(await page.locator('nav .file-row').count()<180)
  } finally {await session.close()}
})

test('Guided JSON import · verify reading order, choose auto organization and jump to a separate project',async t=>{
  const dir=temporaryProfile(t),file=join(dir,'external.json')
  writeFileSync(file,JSON.stringify({threads:[{id:'one',title:'Mapped chat',project:'Coast',messages:[
    {id:'1',sender:'Human',body:'Where are we?'},{id:'2',sender:'Bot',body:'Near the ocean.'}
  ]}]}))
  const session=await desktop(dir)
  const {app,page,db}=session
  try {
    await app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})},file)
    if(!await page.locator('.sidebar').isVisible())await button(page,'Toggle conversations').click()
    await button(page,'Import conversations').click()
    await button(page,'Choose files and preview').click()
    await page.getByLabel('Source name').fill('Example service')
    await page.getByLabel(/I verified this reading order/).check()
    await page.getByLabel(/Save mapping rules locally/).check()
    if(process.env.CHATLAS_IMPORT_SHOTS)await page.screenshot({scale:'css',path:join(process.env.CHATLAS_IMPORT_SHOTS,'mapping.png')})
    await button(page,'Check mapping').click()
    await button(page,'Auto import').click()
    assert.equal(await button(page,'Review import').isDisabled(),true)
    await page.getByRole('button',{name:/Separate Chatlas projects/}).click()
    await button(page,'Clear selection').click()
    assert.equal(await button(page,'Review import').isDisabled(),true)
    await button(page,'Select all').click()
    await button(page,'Review import').click()
    await button(page,'Apply import').click()
    await page.getByRole('button',{name:/Coast · 1 chat/}).click()
    await button(page,'Mapped chat').waitFor()
    assert.equal(await page.getByLabel('Active project').locator('option:checked').textContent(),'Coast')
    assert.equal(db.prepare("SELECT count(*) n FROM import_history WHERE provider='Example service'").get()!.n,2)
    assert.equal(db.prepare('SELECT count(*) n FROM import_mappings').get()!.n,1)
  } catch(e) {
    if(process.env.CHATLAS_IMPORT_SHOTS)await page.screenshot({scale:'css',path:join(process.env.CHATLAS_IMPORT_SHOTS,'mapping-error.png')})
    throw e
  } finally {await session.close()}
})

test('Unified import · review exact messages, verify a known page and inspect real preview evidence without sending',{timeout:90000},async t=>{
  const dir=temporaryProfile(t),server=await simulatedMemory(t,'personal')
  const file=join(dir,'history.json'),secret=join(dir,'scoped-token.txt')
  writeFileSync(file,JSON.stringify([{id:'fixture',title:'Orchard history',mapping:{
    q:{parent:null,message:{author:{role:'user'},content:{parts:['Store violets in the blue ceramic pot.']}}},
    a:{parent:'q',message:{author:{role:'assistant'},content:{parts:['The planter is on the western balcony.']}}}
  }}]))
  writeFileSync(secret,server.secret+'\r\n')
  const model=await stub(t,0)
  const {app,page,close,rows}=await desktop(dir)
  const pick=(path:string)=>app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})},path)
  const panel=page.locator('.import-wizard')
  const action=(name:string)=>panel.getByRole('button',{name,exact:true})
  try{
    page.setDefaultTimeout(10000)
    await page.getByRole('meter').waitFor()
    await pick(file)
    if(!await page.locator('.sidebar').isVisible())await button(page,'Toggle conversations').click()
    await button(page,'Import conversations').click()
    await button(page,'Choose files and preview').click()
    await page.getByLabel('Transfer imported conversations to GBrain').check()
    await action('Configure GBrain and provisioning').click()
    await pick(secret)
    const settings=page.locator('.import-settings')
    await settings.getByLabel('Connection name').fill('My personal memory')
    await settings.getByLabel('MCP endpoint').fill(server.endpoint)
    await settings.getByLabel('GBrain source ID').fill('personal')
    await settings.getByLabel('Authentication').selectOption('bearer')
    await button(page,'Choose secret file and test connection').click()
    await settings.getByText(/Connection saved/).waitFor()
    await settings.getByRole('button',{name:'Memory',exact:true}).click()
    await settings.getByLabel('Default memory provider').selectOption('gbrain')
    await settings.getByLabel('Personal memory connection').selectOption({index:1})
    await button(page,'Apply defaults').click()
    await settings.getByText('Saved.',{exact:true}).waitFor()
    await button(page,'Return to import').click()
    await button(page,'Review import').click()
    await panel.getByLabel('Proposed GBrain assignments').getByText(/Personal · personal/).waitFor()
    await button(page,'Apply import').click()
    await panel.getByText('Projects linked. No messages sent yet.').waitFor()
    await action('Inspect outgoing records').click()
    await panel.locator('.memory-records summary').last().click()
    await panel.getByText(/Unverified assistant response/).waitFor()
    assert.equal(server.pages.size,0)
    assert.equal(await action('Start transfer').isDisabled(),true)
    await panel.getByLabel(/I approve sending these 2 messages/).check()
    await action('Start transfer').click()
    await panel.getByText('Completed',{exact:true}).waitFor({timeout:18000})
    assert.equal(server.pages.size,2)
    assert.equal(server.facts.size,0)
    assert.equal(rows().length,2)
    await action('Verify and inspect').click()
    await action('Test connection').click()
    await panel.getByText('Connection and source verified.').waitFor()
    await action('Review synchronized records').click()
    await panel.locator('.memory-records summary').first().click()
    await action('Use this page for verification').click()
    server.state.semanticPage=await panel.getByLabel('Expected page slug').inputValue()
    assert.ok(server.pages.has(server.state.semanticPage))
    await panel.getByLabel('Paraphrased question').fill('Where should I put the flowers?')
    await action('Run read-only check').click()
    await panel.getByText('Semantic retrieval verified.').waitFor()
    await action('Preview context').click()
    const preview=page.getByRole('dialog',{name:'Preview context'})
    await preview.getByText(/GBrain records included/).waitFor()
    await preview.locator('pre').filter({hasText:'blue ceramic pot'}).first().waitFor()
    assert.equal(await preview.getByRole('button',{name:'Send'}).count(),0)
    await preview.getByRole('button',{name:'Return to import'}).click()
    assert.equal(model.requests.length,0)
    assert.equal(rows().length,2)
    await action('Search GBrain knowledge').click()
    await page.getByText('1 conversation · 2 messages',{exact:true}).waitFor()
    await page.locator('.mem-title').filter({hasText:'Orchard history'}).waitFor()
    assert.equal(await page.getByLabel('GBrain search type').inputValue(),'everything')
    await page.getByLabel('GBrain search type').selectOption('hybrid')
    await page.getByLabel('Search GBrain',{exact:true}).fill('violets')
    await page.locator('.knowledge-search').getByRole('button',{name:'Search',exact:true}).click()
    await page.locator('.knowledge-details pre').first().waitFor()
    assert.ok(!(await page.locator('body').innerText()).includes(server.secret))
  }finally{await close()}
})

async function failedProjectImport(t:TestContext,data:unknown[]){
  const dir=temporaryProfile(t),server=await simulatedMemory(t,'home'),peer=server.peer('orchard')
  const fixture=await mockProvisioning(t,server.endpoint,'orchard',peer.secret)
  const file=join(dir,'history.json'),secret=join(dir,'token.txt')
  writeFileSync(file,JSON.stringify(data))
  await stub(t,0)
  const session=await desktop(dir)
  const {app,page,close}=session
  const pick=(path:string)=>app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})},path)
  async function choose(){
    await pick(file)
    if(!await page.locator('.sidebar').isVisible())await button(page,'Toggle conversations').click()
    await button(page,'Import conversations').click()
    await button(page,'Choose files and preview').click()
    await page.getByRole('button',{name:/Separate Chatlas projects/}).click()
    await page.getByLabel('Transfer imported conversations to GBrain').check()
    await page.getByRole('button',{name:/Guided setup/}).click()
    // Retain the previous single-path scenario for archives already in review.
    await page.getByLabel('Include all completed branches').uncheck()
    await page.getByLabel('Automatically create missing GBrain project sources').check()
  }
  try{
    page.setDefaultTimeout(10000)
    await pick(secret)
    writeFileSync(secret,server.secret)
    const ok=await page.evaluate(async({connection,defaults,initialPolicy})=>{
      const grant=await window.chatlas.memoryCredential({op:'connect',connection,confirmed:true})
      if(!grant.ok||!grant.value)return false
      const personal=grant.value.connections[0]!.id
      const saved=await window.chatlas.memoryAdmin({op:'defaults',confirmed:true,settings:{
        ...defaults,provider:'gbrain',policy:{...initialPolicy,personal,server:personal,capture:'complete'}}})
      return saved.ok
    },{connection:server.connection('personal'),defaults,initialPolicy})
    assert.ok(ok)
    await choose()
    await button(page,'Configure GBrain and provisioning').click()
    await page.getByText('Connect provisioning service',{exact:true}).click()
    await page.getByLabel('Provisioning base URL').fill(fixture.base)
    writeFileSync(secret,fixture.secret)
    await pick(secret)
    await button(page,'Choose token file and test provisioning').click()
    await page.getByText('Provisioning service verified.').waitFor()
    await button(page,'Test provisioning access').click()
    await page.getByText(/Provisioning access verified/).waitFor()
    await button(page,'Return to import').click()
    await button(page,'Review import').click()
    await page.getByText('Future capture · Complete exchanges · Reviewed summaries off',{exact:true}).waitFor()
    await page.getByLabel(/Authorize source creation after local import/).check()
    assert.equal(fixture.calls.length,2)
    fixture.result.status=503
    fixture.result.issue='source-lock-addon'
    await button(page,'Apply import and provision').click()
    const panel=page.locator('.import-wizard')
    await panel.getByText(/Transfer hasn’t started/).waitFor()
    await panel.getByText(/native writer lock add-on.*HTTP 503/).first().waitFor()
    await button(page,'Done').click()
    return {...session,choose,panel,fixture,server,peer}
  }catch(error){await close();throw error}
}

test('Projects show failed setup separately from missing sources and stay accessible after reload',{timeout:95000},async t=>{
  const q={parent:null,message:{author:{role:'user'},content:{parts:['Question']}}}
  const a={parent:'q',message:{author:{role:'assistant'},content:{parts:['Answer']}}}
  const projects=Array.from({length:48},(_,i)=>({
    id:'item'+i,title:'Notes '+(i+1),project_id:'project'+i,project_name:'Sample project '+(i+1),
    mapping:i===47?{q,a,b:a}:{q,a}
  }))
  const {app,page,close,fixture,server,panel,db}=await failedProjectImport(t,[...projects,{id:'home',title:'Local chat',mapping:{q,a}}])
  try{
    const sidebar=page.locator('.sidebar')
    const review=page.locator('main .canvas-transfer')
    const projects=sidebar.getByRole('region',{name:'Projects'})
    await review.getByText('47 source errors').waitFor()
    assert.equal(fixture.calls.length,49)
    await page.evaluate(()=>localStorage.setItem('chatlas.sidebarWidth','366'))
    await page.reload()
    await review.getByText('47 source errors').waitFor()
    assert.equal(await projects.getByRole('button',{name:/Setup failed/}).count(),47)
    await button(page,'GBrain for Sample project 48 · Needs setup').waitFor()
    if(process.env.CHATLAS_IMPORT_SHOTS)await sidebar.screenshot({path:join(process.env.CHATLAS_IMPORT_SHOTS,'projects.png')})
    await page.getByRole('separator',{name:'Resize sidebar'}).press('Home')
    await button(page,'Select chats').click()
    await button(page,'Select all').click()
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setSize(840,580))
    await page.waitForFunction(()=>window.innerHeight<=580)
    if(process.env.CHATLAS_IMPORT_SHOTS)await sidebar.screenshot({path:join(process.env.CHATLAS_IMPORT_SHOTS,'projects-small.png')})
    assert.ok(await sidebar.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.scrollHeight<=el.clientHeight))
    assert.ok(await sidebar.locator('nav').evaluate(el=>el.clientHeight>=60))
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setSize(1440,920))
    await page.getByLabel('Filter projects').fill('project 43')
    assert.equal(await projects.getByRole('button',{name:/Open project/}).count(),1)
    await button(page,'Open project Sample project 43').click()
    await button(page,'Notes 43').waitFor()
    assert.equal(await button(page,'Clear all').count(),0)
    await button(page,'GBrain for Sample project 43 · Setup failed').click()
    await panel.getByText(/47 destinations with errors/).waitFor()
    await panel.getByText(/native writer lock add-on/).first().waitFor()
    await panel.getByText('Review 47 other projects and Global conversations individually').waitFor()
    await button(page,'Fix all').waitFor()
    await button(page,'Retry source setup for Sample project 43').waitFor()
    if(process.env.CHATLAS_IMPORT_SHOTS)await panel.screenshot({path:join(process.env.CHATLAS_IMPORT_SHOTS,'review.png')})
    await button(page,'Done').click()
    await button(page,'GBrain for Sample project 48 · Needs setup').click()
    await button(page,'Set up source for Sample project 48').click()
    await panel.getByText(/No source was requested/).waitFor()
    assert.equal(fixture.calls.length,49)
    assert.equal(server.pages.size,0)

    // Link one source individually, then fix the rest from that project's
    // review. Leave one failure and one ambiguous path for separate handling.
    const ids=new Map(db.prepare('SELECT name,id FROM projects').all().map(row=>[row.name,String(row.id)]))
    const id=(n:number)=>ids.get('Sample project '+n)!
    for(let i=1;i<=47;i++){
      const source='sample-'+i
      fixture.projects.set(id(i),{source,token:server.peer(source).secret,status:i===1?503:0})
    }
    fixture.result.status=0
    await button(page,'Done').click()
    await button(page,'GBrain for Sample project 2 · Setup failed').click()
    await button(page,'Retry source setup for Sample project 2').click()
    await panel.getByText(/Created · sample-2 ·/).waitFor()
    await panel.getByText(/Source linked\. No messages/).waitFor()
    await panel.getByText('47 projects need a source · 46 failed').waitFor()
    assert.equal(fixture.calls.length,50)
    const hold=Promise.withResolvers<void>()
    fixture.result.delay=hold.promise
    try{
      await button(page,'Fix all').click()
      await button(page,'Stop provisioning').waitFor()
      assert.equal(await button(page,'Fix all').count(),0)
      assert.equal(await panel.getByRole('progressbar',{name:'Project setup'}).getAttribute('max'),'47')
      assert.ok(await button(page,'Prepare transfer preview').isDisabled())
      await button(page,'Done').click()
      await review.getByText(/of 47 projects checked/).waitFor()
      await review.click()
      await button(page,'Stop provisioning').waitFor()
    }finally{fixture.result.delay=undefined;hold.resolve()}
    await panel.getByText('Last setup · 45 linked · 1 failed · 1 skipped').waitFor({timeout:50000})
    assert.equal(fixture.calls.length,96)
    assert.equal(await panel.getByText(/Skipped projects had no eligible messages/).count(),1)
    fixture.projects.get(id(1))!.status=0
    await button(page,'Fix all').click()
    await panel.getByText('Last setup · 1 linked · 0 failed · 1 skipped').waitFor()
    await panel.getByText('1 chat awaiting source access').waitFor()
    assert.match(await panel.getByRole('status').innerText(),/Sample project 48 still needs a source/)
    assert.equal(await button(page,'Set up source').count(),0)
    assert.equal(await button(page,'Fix all').count(),0)
    assert.equal(fixture.calls.length,97)
    const requests=(n:number)=>fixture.calls.filter(c=>c.path.endsWith('/projects/'+id(n)+'/source'))
    assert.equal(requests(1).length,3)
    assert.equal(requests(2).length,2)
    assert.equal(requests(48).length,0)
    assert.equal(new Set(fixture.calls.filter(c=>c.method==='PUT').map(c=>c.key)).size,47)
    assert.equal(db.prepare('SELECT count(*) n FROM memory_connections').get()!.n,48)
    assert.equal(db.prepare('SELECT 1 FROM memory_sync_jobs').get(),undefined)
    assert.equal(db.prepare('SELECT 1 FROM memory_sync_runs').get(),undefined)
    assert.equal(server.calls.filter(c=>c.name==='put_page').length,0)
    await button(page,'Done').click()
    await review.getByText('1 project skipped').waitFor()
    await page.reload()
    await button(page,'GBrain for Sample project 2 · Linked · 0 sent').waitFor()
    assert.equal(await projects.getByRole('button',{name:/GBrain for Sample project \d+ · Linked · 0 sent/}).count(),47)
    await button(page,'GBrain for Unassigned · Linked · 0 sent').waitFor()
    await button(page,'GBrain for Sample project 48 · Needs setup').waitFor()
    assert.equal(fixture.calls.length,97)

    // A fresh catch-up can now include the branched project that was
    // ineligible under the older single-path approval.
    await button(page,'GBrain for Sample project 48 · Needs setup').click()
    await button(page,'Transfer missing messages').click()
    await panel.getByText(/Review 48 ready destinations/).waitFor({timeout:30000})
    assert.equal(await button(page,'Start transfer').count(),1)
    assert.equal(await button(page,'Inspect paths').count(),0)
    const finalSource=server.peer('sample-48')
    fixture.projects.set(id(48),{source:'sample-48',token:finalSource.secret,status:0})
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setSize(840,600))
    await button(page,'Set up source').click()
    await panel.getByText(/Review 49 ready destinations/).waitFor({timeout:30000})
    const start=button(page,'Start transfer')
    assert.equal(await start.count(),1)
    assert.equal(await start.isDisabled(),true)
    const visible=await start.evaluate(el=>{
      const r=el.getBoundingClientRect(),pane=el.closest('.import-wizard')!.getBoundingClientRect()
      return r.top>=pane.top&&r.bottom<=pane.bottom
    })
    assert.ok(visible)
    assert.equal(server.calls.filter(c=>c.name==='put_page').length,0)
    await panel.getByLabel(/I approve sending these 99 messages/).check()
    if(process.env.CHATLAS_IMPORT_SHOTS)await page.screenshot({path:join(process.env.CHATLAS_IMPORT_SHOTS,'all-destinations.png'),animations:'disabled'})
    await start.click()
    await button(page,'View transfers').click()
    await panel.getByText(/Missing messages · 49 destinations/).waitFor()
    await panel.getByText(/GBrain accepted 99 of 99 messages/).waitFor({timeout:45000})
    assert.equal(server.pages.size,2)
    assert.equal(finalSource.pages.size,3)
    assert.equal(server.calls.filter(c=>c.name==='put_page').length,99)
    assert.equal(db.prepare("SELECT count(DISTINCT connection) n FROM memory_projections").get()!.n,49)
  }finally{await close()}
})

test('Unified project import · verify provisioning, recover the pending review and reimport without duplicate writes',{timeout:95000},async t=>{
  const {page,close,choose,panel,fixture,server,peer,rows,db}=await failedProjectImport(t,[{id:'orchard',title:'Orchard harvest',project_id:'orchard',project_name:'Orchard',mapping:{
    q:{parent:null,message:{author:{role:'user'},content:{parts:['What color are our apples?']}}},
    a:{parent:'q',message:{author:{role:'assistant'},content:{parts:['The apples are amber.']}}}
  }}])
  try{
    await button(page,'Open project Orchard').click()
    await button(page,'Orchard harvest').waitFor()
    await button(page,'GBrain for Orchard · Setup failed').click()
    await panel.getByText(/HTTP 503/).first().waitFor()
    assert.equal(fixture.calls.length,3)
    fixture.result.status=0
    await button(page,'Retry source setup for Orchard').click()
    await panel.getByText(/Created · orchard/).waitFor()
    await panel.getByText(/Automatic recall off · Future capture · Complete exchanges · Reviewed summaries off/).waitFor()
    assert.equal(fixture.calls.length,4)
    assert.equal(fixture.calls.at(-1)?.key,fixture.calls.at(-2)?.key)
    assert.doesNotMatch(JSON.stringify(fixture.calls),/apples|Orchard|harvest/)
    assert.equal(server.pages.size,0)
    assert.equal(peer.pages.size,0)
    await button(page,'Done').click()
    await button(page,'GBrain for Orchard · Linked · 0 sent').waitFor()
    await button(page,'Open project Unassigned').click()
    await page.locator('main .canvas-transfer').filter({hasText:/0 accepted/}).click()
    await panel.getByText('Projects linked. No messages sent yet.').waitFor()
    await button(page,'Done').click()
    if(!await page.locator('.sidebar').isVisible())await button(page,'Toggle conversations').click()
    await button(page,'Import conversations').click()
    await page.getByRole('button',{name:/Continue GBrain review/}).click()
    await button(page,'Prepare transfer preview').click()
    await panel.getByLabel(/I approve sending these 2 messages/).check()
    await button(page,'Start transfer').click()
    await button(page,'Done').click()
    await t.waitFor(()=>assert.equal(peer.pages.size,2),{timeout:15000})
    await button(page,'GBrain for Orchard · 2 accepted').waitFor()
    await choose()
    await button(page,'Review import').click()
    await button(page,'Apply import').click()
    await panel.getByText('No new readable messages to transfer.').waitFor()
    assert.equal(server.pages.size,0)
    assert.equal(peer.pages.size,2)
    assert.equal(fixture.calls.length,4)
    assert.equal(server.calls.filter(c=>c.name==='put_page').length,2)
    assert.equal(rows().length,2)
    assert.equal(db.prepare('SELECT count(*) n FROM conversations WHERE source IS NOT NULL').get()!.n,1)
    assert.equal(db.prepare('SELECT count(*) n FROM memory_sync_jobs').get()!.n,2)
  }finally{await close()}
})

test('Earlier approvals stay separate without pushing catch-up below a long list of projects',{timeout:60000},async t=>{
  const dir=temporaryProfile(t),server=await simulatedMemory(t,'personal')
  await stub(t,0)
  const {SQLiteStore}=await import('../src/main/storage')
  const {Archives}=await import('../src/main/storage/archives')
  const {Vault}=await import('../src/main/credentials/vault')
  const {MemoryService}=await import('../src/main/memory/service')
  const {unassigned}=await import('../src/core/library')
  const store=new SQLiteStore(join(dir,'chatvas.sqlite'))
  const service=new MemoryService(store,Vault.sessionOnly(''),false)
  try{
    const personal=await server.connect(service,'personal')
    await service.admin({op:'defaults',settings:{...defaults,provider:'gbrain',policy:{...initialPolicy,server:personal,personal}},confirmed:true})
    const file=join(dir,'earlier.json')
    writeFileSync(file,JSON.stringify(Array.from({length:49},(_,i)=>({id:'previous'+i,title:'Previous chat '+i,mapping:{
      q:{parent:null,message:{author:{role:'user'},content:{parts:['Question '+i]}}},
      a:{parent:'q',message:{author:{role:'assistant'},content:{parts:['Answer '+i]}}}
    }}))))
    const api=new Archives(store)
    const plan=await api.preview([file],{alias:'earlier',projectId:unassigned,linkLegacy:false,restore:false,content:['text']})
    assert.equal(api.apply(plan.stamp,true,100).added,49)
    for(const {id} of store.library.db.prepare('SELECT id FROM conversations WHERE source IS NOT NULL').all()){
      const run=await service.history.analyze({project:unassigned,chats:[String(id)],paths:{},messages:true,assistants:true,
        unambiguous:true,memories:false,summaries:false})
      service.history.changeRuns([run.id],'start')
      service.history.changeRuns([run.id],'pause')
    }
    // Older Settings approvals lack a shared batch ID, even on the same source.
    store.library.db.exec("UPDATE memory_sync_runs SET summary=json_remove(summary,'$.batchId','$.approvedAt')")
  }finally{service.close();store.close()}
  const requests=server.state.requests
  const {app,page,close}=await desktop(dir)
  try{
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setContentSize(840,580))
    if(!await page.locator('.sidebar').isVisible())await button(page,'Toggle conversations').click()
    await page.locator('main .canvas-transfer').click()
    const panel=page.locator('.transfer-center')
    await panel.getByText('All ongoing transfers (49)').waitFor()
    await panel.getByText(/GBrain accepted 0 of 98 messages/).waitFor()
    const rows=panel.getByRole('region',{name:'Ongoing transfers'}).locator('.transfer-row')
    assert.equal(await rows.count(),49)
    const check=button(page,'Transfer missing messages')
    assert.ok(await check.evaluate(el=>{
      const r=el.getBoundingClientRect(),pane=el.closest('.transfer-center')!.getBoundingClientRect()
      return r.top>=pane.top&&r.bottom<=pane.bottom
    }))
    if(process.env.CHATLAS_IMPORT_SHOTS)await page.screenshot({path:join(process.env.CHATLAS_IMPORT_SHOTS,'previous-transfers.png'),animations:'disabled'})
    const row=rows.first()
    await row.locator('summary').first().press('Enter')
    await row.getByText(/GBrain accepted 0 of 2 messages/).waitFor()
    assert.equal(await panel.locator('.transfer-batch').count(),1)
    assert.equal(server.state.requests,requests)
  }finally{await close()}
})

test('Missing messages · closed import, all branches, one approval, progress and optional search at narrow width',{timeout:100000},async t=>{
  const dir=temporaryProfile(t),server=await simulatedMemory(t,'personal')
  await stub(t,0)
  const file=join(dir,'previous.json')
  const entry=(role:string,parent:string|null,text:string,status?:string)=>({parent,message:{author:{role},content:{parts:[text]},status}})
  writeFileSync(file,JSON.stringify([{id:'previous',title:'Ceramic pots',mapping:{
    q:entry('user',null,'Where should the pots go?'),a:entry('assistant','q','In the greenhouse.'),
    b:entry('assistant','q','On the porch.'),f:entry('user','b','How much water?'),p:entry('assistant','f','Incomplete','in_progress')
  }}]))
  const {app,page,close,db}=await desktop(dir)
  const shot=async(name:string)=>{
    if(process.env.CHATLAS_IMPORT_SHOTS)await page.screenshot({path:join(process.env.CHATLAS_IMPORT_SHOTS,name+'.png'),scale:'css',animations:'disabled'})
  }
  const panel=page.locator('.import-wizard')
  try{
    await app.evaluate(({BrowserWindow,dialog},path)=>{
      BrowserWindow.getAllWindows()[0]!.setContentSize(840,600)
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})
    },file)
    assert.ok(await page.evaluate(async({connection,secret,defaults,initialPolicy})=>{
      const grant=await window.chatlas.memoryAdmin({op:'connect',connection,secret,confirmed:true})
      if(!grant.ok)return false
      const personal=grant.value.connections[0]!.id
      return (await window.chatlas.memoryAdmin({op:'defaults',confirmed:true,settings:{...defaults,provider:'gbrain',
        automatic:false,policy:{...initialPolicy,personal,server:personal}}})).ok
    },{connection:server.connection('personal'),secret:server.secret,defaults,initialPolicy}))
    if(!await page.locator('.sidebar').isVisible())await button(page,'Toggle conversations').click()
    await button(page,'Import conversations').click()
    await button(page,'Choose files and preview').click()
    await button(page,'Review import').click()
    await button(page,'Apply import').click()
    await panel.getByText('Import complete',{exact:true}).waitFor()
    assert.equal(db.prepare("SELECT count(*) n FROM import_operations WHERE state='closed'").get()!.n,1)
    await button(page,'Done').click()
    const status=page.locator('main .canvas-transfer')
    assert.equal(await status.count(),0)
    await button(page,'Settings').click()
    await page.locator('dialog.preferences').getByRole('button',{name:'Memory',exact:true}).click()
    await button(page,'Transfer').click()
    await button(page,'Transfer missing messages').click()
    await panel.getByText(/Review 1 ready destination/).waitFor()
    await panel.getByLabel(/I approve sending these 3 messages/).check()
    assert.equal(server.pages.size,0)
    assert.equal(await panel.getByRole('button',{name:'Inspect paths'}).count(),0)
    await button(page,'Start transfer').focus()
    await shot('missing-approval')
    assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth))
    const hold=Promise.withResolvers<void>()
    server.state.delayOp='put_page'
    server.state.delay=hold.promise
    try{
      await page.keyboard.press('Enter')
      await panel.getByText(/GBrain accepted 0 of 3/).waitFor()
      await button(page,'Done').click()
      await status.getByText('0 of 3 accepted').waitFor()
      assert.ok(await status.evaluate(el=>{
        const bar=el.getBoundingClientRect(),graph=document.querySelector('.graph')!.getBoundingClientRect()
        return bar.top>=graph.bottom&&bar.bottom===window.innerHeight&&bar.left===graph.left&&
          bar.right===graph.right&&el.scrollWidth<=el.clientWidth
      }))
      await page.waitForFunction(()=>document.querySelector('.draft-node')!.getBoundingClientRect().bottom<=
        document.querySelector('.canvas-tools')!.getBoundingClientRect().top)
      await shot('transfer-live')
      await button(page,'Toggle conversations').click()
      await status.click()
      await panel.getByText(/GBrain accepted 0 of 3/).waitFor()
      await shot('transfer-details')
    }finally{hold.resolve()}
    await panel.getByText(/Transfer complete · 100%/).waitFor({timeout:22000})
    await panel.getByText(/Indexing unconfirmed/).waitFor()
    assert.equal(server.pages.size,3)
    await shot('transfer-summary')
    const before=server.state.requests
    await button(page,'Test search').click()
    await panel.getByLabel('Accepted message').waitFor()
    await button(page,'Done').click()
    assert.equal(server.state.requests,before)
    await status.getByText('3 saved').waitFor()
    assert.doesNotMatch(await status.innerText(),/transfer|accepted/i)
    await status.press('Enter')
    await panel.getByText(/GBrain accepted 3 of 3/).waitFor()
    await button(page,'Test search').click()
    await panel.getByLabel('Accepted message').waitFor()
    assert.equal(server.state.requests,before)
    const id=await panel.getByLabel('Accepted message').inputValue()
    server.state.semanticPage=String(db.prepare('SELECT remoteId FROM memory_projections WHERE localId=(SELECT localId FROM memory_sync_jobs WHERE id=?)').get(id)!.remoteId)
    await panel.getByLabel('Paraphrased question').fill('Any suggested location for the planters?')
    await shot('transfer-test')
    await button(page,'Run read-only check').click()
    await panel.getByText(/Semantic search found this sample first/).waitFor()
    await panel.getByText(/Indexing unconfirmed/).waitFor()
    assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth))
    await button(page,'Transfer missing messages').click()
    await panel.getByText(/No eligible new messages/).waitFor()
    await panel.getByText(/3 already synchronized/).waitFor()
    assert.equal(server.calls.filter(c=>c.name==='put_page').length,3)
    assert.equal(server.calls.filter(c=>c.name==='query').length,1)
    await button(page,'Done').click()
    // The knowledge map reads stored links. Opening Transfers itself stays local.
    const mapStart=server.calls.length
    await button(page,'Memory map').click()
    const knowledge=page.locator('.knowledge-map')
    await knowledge.getByText(/Transferred chats are saved as pages/).waitFor()
    await knowledge.getByRole('button',{name:'GBrain links',exact:true}).waitFor()
    const mapReads=server.calls.slice(mapStart).map(c=>c.name)
    assert.ok(mapReads.every(name=>['whoami','sources_list','list_link_sources','traverse_graph','get_page'].includes(name)),mapReads.join(', '))
    const reads=server.state.requests
    await shot('knowledge-transfers')
    await knowledge.getByRole('button',{name:'View transfers'}).click()
    await panel.getByText(/GBrain accepted 3 of 3/).waitFor()
    assert.equal(server.state.requests,reads)
  }catch(e){await shot('missing-failure');throw e}
  finally{await close()}
})
