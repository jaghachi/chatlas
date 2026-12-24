// Opt-in, local-only trial. Run after building, with an extracted export path.
// Use the test harness's isolated home, never the working Chatlas profile.
// Keep Playwright errors, screenshots, chat text and paths out of reports.
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { button,desktop,temporaryProfile } from '../harness'

const source=process.argv[2]
if(!source)throw Error('Supply a folder to test in an isolated desktop')
test('Full local export via the desktop wizard',{timeout:900000},async t=>{
  const dir=temporaryProfile(t)
  const started=performance.now()
  let step='isolated startup'
  const session=await desktop(dir)
  const elapsed=()=>Math.round((performance.now()-started)/1000)
  const {page,app,db}=session
  try {
    assert.equal(realpathSync(await app.evaluate(({app})=>app.getPath('userData'))),realpathSync(dir))
    assert.equal(realpathSync(db.location()!),realpathSync(join(dir,'chatvas.sqlite')))
    assert.equal(db.prepare('SELECT count(*) n FROM messages').get()!.n,0)
    const count=(table:string)=>Number(db.prepare('SELECT count(*) n FROM '+table).get()!.n)
    await app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})},source)
    page.setDefaultTimeout(20000)
    step='source selection'
    await button(page,'Import conversations').click()
    await page.getByRole('button',{name:/Extracted folder/}).click()
    await button(page,'Choose folder and preview').click()
    step='scan'
    await button(page,'Review detected projects').waitFor({timeout:240000})
    assert.equal(await button(page,'Review import').isDisabled(),true)
    const selected=await page.locator('.import-type input:checked').count()
    assert.equal(selected,7)
    console.log('Scanned',JSON.stringify({seconds:elapsed(),selected}))
    if(process.argv.includes('--preview')) {
      step='review names without saving'
      await button(page,'Review detected projects').click()
      const rows=page.locator('.import-group')
      const totals={groups:0,named:0,withTopics:0,withTitles:0,pages:0}
      do {
        await rows.first().waitFor()
        totals.pages++
        totals.groups+=await rows.count()
        totals.named+=await rows.locator('.import-suggestions button[aria-pressed=true]').count()
        totals.withTopics+=await rows.locator('.import-suggestions').count()
        totals.withTitles+=await rows.locator('.import-samples:has(button[title])').count()
        assert.ok(await rows.evaluateAll(list=>list.every(row=>row.scrollWidth<=row.clientWidth+1)))
        if(await button(page,'Next').isDisabled())break
        await button(page,'Next').click()
      } while(true)
      console.log('Title hints',JSON.stringify(totals))
      await button(page,'Start over').click()
      await button(page,'Choose folder and preview').waitFor()
      assert.equal(count('import_receipts'),0)
      assert.equal(count('messages'),0)
      assert.equal(count('import_blobs'),0)
      assert.equal(count('import_groups'),0)
      return
    }
    await page.getByRole('button',{name:/Folders in one project/}).click()
    await button(page,'Review import').click()
    step='review'
    await button(page,'Apply import').waitFor({timeout:300000})
    assert.equal(count('import_receipts'),0)
    assert.equal(count('messages'),0)
    assert.equal(count('import_blobs'),0)
    const counts=await page.locator('.import-counts strong').evaluateAll(els=>els.map(el=>Number(el.textContent?.replace(/[^0-9]/g,''))))
    console.log('Reviewed',JSON.stringify({seconds:elapsed(),counts}))
    step='apply'
    await button(page,'Apply import').click()
    await page.getByText('Import complete',{exact:true}).waitFor({timeout:600000})
    const groupCount=count('import_groups')
    const archived=Number(db.prepare('SELECT count(*) n FROM conversations WHERE importedArchive=1').get()!.n)
    const readable=Number(db.prepare("SELECT count(*) n FROM import_history WHERE kind IN ('text','transcripts')").get()!.n)
    const actual=[readable,count('import_blobs'),count('import_archive')]
    assert.deepEqual(actual,counts.slice(0,3))
    assert.ok(groupCount>0)
    const links=await page.locator('.import-jump').count()
    assert.ok(links>=groupCount)
    const visible=Number(db.prepare("SELECT count(*) n FROM import_history WHERE kind!='omitted'").get()!.n)
    console.log('Saved',JSON.stringify({seconds:elapsed(),readable,groupCount,links,archived,
      visible,chats:count('conversations')-1,files:count('import_blobs')}))
    step='folder navigation'
    const opened=performance.now()
    await page.locator('.import-jump').first().click()
    await page.locator('.tree-card.message').first().waitFor()
    const openMs=Math.round(performance.now()-opened)
    const visibleFolders=await page.locator('nav .file-row button[aria-expanded]').count()
    assert.equal(visibleFolders,groupCount)
    const rendered=await page.locator('nav .file-row').count()
    assert.ok(rendered<groupCount+200)
    step='archived chat count'
    const filter=performance.now()
    await page.getByLabel('Conversation filter').selectOption('Archived')
    await page.waitForFunction(n=>document.querySelectorAll('nav .file-row').length===n,archived)
    console.log('Sidebar',JSON.stringify({visibleFolders,rendered,openMs,filterMs:Math.round(performance.now()-filter)}))
    assert.equal(session.counts(),0)
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined)
  } catch {
    throw Error('Local export test failed during '+step)
  } finally {
    await session.close()
  }
})
