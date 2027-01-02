import { test } from 'node:test'
import './settingsDesktop'
import './localProfilesDesktop'
import './importDesktop'
import './memoryMapDesktop'
import './memoryExploreDesktop'
import './memoryProviderDesktop'
import './memorySharingDesktop'
import './toolsDesktop'
import './agentsDesktop'
import './debateDesktop'
import './hubDesktop'
import './canvasDesktop'
import './nodeTrashDesktop'
import './conversationTrashDesktop'
import './runtimeDesktop'
import './browserDesktop'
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
import type { Profile, StartRequest, TurnRequest } from '../src/core/contracts'

test('in-tree draft sends checked branches once, including folded children, without changing parent', async t => {
  const service = await stub(t)
  const { page, rows, db, close } = await desktop(temporaryProfile(t))
  try {
    const draft = page.locator('.react-flow__node-draft')
    assert.equal(await draft.locator('.composer').count(), 1)
    assert.equal(await page.locator('.transcript').count(), 0)
    await send(page, 'Compare alternatives')
    await settled(page, 2)
    await button(page, 'Answer again').click()
    await settled(page, 3)
    const first = page.locator('.tree-card').nth(1)
    const second = page.locator('.tree-card').nth(2)
    const top = () => first.locator('..').evaluate(el => (el as HTMLElement).style.transform.split(',')[1])
    const before = await top()
    await send(page, 'Extra detail')
    await settled(page, 5)
    assert.equal(await top(), before)
    await button(page, 'Fit to view').click()
    await second.getByRole('button', { name: 'Collapse branch' }).click()
    await first.getByText('Branch here').click()
    await page.fill('textarea', 'Handoff')
    await page.getByLabel('Include node 3', { exact: true }).check()
    assert.equal(await first.getAttribute('data-message-id'), await page.locator('.tree-card.current').getAttribute('data-message-id'))
    assert.equal(await page.inputValue('textarea'), 'Handoff')
    await button(page, 'Choose context').click()
    const branch = draft.getByLabel('Include branch from message 3')
    assert.ok(await branch.evaluate(el => (el as HTMLInputElement).indeterminate))
    await button(page, 'Whole tree').click()
    assert.equal(await button(page, 'Whole tree').getAttribute('aria-pressed'), 'true')
    assert.ok(await branch.isChecked())
    await branch.uncheck()
    assert.ok(!await draft.getByLabel('Include message 5', { exact: false }).isChecked())
    await branch.check()
    await draft.getByLabel('Include message 4', { exact: false }).uncheck()
    assert.equal(await button(page, 'Whole tree').getAttribute('aria-pressed'), 'false')
    await button(page, 'Choose context').click()
    await second.getByText('Branch here').click()
    assert.equal(await page.inputValue('textarea'), '')
    await first.getByText('Branch here').click()
    assert.equal(await page.inputValue('textarea'), 'Handoff')
    await button(page, 'Preview context').click()
    await page.locator('dialog[open]').waitFor()
    const preview = await page.locator('dialog pre').allTextContents()
    const prior = rows()
    assert.match(preview[0]!, /1 → root, 2 → 1, 3 → 1, 4 → omitted, 5 → 2/)
    assert.match(preview[0]!, /Messages 3, 4 in the numbered conversation tree are selected/)
    assert.deepEqual(preview.slice(1), [prior[0]!.text, prior[1]!.text, prior[2]!.text, prior[4]!.text, 'Handoff'])
    await button(page, 'Cancel').click()
    assert.equal(service.requests.length, 3)
    await page.locator('textarea').press('Enter')
    await t.waitFor(() => assert.equal(rows()[6]?.status, 'completed'))
    assert.equal(service.requests.length, 4)
    assert.deepEqual(service.requests[3]!.messages.map(m => m.content), preview)
    assert.equal(rows()[5]!.parentId, prior[1]!.id)
    const saved = db.prepare('SELECT inputIds FROM attempts ORDER BY rowid DESC LIMIT 1').get()!
    assert.deepEqual(JSON.parse(String(saved.inputIds)), [0,1,2,4,5].map(i => rows()[i]!.id))
    await button(page, 'Choose context').click()
    await button(page, 'Clear').click()
    await page.fill('textarea', 'No history')
    await button(page, 'Preview context').click()
    await page.locator('dialog[open]').waitFor()
    assert.deepEqual(await page.locator('dialog pre').allTextContents(), ['No history'])
  } finally { await close() }
})

