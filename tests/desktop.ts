import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { button, card, desktop, send, settled, temporaryProfile } from './harness'
import { pending } from './helpers'
import { stub } from './stub'
import { API } from '../src/main/providers/http'
import { SQLiteStore } from '../src/main/storage'

test('a failed plan reply and expired account lead to sign-in for the same account without a resend', async t => {
  const service = await stub(t)
  const dir = temporaryProfile(t)
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  const id = randomUUID()
  try {
    const profile = { id, label: 'ChatGPT · Account 1', account: 'Account 1', provider: 'openai',
      destination: API, authorization: 'oauth' as const, usage: 'Using ChatGPT plan', available: false }
    store.saveRegistration(profile, { profileId: id, clientId: 'oaiapp_fixture', subjectHash: 'fixture',
      state: 'expired', welcomed: 1 }, null)
    const attempt = pending(store.create())
    attempt.route = { ...attempt.route, profile, model: 'gpt-6.3-astra' }
    store.commit({ attempt, newPrompt: { text: 'Test conversation', parentId: null }, selectionAtStart: null })
    store.save({ ...attempt, text: '', status: 'failed', failure: 'cloudStream' })
  } finally { store.close() }
  const { page, counts, close } = await desktop(dir)
  try {
    await page.getByText('OpenAI returned an invalid or inconsistent response stream.').waitFor()
    await page.getByLabel('Connection', { exact: true }).selectOption(id)
    await button(page, 'Sign in again').click()
    assert.equal(await page.getByLabel('ChatGPT account').inputValue(), id)
    await button(page, 'Continue with ChatGPT').waitFor()
    await button(page, 'Close settings').click()
    assert.ok(await page.locator('.composer .send').isDisabled())
    assert.equal(counts(), 1)
    assert.equal(service.requests.length, 0)
  } finally { await close() }
})

test('a fresh Electron session makes no background dictionary or other external requests', async t => {
  const service = await stub(t)
  const dir = temporaryProfile(t)
  // A renderer listener cannot observe Chromium's own requests at startup.
  // Only trace an empty, disposable profile. Never log a chat or print URLs.
  const startupNetLog = join(dir, 'startup-netlog.json')
  const { page, app, counts, close } = await desktop(dir, { startupNetLog })
  try {
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('[aria-label="Model"]')?.value)
    assert.equal(await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.session.isSpellCheckerEnabled()), false)
    await page.waitForTimeout(1400)
    assert.equal(counts(), 0)
    assert.equal(service.requests.length, 0)
    assert.equal(service.redirected, 0)
  } finally { await close() }
  const log: { events: { params?: { url?: string } }[] } = JSON.parse(readFileSync(startupNetLog, 'utf8'))
  assert.ok(log.events.length > 0)
  const external = log.events.filter(({ params }) => {
    if (!params?.url || !/^(https?|wss?):/i.test(params.url)) return false
    return !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(params.url).hostname)
  })
  assert.equal(external.length, 0, 'Unexpected external Chromium request')
})

