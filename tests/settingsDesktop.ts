import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Requests } from '../src/core/contracts'
import { button, desktop, send, settled, temporaryProfile } from './harness'
import { fixtureKey, studioStub } from './studioStub'
import { stub } from './stub'
import { SQLiteStore } from '../src/main/storage'
import { pending } from './helpers'

test('reasoning follows model and scope, falling back to provider default when a saved effort disappears', async t => {
  const service = await stub(t)
  service.names = ['alpha:1', 'beta:1', 'fixed:1', 'model-codex:1', 'model-codex:cloud', 'silent:1']
  service.efforts.set('alpha:1:local', ['low', 'deep_v2'])
  service.efforts.set('beta:1:local', ['medium', 'quiet'])
  service.efforts.set('fixed:1:local', [true])
  service.efforts.set('silent:1:local', [false])
  const { page, close } = await desktop(temporaryProfile(t))
  try {
    const picker = page.getByLabel('Model', { exact: true })
    const settings = button(page, 'Model settings')
    const effort = page.getByLabel('Reasoning effort')
    await page.getByRole('meter').waitFor()
    await settings.click()
    await page.getByLabel('Apply to').selectOption('global')
    await effort.selectOption('low')
    await page.getByLabel('Apply to').selectOption({ label: 'This chat' })
    await effort.selectOption('deep_v2')
    await page.getByText('Capabilities and discovery details').click()
    const diagnostics = await page.locator('.reasoning-list').innerText()
    for (const status of ['Configurable', 'Fixed by provider', 'Unsupported', 'Unknown', 'Model details', 'deep_v2']) {
      assert.ok(diagnostics.includes(status), status)
    }
    const codex = await page.locator('.codex-status').innerText()
    assert.match(codex, /model-codex:1/)
    assert.match(codex, /model-codex:cloud/)
    assert.match(codex, /Cloud-backed/)
    await button(page, 'Done').click()
    await picker.selectOption('beta:1')
    await settings.click()
    assert.deepEqual(await effort.locator('option').evaluateAll(items => items.map(item =>
      (item as HTMLOptionElement).value)), ['@inherit', '', 'medium', 'quiet'])
    await effort.selectOption('quiet')
    await button(page, 'Done').click()
    await picker.selectOption('alpha:1')
    assert.equal(await settings.innerText(), 'deep_v2')
    service.efforts.set('alpha:1:local', ['low', 'light'])
    await button(page, 'Refresh models').click()
    await settings.filter({ hasText: /^Default$/ }).waitFor()
    await settings.click()
    assert.equal(await effort.inputValue(), '')
    await page.getByText('The saved effort is unavailable.', { exact: false }).waitFor()
    await button(page, 'Done').click()
    await send(page, 'Use the provider default')
    await settled(page, 2)
    assert.equal(service.requests[0]?.think, undefined)
    service.efforts.set('alpha:1:local', ['low', 'deep_v2'])
    await button(page, 'Refresh models').click()
    await settings.filter({ hasText: /^deep_v2$/ }).waitFor()
    await picker.selectOption('beta:1')
    assert.equal(await settings.innerText(), 'quiet')
    await settings.click()
    await page.getByLabel('Apply to').selectOption('global')
    await page.getByLabel('Preferred model').selectOption('beta:1')
    await effort.selectOption('medium')
    await page.getByLabel('Apply to').selectOption({ label: 'This chat' })
    await effort.selectOption('@inherit')
    await button(page, 'Done').click()
    service.efforts.set('beta:1:local', ['low', 'high'])
    await button(page, 'Refresh models').click()
    await settings.filter({ hasText: /^Default$/ }).waitFor()
    await settings.click()
    await page.getByText('The saved effort is unavailable.', { exact: false }).waitFor()
    await page.getByLabel('Apply to').selectOption('global')
    assert.equal(await effort.inputValue(), '')
    await button(page, 'Clear saved effort').click()
    assert.equal(await page.locator('.effort-warning').count(), 0)
    await button(page, 'Done').click()
  } finally { await close() }
})