test('live meter, automatic summaries, branch handoff and pins agree with preview and survive restart', async t => {
  const service = await stub(t)
  const dir = temporaryProfile(t)
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  const long = 'Background. '.repeat(850) + 'Decision: use the blue route.'
  const pin = 'Keep the green alternative in full.'
  try {
    const id = store.create()
    const first = pending(id)
    store.commit({ attempt: first, selectionAtStart: null, newPrompt: { parentId: null, text: 'Compare routes' } })
    store.save({ ...first, status: 'completed', text: long })
    const alt = { ...pending(id), promptId: first.promptId, inputIds: [first.promptId] }
    store.commit({ attempt: alt, selectionAtStart: first.answerId, newPrompt: null })
    store.save({ ...alt, status: 'completed', text: pin })
    const second = pending(id, [first.promptId, first.answerId])
    store.commit({ attempt: second, selectionAtStart: alt.answerId,
      newPrompt: { parentId: first.answerId, text: 'Private detail' } })
    store.save({ ...second, status: 'completed', text: 'Most recent answer' })
    store.select(id, second.answerId)
  } finally { store.close() }
  const { page, close } = await desktop(dir)
  try {
    const meter = page.getByRole('meter')
    await meter.waitFor()
    const used = async () => Number(await meter.getAttribute('aria-valuenow'))
    const before = await used()
    assert.equal(await meter.getAttribute('aria-valuemax'), '6144')
    const inspections = service.shows
    const draft = 'New agent 🧭'
    await page.fill('textarea', draft)
    assert.equal(await used(), before + Buffer.byteLength(draft))
    assert.match(await page.locator('.context-meter').innerText(), /summarized/)
    await button(page, 'Choose context').click()
    const auto = page.getByLabel('Auto-summarize older messages')
    const longSummary = button(page, 'Summarize message 2')
    assert.ok(await auto.isChecked())
    assert.equal(await longSummary.getAttribute('aria-pressed'), 'true')
    await longSummary.click()
    assert.ok(await auto.isChecked())
    assert.equal(await longSummary.getAttribute('aria-pressed'), 'false')
    assert.ok(await page.getByText('Custom selection', {exact:true}).isVisible())
    assert.match(await page.locator('.context-meter').innerText(), /over/)
    await button(page, 'Current path').click()
    assert.equal(await longSummary.getAttribute('aria-pressed'), 'true')
    await auto.uncheck()
    assert.match(await page.locator('.context-meter').innerText(), /over/)
    await button(page, 'Pin context message 3').click()
    await button(page, 'Clear').click()
    const locked = page.getByLabel('Include message 3 · Assistant')
    assert.ok(await locked.isDisabled() && await locked.isChecked())
    assert.equal(await button(page, 'Summarize message 3').count(), 0)
    const rootSummary = button(page, 'Summarize message 1')
    const all = button(page, 'Summarize all')
    await rootSummary.click()
    assert.equal(await rootSummary.getAttribute('aria-pressed'), 'true')
    assert.equal(await longSummary.getAttribute('aria-pressed'), 'false')
    assert.ok(!await page.getByLabel('Include message 2 · Assistant').isChecked())
    assert.equal(await all.getAttribute('aria-pressed'), 'mixed')
    await all.click()
    assert.equal(await all.getAttribute('aria-pressed'), 'true')
    assert.equal(await page.getByRole('button', { name: /^Summarize message /, pressed: true }).count(), 4)
    await all.click()
    assert.equal(await all.getAttribute('aria-pressed'), 'false')
    assert.equal(await page.getByRole('button', { name: /^Summarize message /, pressed: true }).count(), 0)
    assert.ok(await page.getByLabel('Include message 2 · Assistant').isChecked())
    await button(page, 'Summarize tree').click()
    await rootSummary.click()
    assert.equal(await rootSummary.getAttribute('aria-pressed'), 'false')
    assert.equal(await longSummary.getAttribute('aria-pressed'), 'true')
    await page.getByLabel('Include message 4 · You').uncheck()
    assert.equal(service.shows, inspections, 'editing context must not contact the provider')
    await button(page, 'Choose context').click()
    const toggle = button(page, 'Preview')
    const inline = page.getByRole('region', { name: 'Draft preview' })
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
    await toggle.click()
    await inline.waitFor()
    assert.equal(await page.locator('dialog[open]').count(), 0)
    assert.ok(await inline.evaluate(el => el.getBoundingClientRect().bottom <= document.querySelector('.composer textarea')!.getBoundingClientRect().top))
    await page.fill('textarea', 'Temporary change')
    assert.equal(await inline.locator('pre').last().textContent(), 'Temporary change')
    await page.fill('textarea', draft)
    const planned = await inline.locator('pre').allTextContents()
    assert.equal(service.shows, inspections, 'inline preview must stay local')
    await toggle.click()
    const cost = await used()
    await button(page, 'Preview context').click()
    const dialog = page.locator('dialog[open]')
    await dialog.waitFor()
    assert.ok((await dialog.innerText()).includes('≤ ' + cost.toLocaleString() + ' tokens'))
    const preview = await dialog.locator('pre').allTextContents()
    assert.deepEqual(planned, preview)
    assert.ok(preview.includes('Compare routes'))
    assert.ok(preview.includes(pin))
    assert.ok(preview[0]!.includes(`Message ${preview.indexOf(pin)} in the numbered conversation tree is pinned`))
    assert.ok(!preview.join(' ').includes('Private detail'))
    assert.ok(!preview.includes(long))
    assert.match(preview.join(' '), /Decision: use the blue route/)
    assert.equal(preview.at(-1), draft)
    assert.equal(service.requests.length, 0)
    await dialog.getByRole('button', { name: 'Send', exact: true }).click()
    await settled(page, 7)
    assert.deepEqual(service.requests[0]!.messages.map(m => m.content), preview)
  } finally { await close() }
  const restored = await desktop(dir)
  try {
    await button(restored.page, 'Choose context').click()
    assert.ok(!await restored.page.getByLabel('Auto-summarize older messages').isChecked())
    await button(restored.page, 'Clear').click()
    assert.ok(await restored.page.getByLabel('Include message 3 · Assistant').isChecked())
    await button(restored.page, 'Unpin context message 3').click()
    assert.ok(!await restored.page.getByLabel('Include message 3 · Assistant').isChecked())
    assert.equal(service.requests.length, 1)
  } finally { await restored.close() }
})

