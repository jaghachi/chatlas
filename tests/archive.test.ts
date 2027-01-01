import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { dirname,join } from 'node:path'
import { buildContext, indexMessages } from '../src/core/conversations'
import { Fault } from '../src/core/errors'
import { unassigned } from '../src/core/library'
import { summaryKey } from '../src/core/repository'
import { projectExport } from '../src/main/storage/portable'
import { migrate } from '../src/main/storage/schema'
import { schemaVersion, verifyDatabase } from '../src/main/storage/migrations'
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
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, schemaVersion)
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

test('summary edits survive reopen, stay private and follow source and chat deletion', t => {
  const { store, id, reopen } = temporary(t)
  const a = pending(id)
  store.commit({ attempt: a, newPrompt: { parentId: null, text: 'Question' }, selectionAtStart: null })
  store.save({ ...a, status: 'completed', text: 'Answer' })
  const first = { key: summaryKey(a.promptId, 'user', 'Question'), text: 'Private draft', messageId: a.promptId }
  const second = { key: summaryKey(a.answerId, 'assistant', 'Answer'), text: 'Private answer summary', messageId: a.answerId }
  const edited = { ...first, text: 'Private correction π' }
  const keys = [first.key, second.key]
  const old = { ...second, key: summaryKey(a.answerId, 'assistant', 'Old answer'), text: 'Stale' }
  store.saveSummaries(id, [first, old])
  assert.deepEqual(store.savedSummaries(id), [{ messageId: a.promptId, text: first.text }])
  store.saveSummaries(id, [second])
  assert.equal(store.readSummaries(id, [old.key]).size, 0)
  store.saveSummaries(id, [edited])
  assert.throws(() => store.saveSummaries(id, [first, { ...second, messageId: randomUUID() }]), { issue: 'restricted' })
  assert.throws(() => store.saveSummaries(id, [{ ...first, text: ' ' }]), { issue: 'summaryIncomplete' })
  const other = store.create()
  assert.throws(() => store.saveSummaries(other, [first]), { issue: 'restricted' })
  const restored = reopen()
  const db = restored.library.db
  const expected = new Map([[first.key, edited.text], [second.key, second.text]])
  assert.deepEqual(restored.readSummaries(id, keys), expected)
  assert.deepEqual(restored.readSummaries(other, keys), new Map())
  assert.deepEqual(restored.savedSummaries(other), [])
  assert.doesNotMatch(JSON.stringify(restored.read(id)), /Private/)
  assert.doesNotMatch(projectExport(restored, { projectId: unassigned, chats: [id], materials: true, memory: true }).json, /Private/)
  restored.organize({ folders: {}, chats: { [id]: { state: 'trash' } } })
  assert.throws(() => restored.readSummaries(id, keys), { issue: 'restricted' })
  assert.throws(() => restored.savedSummaries(id), { issue: 'restricted' })
  assert.throws(() => restored.saveSummaries(id, [first]), { issue: 'restricted' })
  restored.organize({ folders: {}, chats: {} })
  assert.deepEqual(restored.readSummaries(id, keys), expected)
  db.prepare('INSERT INTO forgotten VALUES (?)').run(a.answerId)
  assert.deepEqual(restored.readSummaries(id, keys), new Map([[first.key, edited.text]]))
  db.prepare('DELETE FROM forgotten WHERE id=?').run(a.answerId)
  restored.saveSummaries(id, [second])
  db.prepare("INSERT INTO restricted_items VALUES (?,?,'revoked')").run(a.answerId, id)
  assert.deepEqual(restored.readSummaries(id, keys), new Map([[first.key, edited.text]]))
  assert.deepEqual(restored.savedSummaries(id), [{ messageId: a.promptId, text: edited.text }])
  assert.throws(() => restored.saveSummaries(id, [second]), { issue: 'restricted' })
  restored.library.remove(id, restored.library.previewRemoval(id).stamp, true)
  assert.equal(db.prepare('SELECT count(*) AS n FROM context_summaries').get()!.n, 0)
  verifyDatabase(db)
})