test('a rejected effort is disabled without replaying the prompt or changing models', async t => {
  const service = await stub(t)
  service.efforts.set('test:1:local', [false, true])
  service.rejectEffort = true
  const { page, close } = await desktop(temporaryProfile(t))
  try {
    await page.getByRole('meter').waitFor()
    await button(page, 'Model settings').click()
    await page.getByLabel('Reasoning effort').selectOption('true')
    await button(page, 'Done').click()
    await send(page, 'Reject this setting')
    await settled(page, 2, 'failed')
    assert.equal(service.requests.length, 1)
    assert.equal(service.requests[0]?.think, true)
    await button(page, 'Model settings').click()
    assert.equal(await page.getByLabel('Reasoning effort').count(), 0)
    await page.locator('.generation-settings').getByText('The provider rejected', { exact: false }).waitFor()
    await button(page, 'Done').click()
    await page.locator('.composer .send').click()
    await settled(page, 3)
    assert.equal(service.requests.length, 2)
    assert.equal(service.requests[1]?.think, undefined)
    assert.equal(service.requests[1]?.model, 'test:1:local')
  } finally { await close() }
})

test('a prior implicit model survives a reordered catalog and a failed runtime check disables generation', async t => {
  const dir = temporaryProfile(t)
  const service = await stub(t)
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  try {
    const attempt = pending(store.create())
    attempt.route = { ...attempt.route, model: 'test:2', modelLabel: 'Old display name' }
    store.commit({ attempt, selectionAtStart: null, newPrompt: { text: 'Existing prompt', parentId: null } })
    store.save({ ...attempt, status: 'completed', text: 'Existing reply' })
  } finally { store.close() }
  const { page, close } = await desktop(dir)
  try {
    await page.getByRole('meter').waitFor()
    const picker = page.getByLabel('Model', { exact: true })
    assert.equal(await picker.inputValue(), 'test:2')
    await page.fill('.composer textarea', 'Preserve this draft')
    service.context = null
    await picker.selectOption('test:1')
    await button(page, 'Configure model').waitFor()
    assert.ok(await button(page, 'Send').isDisabled())
    assert.equal(service.requests.length, 0)
    assert.equal(await page.inputValue('.composer textarea'), 'Preserve this draft')
  } finally { await close() }
})

test('sending on a branch-specific model never changes an implicit sibling selection', async t => {
  const service = await stub(t)
  const { page, close } = await desktop(temporaryProfile(t))
  try {
    const picker = page.getByLabel('Model', { exact: true })
    await send(page, 'Original')
    await settled(page, 2)
    await button(page, 'Answer again').click()
    await settled(page, 3)
    await button(page, 'Model settings').click()
    await page.getByLabel('Apply to').selectOption({ label: 'This branch' })
    await page.getByLabel('Preferred model').selectOption('test:2')
    await button(page, 'Done').click()
    await send(page, 'Branch only')
    await settled(page, 5)
    assert.equal(service.requests.at(-1)?.model, 'test:2:local')
    await button(page, 'Fit to view').click()
    await page.locator('.tree-card').nth(1).getByText('Branch here').click()
    assert.equal(await picker.inputValue(), 'test:1')
  } finally { await close() }
})

