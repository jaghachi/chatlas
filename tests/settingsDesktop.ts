import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Requests } from '../src/core/contracts'
import { button, desktop, send, settled, temporaryProfile } from './harness'
import { fixtureKey, studioStub } from './studioStub'
import { stub, stubPort } from './stub'
import { SQLiteStore } from '../src/main/storage'
import { earlyMoves,pending } from './helpers'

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

test('a prior implicit model survives a reordered catalog and a missing window uses the fallback', async t => {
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
    await page.locator('[role="meter"][aria-valuemax="14336"]').waitFor()
    assert.ok(await button(page, 'Send').isEnabled())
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

test('a manual context persists and resets to the safe default without changing the model or reply limit', async t => {
  const dir = temporaryProfile(t)
  const service = await stub(t)
  service.context = null
  service.efforts.set('test:1:local', ['low', 'deep_v2'])
  const first = await desktop(dir)
  try {
    const { page } = first
    await page.locator('[role="meter"][aria-valuemax="14336"]').waitFor()
    await page.fill('.composer textarea', 'Keep my draft')
    assert.equal(await button(page, 'Send').isEnabled(), true)
    await button(page, 'Model settings').click()
    const dialog = page.getByRole('dialog', { name: 'Model settings' })
    await dialog.getByText('Safe default', { exact: true }).waitFor()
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
    await page.locator('[role="meter"][aria-valuemax="15150"]').waitFor()
    assert.equal(await button(page, 'Send').isEnabled(), true)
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
  // Only the pre-profile Ollama connection owns the old chatvas.model key.
  const legacy = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  try { legacy.setAvailability('ollama', true) } finally { legacy.close() }
  const first = await desktop(dir)
  try {
    assert.equal(await first.page.getByLabel('Connection', { exact: true }).inputValue(), 'ollama')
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
    await page.getByLabel('Add local provider').selectOption('ollama')
    assert.equal(await page.getByLabel('Profile name').inputValue(), 'Ollama 2')
    if(stubPort&&stubPort!==11434)await page.getByLabel('Local port').fill(String(stubPort))
    await button(page, 'Test and save').click()
    await button(page, 'Edit Ollama 2').waitFor()
    await page.keyboard.press('Escape')
    const connection = page.getByLabel('Connection', { exact: true })
    await connection.selectOption({ label: 'Local · Ollama 2' })
    await page.getByRole('meter').waitFor()
    assert.equal(await page.getByLabel('Model', { exact: true }).inputValue(), 'test:1')
    await connection.selectOption('inherit')
    assert.equal(await page.getByLabel('Model', { exact: true }).inputValue(), 'test:2')
    await button(page, 'Preview context').click()
    await page.getByRole('dialog', { name: 'Preview context' }).waitFor()
    await page.keyboard.press('Escape')
    await page.locator('dialog').waitFor({ state: 'detached' })
    assert.equal(await page.inputValue('textarea'), 'Keep this draft')
    assert.equal(service.requests.length, 0)
  } finally { await close() }
})

test('sidebar folders collapse recursively and remember each project’s open folders through restart', async t => {
  const dir = temporaryProfile(t)
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  const project = store.library.change({ op: 'create', name: 'Orchard' })
  const other = store.library.change({ op: 'create', name: 'Garden' })
  try {
    store.create(other)
    store.create(project)
    const parent = randomUUID()
    const folder = { parent: '', color: '#6986ba', icon: '', instructions: '', notes: '', isolated: false }
    store.organize({ chats: {}, folders: {
      [parent]: { ...folder, projectId: project, name: 'Outlines' },
      [randomUUID()]: { ...folder, projectId: project, name: 'Subtopics', parent },
      [randomUUID()]: { ...folder, name: 'Ideas' }
    } })
  } finally { store.close() }

  await stub(t,0)
  const { page, close } = await desktop(dir)
  try {
    if (!await page.locator('.sidebar').isVisible()) await button(page,'Toggle conversations').click()
    const outlines = button(page, 'Outlines')
    const nested = button(page, 'Subtopics')
    await nested.waitFor()
    await button(page, 'Collapse all folders').click()
    assert.equal(await outlines.getAttribute('aria-expanded'), 'false')
    assert.equal(await nested.count(), 0)
    assert.equal(await button(page, 'Ideas').getAttribute('aria-expanded'), 'false')
    await button(page, 'Expand all folders').click()
    assert.equal(await nested.getAttribute('aria-expanded'), 'true')
    await button(page, 'Collapse all folders').click()
    await outlines.click()
    assert.equal(await nested.getAttribute('aria-expanded'), 'false')

    const toggle = button(page, 'Toggle conversations')
    await toggle.click()
    await toggle.click()
    assert.equal(await nested.getAttribute('aria-expanded'), 'false')
    const selector = page.getByLabel('Active project')
    await selector.selectOption(other)
    await page.locator('[data-project="' + other + '"] .project-contents').waitFor()
    assert.equal(await outlines.getAttribute('aria-expanded'), 'true')
    assert.equal(await button(page, 'Ideas').getAttribute('aria-expanded'), 'true')
    await selector.selectOption(project)
    await page.locator('[data-project="' + project + '"]').getByText('Ideas').waitFor()
    assert.equal(await button(page, 'Ideas').getAttribute('aria-expanded'), 'false')
  } finally { await close() }

  const restored = await desktop(dir)
  try {
    assert.equal(await button(restored.page, 'Outlines').getAttribute('aria-expanded'), 'true')
    assert.equal(await button(restored.page, 'Subtopics').getAttribute('aria-expanded'), 'false')
    assert.equal(await button(restored.page, 'Ideas').getAttribute('aria-expanded'), 'false')
  } finally { await restored.close() }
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
    await button(page, 'Import conversations').click()
    await button(page, 'Choose files and preview').click()
    await button(page, 'Review import').click()
    await button(page, 'Apply import').click()
    await page.getByText('1 chat added · 0 updated', { exact: false }).waitFor()
    await button(page, 'Close settings').click()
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
    await page.locator('.children').getByRole('button', { name: 'Example', exact: true }).click()
    await settled(page, 2)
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
  const ollama = await stub(t, 0)
  const { app, page, counts, db, close } = await desktop(dir, { firstRun: true })
  const connection = page.getByLabel('Connection', { exact: true })
  const model = page.getByLabel('Model', { exact: true })
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  let mode: Requests['protection']['output']
  let studioId: string
  try {
    const protection = await page.evaluate(() => window.chatlas.protection(undefined))
    assert.ok(protection.ok)
    mode = protection.value
    if (process.platform === 'win32') {
      const available = await app.evaluate(({ safeStorage }) => safeStorage.isAsyncEncryptionAvailable())
      assert.equal(mode, available ? 'protected' : 'session')
    }
    assert.equal(await page.getByRole('radio', { name: 'ChatGPT OAuth' }).isChecked(), true)
    await button(page, 'Set default').click()
    assert.equal(await connection.inputValue(), 'chatgpt')
    assert.equal(ollama.tags, 0)
    await page.fill('textarea', 'Keep the draft')
    assert.equal(await connection.locator('option', { hasText: 'Unsloth Studio' }).count(), 0)
    await button(page, 'Settings').click()
    await settings.getByLabel('Add local provider').selectOption('unsloth')
    await settings.getByLabel('Local port').fill(String(service.port))
    await settings.getByRole('button', { name: 'Start Studio' }).click()
    await settings.getByText('Studio is already running', { exact: false }).waitFor()
    await settings.getByLabel('Studio API key').fill(fixtureKey)
    await button(page, 'Test and save').click()
    await settings.getByText('Active model is Alpha', { exact: false }).waitFor()
    assert.equal(await settings.getByLabel('Studio API key').count(), 0)
    await button(page, 'Done').click()
    await connection.selectOption({ label: 'Local · Unsloth Studio' })
    studioId = await connection.inputValue()
    assert.match(studioId, /^unsloth:/)
    await button(page, 'Settings').click()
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
    if (!await page.locator('.sidebar').count()) await button(page, 'Toggle conversations').click()
    await button(page, 'New conversation').click()
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('[aria-label=Connection]')?.value === 'chatgpt')
    assert.equal(await connection.inputValue(), 'chatgpt')
    await page.locator('nav .file-row > button[title]').filter({ hasText: 'Keep the draft' }).click()
    await button(page, 'Switch to Alpha').waitFor()
    assert.equal(await connection.inputValue(), studioId)
    assert.equal(counts(), 1)
    assert.equal(service.loads.length, 2)
  } finally { await close() }

  const restored = await desktop(dir, { firstRun: true })
  try {
    const page = restored.page
    assert.equal(await page.locator('.first-provider').count(), 0)
    const connection = page.getByLabel('Connection', { exact: true })
    assert.equal(await connection.inputValue(), studioId)
    assert.deepEqual(await page.evaluate(() => window.chatlas.protection(undefined)), { ok: true, value: mode })
    if (mode === 'session') {
      // A session-only vault must forget the key but keep the port and chat preferences.
      await button(page, 'Studio settings').click()
      await button(page, 'Edit Unsloth Studio').click()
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
    await page.getByLabel('Add local provider').selectOption('ollama')
    await page.getByLabel('Local port').fill(String(stubPort))
    await button(page, 'Test and save').click()
    const [ollamaId] = await page.getByLabel('Default connection').selectOption({ label: 'Local · Ollama' })
    assert.ok(ollamaId?.startsWith('ollama:'))
    await button(page, 'Done').click()
    assert.equal(await connection.inputValue(), studioId)
    await page.locator('.new-chat').click()
    await page.waitForFunction(id => document.querySelector<HTMLSelectElement>('[aria-label=Connection]')?.value === id, ollamaId)
    assert.equal(await page.locator('.draft-node').evaluate(el => (el as HTMLElement).offsetWidth), 584)
    await page.locator('nav .file-row > button[title]').filter({ hasText: 'Keep the draft' }).click()
    await button(page, 'Switch to Alpha').waitFor()
    await connection.selectOption('inherit')
    assert.equal(await connection.inputValue(), ollamaId)
    assert.equal(ollama.requests.length, 0)
  } finally { await restored.close() }
})

test('chat model overrides win over default changes and a Studio model change cannot silently reroute a send', async t => {
  const dir = temporaryProfile(t)
  const service = await studioStub(t)
  const ollama = await stub(t, 0)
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
    await settings.getByLabel('Add local provider').selectOption('unsloth')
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
    await page.getByLabel('Connection', { exact: true }).selectOption({ label: 'Local · Unsloth Studio' })
    await model.selectOption({ label: 'Alpha · Active' })
    // Change the model after background budget inspection. An earlier switch
    // can correctly disable Send before this dispatch-time race is exercised.
    await page.locator('textarea').fill('Model changed')
    await page.getByRole('meter', { name: 'Estimated context usage' }).waitFor()
    await button(page, 'Send').waitFor()
    assert.ok(await button(page, 'Send').isEnabled())
    service.model = 'studio-b'
    await button(page, 'Send').click()
    await page.getByText('The active Studio model changed.', { exact: false }).waitFor()
    assert.equal(service.loads.length, 0)
    assert.equal(service.requests.length, 0)
    assert.equal(await page.inputValue('textarea'), 'Model changed')
  } finally { await close() }
})

test('Data pages and shortcuts keep both navigation rows in the same Settings dialog', async t => {
  const { app, page, close } = await desktop(temporaryProfile(t))
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(840, 580))
    await button(page, 'Settings').click()
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    const original = await settings.elementHandle()
    const sections = settings.getByRole('navigation', { name: 'Settings sections' })
    const data = settings.getByRole('navigation', { name: 'Data pages' })
    const selected = (name: string) => settings.getByRole('button', { name, pressed: true, exact: true })
    const position = await sections.boundingBox()
    await sections.getByRole('button', { name: 'Data' }).click()
    await selected('Data').waitFor()
    await selected('Import').waitFor()
    await settings.getByRole('button', { name: 'Choose files and preview' }).waitFor()
    assert.equal(await page.locator('dialog[open]').count(), 1)
    assert.ok(await original.evaluate(el => el.isConnected))
    assert.deepEqual(await sections.boundingBox(), position)
    for (const row of [sections, data]) {
      assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth &&
        new Set(Array.from(el.children, child => child.getBoundingClientRect().top)).size === 1))
    }
    await data.getByRole('button', { name: 'Search' }).click()
    await selected('Search').waitFor()
    await settings.getByLabel('Search project content').fill('Orchard')
    await selected('Data').click()
    assert.equal(await settings.getByLabel('Search project content').inputValue(), 'Orchard')
    await sections.getByRole('button', { name: 'Canvas' }).click()
    await settings.getByText('Canvas defaults', { exact: true }).waitFor()
    assert.equal(await data.count(), 0)
    await sections.getByRole('button', { name: 'Tools' }).click()
    await settings.getByRole('button', { name: 'Open projects' }).click()
    await selected('Projects').waitFor()
    await selected('Data').waitFor()
    assert.ok(await original.evaluate(el => el.isConnected))
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'detached' })
    if (!await page.locator('.sidebar').isVisible()) await button(page, 'Toggle conversations').click()
    await button(page, 'Search project text').click()
    await selected('Search').waitFor()
    await sections.getByRole('button', { name: 'Connections' }).click()
    await selected('Connections').waitFor()
    await button(page, 'Done').click()
    await settings.waitFor({ state: 'detached' })
  } finally { await close() }
})

