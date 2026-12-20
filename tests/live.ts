import test from 'node:test'
import assert from 'node:assert/strict'
import { button, card, desktop, send, settled, temporaryProfile } from './harness'

// Explicit opt-in only. Requires a preinstalled local model and a running
// loopback Ollama server. Does not download anything or change its settings.
test('real offline Ollama: complete tree, stop, retry and restart', { timeout: 420000 }, async t => {
  const model = process.env.CHATVAS_TEST_MODEL
  assert.ok(model, 'Set CHATVAS_TEST_MODEL to a locally installed chat tag')
  const dir = temporaryProfile(t)
  const { page, rows, db, counts, close } = await desktop(dir)
  let restoreId = ''
  try {
    await page.waitForFunction(name => Array.from(document.querySelectorAll('select[aria-label="Model"] option'))
      .some(option => (option as HTMLOptionElement).value === name), model)
    await page.getByLabel('Model', { exact: true }).selectOption(model)
    const check = async (count: number, expected: number[]) => {
      await settled(page, count, 'completed', 95000)
      const messages = rows()
      const attempt = db.prepare('SELECT * FROM attempts ORDER BY rowid DESC LIMIT 1').get()!
      assert.ok(String(messages.at(-1)!.text).trim().length)
      assert.equal(attempt.answerId, messages.at(-1)!.id)
      assert.equal(attempt.status, 'completed')
      assert.ok(attempt.reportedModel)
      assert.equal(JSON.parse(String(attempt.route)).model, model)
      assert.deepEqual(JSON.parse(String(attempt.inputIds)), expected.map(i => messages[i]!.id))
    }
    const previewSend = async (prompt: string, expected: number[]) => {
      await page.fill('textarea', prompt)
      await button(page, 'Preview context').click()
      await page.locator('dialog[open]').waitFor()
      const preview = await page.locator('dialog pre').allTextContents()
      const before = rows()
      assert.ok(JSON.stringify(preview) === JSON.stringify([...expected.map(i => before[i]!.text), prompt]), 'Exact history preview')
      await page.locator('dialog .primary').click()
    }
    const pick = async (index: number) => {
      await button(page, 'Fit to view').click()
      await card(page, index).click()
    }
    await previewSend('Name two primary colors. Answer in two words.', [])
    await check(2, [0])
    await button(page, 'Answer again').click()
    await check(3, [0])
    await pick(1)
    await previewSend('Write a short sentence using the first color.', [0,1])
    await check(5, [0,1,3])
    await button(page, 'Answer again').last().click()
    await check(6, [0,1,3])
    await pick(2)
    await previewSend('Name a different color in one word.', [0,2])
    await check(8, [0,2,6])
    await pick(3)
    await page.locator('.tree-card.current').getByRole('button', { name: 'Edit', exact: true }).click()
    await previewSend('Use the second color in a short sentence.', [0,1])
    await check(10, [0,1,8])
    assert.equal(rows()[8]!.parentId, rows()[3]!.parentId)
    assert.equal(rows()[5]!.parentId, rows()[4]!.parentId)
    assert.equal(counts(), 6)
    t.diagnostic('Six branch actions completed with matching preview and stored input IDs.')
    const original = rows()
    await button(page, 'Fit to view').click()
    await button(page, 'Collapse branch').first().click()
    await page.waitForFunction(() => document.querySelectorAll('.tree-card').length === 1)
    await button(page, 'Expand branch').click()
    await settled(page, 10)
    await button(page, 'Zoom out').click()
    await button(page, 'Zoom in').click()
    await button(page, 'Fit to view').click()
    const root = await card(page, 0).boundingBox()
    assert.ok(root)
    await page.mouse.move(root.x + 10, root.y + root.height / 2)
    await page.mouse.down()
    await page.mouse.move(root.x + 34, root.y + 23, { steps: 8 })
    await page.mouse.up()
    await t.waitFor(() => {
      const view = db.prepare('SELECT data FROM views').get()
      return !!view && !!JSON.parse(String(view.data)).positions[original[0]!.id as string]
    })
    assert.equal(counts(), 6)
    assert.ok(JSON.stringify(rows()) === JSON.stringify(original), 'Canvas operations preserve every message')
    await pick(1)
    await send(page, 'List the numbers 1 through 55 in order, one number per line. Stop after 55.')
    await settled(page, 12, 'streaming', 60000)
    await button(page, 'Stop').click()
    await settled(page, 12, 'cancelled')
    assert.ok(String(rows()[11]!.text).length)
    await page.locator('.message-actions').last().getByText('Retry').click()
    await check(13, [0,1,10])
    assert.equal(rows()[11]!.parentId, rows()[12]!.parentId)
    assert.notEqual(rows()[11]!.id, rows()[12]!.id)
    await pick(2)
    restoreId = String(rows()[2]!.id)
    assert.equal(counts(), 8)
    assert.equal(await page.locator('.tree-card.ancestor').count(), 2)
    t.diagnostic('Stop saved a partial reply and explicit retry completed as a sibling.')
  } finally { await close() }

  const restored = await desktop(dir)
  try {
    await settled(restored.page, 13, 'completed')
    assert.equal(restored.counts(), 8)
    assert.equal(await restored.page.locator('.tree-card.current').getAttribute('data-message-id'), restoreId)
    assert.equal(await restored.page.locator('.tree-card.ancestor .message-model').textContent(), 'Local · ' + model)
    assert.equal(restored.rows()[11]!.status, 'cancelled')
    const nextModel = process.env.CHATVAS_TEST_SECOND_MODEL || model
    const modelSelect = restored.page.getByLabel('Model', { exact: true })
    await modelSelect.selectOption(nextModel)
    assert.equal(restored.counts(), 8)
    assert.equal(await restored.page.locator('.tree-card.ancestor .message-model').textContent(), 'Local · ' + model)
    const followUp = 'Name one more color. Reply in one word.'
    await restored.page.fill('textarea', followUp)
    await button(restored.page, 'Preview context').click()
    await restored.page.locator('dialog[open]').waitFor()
    const preview = await restored.page.locator('dialog pre').allTextContents()
    const messages = restored.rows()
    assert.ok(JSON.stringify(preview) === JSON.stringify([messages[0]!.text, messages[2]!.text, followUp]))
    assert.equal(restored.counts(), 8)
    t.diagnostic('Reopened 13 messages and 8 attempts. Selection, model and next preview verified.')
    await restored.page.locator('dialog .primary').click()
    await settled(restored.page, 15, 'completed', 95000)
    const after = restored.rows()
    assert.ok(JSON.stringify(after.slice(0, 13)) === JSON.stringify(messages), 'Original branches preserved')
    assert.equal(after[13]!.parentId, restoreId)
    assert.ok(String(after[14]!.text).trim().length)
    const attempt = restored.db.prepare('SELECT * FROM attempts ORDER BY rowid DESC LIMIT 1').get()!
    assert.deepEqual(JSON.parse(String(attempt.inputIds)), [messages[0]!.id, restoreId, after[13]!.id])
    assert.equal(JSON.parse(String(attempt.route)).model, nextModel)
    assert.equal(attempt.status, 'completed')
    assert.equal(attempt.answerId, after[14]!.id)
    assert.deepEqual(await restored.page.locator('.tree-card.ancestor .message-model').allTextContents(),
      ['Local · ' + model, 'Local · ' + nextModel])
    assert.equal(restored.db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok')
    assert.deepEqual(restored.db.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(restored.counts(), 9)
    t.diagnostic('Continued restored branch' + (nextModel !== model ? ' with a second model' : '') +
      '. 15 messages, 9 attempts, correct ancestry and SQLite integrity verified.')
  } finally { await restored.close() }
})
