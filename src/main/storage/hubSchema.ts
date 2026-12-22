import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

// The OAuth host ID and the portable archive identity deliberately have
// different lifetimes. An unclaimed database can only bootstrap standalone.
export function initializeOwner(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE owner_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), workspaceId TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('unclaimed','standalone','hub','quarantine','fenced')),
      generation INTEGER NOT NULL, settings TEXT CHECK(json_valid(settings))
    ) STRICT;
    CREATE TABLE hub_clients (
      id TEXT PRIMARY KEY, publicKey TEXT UNIQUE NOT NULL, role TEXT NOT NULL CHECK(role IN ('editor','observer')),
      projectId TEXT REFERENCES projects(id), expires INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 1, currentId TEXT REFERENCES conversations(id) ON DELETE SET NULL
    ) STRICT;
    CREATE TABLE client_views (
      client TEXT NOT NULL REFERENCES hub_clients(id) ON DELETE CASCADE,
      conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      selectedId TEXT, data TEXT CHECK(json_valid(data)), PRIMARY KEY(client,conversationId)
    ) STRICT;
    CREATE TABLE hub_receipts (
      client TEXT NOT NULL, operation TEXT NOT NULL, hash TEXT NOT NULL, result TEXT CHECK(json_valid(result)), at INTEGER NOT NULL,
      PRIMARY KEY(client,operation)
    ) STRICT;
    CREATE TABLE debate_owners (
      run TEXT PRIMARY KEY REFERENCES debate_runs(id) ON DELETE CASCADE,client TEXT NOT NULL
    ) STRICT;
    CREATE TABLE deletion_log (
      kind TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(kind,id)
    ) STRICT;
    CREATE TRIGGER deleted_chat AFTER DELETE ON conversations BEGIN
      INSERT OR REPLACE INTO deletion_log VALUES ('chat',OLD.id,CAST(unixepoch('subsec')*1000 AS INTEGER));
    END;
    CREATE TRIGGER forgotten_memory AFTER UPDATE OF status ON memory WHEN NEW.status='forgotten' BEGIN
      INSERT OR REPLACE INTO deletion_log VALUES ('memory',NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER));
    END;
    PRAGMA user_version=10;
  `)
  db.prepare("INSERT INTO owner_state VALUES (1,?,'unclaimed',0,NULL)").run(randomUUID())
}
