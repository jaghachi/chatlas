import { initializeOwner } from './hubSchema'
import { memorySchema,moveSchema,completeMoveSchema } from './memorySchema'
import { migrateHistory } from './historySchema'
import { debateSchema } from './debateSchema'
import { initializeAgents } from './agents'
import { toolSchema } from './toolSchema'
import type { DatabaseSync } from 'node:sqlite'
import { initializeLibrary,releaseIndex } from './librarySchema'
import { LOCAL } from '../../core/connections'
import { schemaVersion, versionOf, visualSchema } from './migrations'

const schema = `
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  selectedId TEXT,
  nextOrdinal INTEGER NOT NULL DEFAULT 1 CHECK (nextOrdinal > 0),
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  FOREIGN KEY (id, selectedId) REFERENCES messages(conversationId, id)
) STRICT;
CREATE TABLE workspace (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  currentId TEXT REFERENCES conversations(id)
) STRICT;
INSERT INTO workspace VALUES (1, NULL);
CREATE TABLE views (
  conversationId TEXT PRIMARY KEY REFERENCES conversations(id),
  data TEXT NOT NULL CHECK(json_valid(data))
) STRICT;
CREATE TABLE profiles (
  id TEXT PRIMARY KEY, label TEXT NOT NULL, provider TEXT NOT NULL, destination TEXT NOT NULL,
  authorization TEXT NOT NULL, usage TEXT NOT NULL, account TEXT, credentialRef TEXT,
  available INTEGER NOT NULL CHECK(available IN (0, 1))
) STRICT;
CREATE TABLE messages (
  id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES conversations(id),
  parentId TEXT, role TEXT NOT NULL CHECK(role IN ('user','assistant')),
  text TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal > 0),
  status TEXT NOT NULL CHECK(status IN
    ('pending','streaming','completed','failed','incomplete','interrupted','cancelled')),
  createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
  UNIQUE (conversationId, ordinal),
  UNIQUE (conversationId, id),
  FOREIGN KEY (conversationId, parentId) REFERENCES messages(conversationId, id),
  CHECK (role != 'user' OR status = 'completed'),
  CHECK (status != 'completed' OR length(trim(text)) > 0),
  CHECK (parentId IS NOT NULL OR role = 'user')
) STRICT;
CREATE TABLE attempts (
  attemptId TEXT PRIMARY KEY, operationId TEXT NOT NULL UNIQUE, requestHash TEXT NOT NULL,
  conversationId TEXT NOT NULL REFERENCES conversations(id), promptId TEXT NOT NULL,
  answerId TEXT NOT NULL UNIQUE,
  inputIds TEXT NOT NULL CHECK(json_valid(inputIds) AND json_type(inputIds) = 'array'),
  route TEXT NOT NULL CHECK(json_valid(route)), reportedModel TEXT,
  status TEXT NOT NULL CHECK(status IN
    ('pending','streaming','completed','failed','incomplete','interrupted','cancelled')),
  failure TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
  FOREIGN KEY (conversationId, promptId) REFERENCES messages(conversationId, id),
  FOREIGN KEY (conversationId, answerId) REFERENCES messages(conversationId, id)
) STRICT;
CREATE UNIQUE INDEX one_open ON attempts(conversationId) WHERE status IN ('pending','streaming');

CREATE TRIGGER valid_parent BEFORE INSERT ON messages WHEN NEW.parentId IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'Invalid parent') WHERE NOT EXISTS (
    SELECT 1 FROM messages WHERE id = NEW.parentId AND conversationId = NEW.conversationId
      AND ordinal < NEW.ordinal AND role != NEW.role AND status = 'completed'
  );
END;
CREATE TRIGGER immutable_identity BEFORE UPDATE OF id, conversationId, parentId, role, ordinal, createdAt
ON messages BEGIN SELECT RAISE(ABORT, 'Immutable message'); END;
CREATE TRIGGER active_answer BEFORE UPDATE ON messages
WHEN OLD.status NOT IN ('pending','streaming') OR OLD.role != 'assistant'
  OR substr(NEW.text, 1, length(OLD.text)) != OLD.text
  OR NOT EXISTS (SELECT 1 FROM attempts WHERE answerId = OLD.id AND status = NEW.status)
BEGIN SELECT RAISE(ABORT, 'Frozen message'); END;
CREATE TRIGGER valid_attempt BEFORE INSERT ON attempts
WHEN NEW.status != 'pending' OR NOT EXISTS (
  SELECT 1 FROM messages WHERE id = NEW.answerId AND role = 'assistant'
    AND parentId = NEW.promptId AND status = 'pending'
) OR json_extract(NEW.inputIds, '$[#-1]') IS NOT NEW.promptId
BEGIN SELECT RAISE(ABORT, 'Invalid attempt'); END;
CREATE TRIGGER frozen_attempt BEFORE UPDATE OF attemptId, operationId, requestHash,
  conversationId, promptId, answerId, inputIds, route, createdAt ON attempts
BEGIN SELECT RAISE(ABORT, 'Immutable attempt'); END;
CREATE TRIGGER valid_transition BEFORE UPDATE ON attempts
WHEN OLD.status NOT IN ('pending','streaming') OR NEW.status = 'pending'
BEGIN SELECT RAISE(ABORT, 'Closed attempt'); END;
`

