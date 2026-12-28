import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test, { type TestContext } from 'node:test'
import type { Page } from 'playwright-core'
import { button, desktop, send, settled, temporaryProfile } from './harness'

// Both servers list the same model. Only the selected profile should
// determine which server gets the conversation and its authorization.
const model = 'local/sample'
async function server(t: TestContext, reply: string, key?: string) {
  const requests: string[] = []
  const chats: { model: string; messages: { content: string }[] }[] = []
  const rejected: string[] = []
  const state = { offline: false }
  const service = createServer(async (req, res) => {
    const path = req.method + ' ' + req.url
    requests.push(path)
    if (req.headers.authorization !== (key ? 'Bearer ' + key : undefined)) {
      rejected.push(path)
      return res.writeHead(401).end()
    }
    if (path === 'GET /v1/models') {
      if (state.offline) return req.socket.destroy()
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        data: [{ id: model, object: 'model', context_length: 8192 }]
      }))
    }
    if (path !== 'POST /v1/chat/completions') {
      rejected.push(path)
      return res.writeHead(404).end()
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    chats.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ model, choices: [{ delta: { content: reply }, finish_reason: 'stop' }] }) + '\n\n')
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((resolve, reject) => {
    service.on('error', reject)
    service.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => { service.closeAllConnections(); service.close() })
  const address = service.address()
  assert.ok(address && typeof address !== 'string')
  return { requests, chats, rejected, state, port: String(address.port) }
}

test('startup checks unselected servers and recovers an offline server without sending a prompt', async t => {
  const primary = await server(t, 'Primary')
  const secondary = await server(t, 'Secondary')
  const dir = temporaryProfile(t)
  const first = await desktop(dir, { firstRun: true })
  try {
    await add(first.page, 'Primary', primary.port)
    await button(first.page, 'Set default').click()
    await button(first.page, 'Settings').click()
    await add(first.page, 'Secondary', secondary.port)
    assert.deepEqual(secondary.requests, ['GET /v1/models'], 'saving already tested the server')
  } finally { await first.close() }

  secondary.state.offline = true
  const restored = await desktop(dir, { firstRun: true })
  try {
    const { page } = restored
    await page.getByRole('meter').waitFor()
    await t.waitFor(() => assert.ok(secondary.requests.length > 1))
    await page.fill('textarea', 'Keep my draft')
    assert.ok(await button(page, 'Send').isEnabled())
    assert.equal(await page.getByRole('alert').count(), 0)
    await button(page, 'Settings').click()
    const row = page.locator('.local-profile', { hasText: 'Secondary' })
    await row.getByText(/Cached catalog.*reach the provider/).waitFor()
    const before = secondary.requests.length
    secondary.state.offline = false
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await row.getByText(/1 model$/).waitFor()
    await button(page, 'Done').click()
    assert.equal(await page.inputValue('textarea'), 'Keep my draft')
    assert.equal(await page.getByLabel('Connection', { exact: true }).locator('option:checked').textContent(), 'Local · Primary')
    assert.equal(secondary.requests.length, before + 1)
    assert.equal(primary.chats.length + secondary.chats.length, 0)
    assert.equal(restored.counts(), 0)
  } finally { await restored.close() }
})

async function add(page: Page, name: string, port: string, key?: string) {
  await page.getByLabel('Add local provider').selectOption('compatible')
  await page.getByLabel('Profile name').fill(name)
  await page.getByLabel('Local port').fill(port)
  if (key) {
    await page.getByLabel('Use API key').check()
    await page.getByLabel('Local API key').fill(key)
  }
  await button(page, 'Test and save').click()
  await page.locator('.local-editor').waitFor({ state: 'detached' })
}