test('AI summary reviews original sources, keeps edits across restart, regenerates one message and sends the final preview once', async t => {
  const service = await stub(t)
  const dir = temporaryProfile(t)
  const original = 'Enable offline sync. Only sync on Wi-Fi. Check the reconnect behavior. '.repeat(16).trim()
  const correction = 'Only sync over Wi-Fi. Test reconnects.'
  const draft = 'Continue with the tests'
  let saved: string[]
  const first = await desktop(dir)
  try {
    const { page, counts, rows } = first
    await send(page, original)
    await settled(page, 2)
    const answer = String(rows()[1]!.text)
    await button(page, 'Choose context').click()
    // On a single branch both presets include the same messages.
    const picker = page.locator('.context-picker')
    const pinHeader = await picker.getByText('Pins', {exact:true}).boundingBox()
    const allHeader = await button(page, 'Summarize all').boundingBox()
    const auto = await picker.locator('.context-options label').boundingBox()
    assert.ok(pinHeader && allHeader && auto && auto.y + auto.height <= allHeader.y)
    for (const [row, header] of [['.pin-message', pinHeader], ['.summary-toggle', allHeader]] as const) {
      for (const control of await picker.locator('.context-row ' + row).all()) {
        const rect = await control.boundingBox()
        assert.ok(rect && rect.y > header.y && Math.abs(rect.x + rect.width/2 - header.x - header.width/2) < 1)
      }
    }
    const activePreset = () => page.getByRole('button', { name: /^(Current path|Whole tree|Summarize tree)$/, pressed: true }).allTextContents()
    assert.deepEqual(await activePreset(), ['Current path'])
    await button(page, 'Whole tree').click()
    assert.deepEqual(await activePreset(), ['Whole tree'])
    await button(page, 'Current path').click()
    assert.deepEqual(await activePreset(), ['Current path'])
    assert.ok(await page.getByRole('group', { name: 'Summary type' }).isVisible())
    assert.equal(await button(page, 'Quick excerpts').getAttribute('aria-pressed'), 'true')
    await button(page, 'AI summary').click()
    const meter = page.getByRole('meter')
    const estimate = async () => Number(await meter.getAttribute('aria-valuenow'))
    const before = await estimate()
    await button(page, 'Summarize tree').click()
    assert.deepEqual(await activePreset(), ['Summarize tree'])
    assert.match(await meter.getAttribute('aria-valuetext') ?? '', /2 pending summaries/)
    assert.ok(await estimate() < before)
    await button(page, 'Review AI summary').waitFor()
    await button(page, 'Review AI summary').click()
    const dialog = page.locator('dialog[open]')
    await dialog.getByText('Review summary sources').waitFor()
    assert.deepEqual(await dialog.locator('.summary-source pre').allTextContents(), [original, answer])
    assert.match(await dialog.innerText(), /2 extra model requests/)
    await button(page, 'Cancel').click()
    assert.equal(service.requests.length, 1)
    await button(page, 'Review AI summary').click()
    await button(page, 'Generate summary').click()
    await button(page, 'Edit summaries').waitFor()
    const generated = await dialog.locator('.preview-meta').innerText()
    assert.equal(counts(), 1)
    assert.deepEqual(service.requests.slice(1).map(r => r.messages.slice(1).map(m => m.content)), [['User\n' + original], ['Assistant\n' + answer]])
    assert.match(await dialog.innerText(), /Reply 2/)
    await dialog.getByText('Compare with original messages').first().click()
    assert.ok((await dialog.innerText()).includes(original))
    await button(page, 'Edit summaries').click()
    await page.getByLabel('Edit summary 1').fill(correction)
    await button(page, 'Apply edits').click()
    await dialog.locator('section > pre').filter({ hasText: correction }).waitFor()
    saved = (await dialog.locator('section > pre').allTextContents()).slice(0, 2)
    const edited = await dialog.locator('.preview-meta').innerText()
    assert.notEqual(generated, edited)
    assert.ok(saved[0]!.endsWith(correction))
    assert.match(saved[1]!, /Reply 3/)
    await button(page, 'Back to draft').click()
    await t.waitFor(async () => assert.ok(edited.includes('≤ ' + (await estimate()).toLocaleString() + ' tokens')))
    assert.ok(await estimate() < before)
    assert.doesNotMatch(await meter.getAttribute('aria-valuetext') ?? '', /pending/)
    await button(page, 'View AI summary for message 1').click()
    assert.deepEqual(await picker.locator('.context-summary-text').allTextContents(), [correction])
    assert.equal(await button(page, 'Summarize message 1').getAttribute('aria-pressed'), 'true')
    assert.equal(service.requests.length, 3)
  } finally { await first.close() }
  const restored = await desktop(dir)
  try {
    const { page, counts, rows } = restored
    const dialog = page.locator('dialog[open]')
    const preview = () => dialog.locator('section > pre').allTextContents()
    await button(page, 'Choose context').click()
    assert.equal(await button(page, 'AI summary').getAttribute('aria-pressed'), 'true')
    const inline = page.locator('.context-picker .context-summary-text')
    await button(page, 'Show summaries').click()
    assert.deepEqual(await inline.allTextContents(), saved.map(text => text.slice(text.indexOf('\n') + 1)))
    assert.equal(await button(page, 'Summarize message 1').getAttribute('aria-pressed'), 'false')
    assert.equal(service.requests.length, 3)
    await button(page, 'Hide summaries').click()
    assert.equal(await inline.count(), 0)
    await button(page, 'Summarize tree').click()
    // The edited summary remains usable even when its neighbor is excluded.
    await page.getByLabel('Include message 2 · Assistant').uncheck()
    await button(page, 'Choose context').click()
    await page.fill('.composer textarea', draft)
    await button(page, 'Preview').click()
    assert.deepEqual(await page.getByRole('region', {name:'Draft preview'}).locator('pre').allTextContents(), [saved[0], draft])
    const used = Number(await page.getByRole('meter').getAttribute('aria-valuenow'))
    await button(page, 'Preview').click()
    await button(page, 'Choose context').click()
    await button(page, 'Review AI summary').click()
    await button(page, 'Edit summaries').waitFor()
    assert.deepEqual(await preview(), [saved[0], draft])
    assert.ok((await dialog.locator('.preview-meta').innerText()).includes('≤ ' + used.toLocaleString() + ' tokens'))
    assert.equal(service.requests.length, 3)

    await button(page, 'Regenerate summary for message 1').click()
    await dialog.getByText('Review summary sources').waitFor()
    assert.deepEqual(await dialog.locator('.summary-source pre').allTextContents(), [original])
    assert.match(await dialog.getByRole('alert').innerText(), /replace the saved summary/)
    await button(page, 'Cancel').click()
    await button(page, 'Summarize tree').click()
    await button(page, 'Review AI summary').click()
    await button(page, 'Edit summaries').waitFor()
    assert.deepEqual(await preview(), [...saved, draft])
    assert.equal(service.requests.length, 3)

    const answer = String(rows()[1]!.text)
    await button(page, 'Regenerate summary for message 2').click()
    await dialog.getByText('Review summary sources').waitFor()
    assert.deepEqual(await dialog.locator('.summary-source pre').allTextContents(), [answer])
    assert.match(await dialog.innerText(), /1 extra model request/)
    assert.equal(service.requests.length, 3)
    await button(page, 'Generate summary').click()
    await button(page, 'Back to draft').click()
    assert.equal(service.requests.length, 4)
    assert.deepEqual(service.requests[3]!.messages.slice(1).map(m => m.content), ['Assistant\n' + answer])
    await button(page, 'View AI summary for message 2').click()
    await inline.filter({ hasText: 'Reply 4' }).waitFor()
    await page.locator('.composer textarea').press('Enter')
    await button(page, 'Edit summaries').waitFor()
    assert.equal(service.requests.length, 4)
    const contents = await preview()
    assert.equal(contents.length, 3)
    assert.equal(contents[0], saved[0])
    assert.match(contents[1]!, /Reply 4/)
    assert.equal(contents[2], draft)
    await dialog.getByRole('button', { name: 'Send', exact: true }).click()
    await settled(page, 4)
    assert.equal(service.requests.length, 5)
    assert.deepEqual(service.requests[4]!.messages.map(m => m.content), contents)
    assert.equal(counts(), 2)
    assert.equal(rows()[0]!.text, original)

    await button(page, 'Choose context').click()
    await button(page, 'Quick excerpts').click()
    await button(page, 'Summarize tree').click()
    await page.fill('.composer textarea', 'Continue')
    await button(page, 'View quick excerpt for message 1').click()
    const excerpt = await inline.innerText()
    assert.match(excerpt, /User · /)
    await button(page, 'Preview context').click()
    await dialog.getByText(/Local summary of #1, #2, #3, #4/).waitFor()
    assert.equal((await preview())[0], 'Branch summary\n' + excerpt)
    assert.equal(service.requests.length, 5)
  } finally { await restored.close() }
})

test('leaving during local AI summary preparation discards the late review without inference', async t => {
  const service = await stub(t)
  const { app, page, counts, close } = await desktop(temporaryProfile(t))
  const gate = Promise.withResolvers<void>()
  try {
    await send(page, 'First question')
    await settled(page, 2)
    await button(page, 'Choose context').click()
    await button(page, 'AI summary').click()
    await button(page, 'Summarize tree').click()
    await button(page, 'Review AI summary').waitFor()
    // Observe the renderer's cleanup call. Turns tests cover invalidation of the receipt.
    const declined = await app.evaluateHandle(({ ipcMain }) => {
      const stamps: string[] = []
      ipcMain.removeHandler('chatlas:decline')
      ipcMain.handle('chatlas:decline', (_, stamp: string) => {
        stamps.push(stamp)
        return { ok: true }
      })
      return stamps
    })
    service.pause = gate.promise
    const before = service.shows
    await button(page, 'Review AI summary').click()
    await t.waitFor(() => assert.ok(service.shows > before))
    await button(page, 'New conversation').click()
    await page.locator('.welcome').waitFor()
    gate.resolve()
    await t.waitFor(async () => assert.equal((await declined.jsonValue()).length, 1))
    assert.match((await declined.jsonValue())[0]!, /^[a-f0-9]{64}$/)
    assert.equal(await page.locator('dialog[open]').count(), 0)
    assert.equal(counts(), 1)
    assert.equal(service.requests.length, 1)
  } finally { gate.resolve(); await close() }
})

test('saved accounts load independently, skip missing credentials and ignore a late result after sign-out', async t => {
  const { page, app, counts, close } = await desktop(temporaryProfile(t), { firstRun: true })
  try {
    const profiles = ['openai','claude','gemini','grok','openai','openai','openai'].map((provider, i): Profile => ({
      id: randomUUID(), label: 'Profile ' + i, provider, destination: 'fixture.invalid', usage: 'Fixture',
      authorization: i === 0 || i === 6 ? 'oauth' : 'apiKey', available: i < 5, account: null,
      ...(i === 0 && { planState: 'authorized' }), ...(i === 6 && { planState: 'disconnected' })
    }))
    const current = profiles[4]!
    const pending = profiles[0]!
    const checks = await app.evaluateHandle(({ ipcMain }, profiles) => {
      const requests: string[] = []
      const gate = Promise.withResolvers<void>()
      for (const name of ['profiles','models','budget','signOut']) ipcMain.removeHandler('chatlas:' + name)
      ipcMain.handle('chatlas:profiles', () => ({ ok: true, value: profiles }))
      ipcMain.handle('chatlas:budget', () => ({ ok: true, value: { context: 8000, reserve: 100, overhead: 0 } }))
      ipcMain.handle('chatlas:models', async (_, id) => {
        requests.push(id)
        const profile = profiles.find(p => p.id === id)
        if (profile === profiles[0]) await gate.promise
        if (profile === profiles[1]) return { ok: false, issue: 'keyInvalid' }
        return { ok: true, value: { profile, models: ['fixture-model'], issue: null } }
      })
      ipcMain.handle('chatlas:signOut', () => {
        profiles[0] = { ...profiles[0]!, available: false, planState: 'disconnected' }
        return { ok: true, value: { revoked: true } }
      })
      return { requests, release: gate.resolve }
    }, profiles)
    await page.evaluate(provider => localStorage.setItem('chatvas.preferences', JSON.stringify({ provider })), current.id)
    await page.reload()
    await page.getByRole('meter').waitFor()
    const requests = () => checks.evaluate(state => state.requests)
    await t.waitFor(async () => assert.equal((await requests()).length, 5))
    const expected = profiles.slice(0, 5).map(p => p.id).sort()
    assert.equal((await requests())[0], current.id)
    assert.deepEqual((await requests()).sort(), expected)
    await page.fill('textarea', 'Unsent')
    assert.ok(await button(page, 'Send').isEnabled())
    assert.equal(await page.getByRole('alert').count(), 0)
    await button(page, 'Settings').click()
    const rows = page.locator('.model-connections p')
    await rows.filter({ hasText: 'Profile 0' }).getByText('Checking…').waitFor()
    await rows.filter({ hasText: 'Profile 1' }).getByText(/rejected the API key/).waitFor()
    await t.waitFor(async () => assert.equal(await rows.filter({ hasText: '1 model' }).count(), 3))
    await button(page, 'Manage accounts').click()
    await page.getByLabel('ChatGPT account').selectOption(pending.id)
    await button(page, 'Sign out').click()
    await button(page, 'Sign out').waitFor({ state: 'detached' })
    await checks.evaluate(state => state.release())
    await page.locator('dialog.connections').getByRole('button', { name: 'Close settings' }).click()
    await rows.filter({ hasText: 'Profile 0' }).getByText(/Sign in to this ChatGPT account/).waitFor()
    await button(page, 'Done').click()
    await page.getByLabel('Connection', { exact: true }).selectOption(profiles[3]!.id)
    await page.getByRole('meter').waitFor()
    assert.equal(await page.inputValue('textarea'), 'Unsent')
    assert.deepEqual((await requests()).sort(), expected)
    const host = (available: boolean) => app.evaluate(({ BrowserWindow }, online) =>
      BrowserWindow.getAllWindows()[0]!.webContents.send('chatlas:host', online), available)
    await host(false)
    await page.getByText(/The local hub is offline/).waitFor()
    assert.ok(await button(page, 'Send').isDisabled())
    await host(true)
    await page.getByRole('meter').waitFor()
    const remaining = expected.filter(id => id !== pending.id)
    await t.waitFor(async () => assert.deepEqual((await requests()).slice(expected.length).sort(), remaining))
    assert.equal(await page.inputValue('textarea'), 'Unsent')
    assert.equal(counts(), 0)
  } finally { await close() }
})

test('saving a key checks it once for both drafts and replacing it loads the new list', async t => {
  const { page, app, counts, close } = await desktop(temporaryProfile(t), { firstRun: true })
  try {
    await button(page, 'Set default').click()
    const checks = await app.evaluateHandle(({ ipcMain }) => {
      const requests: string[] = []
      const gate = Promise.withResolvers<void>()
      for (const name of ['models','budget']) ipcMain.removeHandler('chatlas:' + name)
      ipcMain.handle('chatlas:budget', () => ({ ok: true, value: { context: 8000, reserve: 100, overhead: 0 } }))
      ipcMain.handle('chatlas:models', async (_, id) => {
        requests.push(id)
        const models = requests.length === 1 ? ['first'] : ['first','second']
        await gate.promise
        const profile: Profile = { id, label: 'Test key', provider: 'openai', destination: 'fixture.invalid',
          authorization: 'apiKey', available: true, usage: 'Test', account: null }
        return { ok: true, value: { profile, models, issue: null } }
      })
      return { requests, release: gate.resolve }
    })
    const connection = page.getByLabel('Connection', { exact: true })
    await connection.selectOption('add')
    const dialog = page.locator('dialog.connections')
    await dialog.getByLabel('Profile name').fill('Test key')
    await dialog.getByLabel('API key', { exact: true }).fill('fixture-placeholder-key')
    await button(page, 'Save and use').click()
    await page.locator('.catalog-hint').getByText(/Checking/).waitFor()
    const id = await connection.inputValue()
    await button(page, 'New prompt').click()
    const floating = page.locator('.floating-prompt')
    await floating.locator('.catalog-hint').waitFor()
    await checks.evaluate(state => state.release())
    await floating.getByRole('meter').waitFor()
    const pickers = page.getByLabel('Model', { exact: true })
    assert.deepEqual(await pickers.evaluateAll(items => items.map(el => (el as HTMLSelectElement).value)), ['first','first'])
    assert.deepEqual(await checks.evaluate(state => state.requests), [id])
    await button(page, 'Settings').click()
    await button(page, 'Manage accounts').click()
    await button(page, 'Replace key').click()
    await dialog.getByLabel('API key', { exact: true }).fill('replacement-fixture-key')
    await button(page, 'Save key').click()
    await dialog.getByText(/API key saved · 2 models/).waitFor()
    assert.deepEqual(await checks.evaluate(state => state.requests), [id, id])
    assert.equal(await pickers.locator('option[value="second"]').count(), 2)
    assert.equal(counts(), 0)
  } finally { await close() }
})

test('cloud catalog expiry waits for authorized draft use and refreshes only once', async t => {
  await stub(t, 0)
  const { page, app, close } = await desktop(temporaryProfile(t))
  try {
    await page.getByRole('meter').waitFor()
    const id = randomUUID()
    const calls = await app.evaluateHandle(({ ipcMain }, id) => {
      const requests: string[] = []
      const profile: Profile = { id, label: 'Test plan', provider: 'openai', destination: 'fixture.invalid',
        authorization: 'oauth', available: true, usage: 'Test', account: 'Account 1' }
      for (const name of ['profiles','models','budget']) ipcMain.removeHandler('chatlas:' + name)
      ipcMain.handle('chatlas:profiles', () => ({ ok: true, value: [profile] }))
      ipcMain.handle('chatlas:budget', () => ({ ok: true, value: { context: 8000, reserve: 100, overhead: 0 } }))
      ipcMain.handle('chatlas:models', (_, key) => {
        requests.push(key)
        return { ok: true, value: {
          profile, models: ['codex-test'], issue: null,
          refreshedAt: Date.now() - (requests.length === 1 ? 86_400_000 - 900 : 0),
          capabilities: { 'codex-test': { endpoint: 'responses', providerContext: 8000 } }
        } }
      })
      return requests
    }, id)
    await page.evaluate(provider => localStorage.setItem('chatvas.preferences', JSON.stringify({ provider })), id)
    await page.reload()
    await page.getByRole('meter').waitFor()
    assert.equal(await page.getByLabel('Model', { exact: true }).inputValue(), 'codex-test')
    await page.getByText('The saved model catalog has expired.', { exact: false }).waitFor()
    assert.deepEqual(await calls.jsonValue(), [id])
    await page.fill('.composer textarea', 'Draft only')
    await page.getByRole('meter').waitFor()
    assert.deepEqual(await calls.jsonValue(), [id, id])
    assert.equal(await page.getByLabel('Model', { exact: true }).inputValue(), 'codex-test')
  } finally { await close() }
})

test('one Send or Enter starts a remote request, preview remains optional and cancel preserves the draft', async t => {
  await stub(t, 0)
  const { page, app, close } = await desktop(temporaryProfile(t))
  try {
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('[aria-label="Model"]')?.value)
    // Simulate the remote bridge in this disposable app. Exercise the real
    // renderer without a key, a browser sign-in or a network request.
    const apiId = randomUUID()
    const planId = randomUUID()
    const sent = await app.evaluateHandle(({ ipcMain }, { apiId, planId }) => {
      const calls: StartRequest[] = []
      const profiles = [apiId, planId].map((id, i): Profile => ({
        id, label: i ? 'Test plan' : 'Test key', provider: 'openai', destination: 'fixture.invalid',
        authorization: i ? 'oauth' : 'apiKey', available: true, usage: 'Test', account: i ? 'Account 1' : null
      }))
      for (const name of ['profiles','models','budget','preview','start']) ipcMain.removeHandler('chatlas:' + name)
      ipcMain.handle('chatlas:budget', () => ({ ok: true, value: { context: 8000, reserve: 100, overhead: 0 } }))
      ipcMain.handle('chatlas:profiles', () => ({ ok: true, value: profiles }))
      ipcMain.handle('chatlas:models', (_, id) => ({ ok: true, value: {
        profile: profiles.find(p => p.id === id), models: ['test-model'], issue: null,
        capabilities: { 'test-model': { endpoint: 'responses', providerContext: 8000 } }
      } }))
      ipcMain.handle('chatlas:preview', (_, req: TurnRequest) => ({ ok: true, value: {
        route: { profile: profiles.find(p => p.id === req.profileId), model: req.model, reserve: 100, context: 8000 },
        stamp: 'a'.repeat(64), estimate: 10, messages: [{ role: 'user', content: req.text, id: null }]
      } }))
      ipcMain.handle('chatlas:start', (_, req: StartRequest) => {
        calls.push(req)
        return { ok: false, issue: 'cloudOffline' }
      })
      return calls
    }, { apiId, planId })
    await page.reload()
    for (const id of [apiId, planId]) {
      await page.getByLabel('Connection', { exact: true }).selectOption(id)
      await page.fill('textarea', 'One click')
      await button(page, 'Preview context').click()
      await page.locator('dialog[open]').waitFor()
      await button(page, 'Cancel').click()
      assert.equal(await page.inputValue('textarea'), 'One click')
      if (id === apiId) await button(page, 'Send').click()
      else await page.locator('textarea').press('Enter')
      await page.getByRole('alert').waitFor()
      assert.equal(await page.locator('dialog[open]').count(), 0)
    }
    assert.deepEqual((await sent.jsonValue()).map(r => [r.profileId, r.confirmed, r.text, r.stamp]),
      [apiId, planId].map(id => [id, true, 'One click', 'a'.repeat(64)]))
  } finally { await close() }
})