test('Electron branching, drafts, cancel, retry, restart and immutable history', { timeout: 90000 }, async t => {
  const dir = temporaryProfile(t)
  const service = await stub(t)
  const { app, page, db, rows, counts, close } = await desktop(dir)
  let selected = ''
  try {
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('[aria-label="Model"]')?.value === 'test:1')
    assert.equal(await page.locator('.message').count(), 0)
    assert.equal(await page.locator('webview').count(), 0)
    await page.fill('textarea', 'U1')
    await button(page, 'Preview context').click()
    await page.locator('dialog[open]').waitFor()
    assert.deepEqual(await page.locator('dialog pre').allTextContents(), ['U1'])
    await button(page, 'Cancel').click()
    assert.equal(await page.inputValue('textarea'), 'U1')
    assert.equal(counts(), 0)
    await button(page, 'Send').dblclick()
    await settled(page, 2)
    assert.equal(counts(), 1)
    const first = rows()[1]!.text
    await page.getByLabel('Model', { exact: true }).selectOption('test:2')
    await button(page, 'Answer again').click()
    await settled(page, 3)
    assert.equal(rows().filter(m => m.role === 'user').length, 1)
    assert.equal(rows()[2]!.parentId, rows()[0]!.id)
    const inside = await page.locator('.graph').evaluate(el => {
      const pane = el.getBoundingClientRect()
      return [...el.querySelectorAll('.card-target')].every(card => {
        const bounds = card.getBoundingClientRect()
        return bounds.left >= pane.left && bounds.right <= pane.right
      })
    })
    assert.ok(inside, 'siblings should fit at default window size')
    await card(page, 1).focus()
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('.message-model').textContent(), 'Local · test:1')
    await page.fill('textarea', 'U2')
    await card(page, 2).click()
    assert.equal(await page.inputValue('textarea'), '')
    await page.fill('textarea', 'U3')
    await card(page, 1).click()
    assert.equal(await page.inputValue('textarea'), 'U2')
    await button(page, 'Preview context').click()
    await page.locator('dialog[open]').waitFor()
    assert.deepEqual(await page.locator('dialog pre').allTextContents(), ['U1', first, 'U2'])
    await page.locator('dialog .primary').click()
    await settled(page, 5)
    await button(page, 'Answer again').last().click()
    await settled(page, 6)
    await button(page, 'Fit to view').click()
    await card(page, 2).click()
    assert.equal(await page.inputValue('textarea'), 'U3')
    await button(page, 'Preview context').click()
    await page.locator('dialog[open]').waitFor()
    assert.deepEqual(await page.locator('dialog pre').allTextContents(), ['U1', rows()[2]!.text, 'U3'])
    await page.locator('dialog .primary').click()
    await settled(page, 8)
    await button(page, 'Fit to view').click()
    await card(page, 3).click()
    await button(page, 'Edit and send').last().click()
    assert.equal(await page.inputValue('textarea'), 'U2')
    await page.fill('textarea', 'U2 edited')
    await button(page, 'Preview context').click()
    await page.locator('dialog[open]').waitFor()
    assert.deepEqual(await page.locator('dialog pre').allTextContents(), ['U1', first, 'U2 edited'])
    await page.locator('dialog .primary').click()
    await settled(page, 10)
    const messages = rows()
    assert.equal(messages[8]!.parentId, messages[3]!.parentId)
    assert.equal(messages[3]!.text, 'U2')
    assert.equal(messages[4]!.parentId, messages[3]!.id)
    assert.equal(messages[5]!.parentId, messages[3]!.id)
    await button(page, 'Fit to view').click()
    await button(page, 'Collapse branch').first().click()
    assert.equal(await page.locator('.tree-card').count(), 1)
    await button(page, 'Expand branch').click()
    await settled(page, 10)
    await button(page, 'Zoom out').click()
    await button(page, 'Zoom in').click()
    await button(page, 'Fit to view').click()
    const target = await card(page, 0).boundingBox()
    assert.ok(target)
    await page.mouse.move(target.x + 10, target.y + 10)
    await page.mouse.down()
    await page.mouse.move(target.x + 52, target.y + 20, { steps: 7 })
    await page.mouse.up()
    await page.waitForTimeout(180)
    const view = JSON.parse(String(db.prepare('SELECT data FROM views').get()!.data))
    assert.ok(view.positions[messages[0]!.id as string])
    assert.equal(counts(), 6)
    assert.deepEqual(rows(), messages)
    await card(page, 1).click()
    await button(page, 'Continue here').last().click()
    await send(page, '[slow] U4')
    await settled(page, 12, 'streaming')
    await button(page, 'Fit to view').click()
    await card(page, 2).click()
    await page.fill('textarea', 'keep this draft')
    await button(page, 'Stop').click()
    await settled(page, 12, 'cancelled')
    assert.equal(await page.inputValue('textarea'), 'keep this draft')
    assert.ok(rows()[11]!.text)
    await card(page, 11).click()
    assert.equal(await page.locator('textarea').count(), 0)
    await page.locator('.message-actions').last().getByText('Retry').click()
    await settled(page, 13, 'streaming')
    await button(page, 'Stop').click()
    await settled(page, 13, 'cancelled')
    assert.equal(rows()[11]!.parentId, rows()[12]!.parentId)
    await button(page, 'Fit to view').click()
    await card(page, 1).click()
    selected = String(rows()[1]!.id)
    await page.fill('textarea', 'oversized'.repeat(5000))
    await button(page, 'Send').click()
    await page.getByRole('alert').waitFor()
    assert.equal((await page.inputValue('textarea')).length, 45000)
    assert.equal(counts(), 8)
    const archive = rows()
    const attempts = db.prepare('SELECT inputIds, route FROM attempts ORDER BY rowid').all()
    service.requests.forEach((body, index) => {
      const attempt = attempts[index]!
      const ids = JSON.parse(String(attempt.inputIds)) as string[]
      const expected = ids.map(id => {
        const row = archive.find(item => item.id === id)!
        return { role: row.role, content: row.text }
      })
      assert.ok(JSON.stringify(body.messages) === JSON.stringify(expected), 'HTTP request must be the exact frozen path')
      assert.equal(body.model, JSON.parse(String(attempt.route)).model + ':local')
    })
    await button(page, 'New conversation').click()
    await page.waitForFunction(() => document.querySelectorAll('.message').length === 0)
    await page.fill('textarea', 'second draft')
    await page.locator('nav button').filter({ hasText: 'U1' }).click()
    await page.locator('.message-model').waitFor()
    assert.equal((await page.inputValue('textarea')).length, 45000)
    assert.equal(await page.locator('.message').count(), 2)
    await button(page, 'Midnight').click()
    await button(page, 'Hide tree').click()
    await button(page, 'Show tree').click()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(840, 580))
    await page.waitForTimeout(240)
    for (const el of await page.locator('.composer, .composer-tools, .sidebar, .graph').all()) {
      assert.ok(await el.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    }
    assert.equal(counts(), 8)
  } finally { await close() }

  assert.equal(service.requests.length, 8)
  assert.equal(service.aborts, 2)
  assert.ok(service.requests.every(r => r.model.endsWith(":local") && r.stream && !r.shift && !r.truncate))
  assert.equal(service.redirected, 0)
  const restored = await desktop(dir)
  try {
    await settled(restored.page, 13, 'cancelled')
    assert.equal(restored.counts(), 8)
    assert.equal(await restored.page.locator('.message').last().getAttribute('data-message-id'), selected)
    assert.equal(await restored.page.locator('.message-model').textContent(), 'Local · test:1')
    assert.equal(await restored.page.locator('.workspace').getAttribute('data-theme'), 'midnight')
    assert.equal(await restored.page.locator('nav .file-row > button[title]').count(), 2)
    assert.deepEqual(restored.db.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(restored.db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok')
  } finally { await restored.close() }
})

