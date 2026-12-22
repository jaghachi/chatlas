import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Attempt } from '../src/core/repository'
import { SQLiteStore } from '../src/main/storage'
import { isolatedHome } from './home'
import { temporaryProfile } from './harness'
import { pending } from './helpers'

test('npm run dev preserves the original Electron profile through the rename and restart', t => {
  const npm = process.env.npm_execpath
  assert.ok(npm, 'Run with npm run test:dev')
  const home = temporaryProfile(t)
  const profile = join(home, 'chat-nodes-canvas')
  const db = join(profile, 'chatvas.sqlite')
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.equal(manifest.name, 'chatlas')
  // Use Electron's normal package name resolution. The test entry redirects
  // appData before loading the real main bundle, without a user-data-dir flag.
  copyFileSync('tests/fixtures/dev-entry.cjs', join(home, 'entry.cjs'))

  const launch = (identity = manifest) => {
    writeFileSync(join(home, 'package.json'), JSON.stringify({ ...identity, main: 'entry.cjs' }))
    const launchStart=Date.now()
    execFileSync(process.execPath, [npm, 'run', 'dev'], {
      env: { ...isolatedHome(home), ELECTRON_ENTRY: home, CHATLAS_DEV_STARTED:String(launchStart) }, stdio: 'inherit', timeout: 90_000
    })
    // Require a fresh renderer result. Quitting before a window opens can exit 0.
    const marker = join(home, 'startup.json')
    const { name, screenMs, ...state } = JSON.parse(readFileSync(marker, 'utf8'))
    assert.ok(Number.isSafeInteger(screenMs) && screenMs>0)
    t.diagnostic('Development launch from npm to first local provider choice in ms · '+screenMs)
    unlinkSync(marker)
    assert.equal(name, identity.productName ?? identity.name)
    assert.ok(existsSync(db))
    assert.ok(!existsSync(join(home, 'Chatlas')) && !existsSync(join(home, 'chatlas')))
    assert.ok(!existsSync(join(home, 'chatvas.sqlite')))
    return state
  }

  const legacy = launch({ name: 'chat-nodes-canvas', version: manifest.version })
  const first = new SQLiteStore(db)
  let a: Attempt
  try {
    const id = first.list().currentId
    assert.ok(id)
    assert.equal(id, legacy.currentId)
    a = pending(id)
    first.commit({ attempt: a, newPrompt: { text: 'Original question', parentId: null }, selectionAtStart: null })
    first.save({ ...a, status: 'completed', text: 'Original reply' })
    first.saveView(id, { collapsed: [], positions: { [a.promptId]: { x: 10, y: 20 } },
      pinned: [a.promptId], viewport: { x: 100, y: 120, zoom: 0.9 }, summaryMode: 'model' })
  } finally { first.close() }

  assert.deepEqual(launch(), legacy)
  assert.deepEqual(launch(), legacy)
  const restored = new SQLiteStore(db)
  try {
    const id = a.conversationId
    assert.equal(restored.list().currentId, id)
    if (legacy.mode === 'protected') assert.equal(restored.credentialRef(legacy.profileId), legacy.credentialRef)
    assert.equal(restored.byOperation(a.operationId)?.answerId, a.answerId)
    const { conversation, messages, view } = restored.read(id)
    assert.equal(conversation.selectedId, a.answerId)
    assert.deepEqual(messages.map(m => [m.id, m.parentId, m.text]),
      [[a.promptId, null, 'Original question'], [a.answerId, a.promptId, 'Original reply']])
    assert.deepEqual(view.pinned, [a.promptId])
    assert.deepEqual(view.positions[a.promptId], { x: 10, y: 20 })
    assert.deepEqual(view.viewport, { x: 100, y: 120, zoom: 0.9 })
    assert.equal(view.summaryMode, 'model')
  } finally { restored.close() }
})
