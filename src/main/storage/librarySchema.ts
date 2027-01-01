import type { DatabaseSync } from 'node:sqlite'
import { unassigned } from '../../core/library'

export const currentItems = `
  SELECT g.conversationId, c.cardId AS id, c.revision, json_extract(c.data,'$.body') AS body,
    c.createdAt AS at, json_extract(c.data,'$.author') AS author,
    coalesce(json_extract(c.data,'$.route.model'),'') AS model
  FROM graph_states g,json_each(g.data,'$.cards') items JOIN card_revisions c
    ON c.conversationId=g.conversationId AND c.cardId=items.key AND c.revision=json_extract(items.value,'$.revision')
  WHERE json_extract(c.data,'$.kind') NOT IN ('frame','agent','reviewer','debate') AND json_extract(c.data,'$.debate') IS NULL AND json_extract(c.data,'$.origin') IS NULL
    AND coalesce(json_extract(c.data,'$.unavailable'),0)=0`

export const completedMessages = `SELECT m.id,m.conversationId,'message' AS kind,0 AS revision,m.text AS body,
    m.createdAt AS at,m.role AS author,coalesce(a.reportedModel,json_extract(a.route,'$.model'),n.model,'') AS model
    FROM messages m LEFT JOIN attempts a ON a.answerId=m.id LEFT JOIN imported_nodes n ON n.messageId=m.id
    WHERE m.status='completed' AND length(m.text)>0`

type IndexName = 'search_items'|'replacement_items'
export function indexTable(name:IndexName) {
  return `
  CREATE TABLE ${name} (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, conversationId TEXT NOT NULL, kind TEXT NOT NULL,
    revision INTEGER NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL, author TEXT NOT NULL, model TEXT NOT NULL
  ) STRICT;
  `
}

export function indexLookups(name:IndexName,prefix:''|'next_') {
  return [
    `CREATE INDEX ${prefix}search_chat ON ${name}(conversationId,at);`,
    `CREATE INDEX ${prefix}search_recent ON ${name}(at,id);`
  ]
}

// Recreate only the current version on release. This trigger also runs on
// upgraded databases whose existing FTS5 index needs no rebuild.
export const releaseIndex = `
  CREATE TRIGGER reindex_released AFTER DELETE ON restricted_items
    WHEN OLD.reason IN ('movePending','moved') BEGIN
    INSERT OR IGNORE INTO search_items(id,conversationId,kind,revision,body,at,author,model)
      SELECT * FROM completed_messages WHERE id=OLD.id
      UNION ALL SELECT id,conversationId,'material',revision,body,at,author,model
        FROM active_materials WHERE conversationId=OLD.conversationId AND id=OLD.id
      UNION ALL SELECT id,conversationId,'memory',revision,text,effectiveAt,kind,''
        FROM memory WHERE id=OLD.id AND status='accepted';
  END;
  CREATE TRIGGER reindex_approved AFTER UPDATE OF status ON memory
    WHEN NEW.status='accepted' AND OLD.status!='accepted' AND NOT EXISTS(SELECT 1 FROM restricted_items WHERE id=NEW.id) BEGIN
    INSERT OR IGNORE INTO search_items(id,conversationId,kind,revision,body,at,author,model)
      VALUES (NEW.id,NEW.conversationId,'memory',NEW.revision,NEW.text,NEW.effectiveAt,NEW.kind,'');
  END;
`