// Called in the same exclusive startup transaction as crash recovery.
export function migrate(db: DatabaseSync, target = schemaVersion) {
  const version = versionOf(db)
  if (version === 0) {
    db.exec(schema)
    db.prepare('INSERT INTO profiles VALUES (?,?,?,?,?,?,?,NULL,0)').run(
      LOCAL.id, LOCAL.label, LOCAL.provider, LOCAL.destination, LOCAL.authorization, LOCAL.usage, LOCAL.account
    )
    db.exec('PRAGMA user_version = 1')
  }
  if (target < 2) return
  if (version === 0 || version === 1) {
    // The stable client mapping survives sign-out. No tokens or raw subject
    // identifiers belong in the conversation archive.
    db.exec(`
      ALTER TABLE workspace ADD COLUMN hostId TEXT;
      CREATE TABLE registrations (
        profileId TEXT PRIMARY KEY REFERENCES profiles(id),
        clientId TEXT NOT NULL UNIQUE,
        subjectHash TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN
          ('disconnected','authorized','noPlan','expired','denied','unsupported','limited')),
        welcomed INTEGER NOT NULL CHECK(welcomed IN (0,1))
      ) STRICT;
      PRAGMA user_version = 2;
    `)
  }
  if (target < 3) return
  if (version < 3) {
    db.exec(`
      ALTER TABLE workspace ADD COLUMN organizer TEXT NOT NULL DEFAULT '{"folders":{},"chats":{}}';
      ALTER TABLE conversations ADD COLUMN importedProject TEXT;
      ALTER TABLE conversations ADD COLUMN importedArchive INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE conversations ADD COLUMN source TEXT;
      CREATE UNIQUE INDEX imported_chat ON conversations(source);
      CREATE TABLE imported_nodes (
        conversationId TEXT NOT NULL, source TEXT NOT NULL, messageId TEXT NOT NULL UNIQUE,
        model TEXT, PRIMARY KEY(conversationId,source),
        FOREIGN KEY(conversationId,messageId) REFERENCES messages(conversationId,id)
      ) STRICT;
      PRAGMA user_version = 3;
    `)
  }
  if (target < 4) return
  if (version < 4) {
    db.exec(`
      CREATE TABLE model_catalogs (
        profileId TEXT PRIMARY KEY, scope TEXT NOT NULL, refreshedAt INTEGER NOT NULL,
        data TEXT NOT NULL, checksum TEXT NOT NULL
      ) STRICT;
      PRAGMA user_version = 4;
    `)
  }
  if (target >= 5 && version < 5) db.exec(visualSchema)
  if (target >= 6 && version < 6) initializeLibrary(db)
  if (target >= 7 && version < 7) db.exec(toolSchema)
  if (target >= 8 && version < 8) initializeAgents(db)
  if (target >= 9 && version < 9) db.exec(debateSchema)
  if (target >= 10 && version < 10) initializeOwner(db)
  if (target >= 11 && version < 11) db.exec(`
    CREATE TABLE runtime_runs (
      attemptId TEXT PRIMARY KEY REFERENCES attempts(attemptId) ON DELETE CASCADE,
      threadId TEXT NOT NULL, turnId TEXT NOT NULL, branch TEXT
    ) STRICT;
    PRAGMA user_version=11;
  `)
  if(target>=12 && version<12)db.exec(`
    CREATE TABLE service_rules (
      owner TEXT PRIMARY KEY, choices TEXT NOT NULL CHECK(json_valid(choices))
    ) STRICT;
    CREATE TABLE run_preferences (
      id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      chat TEXT REFERENCES conversations(id) ON DELETE CASCADE, branch TEXT REFERENCES messages(id) ON DELETE CASCADE,
      owner TEXT NOT NULL, model TEXT NOT NULL, scope TEXT NOT NULL,
      settings TEXT NOT NULL CHECK(json_valid(settings))
    ) STRICT;
    CREATE INDEX run_scope ON run_preferences(project,chat);
    CREATE TABLE tool_revision (singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL) STRICT;
    INSERT INTO tool_revision VALUES (1,0);
    CREATE TABLE answer_results (
      answer TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      data TEXT NOT NULL CHECK(json_valid(data))
    ) STRICT;
    CREATE TABLE answer_files (
      id TEXT PRIMARY KEY, answer TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      mime TEXT NOT NULL, data BLOB NOT NULL
    ) STRICT;
    CREATE INDEX files_by_answer ON answer_files(answer);
    CREATE TABLE display_answers (
      answer TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      text TEXT NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE browser_profiles (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL) STRICT;
    PRAGMA user_version=12;
  `)
  if(target>=13 && version<13)migrateHistory(db)
  if (target >= 14 && version < 14) db.exec(`
    CREATE TABLE context_summaries (
      conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      messageId TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      client TEXT REFERENCES hub_clients(id) ON DELETE CASCADE CHECK(client IS NULL OR client!=''),
      key TEXT NOT NULL CHECK(length(key)=64), text TEXT NOT NULL CHECK(length(text)>0)
    ) STRICT;
    CREATE UNIQUE INDEX summary_lookup ON context_summaries(conversationId,coalesce(client,''),key);
    CREATE UNIQUE INDEX summary_source ON context_summaries(messageId,conversationId,coalesce(client,''));
    CREATE TRIGGER restrict_summary AFTER INSERT ON restricted_items BEGIN
      DELETE FROM context_summaries WHERE messageId=NEW.id;
    END;
    CREATE TRIGGER forget_summary AFTER INSERT ON forgotten BEGIN
      DELETE FROM context_summaries WHERE messageId=NEW.id;
    END;
    CREATE TRIGGER revoke_summaries AFTER UPDATE OF enabled ON hub_clients WHEN NEW.enabled=0 BEGIN
      DELETE FROM context_summaries WHERE client=NEW.id;
    END;
    PRAGMA user_version=14;
  `)
  if (target >= 15 && version < 15) db.exec(memorySchema)
  if (target >= 16 && version < 16) db.exec(`
    ALTER TABLE memory_connections ADD COLUMN readSources TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(readSources));
    CREATE TABLE memory_layout (id TEXT PRIMARY KEY,x REAL NOT NULL,y REAL NOT NULL) STRICT;
    CREATE TABLE memory_provisioner (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL,base TEXT NOT NULL,
      endpoint TEXT NOT NULL,credentialRef TEXT NOT NULL,automatic INTEGER NOT NULL CHECK(automatic IN (0,1))
    ) STRICT;
    PRAGMA user_version=16;
  `)
  if (target >= 17 && version < 17) db.exec(`
    CREATE TABLE import_operations (
      id TEXT PRIMARY KEY, batch TEXT NOT NULL, state TEXT NOT NULL,
      startedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
      result TEXT NOT NULL CHECK(json_valid(result)),
      memoryOptions TEXT CHECK(memoryOptions IS NULL OR json_valid(memoryOptions))
    ) STRICT;
    CREATE INDEX unfinished_imports ON import_operations(state,batch,updatedAt);
    ALTER TABLE import_history ADD COLUMN textImportId TEXT REFERENCES import_operations(id);
    ALTER TABLE import_history ADD COLUMN transferBlock TEXT CHECK(transferBlock IN ('unfinished','restored'));
    CREATE INDEX import_text ON import_history(textImportId,messageId) WHERE textImportId IS NOT NULL;
    PRAGMA user_version=17;
  `)
  if (target >= 18 && version < 18) db.exec(`
    CREATE TABLE codex_projects (
      conversationId TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
      workspace TEXT NOT NULL CHECK(length(workspace)>0)
    ) STRICT;
    PRAGMA user_version=18;
  `)
  if (target >= 19 && version < 19) db.exec(moveSchema+releaseIndex)
  if (target >= 20 && version < 20) {
    if (version === 19) completeMoveSchema(db)
    db.exec('PRAGMA user_version=20')
  }
  // The canvas checks this rollup while writes are pending. Keep it off
  // the large receipt metadata pages, including on existing workspaces.
  if (target >= 20) db.exec(`CREATE INDEX IF NOT EXISTS saved_records
    ON memory_projections(kind,json_extract(metadata,'$.automatic')) WHERE state='active' AND owned=1`)
}
