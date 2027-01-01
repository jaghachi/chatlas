import type { DatabaseSync } from 'node:sqlite'

// Projection and withdrawal identities must survive permanent local deletion.
// Remote text lives at the destination. Jobs contain lookup keys and hashes.
export const memoryTables = ['memory_connections','memory_bindings','memory_projections',
  'memory_sync_jobs','memory_sync_runs','memory_withdrawals']

export const memorySchema = `
  CREATE TABLE memory_connections (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, endpoint TEXT NOT NULL, sourceId TEXT NOT NULL,
    owner TEXT NOT NULL, auth TEXT NOT NULL, clientId TEXT NOT NULL,
    credentialRef TEXT, principal TEXT NOT NULL, UNIQUE(endpoint,sourceId)
  ) STRICT;
  CREATE TABLE memory_bindings (
    scope TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
    revision INTEGER NOT NULL DEFAULT 1, enabledAt INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE memory_projections (
    connection TEXT NOT NULL REFERENCES memory_connections(id), localId TEXT NOT NULL,
    chat TEXT NOT NULL, project TEXT NOT NULL, kind TEXT NOT NULL, remoteId TEXT NOT NULL,
    revision TEXT NOT NULL, hash TEXT NOT NULL, remoteHash TEXT NOT NULL,
    owned INTEGER NOT NULL, transferred INTEGER NOT NULL, state TEXT NOT NULL,
    metadata TEXT NOT NULL CHECK(json_valid(metadata)), PRIMARY KEY(connection,localId)
  ) STRICT;
  CREATE INDEX projections_by_chat ON memory_projections(chat,state);
  CREATE INDEX projections_by_object ON memory_projections(connection,remoteId);
  CREATE TABLE memory_sync_runs (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, connection TEXT NOT NULL REFERENCES memory_connections(id),
    state TEXT NOT NULL, createdAt INTEGER NOT NULL, policy TEXT NOT NULL, summary TEXT NOT NULL CHECK(json_valid(summary))
  ) STRICT;
  CREATE TABLE memory_sync_jobs (
    id TEXT PRIMARY KEY, connection TEXT NOT NULL REFERENCES memory_connections(id),
    run TEXT REFERENCES memory_sync_runs(id) ON DELETE CASCADE, project TEXT NOT NULL,
    chat TEXT NOT NULL, localId TEXT NOT NULL, kind TEXT NOT NULL, hash TEXT NOT NULL,
    metadata TEXT NOT NULL CHECK(json_valid(metadata)), state TEXT NOT NULL, createdAt INTEGER NOT NULL,
    nextAt INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, issue TEXT
  ) STRICT;
  CREATE INDEX pending_sync ON memory_sync_jobs(state,nextAt,createdAt);
  CREATE INDEX sync_by_object ON memory_sync_jobs(connection,localId,state);
  CREATE INDEX sync_by_chat ON memory_sync_jobs(chat,state);
  CREATE INDEX sync_by_run ON memory_sync_jobs(run,state);
  CREATE TABLE memory_withdrawals (
    connection TEXT NOT NULL, object TEXT NOT NULL, remoteId TEXT NOT NULL, localId TEXT NOT NULL,
    at INTEGER NOT NULL, PRIMARY KEY(connection,object,remoteId,localId)
  ) STRICT;
  CREATE INDEX withdrawal_origin ON memory_withdrawals(localId);
  PRAGMA user_version=15;
`

// A move changes the audience, never the immutable evidence or review history.
// Work and receipts must outlive their chat so deletion can settle an in-flight write.
export const moveTables = ['memory_moves','memory_move_items','memory_move_blocks','memory_move_transfers','memory_move_repair','memory_move_grants']
const moveSupport = `
  CREATE INDEX IF NOT EXISTS moves_by_job ON memory_sync_jobs(kind,state,nextAt,createdAt) WHERE kind IN ('moveDeliver','moveRemove');
  CREATE INDEX IF NOT EXISTS pending_move_queue ON memory_sync_jobs((state='verify') DESC,nextAt,createdAt,(kind='moveRemove') DESC)
    WHERE kind IN ('moveDeliver','moveRemove') AND state IN ('pending','verify');
  CREATE INDEX IF NOT EXISTS pending_ordinary ON memory_sync_jobs(nextAt,project,connection)
    WHERE kind NOT IN ('moveDeliver','moveRemove') AND state IN ('pending','verify');
  CREATE INDEX IF NOT EXISTS uncertain_by_item ON memory_sync_jobs(localId,state) WHERE state IN ('writing','verify');
  ${[
    ['bind','memory_bindings','INSERT'],['configure','memory_bindings','UPDATE OF data'],
    ['disconnect','memory_bindings','DELETE'],['permissions','projects','UPDATE OF personal,recall']
  ].map(([name,table,op])=>`
    DROP TRIGGER IF EXISTS move_change_${name};
    CREATE TRIGGER move_change_${name} AFTER ${op} ON ${table} BEGIN
      UPDATE memory_move_repair SET generation=generation+1;
    END;`).join('')}
  ${[
    ['bindings','memory_bindings','INSERT'],['settings','memory_bindings','UPDATE'],['unbind','memory_bindings','DELETE'],
    ['policy','projects','UPDATE OF personal,recall'],
    ['path','conversations','UPDATE OF mainId,classified,projectId',
      "EXISTS(SELECT 1 FROM dependent_sources WHERE sourceChat=NEW.id) OR EXISTS(SELECT 1 FROM memory_move_items WHERE conversationId=NEW.id)"],
    ['filing','workspace','UPDATE OF organizer'],
    ['cards','graph_states','INSERT',"EXISTS(SELECT 1 FROM dependent_sources WHERE sourceChat=NEW.conversationId)"],
    ['edit_cards','graph_states','UPDATE OF data',"EXISTS(SELECT 1 FROM dependent_sources WHERE sourceChat=NEW.conversationId)"],
    ['forgot','forgotten','INSERT'],
    ['review','memory','UPDATE OF status,sources',
      "EXISTS(SELECT 1 FROM memory_move_items WHERE id=NEW.id) OR EXISTS(SELECT 1 FROM dependent_sources WHERE sourceId=NEW.id)"],
    ['removed_link','dependent_sources','DELETE',"EXISTS(SELECT 1 FROM memory_move_items WHERE id=OLD.id)"],
    ['added_link','dependent_sources','INSERT',"EXISTS(SELECT 1 FROM memory_move_items WHERE id=NEW.id)"],['withdraw','memory_withdrawals','INSERT'],
    ['privacy','restricted_items','INSERT',"NEW.reason!='movePending'"]
  ].map(([name,table,op,condition])=>`
    DROP TRIGGER IF EXISTS move_${name};
    CREATE TRIGGER move_${name} AFTER ${op} ON ${table} WHEN (${condition??'1'})
      AND EXISTS (SELECT 1 FROM memory_move_items) BEGIN
      UPDATE memory_move_repair SET dirty=1 WHERE dirty=0;
    END;`).join('')}
`

