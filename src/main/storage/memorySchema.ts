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
