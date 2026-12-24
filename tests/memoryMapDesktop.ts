import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { cite } from '../src/core/library'
import { SQLiteStore } from '../src/main/storage'
import { button, desktop, settled, temporaryProfile } from './harness'
import { pending } from './helpers'
import { stub } from './stub'

const decision = 'Hydraulic pump target is 30 PSI.'
const excerpt = 'Pump flow is 2 L/min.'
const privateNote = 'Hydraulic pump target is 85 PSI.'
const otherBranch = 'Pump flow is 9 L/min.'

function seed(dir: string) {
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  try {
    const lib = store.library
    const project = lib.change({ op:'create', name:'Perceptile' })
    const other = lib.change({ op:'create', name:'Irrigation' })
    function turn(chat: string, question: string, text: string) {
      const attempt = pending(chat)
      store.commit({ attempt, selectionAtStart:null, newPrompt:{ text:question, parentId:null } })
      store.save({ ...attempt, text, status:'completed' })
      return attempt.answerId
    }
    const design = store.create(project)
    const origin = turn(design, 'Actuator requirements', decision)
    lib.memory({ op:'remember', conversationId:design, kind:'decision', scope:'project', accepted:true,
      text:decision, sources:[cite(design,origin,'message',decision)] })
    lib.memory({ op:'remember', conversationId:design, kind:'fact', scope:'project', accepted:true,
      text:'Enclosure width is 60 mm.', sources:[] })
    lib.memory({ op:'remember', conversationId:store.create(other), kind:'decision', scope:'project',
      accepted:true, text:privateNote, sources:[] })
    const bench = store.create(project)
    turn(bench, 'Flow measurements', excerpt)
    turn(bench, 'High speed trial', otherBranch)
    store.create(project)
  } finally { store.close() }
}

test('memory map scopes project sources and distinguishes a draft estimate from a saved reply', async t => {
  const dir = temporaryProfile(t)
  seed(dir)
  const service = await stub(t)
  const { app, page, db, rows, close } = await desktop(dir)
  try {
    const shots = process.env.MEMORY_MAP_SHOTS
    const capture = async (name:string) => {
      if (!shots) return
      mkdirSync(shots, { recursive:true })
      await page.screenshot({ path:join(shots,name+'.png'), scale:'css', animations:'disabled' })
    }
    const resize = (width:number,height:number) => app.evaluate(({ BrowserWindow }, size) =>
      BrowserWindow.getAllWindows()[0]!.setContentSize(size.width,size.height), { width,height })
    const state = () => ({
      current:db.prepare('SELECT currentId FROM workspace').get(),
      chats:db.prepare('SELECT id,projectId,selectedId,mainId FROM conversations ORDER BY id').all(),
      memories:db.prepare('SELECT id,status,revision FROM memory ORDER BY id').all(),
      messages:rows(), requests:service.requests.length
    })
    const draft = page.locator('.composer textarea')
    const map = page.getByRole('dialog', { name:'Memory map', exact:true })
    const tab = (name:string) => map.getByRole('button', { name, exact:true })
    async function checkSources(view:'Project'|'Draft'|'Reply') {
      await tab(view).click()
      await map.getByText(decision).first().waitFor()
      if (view !== 'Project') await map.getByText(excerpt).first().waitFor()
      const text = await map.innerText()
      assert.ok(!text.includes(privateNote))
      assert.ok(!text.includes(otherBranch))
      await capture(view.toLowerCase())
    }
    await resize(1400,900)
    await page.getByRole('meter').waitFor()
    const prompt = 'Which hydraulic pump fits the prototype?'
    await draft.fill(prompt)
    const before = state()
    await button(page,'Memory map').click()
    await checkSources('Project')
    await map.getByLabel('Filter map').fill('enclosure')
    assert.ok(!(await map.innerText()).includes(decision))
    await map.getByText('Enclosure width is 60 mm.').first().waitFor()
    await checkSources('Draft')
    await map.getByRole('button',{name:/^Omitted/}).click()
    await map.getByText('Already represented').first().waitFor()
    await tab('Close memory map').click()
    assert.equal(await draft.inputValue(),prompt)
    assert.deepEqual(state(),before)

    await button(page,'Preview context').click()
    await button(page,'Map inputs').click()
    await map.getByText(decision).first().waitFor()
    await map.getByText(excerpt).first().waitFor()
    assert.equal(service.requests.length,0)
    await tab('Close memory map').click()
    await page.locator('dialog footer').getByRole('button',{name:'Send',exact:true}).click()
    await settled(page,2)
    assert.equal(service.requests.length,1)
    const actual = service.requests[0]!.messages.map(m => m.content)
    for (const source of [decision,excerpt]) assert.equal(actual.filter(s => s.includes(source)).length,1)
    for (const source of [privateNote,otherBranch]) assert.ok(!actual.some(s => s.includes(source)))

    // A different, recall-disabled draft cannot change the historical request.
    await page.getByLabel('Recall · Perceptile').uncheck()
    const followUp = 'Keep this unsent draft.'
    await draft.fill(followUp)
    const after = state()
    await button(page,'Memory map').click()
    await checkSources('Reply')
    await resize(980,700)
    await page.waitForFunction(() => innerWidth <= 1000)
    await capture('reply-compact')
    await tab('Draft').click()
    await map.getByText(/Automatic recall is off/).waitFor()
    await map.getByText('Your message').first().waitFor()
    assert.ok(!(await map.innerText()).includes(decision))
    await resize(840,580)
    await page.waitForFunction(()=>innerWidth<=850)
    await capture('chat-context')
    assert.ok(await map.evaluate(el=>el.scrollWidth<=el.clientWidth && el.scrollHeight<=el.clientHeight+1))
    await page.keyboard.press('Escape')
    await map.waitFor({ state:'hidden' })
    assert.equal(await draft.inputValue(),followUp)
    assert.ok(!await page.getByLabel('Recall · Perceptile').isChecked())
    assert.deepEqual(state(),after)

    await resize(1400,900)
    await button(page,'Inspect message 2').click()
    await button(page,'Map reply inputs').click()
    await map.locator('.mm-node').filter({hasText:excerpt}).click()
    await tab('Show on canvas').click()
    await map.waitFor({state:'hidden'})
    await button(page,'Return to view').waitFor()
    await page.locator('.tree-card').filter({hasText:excerpt}).first().waitFor()
    assert.equal(service.requests.length,1)
  } finally { await close() }
})