test('project data search, correction and per-draft recall share the exact serialized selection', async t => {
  const service = await stub(t)
  const dir = temporaryProfile(t)
  const { page,app,close } = await desktop(dir)
  try {
    await button(page,'Projects and data').click()
    await page.getByLabel('Project name').fill('Orchard')
    await button(page,'Create project').click()
    const move=button(page,'Move 1 selected')
    assert.ok(await move.evaluate(el=>getComputedStyle(el).color!==getComputedStyle(el).backgroundColor))
    await move.click()
    await page.getByText('Automatically recall relevant project sources').waitFor()
    const dialog = page.getByRole('dialog',{ name:'Settings',exact:true })
    await dialog.getByRole('button',{ name:'Memories',exact:true }).click()
    await page.getByLabel('Memory type').selectOption('decision')
    await page.getByLabel('Memory text').fill('Orchard OLD_MARKER')
    await page.getByLabel('I verified this for recall').check()
    await button(page,'Remember').click()
    await button(page,'Correct').click()
    await page.getByLabel('Memory text').fill('Orchard REVISED_MARKER')
    await page.getByLabel('I verified this for recall').check()
    await button(page,'Save correction').click()
    await dialog.getByText('Orchard REVISED_MARKER',{ exact:true }).first().waitFor()
    await dialog.getByRole('button',{ name:'Search',exact:true }).click()
    await page.getByLabel('Search project content').fill('REVISED_MARKER')
    await button(page,'Find').click()
    await dialog.getByText('1 matches · fts5').waitFor()
    const settings = await dialog.elementHandle()
    await dialog.getByRole('button',{ name:'Open source' }).click()
    await dialog.getByRole('button',{ name:'Memories',pressed:true }).waitFor()
    assert.ok(await settings.evaluate(el => el.isConnected))
    await button(page,'Close settings').click()
    await page.fill('textarea','Orchard format?')
    await button(page,'Review project evidence').click()
    await page.locator('.preview-list').getByText(/REVISED_MARKER/).waitFor()
    await button(page,'Pin for this turn').click()
    await button(page,'Unpin').waitFor()
    await button(page,'Exclude').click()
    await page.getByText('0 included · 1 omitted').waitFor()
    assert.equal(service.requests.length,0)
    await page.locator('dialog footer').getByRole('button',{ name:'Send',exact:true }).click()
    await settled(page,2)
    assert.doesNotMatch(JSON.stringify(service.requests[0]),/REVISED_MARKER|OLD_MARKER/)
    await send(page,'Orchard second?')
    await settled(page,4)
    assert.match(JSON.stringify(service.requests[1]),/REVISED_MARKER/)
    assert.doesNotMatch(JSON.stringify(service.requests[1]),/OLD_MARKER/)
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setSize(840,580))
    await page.waitForFunction(()=>window.innerWidth<=840)
    await button(page,'Timeline').click()
    await button(page,'Center message input').click()
    await page.waitForFunction(()=>{
      const rail=document.querySelector('.time-rail')!.getBoundingClientRect()
      const input=document.querySelector('.draft-node')!.getBoundingClientRect()
      const pane=document.querySelector('.graph')!.getBoundingClientRect()
      return Math.abs(input.x+input.width/2-pane.x-pane.width/2)<2 && input.right<=rail.left
    })
    assert.equal(await page.getByLabel('Active project',{exact:true}).getAttribute('title'),'Orchard')
    assert.equal(service.requests.length,2)
  } finally { await close() }
})