test('Local Models starts empty and keeps custom profiles, credentials and chat destinations independent', async t => {
  const dir = temporaryProfile(t)
  const key = 'fixture-private-local-key'
  const first = await server(t, 'First server')
  const second = await server(t, 'Second server', key)
  const app = await desktop(dir, { firstRun: true })
  let defaultId: string
  let secondId: string
  try {
    const { page } = app
    const picker = page.getByLabel('Add local provider')
    await picker.waitFor()
    assert.equal(await page.getByRole('radio', { name: /^Local · / }).count(), 0)
    for (const [template, port] of [['ollama', '11434'], ['lmstudio', '1234'], ['unsloth', '8888']] as const) {
      await picker.selectOption(template)
      assert.equal(await page.getByLabel('Local port').inputValue(), port)
      await page.getByLabel('Local port').fill(first.port)
      await button(page, 'Cancel').click()
    }
    assert.equal(first.requests.length, 0)
    assert.equal(second.requests.length, 0)
    await add(page, 'Primary', first.port)
    const primary = page.getByRole('radio', { name: 'Local · Primary' })
    assert.ok(await primary.isChecked())
    defaultId = await primary.inputValue()
    await button(page, 'Set default').click()
    const connection = page.getByLabel('Connection', { exact: true })
    assert.equal(await connection.inputValue(), defaultId)
    await button(page, 'Settings').click()
    const defaults = page.getByLabel('Default connection')
    const rows = page.locator('.local-profile')
    assert.equal(await rows.count(), 1)
    assert.equal(second.requests.length, 0)
    await add(page, 'Secondary', second.port, key)
    assert.equal(await rows.count(), 2)
    assert.equal(await defaults.inputValue(), defaultId)
    secondId = await defaults.locator('option', { hasText: 'Local · Secondary' }).evaluate(el => (el as HTMLOptionElement).value)
    assert.notEqual(defaultId, secondId)
    await button(page, 'Edit Secondary').click()
    const secret = page.getByLabel('Local API key')
    assert.equal(await secret.inputValue(), '')
    const required = () => secret.evaluate(el => (el as HTMLInputElement).required)
    assert.equal(await required(), false)
    await page.getByLabel('Local port').fill(first.port)
    assert.equal(await required(), true)
    await page.getByLabel('Local port').fill(second.port)
    await page.getByLabel('Profile name').fill('Renamed')
    await button(page, 'Test and save').click()
    await button(page, 'Edit Renamed').waitFor()
    assert.equal(await rows.count(), 2)
    assert.equal(await defaults.locator('option', { hasText: 'Local · Renamed' }).getAttribute('value'), secondId)
    assert.equal(await page.evaluate(key => JSON.stringify(localStorage).includes(key), key), false)
    assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM profiles').all()).includes(key), false)
    assert.equal(first.chats.length + second.chats.length, 0)
    await button(page, 'Done').click()
    await connection.selectOption({ label: 'Local · Renamed' })
    assert.equal(await connection.inputValue(), secondId)
    await send(page, 'Only the second server')
    await settled(page, 2)
    assert.equal(app.rows()[1]?.text, 'Second server')
    assert.equal(second.chats.length, 1)
    assert.equal(second.chats[0]?.model, model)
    assert.equal(second.chats[0]?.messages.at(-1)?.content, 'Only the second server')
    assert.equal(first.chats.length, 0)
    await connection.selectOption('inherit')
    assert.equal(await connection.inputValue(), defaultId)
  } finally { await app.close() }

  const restored = await desktop(dir, { firstRun: true })
  try {
    const { page } = restored
    const connection = page.getByLabel('Connection', { exact: true })
    assert.equal(await connection.inputValue(), defaultId)
    await button(page, 'Settings').click()
    await button(page, 'Remove Renamed').click()
    await button(page, 'Cancel').click()
    assert.equal(await page.locator('.local-profile').count(), 2)
    await button(page, 'Remove Renamed').click()
    await button(page, 'Confirm removal').click()
    await page.locator('.local-profile', { hasText: 'Renamed' }).waitFor({ state: 'detached' })
    assert.equal(await page.locator('.local-profile').count(), 1)
    assert.equal(await page.getByLabel('Default connection').inputValue(), defaultId)
    await button(page, 'Done').click()
    assert.equal(await connection.locator('option', { hasText: 'Local · Renamed' }).count(), 0)
    assert.equal(restored.db.prepare('SELECT id FROM profiles WHERE id=?').get(secondId), undefined)
    await button(page, 'Settings').click()
    await button(page, 'Remove Primary').click()
    await button(page, 'Confirm removal').click()
    await page.locator('.local-profile').waitFor({ state: 'detached' })
    await button(page, 'Done').click()
    assert.equal(await connection.locator('option:checked').textContent(), 'Unavailable connection')
    await page.getByLabel('Message', { exact: true }).fill('No fallback')
    assert.ok(await button(page, 'Send').isDisabled())
    assert.equal(restored.rows()[1]?.text, 'Second server')
    assert.equal(first.chats.length, 0)
    assert.equal(second.chats.length, 1)
    assert.deepEqual([...first.rejected, ...second.rejected], [])
  } finally { await restored.close() }
})
