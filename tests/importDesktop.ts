import assert from 'node:assert/strict'
import test from 'node:test'
import { appendFileSync,mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { button,desktop,temporaryProfile } from './harness'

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
    await button(page,'Close data').click()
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
    await button(page,'Import conversations').click()
    await button(page,'Choose files and preview').click()
    await button(page,'Review import').click()
    await button(page,'Apply import').click()
    await button(page,'Done').click({timeout:30000})
    await button(page,'Trial 618').waitFor()
    assert.ok(await page.locator('nav .file-row').count()<180)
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