test('unknown context can be configured, persisted and reset without changing the model or reply limit', async t => {
  const dir = temporaryProfile(t)
  const service = await stub(t)
  service.context = null
  service.efforts.set('test:1:local', ['low', 'deep_v2'])
  const first = await desktop(dir)
  try {
    const { page } = first
    await page.getByText('Context window unknown.', { exact: false }).waitFor()
    await page.fill('.composer textarea', 'Keep my draft')
    assert.equal(await button(page, 'Send').isDisabled(), true)
    await button(page, 'Configure model').click()
    const dialog = page.getByRole('dialog', { name: 'Model settings' })
    const context = dialog.getByLabel('Manual context window')
    await context.fill('-1')
    assert.ok(await context.evaluate(input => !(input as HTMLInputElement).validity.valid))
    await context.fill('300000')
    await dialog.getByLabel('Max output tokens').fill('1234')
    await dialog.getByLabel('Reasoning effort').selectOption('deep_v2')
    await dialog.getByText('Capabilities and discovery details').click()
    const details = await dialog.locator('.discovery').innerText()
    assert.match(details, /3 returned · 2 compatible/)
    assert.match(details, /test:cloud/)
    assert.match(details, /Manual/)
    await button(page, 'Done').click()
    await page.getByRole('meter').waitFor()
    assert.equal(await page.getByRole('meter').getAttribute('aria-valuemax'), '298766')
    await button(page, 'Send').click()
    await settled(page, 2)
    assert.equal(service.requests[0]?.options.num_ctx, 300000)
    assert.equal(service.requests[0]?.options.num_predict, 1234)
    assert.equal(service.requests[0]?.think, 'deep_v2')
  } finally { await first.close() }

  service.names.unshift('test:0')
  const restored = await desktop(dir)
  try {
    const { page } = restored
    const model = page.getByLabel('Model', { exact: true })
    await page.getByRole('meter').waitFor()
    assert.equal(await model.inputValue(), 'test:1')
    await page.fill('.composer textarea', 'Do not discard')
    await button(page, 'Model settings').click()
    assert.equal(await page.getByLabel('Manual context window').inputValue(), '300000')
    assert.equal(await page.getByLabel('Max output tokens').inputValue(), '1234')
    assert.equal(await page.getByLabel('Reasoning effort').inputValue(), 'deep_v2')
    await button(page, 'Reset to automatic').click()
    assert.equal(await page.getByLabel('Max output tokens').inputValue(), '1234')
    await button(page, 'Done').click()
    await button(page, 'Configure model').waitFor()
    assert.equal(await button(page, 'Send').isDisabled(), true)
    service.names = ['test:2']
    service.context = 64000
    await button(page, 'Refresh models').click()
    await model.locator('option[disabled][value="test:1"]').waitFor({ state: 'attached' })
    assert.equal(await model.inputValue(), 'test:1')
    assert.equal(await button(page, 'Send').isDisabled(), true)
    await model.selectOption('test:2')
    await page.getByRole('meter').waitFor()
    assert.equal(await page.getByRole('meter').getAttribute('aria-valuemax'), '61952')
    assert.equal(await page.inputValue('.composer textarea'), 'Do not discard')
    assert.equal(await button(page, 'Send').isEnabled(), true)
    await button(page, 'Model settings').click()
    assert.equal(await page.getByLabel('Reasoning effort').count(), 0)
    assert.equal(await page.getByLabel('Max output tokens').inputValue(), '')
    await button(page, 'Done').click()
    assert.equal(service.requests.length, 1)
  } finally { await restored.close() }
})