export const indexChanges = `
  CREATE TRIGGER index_new_msg AFTER INSERT ON messages WHEN NEW.status='completed' BEGIN
    INSERT INTO search_items(id,conversationId,kind,revision,body,at,author,model) SELECT * FROM completed_messages WHERE id=NEW.id;
  END;
  CREATE TRIGGER index_imported_model AFTER INSERT ON imported_nodes WHEN NEW.model IS NOT NULL BEGIN
    UPDATE search_items SET model=NEW.model WHERE id=NEW.messageId;
  END;
  CREATE TRIGGER index_completed_msg AFTER UPDATE OF status,text ON messages WHEN NEW.status='completed' AND length(NEW.text)>0 BEGIN
    INSERT INTO search_items(id,conversationId,kind,revision,body,at,author,model) SELECT * FROM completed_messages WHERE id=NEW.id;
  END;
  CREATE TRIGGER index_card AFTER INSERT ON graph_states BEGIN
    DELETE FROM search_items WHERE conversationId=NEW.conversationId AND kind='material' AND
      revision IS NOT (SELECT revision FROM active_materials WHERE conversationId=NEW.conversationId AND id=search_items.id);
    INSERT OR IGNORE INTO search_items(id,conversationId,kind,revision,body,at,author,model)
      SELECT id,conversationId,'material',revision,body,at,author,model FROM active_materials WHERE conversationId=NEW.conversationId
        AND id NOT IN (SELECT id FROM restricted_items);
  END;
  CREATE TRIGGER index_memory AFTER INSERT ON memory WHEN NEW.status='accepted' BEGIN
    INSERT INTO search_items(id,conversationId,kind,revision,body,at,author,model)
      VALUES (NEW.id,NEW.conversationId,'memory',NEW.revision,NEW.text,NEW.effectiveAt,NEW.kind,'');
  END;
  CREATE TRIGGER unindex_memory AFTER UPDATE OF status ON memory WHEN NEW.status!='accepted' BEGIN
    DELETE FROM search_items WHERE id=NEW.id AND revision=NEW.revision;
  END;
  CREATE TRIGGER index_archive AFTER INSERT ON import_archive WHEN length(NEW.text)>0 BEGIN
    INSERT INTO search_items(id,conversationId,kind,revision,body,at,author,model)
      VALUES (NEW.id,NEW.conversationId,'archive',0,NEW.text,NEW.at,NEW.role,'');
  END;
  CREATE TRIGGER remove_recovery_index AFTER DELETE ON import_archive BEGIN
    DELETE FROM search_items WHERE id=OLD.id AND kind='archive';
  END;
  CREATE TRIGGER unindex_restricted AFTER INSERT ON restricted_items BEGIN
    DELETE FROM search_items WHERE id=NEW.id;
  END;
`

export const librarySchema = `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
    recall INTEGER NOT NULL DEFAULT 1, personal INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  INSERT INTO projects(id,name,recall) VALUES ('${unassigned}','Unassigned',0);
  ALTER TABLE conversations ADD COLUMN projectId TEXT NOT NULL DEFAULT '${unassigned}';
  ALTER TABLE conversations ADD COLUMN mainId TEXT;
  ALTER TABLE conversations ADD COLUMN classified INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE conversations ADD COLUMN epoch INTEGER NOT NULL DEFAULT 1;
  UPDATE conversations SET classified=0 WHERE source IS NOT NULL;
  CREATE INDEX chat_project ON conversations(projectId,updatedAt);
  CREATE TRIGGER valid_project BEFORE INSERT ON conversations
    WHEN NOT EXISTS(SELECT 1 FROM projects WHERE id=NEW.projectId)
    BEGIN SELECT RAISE(ABORT,'Invalid project'); END;
  CREATE TRIGGER valid_move BEFORE UPDATE OF projectId ON conversations
    WHEN NOT EXISTS(SELECT 1 FROM projects WHERE id=NEW.projectId)
    BEGIN SELECT RAISE(ABORT,'Invalid project'); END;
  CREATE TRIGGER extend_path AFTER UPDATE OF status ON messages
    WHEN NEW.status='completed' AND NEW.role='assistant' BEGIN
      UPDATE conversations SET mainId=NEW.id WHERE id=NEW.conversationId AND classified=1 AND
        mainId IS (SELECT parentId FROM messages WHERE id=NEW.parentId);
    END;
  CREATE TABLE memory (
    id TEXT NOT NULL, revision INTEGER NOT NULL, projectId TEXT NOT NULL REFERENCES projects(id),
    conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, owner TEXT NOT NULL,
    scope TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, sources TEXT NOT NULL CHECK(json_valid(sources)),
    effectiveAt INTEGER NOT NULL, status TEXT NOT NULL, previous INTEGER, PRIMARY KEY(id,revision)
  ) STRICT;
  CREATE INDEX eligible_memory ON memory(projectId,status,effectiveAt);
  CREATE TABLE forgotten (id TEXT PRIMARY KEY) STRICT;
  CREATE TABLE restricted_items (id TEXT PRIMARY KEY, conversationId TEXT NOT NULL, reason TEXT NOT NULL) STRICT;
  CREATE INDEX restricted_chat ON restricted_items(conversationId);
  CREATE TABLE dependent_sources (
    conversationId TEXT NOT NULL, id TEXT NOT NULL, sourceChat TEXT NOT NULL, sourceId TEXT NOT NULL,
    PRIMARY KEY(id,sourceChat,sourceId)
  ) STRICT;
  CREATE INDEX sources_from ON dependent_sources(sourceChat,sourceId);
  CREATE TABLE import_meta (
    messageId TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, unknownTime INTEGER NOT NULL,
    fingerprint TEXT NOT NULL, namespace TEXT NOT NULL, providerLink TEXT
  ) STRICT;
  CREATE TABLE import_receipts (
    batch TEXT NOT NULL, source TEXT NOT NULL, conversationId TEXT NOT NULL, at INTEGER NOT NULL,
    result TEXT NOT NULL CHECK(json_valid(result)), PRIMARY KEY(batch,source)
  ) STRICT;
  CREATE TABLE import_archive (
    id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    source TEXT NOT NULL, fingerprint TEXT NOT NULL, reason TEXT NOT NULL, role TEXT NOT NULL,
    text TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(conversationId,source,fingerprint)
  ) STRICT;
  CREATE TABLE erased_sources (fingerprint TEXT PRIMARY KEY,at INTEGER NOT NULL) STRICT;
  CREATE TABLE disclosures (
    projectId TEXT NOT NULL, destination TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(projectId,destination)
  ) STRICT;
  ${indexTable("search_items")}
  ${indexLookups("search_items","").join("")}
  CREATE VIEW active_materials AS ${currentItems};
  CREATE VIEW completed_messages AS ${completedMessages};
  ${indexChanges}
  PRAGMA user_version=6;
`

