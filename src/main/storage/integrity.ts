import type { DatabaseSync } from 'node:sqlite'

// Also loaded by the Node backup worker with native type stripping. Keep
// this check independent of the application runtime and credential store.
export function intact(db:DatabaseSync) {
  return db.prepare('PRAGMA integrity_check').get()?.integrity_check==='ok' &&
    !db.prepare('PRAGMA foreign_key_check').get()
}
