import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { buildContext, indexMessages } from '../src/core/conversations'
import { Fault } from '../src/core/errors'
import { SQLiteStore } from '../src/main/storage'
import { pending, request, temporary } from './helpers'

test('versioned archive restores selection, sibling order, model snapshots, view and Unicode exactly', t => {
  const { store, id, filename, reopen } = temporary(t)
  if (process.platform !== 'win32') {
    for (const suffix of ['', '-wal', '-shm']) assert.equal(statSync(filename + suffix).mode & 0o077, 0)
  }
  assert.equal(store.read(id).conversation.selectedId, null)
  assert.deepEqual(store.read(id).messages, [])
  const a = pending(id)
  store.commit({ attempt: a, newPrompt: { parentId: null, text: '👋 π' }, selectionAtStart: null })
  store.save({ ...a, status: 'completed', text: 'Hello' })
  const b = { ...a, attemptId: randomUUID(), answerId: randomUUID(), operationId: randomUUID() }
  store.commit({ attempt: b, newPrompt: null, selectionAtStart: a.answerId })
  store.save({ ...b, status: 'completed', text: 'Hi' })
  store.select(id, a.answerId)
  store.saveView(id, { viewport: { x: -3, y: 10, zoom: 1 }, positions: { [a.answerId]: { x: 2, y: 4 } },
    collapsed: [a.promptId], pinned: [b.answerId], autoSummary: false })
  assert.throws(() => store.saveView(id, { ...store.read(id).view, pinned: [randomUUID()] }), { issue: 'history' })
  const snapshot = store.read(id)
  assert.deepEqual(snapshot.messages.map(m => m.text), ['👋 π', 'Hello', 'Hi'])
  const db = new DatabaseSync(filename)
  db.exec("UPDATE profiles SET label='New profile'")
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 4)
  assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  db.close()
  const restored = reopen()
  assert.equal(restored.list().currentId, id)
  assert.deepEqual(restored.read(id), snapshot)
  assert.equal(restored.byOperation(b.operationId)!.route.profile.label, 'Ollama')
  assert.equal(restored.profiles()[0]!.label, 'New profile')
  assert.equal(Object.hasOwn(restored.profiles()[0]!, 'credentialRef'), false)
})

test('branch rules derive a path, edit under the original parent and answer exactly once', t => {
  const { store, id } = temporary(t)
  const a = pending(id)
  store.commit({ attempt: a, newPrompt: { parentId: null, text: 'U1' }, selectionAtStart: null })
  assert.throws(() => buildContext(store.read(id).messages, request(id, a.answerId)), { issue: 'unfinished' })
  assert.throws(() => store.saveView(id, { ...store.read(id).view, pinned: [a.answerId] }), { issue: 'history' })
  store.save({ ...a, status: 'completed', text: 'A1' })
  const b = pending(id, [a.promptId, a.answerId])
  store.commit({ attempt: b, newPrompt: { parentId: a.answerId, text: 'U2' }, selectionAtStart: a.answerId })
  store.save({ ...b, status: 'completed', text: 'A2' })
  const { messages } = store.read(id)
  const edit = buildContext(messages, request(id, b.promptId, 'U2 edited', 'edit'))
  assert.equal(edit.parentId, a.answerId)
  assert.deepEqual(edit.inputs.map(i => i.content), ['U1', 'A1', 'U2 edited'])
  const retry = buildContext(messages, request(id, b.promptId, '', 'answer'))
  assert.deepEqual(retry.inputs.map(i => i.id), b.inputIds)
  assert.deepEqual(messages.map(m => m.text), ['U1', 'A1', 'U2', 'A2'])
  for (const invalid of [request(id, a.promptId), request(id, a.answerId, '', 'answer'),
    request(id, randomUUID()), request(id, null, ' ', 'continue'), request(id, null, 'a\0b'),
    request(id, a.promptId, 'extra', 'answer'), request(id, null, '\uD800')]) {
    assert.throws(() => buildContext(messages, invalid), Fault)
  }
  const [root, answer, next] = messages
  for (const malformed of [
    [answer!], [{ ...root!, parentId: answer!.id }, answer!],
    [root!, { ...answer!, role: 'user' as const }], [root!, root!],
    [root!, { ...answer!, conversationId: randomUUID() }],
    [root!, { ...answer!, status: 'failed' as const }, next!],
    [root!, { ...answer!, ordinal: 1 }], [root!, { ...answer!, text: '  ' }]
  ]) assert.throws(() => indexMessages(malformed, id), { issue: 'history' })
})