test('Chatlas keeps an explicit profile and delivers updates only to active bridge subscribers', async t => {
  const dir = temporaryProfile(t)
  const service = await stub(t)
  const { app, page, close } = await desktop(dir)
  try {
    const identity = await app.evaluate(({ app, BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!
      return [window.getTitle(), app.getPath('userData'), app.getPath('sessionData')]
    })
    assert.deepEqual(identity, ['Chatlas', dir, dir])
    assert.equal(await page.title(), 'Chatlas')
    assert.equal(await page.locator('.brand').innerText(), 'Chatlas')
    assert.equal(await page.locator('.welcome h1').innerText(), 'Map your conversations.')
    const events = await page.evaluateHandle(() => {
      const counts = { active: 0, detached: 0 }
      const unsubscribe = window.chatlas.subscribe(() => counts.detached++)
      window.chatlas.subscribe(() => counts.active++)
      unsubscribe()
      return counts
    })
    await send(page, 'Check updates')
    await settled(page, 2)
    const { active, detached } = await events.jsonValue()
    assert.ok(active > 0)
    assert.equal(detached, 0)
    assert.equal(service.requests.length, 1)
  } finally { await close() }
})

test('legacy model and theme survive restart and Escape closes only the active dialog', async t => {
  const dir = temporaryProfile(t)
  const service = await stub(t)
  const first = await desktop(dir)
  try {
    await button(first.page, 'Midnight').click()
    await first.page.evaluate(() => localStorage.setItem('chatvas.model', 'test:2'))
  } finally { await first.close() }
  const { page, close } = await desktop(dir)
  try {
    await page.getByRole('meter').waitFor()
    assert.equal(await page.getByLabel('Model', { exact: true }).inputValue(), 'test:2')
    assert.equal(await button(page, 'Midnight').getAttribute('aria-pressed'), 'true')
    await page.fill('textarea', 'Keep this draft')
    await button(page, 'Settings').click()
    await button(page, 'Manage accounts').click()
    const accounts = page.getByRole('dialog', { name: 'Manage connections' })
    await accounts.waitFor()
    await page.keyboard.press('Escape')
    await accounts.waitFor({ state: 'detached' })
    await page.getByRole('dialog', { name: 'Settings' }).waitFor()
    await page.keyboard.press('Escape')
    await button(page, 'Preview context').click()
    await page.getByRole('dialog', { name: 'Preview context' }).waitFor()
    await page.keyboard.press('Escape')
    await page.locator('dialog').waitFor({ state: 'detached' })
    assert.equal(await page.inputValue('textarea'), 'Keep this draft')
    assert.equal(service.requests.length, 0)
  } finally { await close() }
})

test('import, folder context, tags, archive and trash preserve a chat through restart', async t => {
  const dir = temporaryProfile(t)
  const service = await stub(t)
  const file = join(dir, 'conversations.json')
  const message = (role: string, text: string) => ({ author: { role }, content: { parts: [text] } })
  writeFileSync(file, '\uFEFF' + JSON.stringify([{ id: 'example', title: 'Example', mapping: {
    a: { parent: 'q', message: message('assistant', 'Reply') },
    q: { parent: null, message: message('user', 'Question') }
  } }]))
  const { app, page, close } = await desktop(dir)
  try {
    // Replace only the file chooser in this disposable app, keeping the real IPC and importer.
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, file)
    await button(page, 'Import ChatGPT').click()
    await page.getByText('1 new, 0 updated', { exact: false }).waitFor()
    await button(page, 'Example').click()
    await settled(page, 2)
    await button(page, 'New folder').click()
    await page.getByLabel('Name', { exact: true }).fill('Project')
    await page.getByLabel('Shared instructions').fill('Keep it concise.')
    await page.getByLabel('Shared notes').fill('Reference text')
    await button(page, 'Save').click()
    const row = page.locator('.file-row').filter({ has: button(page, 'Example') })
    await row.dragTo(button(page, 'Project'))
    await page.locator('.children').getByRole('button', { name: 'Example', exact: true }).waitFor()
    await row.dragTo(page.getByRole('heading', { name: 'Unfiled chats' }))
    await page.locator('nav > .file-row').filter({ has: button(page, 'Example') }).waitFor()
    const organize = button(page, 'Organize Example')
    await organize.click()
    await page.getByLabel('Move to').selectOption({ label: 'Project' })
    await organize.click()
    await page.getByLabel('Tags').fill('sample-tag')
    await button(page, 'Save tags').click()
    const filter = page.getByLabel('Conversation filter')
    for (const [action, view] of [['Archive', 'Archived'], ['Move to trash', 'Trash'], ['Restore', 'Chats']] as const) {
      await organize.click()
      await button(page, action).click()
      await organize.waitFor({ state: 'detached' })
      await filter.selectOption(view)
    }
    await page.locator('.children').getByRole('button', { name: 'Example', exact: true }).waitFor()
    await button(page, 'Model settings').click()
    await page.getByLabel('Apply to').selectOption({ label: 'This branch' })
    await page.getByLabel('System instructions').fill('Branch instructions')
    await button(page, 'Done').click()
  } finally { await close() }

  const restored = await desktop(dir)
  try {
    const { page, counts } = restored
    await settled(page, 2)
    await page.getByLabel('Search conversations').fill('sample-tag')
    await button(page, 'Example').waitFor()
    await page.fill('.composer textarea', 'Continue')
    await button(page, 'Preview context').click()
    await page.getByRole('dialog', { name: 'Preview context' }).waitFor()
    assert.deepEqual(await page.locator('dialog pre').allTextContents(),
      ['Keep it concise.\n\nReference text\n\nBranch instructions', 'Question', 'Reply', 'Continue'])
    assert.equal(service.requests.length, 0)
    assert.equal(counts(), 0)
  } finally { await restored.close() }
})