test('Both global tool settings survive restart, resetting one leaves the other and no review or provider calls are made',async t=>{
  const root=temporaryProfile(t)
  const server=await stub(t)
  for(const previous of [false,true]){
    const {page,close}=await desktop(root)
    try{
      await page.getByRole('meter').first().waitFor()
      await button(page,'Settings').click()
      await button(page,'Tools').click()
      await button(page,'Configure tools').click()
      const dialog=page.getByRole('dialog',{name:'Tool services'})
      const browser=dialog.getByLabel('Interactive browser service',{exact:true})
      const permission=dialog.getByLabel('Interactive browser permission',{exact:true})
      const save=async()=>{
        await dialog.getByRole('button',{name:'Save choices'}).click()
        await dialog.waitFor({state:'detached'})
        await button(page,'Configure tools').click()
      }
      if(!previous){
        await browser.selectOption({label:'Chatlas browser'})
        assert.equal(await permission.inputValue(),'ask')
        await permission.selectOption('session')
        await save()
      }
      await t.waitFor(async()=>assert.equal(await permission.inputValue({timeout:500}),'session'))
      await dialog.getByRole('button',{name:'Provider global'}).click()
      await dialog.getByLabel('Provider',{exact:true}).selectOption('codex')
      assert.equal(await browser.inputValue(),previous?'disabled':'')
      if(!previous){
        await browser.selectOption('disabled')
        await save()
      }else{
        await dialog.getByRole('button',{name:'Global override'}).click()
        await dialog.getByRole('button',{name:'Reset to inherit'}).click()
        await save()
        assert.equal(await browser.inputValue(),'')
        await dialog.getByRole('button',{name:'Provider global'}).click()
        await dialog.getByLabel('Provider',{exact:true}).selectOption('codex')
        assert.equal(await browser.inputValue(),'disabled')
      }
      await dialog.getByRole('button',{name:'Cancel'}).click()
      await button(page,'Done').click()
      assert.equal(server.requests.length,0)
    }finally{await close()}
  }
})

