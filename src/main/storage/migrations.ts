import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { intact } from './integrity'
import { memoryTables,moveTables } from './memorySchema'
import { check } from '../../core/errors'

export const schemaVersion = 20

export function versionOf(db: DatabaseSync) {
  const version = db.prepare('PRAGMA user_version').get()!.user_version
  check(typeof version === 'number' && version >= 0 && version <= schemaVersion, 'storage')
  return version
}

export function verifyDatabase(db: DatabaseSync, version = schemaVersion) {
  check(versionOf(db) === version && intact(db), 'storage')
}

// VACUUM INTO takes a consistent, WAL-aware snapshot without a second writer.
// Validate the result before naming it or entering the migration transaction.
export function beforeMigration(db: DatabaseSync, filename: string) {
  const version = versionOf(db)
  if (!version || version === schemaVersion || filename === ':memory:') return
  const dir = join(dirname(filename), 'migration-recovery')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, 'v' + version + '-' + Date.now() + '-' + randomUUID() + '.sqlite')
  db.prepare('VACUUM INTO ?').run(target + '.partial')
  {
    using copy = new DatabaseSync(target + '.partial', { readOnly: true })
    verifyDatabase(copy, version)
    for (const table of ['conversations', 'messages', 'attempts', 'profiles',
      ...(version>=6?['memory','dependent_sources','restricted_items','forgotten']:[]),
      ...(version>=15?memoryTables:[]),...(version>=19?moveTables:[])]) {
      const count = 'SELECT count(*) AS n FROM ' + table
      check(db.prepare(count).get()!.n === copy.prepare(count).get()!.n, 'storage')
    }
  }
  renameSync(target + '.partial', target)
  return target
}

export const visualSchema = `
  CREATE TABLE graph_states (
    conversationId TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, cursor INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))
  ) STRICT;
  CREATE TABLE graph_history (
    conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    step INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
    PRIMARY KEY(conversationId,step)
  ) STRICT;
  CREATE TABLE card_revisions (
    conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    cardId TEXT NOT NULL, revision INTEGER NOT NULL, createdAt INTEGER NOT NULL,
    data TEXT NOT NULL CHECK(json_valid(data)),
    PRIMARY KEY(cardId,revision)
  ) STRICT;
  CREATE INDEX revisions_by_chat ON card_revisions(conversationId,cardId,revision);
  CREATE TABLE activity (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, affected TEXT NOT NULL CHECK(json_valid(affected))
  ) STRICT;
  CREATE INDEX activity_by_chat ON activity(conversationId,seq);
  CREATE TABLE effective_inputs (
    attemptId TEXT PRIMARY KEY REFERENCES attempts(attemptId) ON DELETE CASCADE,
    conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    digest TEXT NOT NULL, sources TEXT NOT NULL CHECK(json_valid(sources)), data TEXT CHECK(json_valid(data))
  ) STRICT;
  CREATE INDEX inputs_by_chat ON effective_inputs(conversationId) WHERE sources != '[]';
  PRAGMA user_version = 5;
`