test('hostile Markdown, forged bridge payloads, redirect refusal and model removal', async t => {
  const service = await stub(t)
  const { app, page, db, counts, close } = await desktop(temporaryProfile(t))
  try {
    await send(page, '[hostile]')
    await settled(page, 2)
    const markdown = page.locator('.assistant .markdown')
    assert.equal(await markdown.locator('img, a, iframe, script, webview, object, link').count(), 0)
    assert.equal(await markdown.locator('pre code').count(), 1)
    assert.ok(await markdown.locator('pre code').evaluate(element => {
      const selection = window.getSelection()!
      selection.selectAllChildren(element)
      return selection.toString().includes('selected') && !('unsafe' in window)
    }))
    assert.ok(!JSON.stringify(db.prepare('SELECT text FROM messages').all()).includes('INTERNAL_ONLY'))
    assert.equal(await page.evaluate(() => window.open('https://example.invalid') === null), true)
    assert.equal(app.windows().length, 1)
    const before = service.tags
    const result = await page.evaluate(async () => {
      const data = await window.chatvas.list(undefined)
      if (!data.ok) return false
      const bad = await window.chatvas.preview({
        conversationId: data.value.currentId!, model: 'test:1', action: 'continue', text: 'x', targetId: null,
        profileId: 'ollama', ...{ endpoint: 'https://example.invalid' }
      })
      const sql = await window.chatvas.open('SELECT * FROM conversations')
      const noChannel = !('invoke' in window.chatvas) && !('send' in window.chatvas) && !('on' in window.chatvas)
      return !sql.ok && !bad.ok && noChannel
    })
    assert.ok(result)
    assert.equal(service.tags, before)
    assert.equal(service.redirected, 0)
    service.redirect = true
    await button(page, 'Refresh models').click()
    await page.getByRole('alert').waitFor()
    assert.equal(service.redirected, 0)
    await page.fill('textarea', 'offline draft')
    service.redirect = false
    service.missing = true
    await button(page, 'Reconnect').click()
    await page.getByText('No matching local chat model.', { exact: false }).waitFor()
    assert.equal(await page.inputValue('textarea'), 'offline draft')
    assert.ok(await button(page, 'Send').isDisabled())
    service.missing = false
    service.offline = true
    await button(page, 'Reconnect').click()
    await page.getByText('Can’t reach Ollama.', { exact: false }).waitFor()
    assert.equal(await page.inputValue('textarea'), 'offline draft')
    service.offline = false
    await button(page, 'Reconnect').click()
    await page.getByRole('alert').waitFor({ state: 'hidden' })
    assert.equal(await page.inputValue('textarea'), 'offline draft')
    assert.equal(counts(), 1)
    assert.equal(service.requests.length, 1)
    assert.equal(service.redirected, 0)
  } finally { await close() }
})