test('Connections saves hosted MCP and Ollama web independently of tool choices', async t => {
  const dir = temporaryProfile(t)
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  try {
    store.saveProfile({ id: randomUUID(), provider: 'openai', destination: 'https://api.openai.com/v1',
      authorization: 'apiKey', label: 'Fixture account', usage: 'OpenAI API · separately billed',
      available: false, account: null }, randomUUID())
  } finally { store.close() }
  const { page, close, db } = await desktop(dir)
  const settings = page.locator('dialog.preferences')
  const dialog = page.getByRole('dialog', { name: 'Tool services' })
  const key = 'fixture-only-web-key'
  try {
    await button(page, 'Settings').click()
    await button(page, 'Ollama web').click()
    await settings.getByLabel('Ollama API key').fill(key)
    await button(page, 'Save key').click()
    await settings.getByText(/Key saved. Select Ollama web/).waitFor()
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM service_rules').all()), new RegExp(key))
    await button(page, 'All connections').click()
    await button(page, 'Hosted tools').click()
    for (const name of ['Orchard', 'Garden']) {
      await settings.getByLabel('Connection name').fill(name)
      await settings.getByLabel('Public MCP URL').fill('https://example.org/' + name)
      await settings.getByLabel('Allowed tool names').fill('lookup')
      await button(page, 'Save connection').click()
      await settings.getByText(name, { exact: true }).waitFor()
    }
    await button(page, 'Tools').click()
    await button(page, 'Configure tools').click()
    assert.equal(await dialog.locator('input[type=password]').count(), 0)
    const search = dialog.getByLabel('Web search service')
    assert.equal(await search.inputValue(), '')
    await search.selectOption({ label: 'Ollama web' })
    await button(page, 'Save choices').click()
    await dialog.waitFor({ state: 'detached' })
    await button(page, 'Configure tools').click()
    assert.equal(await search.locator('option:checked').textContent(), 'Ollama web')
    await button(page, 'Hosted tools').click()
    const mcp = dialog.getByLabel('Hosted MCP connection')
    assert.equal(await mcp.inputValue(), '')
    assert.equal(await dialog.locator('input').count(), 0)
    await mcp.selectOption({ label: 'Garden' })
    await dialog.getByText(/example.org\/Garden/).waitFor()
    await button(page, 'Save choices').click()
    await dialog.waitFor({ state: 'detached' })
    await button(page, 'Done').click()
    await button(page, 'Tool services').click()
    await button(page, 'Hosted tools').click()
    assert.equal(await mcp.locator('option:checked').textContent(), 'Garden')
    assert.equal(await dialog.locator('input').count(), 0)
    await button(page, 'Cancel').click()
  } finally { await close() }
})