export const moveSchema = `
  CREATE TABLE memory_moves (
    chat TEXT NOT NULL, epoch INTEGER NOT NULL, batch TEXT NOT NULL, previous TEXT NOT NULL,
    destination TEXT NOT NULL, at INTEGER NOT NULL, target TEXT, targetGrant TEXT, PRIMARY KEY(chat,epoch)
  ) STRICT;
  CREATE INDEX moves_by_batch ON memory_moves(batch);
  CREATE INDEX dependents_by_source ON dependent_sources(sourceId,id);
  CREATE INDEX dependencies_by_chat ON dependent_sources(conversationId,id);
  CREATE INDEX memories_by_chat ON memory(conversationId,status);
  CREATE TABLE memory_move_items (
    id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, approval TEXT NOT NULL, refs TEXT NOT NULL CHECK(json_valid(refs))
  ) STRICT;
  CREATE INDEX moved_items_by_chat ON memory_move_items(conversationId);
  CREATE TABLE memory_move_blocks (
    id TEXT NOT NULL REFERENCES memory_move_items(id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(id,sourceId)
  ) STRICT;
  CREATE TABLE memory_move_grants (
    connection TEXT PRIMARY KEY REFERENCES memory_connections(id) ON DELETE CASCADE, grantHash TEXT NOT NULL
  ) STRICT;
  CREATE TABLE memory_move_transfers (
    id TEXT PRIMARY KEY, chat TEXT NOT NULL, epoch INTEGER NOT NULL, localId TEXT NOT NULL,
    kind TEXT NOT NULL, previous TEXT NOT NULL, destination TEXT NOT NULL,
    source TEXT NOT NULL, target TEXT, sourceGrant TEXT NOT NULL, targetGrant TEXT,
    remoteId TEXT NOT NULL, revision TEXT NOT NULL, hash TEXT NOT NULL, remoteHash TEXT NOT NULL,
    metadata TEXT NOT NULL CHECK(json_valid(metadata)), owned INTEGER NOT NULL, transferred INTEGER NOT NULL,
    delivery TEXT UNIQUE, removal TEXT UNIQUE, safe INTEGER NOT NULL DEFAULT 0,
    deliveredId TEXT, deliveredRevision TEXT, deliveredHash TEXT,
    UNIQUE(chat,epoch,localId,source)
  ) STRICT;
  CREATE INDEX moves_by_object ON memory_move_transfers(localId,epoch);
  CREATE TABLE memory_move_repair (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), cursor TEXT NOT NULL, done INTEGER NOT NULL,
    restored INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0,
    generation INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  INSERT INTO memory_move_repair(singleton,cursor,done) SELECT 1,'',
    NOT EXISTS(SELECT 1 FROM restricted_items WHERE reason='moved'
      UNION ALL SELECT 1 FROM memory m JOIN conversations c ON c.id=m.conversationId WHERE m.status='review' AND c.epoch>1);
  ${moveSupport}
  PRAGMA user_version=19;
`

// Early and later version 19 builds used the same version number. Add
// only absent fields and replace the known triggers in the startup
// transaction. Never infer a historical destination from today's bindings.
export function completeMoveSchema(db:DatabaseSync){
  const column=db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?')
  if(!column.get('memory_move_repair','generation'))
    db.exec('ALTER TABLE memory_move_repair ADD COLUMN generation INTEGER NOT NULL DEFAULT 0')
  if(!column.get('memory_moves','target'))
    db.exec('ALTER TABLE memory_moves ADD COLUMN target TEXT')
  if(!column.get('memory_moves','targetGrant'))
    db.exec('ALTER TABLE memory_moves ADD COLUMN targetGrant TEXT')
  db.exec(moveSupport)
}

// Keep the identity of every ambiguous request, but never start a remote
// mutation from a restored backup merely because a credential was unlocked.
export const pauseMoveJobs = `
  UPDATE memory_sync_jobs SET state='failed',issue='memoryLocked',nextAt=0,
    metadata=json_set(metadata,'$.restored',1,'$.uncertain',
      CASE WHEN state IN ('writing','verify') OR json_extract(metadata,'$.uncertain') THEN 1 ELSE 0 END)
    WHERE kind IN ('moveDeliver','moveRemove') AND state IN ('pending','writing','verify','failed');
`