test('owner and editor summaries are isolated across reopen and revoked editors lose their entries', t => {
  const { store, id, reopen } = temporary(t)
  const a = pending(id)
  store.commit({ attempt: a, newPrompt: { parentId: null, text: 'Question' }, selectionAtStart: null })
  const key = summaryKey(a.promptId, 'user', 'Question')
  const save = (view: SQLiteStore, text: string) => view.saveSummaries(id, [{ key, text, messageId: a.promptId }])
  save(store, 'Owner')
  const pair = store.library.db.prepare('INSERT INTO hub_clients(id,publicKey,role,expires) VALUES (?,?,?,?)')
  for (const client of ['alice', 'bob', 'observer']) {
    pair.run(client, client, client === 'observer' ? 'observer' : 'editor', Date.now() + 60_000)
  }
  assert.throws(() => store.forClient('observer'), { issue: 'restricted' })
  save(store.forClient('alice'), 'Alice')
  save(store.forClient('bob'), 'Bob')
  const restored = reopen()
  const alice = restored.forClient('alice')
  const bob = restored.forClient('bob')
  const read = (view: SQLiteStore) => view.readSummaries(id, [key]).get(key)
  assert.equal(read(restored), 'Owner')
  assert.equal(read(alice), 'Alice')
  assert.equal(read(bob), 'Bob')
  for (const view of [restored, alice, bob]) {
    assert.deepEqual(view.savedSummaries(id), [{ messageId: a.promptId, text: read(view) }])
  }
  const db = restored.library.db
  db.exec("UPDATE hub_clients SET enabled=0 WHERE id='alice'")
  assert.throws(() => read(alice), { issue: 'restricted' })
  assert.throws(() => alice.savedSummaries(id), { issue: 'restricted' })
  assert.throws(() => save(alice, 'New'), { issue: 'restricted' })
  assert.equal(db.prepare("SELECT 1 FROM context_summaries WHERE client='alice'").get(), undefined)
  assert.equal(read(restored), 'Owner')
  assert.equal(read(bob), 'Bob')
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

for (const version of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]) test(`schema ${version} upgrades preserve the archive across two opens`, t => {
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
  // Build the exact historical schema, copying supported columns only.
  {
    using db = new DatabaseSync(filename)
    db.exec('PRAGMA foreign_keys=OFF; ATTACH DATABASE \':memory:\' AS saved')
    db.exec("DROP VIEW IF EXISTS completed_messages; DROP VIEW IF EXISTS active_materials; DROP TABLE IF EXISTS search_fts")
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
    const base = ['workspace','conversations','profiles','messages','attempts','views','registrations','imported_nodes','model_catalogs']
    for (const table of base) db.exec('CREATE TABLE saved.' + table + ' AS SELECT * FROM main.' + table)
    for (const { name } of tables) {
      if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name=?").get(name!)) db.exec('DROP TABLE main.' + name)
    }
    db.exec('PRAGMA user_version=0')
    migrate(db, version)
    for (const table of base) {
      const columns = db.prepare('PRAGMA main.table_info(' + table + ')').all().map(r => r.name)
      if (!columns.length) continue
      // Recreate attempts before closing them to exercise normal triggers.
      if (table === 'messages') db.exec("INSERT INTO messages SELECT id, conversationId,parentId,role,CASE WHEN role='assistant' THEN '' ELSE text END,ordinal,CASE WHEN role='assistant' THEN 'pending' ELSE status END,createdAt,updatedAt FROM saved.messages")
      else if (table === 'attempts') {
        db.exec("INSERT INTO attempts SELECT attemptId,operationId,requestHash,conversationId,promptId,answerId,inputIds,route,reportedModel,'pending',failure,createdAt,updatedAt FROM saved.attempts")
        db.exec("UPDATE attempts SET status='completed'; UPDATE messages SET status='completed',text='Original answer' WHERE role='assistant'")
      } else db.exec('INSERT OR REPLACE INTO main.' + table + ' SELECT ' + columns.join(',') + ' FROM saved.' + table)
    }
  }
  const upgraded = reopen()
  assert.ok(upgraded.migrationBackup)
  {
    using copy = new DatabaseSync(upgraded.migrationBackup, { readOnly: true })
    verifyDatabase(copy, version)
    assert.equal(copy.prepare('SELECT text FROM messages WHERE id=?').get(a.answerId)?.text, 'Original answer')
  }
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
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, schemaVersion)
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

test('failed runtime binding migration keeps version ten intact and the recovery file readable',t=>{
  const {filename,store}=temporary(t)
  const root=dirname(filename)
  const file=join(root,'separate-v10.sqlite')
  const id=randomUUID()
  {
    using db=new DatabaseSync(file)
    migrate(db,10)
    db.prepare('INSERT INTO conversations (id,title,createdAt,updatedAt) VALUES (?,?,?,?)').run(id,'Before upgrade',1,1)
    db.exec('CREATE TABLE runtime_runs(collision INTEGER)')
    verifyDatabase(db,10)
  }
  assert.throws(()=>new SQLiteStore(file),{issue:'storage'})
  const backups=join(root,'migration-recovery')
  const files=readdirSync(backups).filter(name=>name.startsWith('v10-') && name.endsWith('.sqlite'))
  assert.equal(files.length,1)
  for(const path of [file,join(backups,files[0]!)]) {
    using db=new DatabaseSync(path,{readOnly:true})
    verifyDatabase(db,10)
    assert.equal(db.prepare('SELECT title FROM conversations WHERE id=?').get(id)!.title,'Before upgrade')
    assert.equal(db.prepare('PRAGMA table_info(runtime_runs)').get()!.name,'collision')
  }
  {
    using db=new DatabaseSync(file)
    db.exec('DROP TABLE runtime_runs')
  }
  const upgraded=new SQLiteStore(file)
  try {
    verifyDatabase(upgraded.library.db)
    assert.equal(upgraded.read(id).conversation.title,'Before upgrade')
    assert.equal(upgraded.library.db.prepare('PRAGMA table_info(runtime_runs)').get()!.name,'attemptId')
    assert.ok(store.list().currentId)
  }finally{upgraded.close()}
})
