import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { TestContext } from 'node:test'
import { LOCAL } from '../src/core/connections'
import type { Route, TurnRequest } from '../src/core/contracts'
import { SQLiteStore } from '../src/main/storage'
import type { Attempt } from '../src/core/repository'

export const route: Route = {
  profile: { ...LOCAL, available: true }, model: 'test:1', digest: 'abc',
  context: 8192, reserve: 1024, overhead: 100
}

export function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'chatlas-test-'))
  const filename = join(dir, 'tree.sqlite')
  let store = new SQLiteStore(filename)
  t.after(() => {
    store.close()
    rmSync(dir, { force: true, recursive: true })
  })
  return {
    filename, store, id: store.create(),
    reopen() { store.close(); return (store = new SQLiteStore(filename)) }
  }
}

export function request(conversationId: string, targetId: string | null = null, text = 'First',
                        action: TurnRequest['action'] = 'continue'): TurnRequest {
  return { conversationId, targetId, text, action, model: route.model, profileId: LOCAL.id }
}

export function pending(conversationId: string, inputIds: string[] = []): Attempt {
  const promptId = randomUUID()
  return {
    conversationId, promptId, answerId: randomUUID(), attemptId: randomUUID(), operationId: randomUUID(),
    requestHash: 'stub', inputIds: [...inputIds, promptId], route, status: 'pending',
    reportedModel: null, failure: null, createdAt: Date.now(), updatedAt: Date.now()
  }
}

// The first version 19 build had the move tables but lacked the library
// generation, the captured destination and the worker's queue indexes.
export function earlyMoves(db:import('node:sqlite').DatabaseSync){
  db.exec(`DROP TRIGGER move_change_bind; DROP TRIGGER move_change_configure;
    DROP TRIGGER move_change_permissions; DROP TRIGGER move_change_disconnect;
    DROP TRIGGER move_edit_cards; DROP TRIGGER move_removed_link; DROP TRIGGER move_added_link;
    DROP TRIGGER move_review;
    CREATE TRIGGER move_review AFTER UPDATE OF status ON memory WHEN EXISTS(SELECT 1 FROM memory_move_items)
      BEGIN UPDATE memory_move_repair SET dirty=1 WHERE dirty=0; END;
    DROP INDEX moves_by_job; DROP INDEX uncertain_by_item; DROP INDEX pending_move_queue; DROP INDEX pending_ordinary;
    ALTER TABLE memory_moves DROP COLUMN targetGrant;
    ALTER TABLE memory_moves DROP COLUMN target;
    ALTER TABLE memory_move_repair DROP COLUMN generation;
    PRAGMA user_version=19;`)
}

// Peel off the move schema before building an older fixture from a current DB.
export function downgradeMoves(db:import('node:sqlite').DatabaseSync){
  for(const {name} of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'move_*'").all())
    db.exec('DROP TRIGGER '+name)
  db.exec(`DROP TRIGGER reindex_released; DROP TRIGGER reindex_approved;
    DROP INDEX IF EXISTS moves_by_job; DROP INDEX IF EXISTS uncertain_by_item;
    DROP INDEX IF EXISTS pending_move_queue; DROP INDEX IF EXISTS pending_ordinary;
    DROP INDEX dependents_by_source; DROP INDEX dependencies_by_chat; DROP INDEX memories_by_chat;
    DROP TABLE memory_move_blocks; DROP TABLE memory_move_items; DROP TABLE memory_move_transfers;
    DROP TABLE memory_move_grants; DROP TABLE memory_move_repair; DROP TABLE memory_moves; PRAGMA user_version=18;`)
}