test('abrupt termination reopens a partial reply as interrupted without resending it', async t => {
  const service = await stub(t)
  const dir = temporaryProfile(t)
  const session = await desktop(dir)
  let killed = false
  try {
    await send(session.page, '[slow] interrupt')
    await settled(session.page, 2, 'streaming')
    await session.page.waitForTimeout(600)
    assert.ok(session.rows()[1]!.text)
    // On Windows Playwright launches through a shell. Kill the actual app
    // created for this temporary profile so its database is released.
    const pid = await session.app.evaluate(() => process.pid)
    const closed = session.app.waitForEvent('close')
    session.db.close()
    killed = process.kill(pid, 'SIGKILL')
    await closed
  } finally { if (!killed) await session.close() }
  const restored = await desktop(dir)
  try {
    await settled(restored.page, 2, 'interrupted')
    assert.ok(restored.rows()[1]!.text)
    assert.equal(restored.counts(), 1)
    assert.equal(service.requests.length, 1)
    assert.equal(restored.db.prepare('SELECT failure FROM attempts').get()!.failure, 'restarted')
    await restored.page.locator('.message-actions').last().getByText('Retry').waitFor()
  } finally { await restored.close() }
})

test('slow metadata, changed preview and failed final save never retarget, lose drafts or repeat inference', async t => {
  const service = await stub(t)
  const dir = temporaryProfile(t)
  const { page, counts, rows, close } = await desktop(dir)
  const db = new DatabaseSync(join(dir, 'chatvas.sqlite'))
  const gate = Promise.withResolvers<void>()
  try {
    await send(page, 'Question')
    await settled(page, 2)
    await button(page, 'Answer again').click()
    await settled(page, 3)
    service.pause = gate.promise
    const before = service.shows
    await send(page, 'Hold this draft')
    await t.waitFor(() => service.shows > before)
    await card(page, 1).click()
    gate.resolve()
    service.pause = undefined
    await page.locator('textarea:not([readonly])').waitFor()
    assert.equal(await page.inputValue('textarea'), '')
    assert.equal(counts(), 2)
    await card(page, 2).click()
    assert.equal(await page.inputValue('textarea'), 'Hold this draft')
    await button(page, 'Preview context').click()
    await page.locator('dialog[open]').waitFor()
    service.digest = '9'
    await page.locator('dialog .primary').click()
    await page.getByText('The preview has changed.', { exact: false }).waitFor()
    assert.equal(await page.inputValue('textarea'), 'Hold this draft')
    assert.equal(counts(), 2)
    db.exec("CREATE TRIGGER broken BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'storage error'); END")
    await button(page, 'Send').click()
    await button(page, 'Retry save').waitFor()
    assert.equal(rows()[4]!.status, 'pending')
    assert.equal(counts(), 3)
    await button(page, 'New conversation').click()
    await page.locator('nav button').filter({ hasText: 'Question' }).click()
    await button(page, 'Retry save').waitFor()
    assert.ok(await page.locator('.message .markdown').last().textContent())
    db.exec('DROP TRIGGER broken')
    await button(page, 'Retry save').click()
    await button(page, 'Retry save').waitFor({ state: 'hidden' })
    await settled(page, 5)
    assert.ok(rows()[4]!.text)
    assert.equal(rows()[4]!.status, 'completed')
    assert.equal(counts(), 3)
    assert.equal(service.requests.length, 3)
  } finally { gate.resolve(); db.close(); await close() }
})

test('returning during the final model check shows the committed turn without another reopen', async t => {
  const service = await stub(t)
  const { page, counts, rows, close } = await desktop(temporaryProfile(t))
  const gate = Promise.withResolvers<void>()
  try {
    await send(page, 'First question')
    await settled(page, 2)
    const parent = rows()[1]!.id
    await page.fill('textarea', 'Follow-up')
    await button(page, 'Preview context').click()
    await page.locator('dialog[open]').waitFor()
    service.pause = gate.promise
    const before = service.shows
    await page.locator('dialog .primary').click()
    await t.waitFor(() => service.shows > before)
    await button(page, 'New conversation').click()
    await page.locator('.welcome').waitFor()
    await page.locator('nav button').filter({ hasText: 'First question' }).click()
    await page.locator('.message-model').waitFor()
    assert.equal(counts(), 1)
    gate.resolve()
    await t.waitFor(() => counts() === 2 && rows()[3]?.status === 'completed')
    await settled(page, 4, 'completed', 5000)
    assert.equal(rows()[2]!.parentId, parent)
    assert.equal(await page.locator('.message').last().getAttribute('data-message-id'), rows()[3]!.id)
    assert.equal(service.requests.length, 2)
  } finally { gate.resolve(); await close() }
})