export function populateSearch(db:DatabaseSync) {
  db.exec(`DELETE FROM search_items;
    INSERT INTO search_items(id,conversationId,kind,revision,body,at,author,model)
      SELECT * FROM completed_messages
      UNION ALL SELECT id,conversationId,'material',revision,body,at,author,model FROM active_materials
      UNION ALL SELECT id,conversationId,'memory',revision,text,effectiveAt,kind,'' FROM memory WHERE status='accepted'
      UNION ALL SELECT id,conversationId,'archive',0,text,at,role,'' FROM import_archive WHERE length(text)>0;
    DELETE FROM search_items WHERE id IN (SELECT id FROM restricted_items);`)
}

export function initializeLibrary(db:DatabaseSync) {
  db.exec(librarySchema)
  const tips = new Map<string,string>()
  for (const row of db.prepare(`SELECT a.id,a.conversationId, p.parentId FROM messages a
    JOIN messages p ON a.parentId=p.id JOIN conversations c ON c.id=a.conversationId
    WHERE a.role='assistant' AND a.status='completed' AND c.classified=1 ORDER BY a.conversationId,a.ordinal`).iterate()) {
    const id = String(row.conversationId)
    if ((tips.get(id) ?? null) === row.parentId) tips.set(id,String(row.id))
  }
  const update = db.prepare('UPDATE conversations SET mainId=? WHERE id=?')
  for (const [chat,tip] of tips) update.run(tip,chat)
  populateSearch(db)
}

export const triggerSQL = `
  CREATE TRIGGER fts_insert AFTER INSERT ON search_items BEGIN
    INSERT INTO search_fts(rowid,body) VALUES (NEW.seq,NEW.body);
  END;
  CREATE TRIGGER fts_delete AFTER DELETE ON search_items BEGIN
    INSERT INTO search_fts(search_fts,rowid,body) VALUES('delete',OLD.seq,OLD.body);
  END;
`
export const discardShadow = 'DROP TABLE IF EXISTS replacement_fts; DROP TABLE IF EXISTS replacement_items;'
export const createFTS = "CREATE VIRTUAL TABLE replacement_fts USING fts5(body,content='search_items',content_rowid='seq',tokenize='trigram');"
export const validateFTS = "INSERT INTO replacement_fts(replacement_fts,rank) VALUES ('integrity-check',1);"
const dropTriggers = 'DROP TRIGGER IF EXISTS fts_insert; DROP TRIGGER IF EXISTS fts_delete;'

// Called within the single owner's write transaction. Readers keep their
// original WAL snapshot until the replacement passes FTS5's content check.
export function prepareSearch(db:DatabaseSync,rebuild = false) {
  // An interrupted online build never replaces a validated index.
  db.exec(discardShadow)
  const available = !!db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS ok").get()?.ok
  if (!available) {
    db.exec(dropTriggers)
    if (rebuild) populateSearch(db)
    return false
  }
  if (!rebuild && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='fts_insert'").get()) return true
  db.exec(dropTriggers)
  if (rebuild) populateSearch(db)
  db.exec(`${createFTS}
    INSERT INTO replacement_fts(replacement_fts) VALUES ('rebuild');
    ${validateFTS}
    DROP TABLE IF EXISTS search_fts;
    ALTER TABLE replacement_fts RENAME TO search_fts;` + triggerSQL)
  return true
}