test('a failed plan reply and expired account lead to sign-in for the same account without a resend', async t => {
  const service = await stub(t, 0)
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
  const before = service.tags
  const reopened = await desktop(dir, { firstRun: true })
  try {
    await button(reopened.page, 'Sign in again').waitFor()
    assert.equal(await reopened.page.getByLabel('Connection', { exact: true }).inputValue(), id)
    assert.ok(await reopened.page.locator('.composer .send').isDisabled())
    await t.waitFor(() => assert.equal(service.tags, before + 1, 'the saved local server is checked independently'))
    assert.equal(service.requests.length, 0, 'a check must not reroute or resend the failed chat')
    assert.equal(reopened.counts(), 1)
  } finally { await reopened.close() }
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
    assert.equal(await page.locator('.tree-card.ancestor .message-model').textContent(), 'Local · test:1')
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
    await page.locator('.tree-card.current').getByRole('button', { name: 'Edit', exact: true }).click()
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
    await page.locator('.tree-card').first().waitFor()
    await card(page, 0).hover()
    const target = await card(page, 0).boundingBox()
    assert.ok(target)
    await page.mouse.move(target.x + 10, target.y + target.height / 2)
    await page.mouse.down()
    await page.mouse.move(target.x + 52, target.y + 20, { steps: 7 })
    await page.mouse.up()
    await t.waitFor(() => assert.ok(JSON.parse(String(db.prepare('SELECT data FROM views').get()!.data))
      .positions[messages[0]!.id as string]))
    const view = JSON.parse(String(db.prepare('SELECT data FROM views').get()!.data))
    assert.ok(view.positions[messages[0]!.id as string])
    assert.equal(counts(), 6)
    assert.deepEqual(rows(), messages)
    await card(page, 1).click()
    await page.locator('.tree-card.current').getByRole('button', { name: 'Branch here' }).last().click()
    await send(page, '[slow] U4')
    await settled(page, 12, 'streaming')
    await button(page, 'Fit to view').click()
    await card(page, 2).click()
    await page.fill('textarea', 'keep this draft')
    await button(page, 'Stop').click()
    await settled(page, 12, 'cancelled')
    assert.equal(await page.inputValue('textarea'), 'keep this draft')
    assert.ok(rows()[11]!.text)
    await button(page, 'Fit to view').click()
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
    await button(page, 'Preview').click()
    const draftText = page.getByRole('region', { name: 'Draft preview' }).locator('pre').last()
    assert.equal(await draftText.textContent(), await page.inputValue('textarea'))
    await button(page, 'Preview').click()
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
      assert.ok(JSON.stringify(body.messages) === JSON.stringify(expected), 'HTTP request must match the selected context')
      assert.equal(body.model, JSON.parse(String(attempt.route)).model + ':local')
    })
    await button(page, 'New conversation').click()
    await page.waitForFunction(() => document.querySelectorAll('.message').length === 0)
    await page.fill('textarea', 'second draft')
    await page.locator('nav button').filter({ hasText: 'U1' }).click()
    await page.locator('.tree-card.ancestor .message-model').waitFor()
    assert.equal((await page.inputValue('textarea')).length, 45000)
    assert.equal(await page.locator('.tree-card.ancestor').count(), 2)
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
    assert.equal(await restored.page.locator('.tree-card.current').getAttribute('data-message-id'), selected)
    assert.equal(await restored.page.locator('.tree-card.ancestor .message-model').textContent(), 'Local · test:1')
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
      const data = await window.chatlas.list(undefined)
      if (!data.ok) return false
      const bad = await window.chatlas.preview({
        conversationId: data.value.currentId!, model: 'test:1', action: 'continue', text: 'x', targetId: null,
        profileId: 'ollama', ...{ endpoint: 'https://example.invalid' }
      })
      const sql = await window.chatlas.open('SELECT * FROM conversations')
      const noChannel = !('invoke' in window.chatlas) && !('send' in window.chatlas) && !('on' in window.chatlas)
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
    await page.locator('.tree-card.ancestor .message-model').waitFor()
    assert.equal(counts(), 1)
    gate.resolve()
    await t.waitFor(() => counts() === 2 && rows()[3]?.status === 'completed')
    await settled(page, 4, 'completed', 5000)
    assert.equal(rows()[2]!.parentId, parent)
    assert.equal(await page.locator('.tree-card.current').getAttribute('data-message-id'), rows()[3]!.id)
    assert.equal(service.requests.length, 2)
  } finally { gate.resolve(); await close() }
})