test('SQL prevents foreign parents, altered identity, closed writes and improper selection', t => {
  const { store, id, filename } = temporary(t)
  const a = pending(id)
  store.commit({ attempt: a, newPrompt: { parentId: null, text: 'original' }, selectionAtStart: null })
  const other = store.create()
  assert.throws(() => store.select(other, a.promptId), { issue: 'history' })
  assert.throws(() => store.saveView(other, { collapsed: [a.promptId], positions: {}, viewport: null }), Fault)
  assert.throws(() => store.commit({ attempt: pending(other), newPrompt: { parentId: a.answerId, text: 'bad' }, selectionAtStart: null }), Fault)
  assert.equal(store.read(other).messages.length, 0)
  assert.equal(store.save({ ...a, answerId: a.promptId, text: 'bad', status: 'completed' }), false)
  store.save({ ...a, text: 'first', status: 'streaming' })
  assert.throws(() => store.save({ ...a, text: 'replacement', status: 'streaming' }), Fault)
  store.save({ ...a, text: 'first.', status: 'completed' })
  assert.equal(store.save({ ...a, text: 'first. plus more', status: 'completed' }), false)
  const db = new DatabaseSync(filename)
  for (const query of [
    "UPDATE messages SET text='rewrite'", 'UPDATE messages SET parentId=id',
    "UPDATE attempts SET status='streaming'", "UPDATE attempts SET route='{}'"
  ]) assert.throws(() => db.exec(query))
  db.close()
  assert.equal(store.read(id).messages[1]!.text, 'first.')
})

test('restart interrupts streaming and pending attempts once with no automatic resend', t => {
  const { store, id, reopen } = temporary(t)
  const a = pending(id)
  const b = pending(store.create())
  for (const attempt of [a,b]) store.commit({ attempt, newPrompt: { parentId: null, text: 'U' }, selectionAtStart: null })
  store.save({ ...a, text: 'partial', status: 'streaming' })
  const recovered = reopen()
  for (const attempt of [a,b]) {
    const snapshot = recovered.read(attempt.conversationId)
    assert.equal(snapshot.messages[1]?.status, 'interrupted')
    assert.equal(snapshot.messages[1]?.text, attempt === a ? 'partial' : '')
    assert.equal(recovered.byOperation(attempt.operationId)?.failure, 'restarted')
    assert.equal(recovered.hasOpen(attempt.conversationId), false)
  }
  assert.equal(reopen().read(id).messages.length, 2)
})