test('OAuth is preselected, Studio stays local to a chat through restart and switching requires consent', async t => {
  const dir = temporaryProfile(t)
  const service = await studioStub(t)
  const ollama = await stub(t)
  const { app, page, counts, db, close } = await desktop(dir, { firstRun: true })
  const connection = page.getByLabel('Connection', { exact: true })
  const model = page.getByLabel('Model', { exact: true })
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  let mode: Requests['protection']['output']
  try {
    const protection = await page.evaluate(() => window.chatlas.protection(undefined))
    assert.ok(protection.ok)
    mode = protection.value
    if (process.platform === 'win32') {
      const available = await app.evaluate(({ safeStorage }) => safeStorage.isEncryptionAvailable())
      assert.equal(mode, available ? 'protected' : 'session')
    }
    assert.equal(await page.getByRole('radio', { name: 'ChatGPT OAuth' }).isChecked(), true)
    await button(page, 'Set default').click()
    assert.equal(await connection.inputValue(), 'chatgpt')
    assert.equal(ollama.tags, 0)
    await page.fill('textarea', 'Keep the draft')
    await connection.selectOption('unsloth')
    await button(page, 'Studio settings').click()
    await settings.getByLabel('Local port').fill(String(service.port))
    await settings.getByRole('button', { name: 'Start Studio' }).click()
    await settings.getByText('Studio is already running', { exact: false }).waitFor()
    await settings.getByLabel('Studio API key').fill(fixtureKey)
    await button(page, 'Test and save').click()
    await settings.getByText('Active model is Alpha', { exact: false }).waitFor()
    assert.equal(await settings.getByLabel('Studio API key').inputValue(), '')
    await button(page, 'Models').click()
    await settings.getByLabel('Preferred model').selectOption({ label: 'Bravo' })
    await settings.getByLabel('Max output tokens').fill('256')
    await settings.getByLabel('System instructions').fill('Answer simply.')
    await button(page, 'Canvas').click()
    await settings.getByLabel('Node width').fill('584')
    await settings.getByLabel('Starting zoom').fill('85')
    await settings.getByLabel('Minimap width').fill('185')
    await button(page, 'Done').click()
    assert.equal(await page.inputValue('textarea'), 'Keep the draft')
    assert.equal(service.loads.length, 0)
    assert.equal(await button(page, 'Send').isDisabled(), true)
    service.fail = true
    await button(page, 'Switch to Bravo').click()
    await page.getByText('Studio could not switch models.', { exact: false }).waitFor()
    assert.equal(service.requests.length, 0)
    assert.equal(await page.inputValue('textarea'), 'Keep the draft')
    assert.equal(await button(page, 'Send').isDisabled(), true)
    service.fail = false
    const gate = Promise.withResolvers<void>()
    service.holdLoad = gate.promise
    try {
      await button(page, 'Switch to Bravo').click()
      await t.waitFor(() => assert.equal(service.loads.length, 2))
      service.progress = .46
      await page.getByText('46%', { exact: false }).waitFor()
      assert.equal(await button(page, 'Send').isDisabled(), true)
    } finally { service.progress = null; gate.resolve() }
    await button(page, 'Send').click()
    await settled(page, 2)
    assert.equal(service.requests.length, 1)
    assert.equal(service.requests[0]?.model, 'studio-b')
    assert.equal(service.requests[0]?.max_tokens, 256)
    assert.equal(service.requests[0]?.messages[0]?.content, 'Answer simply.')
    assert.equal(await page.locator('.tree-card.assistant .markdown').textContent(), 'Hello 🌱 from Studio')
    assert.equal(await page.locator('.tree-card.assistant').evaluate(el => (el as HTMLElement).offsetWidth), 584)
    assert.equal(await page.locator('.canvas-map').evaluate(el => (el as HTMLElement).offsetWidth), 185)
    assert.equal(await page.evaluate(key => JSON.stringify(localStorage).includes(key), fixtureKey), false)
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM attempts').all()).includes(fixtureKey), false)
    await model.selectOption({ label: 'Alpha' })
    await button(page, 'New conversation').click()
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('[aria-label=Connection]')?.value === 'chatgpt')
    assert.equal(await connection.inputValue(), 'chatgpt')
    await page.locator('nav .file-row > button[title]').filter({ hasText: 'Keep the draft' }).click()
    await button(page, 'Switch to Alpha').waitFor()
    assert.equal(await connection.inputValue(), 'unsloth')
    assert.equal(counts(), 1)
    assert.equal(service.loads.length, 2)
  } finally { await close() }

  const restored = await desktop(dir, { firstRun: true })
  try {
    const page = restored.page
    assert.equal(await page.locator('.first-provider').count(), 0)
    const connection = page.getByLabel('Connection', { exact: true })
    assert.equal(await connection.inputValue(), 'unsloth')
    assert.deepEqual(await page.evaluate(() => window.chatlas.protection(undefined)), { ok: true, value: mode })
    if (mode === 'session') {
      // A session-only vault must forget the key but keep the port and chat preferences.
      await button(page, 'Studio settings').click()
      await page.getByText('This key will only last for this session.', { exact: false }).waitFor()
      assert.equal(await page.getByLabel('Local port').inputValue(), String(service.port))
      const key = page.getByLabel('Studio API key')
      assert.equal(await key.inputValue(), '')
      assert.equal(await key.evaluate(el => (el as HTMLInputElement).required), true)
      await key.fill(fixtureKey)
      await button(page, 'Test and save').click()
      await page.getByText('Active model is Bravo', { exact: false }).waitFor()
      await button(page, 'Done').click()
    }
    await button(page, 'Switch to Alpha').waitFor()
    assert.equal(service.loads.length, 2)
    assert.equal(service.requests.length, 1)
    await button(page, 'Settings').click()
    await page.getByLabel('Default connection').selectOption('ollama')
    await button(page, 'Done').click()
    assert.equal(await connection.inputValue(), 'unsloth')
    await page.locator('.new-chat').click()
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('[aria-label=Connection]')?.value === 'ollama')
    assert.equal(await page.locator('.draft-node').evaluate(el => (el as HTMLElement).offsetWidth), 584)
    await page.locator('nav .file-row > button[title]').filter({ hasText: 'Keep the draft' }).click()
    await button(page, 'Switch to Alpha').waitFor()
    await connection.selectOption('inherit')
    assert.equal(await connection.inputValue(), 'ollama')
    assert.equal(ollama.requests.length, 0)
  } finally { await restored.close() }
})

