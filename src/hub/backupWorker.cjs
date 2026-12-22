// The owner supplies the detached copy, current schema version and a fixed
// cleanup script. No live connection, paths to credentials or request data.
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
const { intact } = require('../main/storage/integrity.ts')
const { path, schema, cleanup } = workerData
const db = new DatabaseSync(path)
try {
  const valid = () => db.prepare('PRAGMA user_version').get().user_version === schema && intact(db)
  if (!valid()) throw new Error('Invalid snapshot')
  db.exec(cleanup)
  if (!valid()) throw new Error('Invalid recovery copy')
} finally {
  db.close()
}
parentPort.postMessage(true)