for (const version of [1, 2, 3]) test(`schema ${version} upgrades preserve the archive across two opens`, t => {
  const { store, id, filename, reopen } = temporary(t)
  const a = pending(id)
  store.commit({ attempt: a, newPrompt: { parentId: null, text: 'Original question' }, selectionAtStart: null })
  store.save({ ...a, status: 'completed', text: 'Original answer' })
  store.saveView(id, { collapsed: [a.promptId], positions: { [a.answerId]: { x: 1, y: 2 } }, viewport: null })
  const snapshot = store.read(id)
  const profileId = randomUUID()
  const ref = randomUUID()
  const host = version >= 2 ? store.hostId() : null
  if (version >= 2) {
    store.saveRegistration({ ...a.route.profile, id: profileId, provider: 'openai', authorization: 'oauth' },
      { profileId, clientId: 'fixture', subjectHash: 'fixture', state: 'disconnected', welcomed: 1 }, ref)
  }
  const registrations = store.registrations()
  // Recreate the old shape in this disposable archive only. Older versions
  // share the same base tables, triggers and view JSON.
  {
    using db = new DatabaseSync(filename)
    db.exec(`DROP TABLE model_catalogs; PRAGMA user_version = ${version}`)
    if (version < 3) db.exec(`
      DROP TABLE imported_nodes;
      DROP INDEX imported_chat;
      ALTER TABLE conversations DROP COLUMN source;
      ALTER TABLE conversations DROP COLUMN importedArchive;
      ALTER TABLE conversations DROP COLUMN importedProject;
      ALTER TABLE workspace DROP COLUMN organizer;
      PRAGMA user_version = ${version};
    `)
    if (version === 1) db.exec('DROP TABLE registrations; ALTER TABLE workspace DROP COLUMN hostId')
  }
  const upgraded = reopen()
  const hostId = upgraded.hostId()
  if (host) assert.equal(hostId, host)
  assert.deepEqual(upgraded.read(id), snapshot)
  assert.deepEqual(upgraded.organizer(), { folders: {}, chats: {} })
  const restored = reopen()
  assert.equal(restored.list().currentId, id)
  assert.deepEqual(restored.read(id), snapshot)
  assert.deepEqual(restored.byOperation(a.operationId)?.route, a.route)
  assert.equal(restored.hostId(), hostId)
  assert.deepEqual(restored.registrations(), registrations)
  if (version >= 2) assert.equal(restored.credentialRef(profileId), ref)
  using db = new DatabaseSync(filename, { readOnly: true })
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 4)
  assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('repeat ChatGPT imports preserve branch identity, selection and model labels', t => {
  const { store, reopen } = temporary(t)
  const node = (parent: string | null, role: string, text: string) => ({
    parent, message: { author: { role }, content: { parts: [text] }, metadata: { model_slug: 'fixture' } }
  })
  const chat = {
    conversation_id: 'original', title: 'Imported', project_name: 'Sample', is_archived: true, current_node: 'b',
    mapping: { a: node('q', 'assistant', 'First'), b: node('q', 'assistant', 'Second'),
      q: node('root', 'user', 'Question'), root: { parent: null }, orphan: node('missing', 'user', 'Ignore') }
  }
  assert.deepEqual(store.importChats([null, [], chat]), { added: 1, updated: 0, skipped: 2, omitted: 1 })
  const imported = store.list().conversations.find(c => c.importedProject === 'Sample')!
  assert.equal(imported.importedArchive, 1)
  const messages = store.read(imported.id).messages
  const [q, a, b] = messages
  assert.deepEqual(messages.map(m => m.text), ['Question', 'First', 'Second'])
  assert.equal(a!.parentId, q!.id)
  assert.equal(b!.parentId, q!.id)
  assert.equal(b!.generation?.model, 'fixture')
  assert.equal(imported.selectedId, b!.id)
  store.select(imported.id, a!.id)
  assert.equal(store.importChats([chat]).skipped, 1)
  const updated = { ...chat, mapping: { ...chat.mapping, next: node('b', 'user', 'Follow-up') } }
  assert.equal(store.importChats([updated]).updated, 1)
  const restored = reopen().read(imported.id)
  assert.equal(restored.conversation.selectedId, a!.id)
  assert.deepEqual(restored.messages.slice(0, 3), messages)
  assert.equal(restored.messages[3]!.parentId, b!.id)
})

test('unknown schema fails closed without overwriting data', t => {
  const { id, store, filename } = temporary(t)
  const db = new DatabaseSync(filename)
  db.exec('PRAGMA user_version = 99')
  db.close()
  assert.throws(() => new SQLiteStore(filename), { issue: 'storage' })
  assert.equal(store.read(id).conversation.id, id)
})