test('chat model overrides win over default changes and a Studio model change cannot silently reroute a send', async t => {
  const dir = temporaryProfile(t)
  const service = await studioStub(t)
  const ollama = await stub(t)
  const { page, close } = await desktop(dir)
  try {
    const model = page.getByLabel('Model', { exact: true })
    await model.selectOption('test:2')
    assert.equal(await model.inputValue(), 'test:2')
    await button(page, 'Settings').click()
    await button(page, 'Models').click()
    const settings = page.locator('dialog.preferences')
    await settings.getByLabel('Preferred model').selectOption('test:1')
    assert.equal(await model.inputValue(), 'test:2')
    await button(page, 'Connections').click()
    await settings.getByLabel('Local port').fill(String(service.port))
    await settings.getByLabel('Studio API key').fill(fixtureKey)
    await button(page, 'Test and save').click()
    await settings.getByText('Active model is Alpha', { exact: false }).waitFor()
    await button(page, 'Done').click()
    assert.equal(await model.inputValue(), 'test:2')
    await send(page, 'Test chat model')
    await settled(page, 2)
    assert.equal(ollama.requests[0]?.model, 'test:2:local')
    await button(page, 'New conversation').click()
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('[aria-label=Model]')?.value === 'test:1')
    await page.getByLabel('Connection', { exact: true }).selectOption('unsloth')
    await model.selectOption({ label: 'Alpha · Active' })
    service.model = 'studio-b'
    await send(page, 'Model changed')
    await page.getByText('The active Studio model changed.', { exact: false }).waitFor()
    assert.equal(service.loads.length, 0)
    assert.equal(service.requests.length, 0)
    assert.equal(await page.inputValue('textarea'), 'Model changed')
  } finally { await close() }
})
