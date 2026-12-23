import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { SQLiteStore } from '../src/main/storage'
import { button, desktop, temporaryProfile } from './harness'
import { pending } from './helpers'
import { stub } from './stub'

test('card trash detaches its draft input and Undo restores both together', async t => {
  const dir = temporaryProfile(t)
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  try {
    const conversationId = store.create()
    store.graph.edit({ conversationId, expected: 0, edit: {
      op: 'create', kind: 'note', title: 'Site visit', body: 'Leave the skylight open.',
      box: { x: 32, y: 48, width: 364, height: 244 }
    } })
    store.saveView(conversationId, { positions: {}, collapsed: [], viewport: { x: 0, y: 0, zoom: .75 },
      draft: { parentId: null, position: { x: 440, y: 48 } } })
  } finally { store.close() }
  const service = await stub(t)
  const { page, close } = await desktop(dir)
  try {
    const note = page.locator('.material-card')
    const attachment = page.locator('.draft-links').getByRole('button', { name: 'Site visit · v1' })
    const trash = note.getByRole('button', { name: 'Delete node Site visit', exact: true })
    const dialog = page.getByRole('dialog')
    await note.getByRole('checkbox').check()
    await attachment.waitFor()
    await trash.click()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    assert.ok(await note.getByRole('checkbox').isChecked())
    await trash.click()
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await note.waitFor({ state: 'detached' })
    await attachment.waitFor({ state: 'detached' })
    await button(page, 'Undo').click()
    await attachment.waitFor()
    assert.ok(await note.getByRole('checkbox').isChecked())
    assert.equal(await note.locator('pre').innerText(), 'Leave the skylight open.')
    assert.equal(service.requests.length, 0)
  } finally { await close() }
})

test('message trash removes just the node from the canvas and Cards can restore it after restart', async t => {
  const dir = temporaryProfile(t)
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  try {
    const id = store.create()
    const attempt = pending(id)
    store.commit({ attempt, selectionAtStart: null, newPrompt: { parentId: null, text: 'Which roof?' } })
    store.save({ ...attempt, status: 'completed', text: 'Try a green roof.' })
    store.select(id, attempt.answerId)
  } finally { store.close() }
  const service = await stub(t)
  const { page, rows, close } = await desktop(dir)
  const before = rows()
  try {
    await button(page, 'Fit to view').click()
    const draft = page.getByRole('textbox', { name: 'Message', exact: true })
    await draft.fill('Keep this question')
    const original = button(page, 'Select message 1')
    const remove = async () => {
      await button(page, 'Remove message 1 from canvas').click()
      await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click()
      await original.waitFor({ state: 'detached' })
    }
    await remove()
    assert.equal(await button(page, 'Select message 2').getAttribute('aria-pressed'), 'true')
    assert.equal(await draft.inputValue(), 'Keep this question')
    await button(page, 'Choose context').click()
    assert.ok(await page.getByLabel('Include message 1 · You').isChecked())
    await button(page, 'Choose context').click()
    await button(page, 'Undo').click()
    await original.waitFor()
    await remove()
    assert.deepEqual(rows(), before)
  } finally { await close() }
  const reopened = await desktop(dir)
  try {
    await button(reopened.page, 'Select message 2').waitFor()
    assert.equal(await button(reopened.page, 'Select message 1').count(), 0)
    await button(reopened.page, 'Canvas cards').click()
    await button(reopened.page, 'Restore message 1').click()
    await reopened.page.keyboard.press('Escape')
    await button(reopened.page, 'Select message 1').waitFor()
    assert.ok(await reopened.page.getByLabel('Include node 1', { exact: true }).isChecked())
    assert.deepEqual(reopened.rows(), before)
    assert.equal(service.requests.length, 0)
  } finally { await reopened.close() }
})
