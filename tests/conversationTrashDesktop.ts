import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import test from 'node:test'
import { unassigned } from '../src/core/library'
import { SQLiteStore } from '../src/main/storage'
import { button, desktop, settled, temporaryProfile } from './harness'
import { pending } from './helpers'
import { stub } from './stub'

function chat(store: SQLiteStore, project: string, title: string) {
  const id = store.create(project)
  const attempt = pending(id)
  store.commit({ attempt, selectionAtStart: null, newPrompt: { parentId: null, text: title } })
  store.save({ ...attempt, status: 'completed', text: 'Reply to ' + title })
  return id
}

test('conversation Trash clears the active canvas and restores or deletes items without navigating the draft', async t => {
  const dir = temporaryProfile(t)
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  const project = store.library.change({ op: 'create', name: 'Orchard' })
  const other = store.library.change({ op: 'create', name: 'Garden' })
  try {
    const foreign = chat(store, other, 'Other project')
    const archived = chat(store, project, 'Archived notes')
    const old = chat(store, project, 'Old trash')
    const older = chat(store, project, 'Older trash')
    chat(store, project, 'Keep this')
    chat(store, project, 'Background chat')
    chat(store, project, 'Current chat')
    store.organize({ folders: {}, chats: {
      [foreign]: { state: 'trash' }, [archived]: { state: 'archive' },
      [old]: { state: 'trash' }, [older]: { state: 'trash' }
    } })
  } finally { store.close() }

  await stub(t)
  const { page, db, close } = await desktop(dir)
  try {
    const header = page.locator('.chat-header h2')
    const current = () => String(db.prepare('SELECT currentId FROM workspace').get()!.currentId)
    const draft = page.locator('.composer textarea')
    const data = page.getByRole('dialog', { name: 'Projects and data' })
    const remove = async (name: string) => {
      await button(page, 'Organize ' + name).click()
      await button(page, 'Move to trash').click()
      await button(page, 'Move to trash').waitFor({ state: 'detached' })
      await button(page, 'Organize ' + name).waitFor({ state: 'detached' })
    }
    await settled(page, 2)
    const original = current()
    // Catch a transcript flashing behind the dialog even if the final selection is correct.
    const titles = await page.evaluateHandle(() => {
      const seen = new Set([document.querySelector('.chat-header h2')!.textContent])
      new MutationObserver(() => {
        const title = document.querySelector('.chat-header h2')?.textContent
        if (title) seen.add(title)
      }).observe(document.body, { childList: true, subtree: true, characterData: true })
      return seen
    })
    await remove('Background chat')
    assert.equal(current(), original)
    assert.equal(await header.innerText(), 'Current chat')
    await remove('Current chat')
    await header.filter({ hasText: /^New conversation$/ }).waitFor()
    assert.equal(await page.locator('.tree-card').count(), 0)
    assert.equal(await page.getByLabel('Active project').inputValue(), project)
    const blank = current()
    assert.notEqual(blank, original)
    await draft.fill('Keep this draft')
    if (process.env.TRASH_SHOTS) {
      await button(page, 'Solarized Dark').click()
      await page.screenshot({ path:join(process.env.TRASH_SHOTS, 'sidebar.png'), scale:'css', animations:'disabled' })
    }

    await button(page, 'Projects and data').click()
    await data.getByLabel('Keep this', { exact: true }).waitFor()
    assert.equal(await data.getByLabel('Current chat', { exact: true }).count(), 0)
    await button(page, 'Close data').click()
    await button(page, 'Trash').click()
    await button(page, 'Restore Background chat').waitFor()
    if (process.env.TRASH_SHOTS)
      await page.screenshot({ path:join(process.env.TRASH_SHOTS, 'trash.png'), scale:'css', animations:'disabled' })
    assert.doesNotMatch(await data.innerText(), /Archived notes|Other project|Keep this/)
    await button(page, 'Restore Background chat').click()
    await button(page, 'Restore Background chat').waitFor({ state: 'detached' })
    assert.equal(current(), blank)

    const consent = data.getByLabel('I understand this cannot be undone')
    await button(page, 'Permanently delete Current chat').click()
    const single = button(page, 'Permanently delete conversation')
    assert.ok(await single.isDisabled())
    await consent.check()
    await single.click()
    await single.waitFor({ state: 'detached' })
    await button(page, 'Restore Old trash').waitFor()
    assert.equal(db.prepare('SELECT 1 FROM conversations WHERE id=?').get(original), undefined)
    assert.equal(current(), blank)
    await button(page, 'Empty Trash').click()
    const all = button(page, 'Permanently delete all')
    await all.waitFor()
    if (process.env.TRASH_SHOTS)
      await page.screenshot({ path:join(process.env.TRASH_SHOTS, 'empty.png'), scale:'css', animations:'disabled' })
    assert.ok(await all.isDisabled())
    await button(page, 'Cancel').click()
    await button(page, 'Restore Old trash').waitFor()
    await button(page, 'Empty Trash').click()
    await consent.check()
    await all.click()
    await all.waitFor({ state: 'detached' })
    await button(page, 'Close data').click()
    assert.equal(current(), blank)
    assert.equal(await header.innerText(), 'New conversation')
    assert.equal(await draft.inputValue(), 'Keep this draft')
    assert.deepEqual(await titles.evaluate(seen => [...seen]), ['Current chat', 'New conversation'])
    await button(page, 'Background chat').waitFor()
    assert.deepEqual(db.prepare('SELECT title FROM conversations ORDER BY title').all().map(row => row.title),
      ['Archived notes', 'Background chat', 'Keep this', 'New conversation', 'Other project'])
  } finally { await close() }
})