test('Move · Projects refiles a background chat, a selection and the open draft without losing approval',async t=>{
  const dir=temporaryProfile(t)
  const service=await stub(t)
  const store=new SQLiteStore(join(dir,'chatvas.sqlite'))
  const lib=store.library
  const original=lib.change({op:'create',name:'Reference'})
  const destination=lib.change({op:'create',name:'Delivery'})
  const seed=(name:string)=>{
    const id=store.create(original)
    lib.db.prepare('UPDATE conversations SET title=? WHERE id=?').run(name,id)
    return id
  }
  const background=seed('Background'),two=seed('Second'),three=seed('Third'),active=seed('Current draft')
  lib.memory({op:'remember',conversationId:active,scope:'project',kind:'decision',text:'Keep cedar',accepted:true,sources:[]})
  store.close()
  const {page,close,db}=await desktop(dir)
  try{
    await page.fill('.composer textarea','Keep my draft through all three moves')
    await button(page,'Projects and data').click()
    const dialog=page.getByRole('dialog',{name:'Settings',exact:true})
    const select=(name:string)=>dialog.getByRole('checkbox',{name,exact:true})
    const move=async(ids:string[])=>{
      await dialog.getByLabel('Move to project').selectOption(destination)
      await button(page,'Move '+ids.length+' selected').click()
      await t.waitFor(()=>assert.ok(ids.every(id=>db.prepare('SELECT projectId FROM conversations WHERE id=?').get(id)!.projectId===destination)))
      await dialog.getByLabel('Rename project').waitFor()
    }
    assert.ok(await select('Current draft').isChecked())
    await select('Current draft').uncheck()
    await select('Background').check()
    await move([background])
    await select('Background').waitFor({state:'detached'})
    await select('Second').check()
    await select('Third').check()
    await move([two,three])
    await select('Third').waitFor({state:'detached'})
    await select('Current draft').check()
    await move([active])
    await page.waitForFunction(()=>document.querySelector<HTMLInputElement>('[aria-label="Rename project"]')?.value==='Delivery')
    await dialog.getByRole('button',{name:'Memories',exact:true}).click()
    await dialog.getByText('Keep cedar',{exact:true}).first().waitFor()
    assert.equal(db.prepare("SELECT count(*) n FROM memory WHERE status='accepted' AND projectId=?").get(destination)!.n,1)
    assert.equal(db.prepare('SELECT count(DISTINCT batch) n FROM memory_moves').get()!.n,3)
    await button(page,'Close settings').click()
    assert.equal(await page.inputValue('.composer textarea'),'Keep my draft through all three moves')
    assert.equal(service.requests.length,0)
  }finally{await close()}
})

test('Early schema 19 · Data Search loads after upgrade and finds the existing chat',async t=>{
  const dir=temporaryProfile(t)
  await stub(t)
  const store=new SQLiteStore(join(dir,'chatvas.sqlite'))
  const id=store.create()
  const attempt=pending(id)
  store.commit({attempt,selectionAtStart:null,newPrompt:{parentId:null,text:'Searchable archive marker'}})
  store.save({...attempt,status:'completed',text:'Existing response'})
  earlyMoves(store.library.db)
  assert.throws(()=>store.library.info(id),/no such column: generation/)
  store.close()
  const {page,close}=await desktop(dir)
  try{
    await button(page,'Projects and data').click()
    const settings=page.getByRole('dialog',{name:'Settings',exact:true})
    await settings.getByRole('button',{name:'Search',exact:true}).click()
    await settings.getByLabel('Search project content').fill('Searchable archive marker')
    await button(page,'Find').click()
    await settings.getByText('1 matches · fts5').waitFor()
    assert.equal(await settings.getByRole('alert').count(),0)
  }finally{await close()}
})