test('startup, switching projects and permanent deletion never fall back to trashed conversations', async t => {
  const dir = temporaryProfile(t)
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  const project = store.library.change({ op: 'create', name: 'Orchard' })
  const other = store.library.change({ op: 'create', name: 'Garden' })
  try {
    chat(store, other, 'Still available')
    chat(store, other, 'Delete directly')
    const recent = chat(store, other, 'Last discarded')
    const stale = chat(store, project, 'Previously active')
    store.organize({ folders: {}, chats: { [recent]: { state: 'trash' }, [stale]: { state: 'trash' } } })
  } finally { store.close() }

  await stub(t)
  const { page, db, close } = await desktop(dir)
  try {
    const header = page.locator('.chat-header h2')
    const selector = page.getByLabel('Active project')
    await header.filter({ hasText: /^New conversation$/ }).waitFor()
    await selector.locator('option').first().waitFor({ state: 'attached' })
    assert.equal(await selector.inputValue(), project)
    await selector.selectOption(other)
    await button(page, 'Organize Delete directly').waitFor()
    assert.notEqual(await header.innerText(), 'Last discarded')
    await button(page, 'Delete directly').click()
    await settled(page, 2)
    await button(page, 'Projects and data').click()
    await button(page, 'Delete').click()
    await page.getByLabel('I understand this cannot be undone').check()
    await button(page, 'Permanently delete conversation').click()
    await button(page, 'Close data').waitFor({ state: 'detached' })
    await header.filter({ hasText: /^New conversation$/ }).waitFor()
    assert.equal(await selector.inputValue(), other)
    assert.equal(await page.locator('.tree-card').count(), 0)
    assert.deepEqual(db.prepare('SELECT title FROM conversations WHERE projectId=? ORDER BY title').all(other).map(row => row.title),
      ['Last discarded', 'New conversation', 'Still available'])
  } finally { await close() }
})

test('conversation Trash handles multi-select and empties all pages independently of sidebar search', async t => {
  const dir = temporaryProfile(t)
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  try {
    const chats = Object.fromEntries(Array.from({ length:50 }, () => [store.create(), { state:'trash' as const }]))
    store.organize({ folders:{}, chats })
    chat(store, unassigned, 'First selected')
    chat(store, unassigned, 'Second selected')
  } finally { store.close() }

  await stub(t)
  const { page, db, close } = await desktop(dir)
  try {
    const header = page.locator('.chat-header h2')
    await settled(page, 2)
    await button(page, 'Select chats').click()
    await page.getByLabel('Select First selected').check()
    await page.getByLabel('Select Second selected').check()
    await button(page, 'Organize selected (2)').click()
    await button(page, 'Move to trash').click()
    await header.filter({ hasText:/^New conversation$/ }).waitFor()
    await page.getByLabel('Conversation filter').selectOption('Trash')
    await page.getByLabel('Search conversations').fill('First selected')
    await button(page, 'First selected').click()
    await button(page, 'Manage Trash').click()
    const dialog = page.getByRole('dialog', { name:'Projects and data' })
    await dialog.getByText('52 conversations', { exact:true }).waitFor()
    assert.equal(await header.innerText(), 'New conversation')
    await dialog.getByRole('button', { name:'Next', exact:true }).click()
    await dialog.getByText('51–52 of 52').waitFor()
    await button(page, 'Empty Trash').click()
    await dialog.getByText(/permanently deletes 52 conversations/).waitFor()
    await dialog.getByLabel('I understand this cannot be undone').check()
    await button(page, 'Permanently delete all').click()
    await dialog.getByText('Trash is empty for this project.').waitFor()
    assert.ok(await button(page, 'Empty Trash').isDisabled())
    assert.equal(db.prepare('SELECT count(*) AS n FROM conversations').get()!.n, 1)
    assert.equal(await header.innerText(), 'New conversation')
  } finally { await close() }
})

test('Ctrl and Shift select in displayed folder order, and bulk Trash respects the search and project', async t => {
  const dir=temporaryProfile(t),store=new SQLiteStore(join(dir,'chatvas.sqlite'))
  const first=randomUUID(),last=randomUUID(),other=store.library.change({op:'create',name:'Other'})
  const folder={parent:'',color:'#6986ba',icon:'',instructions:'',notes:'',isolated:false}
  try {
    chat(store,other,'Match in another project')
    const hidden=chat(store,unassigned,'Hidden')
    const b=chat(store,unassigned,'Match B')
    const c=chat(store,unassigned,'Match C')
    const a=chat(store,unassigned,'Match A')
    chat(store,unassigned,'Current')
    store.organize({folders:{[first]:{...folder,name:'First'},[last]:{...folder,name:'Last'}},
      chats:{[a]:{folder:first,pinned:true},[b]:{folder:first},[c]:{folder:last},[hidden]:{state:'archive'}}})
  } finally {store.close()}
  await stub(t,0)
  const {page,close,db}=await desktop(dir)
  try{
    await settled(page,2)
    const row=(title:string)=>button(page,title)
    const selected=(n:number)=>button(page,'Organize selected ('+n+')').waitFor()
    await row('Match C').click({modifiers:['Shift']})
    await selected(2)
    await row('Match C').press('Escape')
    assert.equal(await row('Select all').count(),0)
    await row('Match A').click({modifiers:['ControlOrMeta']})
    await row('Match C').click({modifiers:['Shift']})
    await selected(3)
    assert.equal(await page.locator('.chat-header h2').innerText(),'Current')
    await row('Match B').click({modifiers:['ControlOrMeta']})
    await selected(2)
    await row('Last').click()
    await selected(1)
    await row('Match A').press('ControlOrMeta+a')
    await selected(3)
    await row('Match A').press('Delete')
    await page.getByText('Move 3 chats to Trash?').waitFor()
    await button(page,'Cancel').click()
    await row('Last').click()
    await selected(3)
    await page.getByLabel('Search conversations').fill('Match')
    await selected(0)
    await row('Select all').click()
    await selected(3)
    await row('Move selected chats to Trash').click()
    await row('Move to trash').click()
    await page.getByText('No matches',{exact:true}).waitFor()
    const moved=db.prepare(`SELECT c.title FROM workspace w, json_each(w.organizer,'$.chats') j
      JOIN conversations c ON c.id=j.key WHERE json_extract(j.value,'$.state')='trash' ORDER BY c.title`).all()
    assert.deepEqual(moved.map(r=>r.title),['Match A','Match B','Match C'])
    await page.getByLabel('Conversation filter').selectOption('Trash')
    await row('Select chats').click()
    await row('Match A').click()
    await page.getByLabel('Select Match B').click({modifiers:['Shift']})
    await selected(3)
    await row('Restore selected chats').click()
    await page.getByText('No matches',{exact:true}).waitFor()
    await page.getByLabel('Conversation filter').selectOption('Chats')
    await row('Match A').waitFor()
    assert.equal((await page.locator('.chat-header h2').innerText()),'Current')
  } finally {await close()}
})

test('startup after permanent deletion with no saved selection leaves other conversations closed', async t => {
  const dir = temporaryProfile(t)
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  try {
    chat(store, unassigned, 'Still in Chats')
    const current = chat(store, unassigned, 'Deleted before shutdown')
    store.library.remove(current, store.library.previewRemoval(current).stamp, true)
    assert.equal(store.list().currentId, null)
  } finally { store.close() }
  await stub(t)
  const { page, close } = await desktop(dir)
  try {
    await button(page, 'Still in Chats').waitFor()
    assert.equal(await page.locator('.chat-header h2').innerText(), 'New conversation')
    assert.equal(await page.locator('.tree-card').count(), 0)
  } finally { await close() }
})
