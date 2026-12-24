import type { DatabaseSync } from 'node:sqlite'
import { check } from '../../core/errors'
import { completedMessages } from './librarySchema'
import { versionOf } from './migrations'

// SQLite cannot relax the original root CHECK in place. Rebuild in the
// caller's migration transaction. Foreign keys must be off for DROP TABLE to
// avoid cascading into the rest of the library. Check every key before commit.
export function upgradeHistory(db:DatabaseSync) {
  const old=versionOf(db)
  return old>0 && old<13
}

export function migrateHistory(db:DatabaseSync) {
  check(!db.prepare('SELECT 1 FROM messages LIMIT 1').get() ||
    !db.prepare('PRAGMA foreign_keys').get()!.foreign_keys,'storage')
  db.exec(`
    CREATE TABLE import_history (
      messageId TEXT PRIMARY KEY REFERENCES imported_nodes(messageId) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
      provider TEXT NOT NULL, speaker TEXT NOT NULL, sourceParent TEXT, resolvedFrom TEXT UNIQUE, kind TEXT NOT NULL
        CHECK(kind IN ('text','transcripts','attachment','omitted'))
    ) STRICT;
    INSERT INTO import_history SELECT n.messageId,
      CASE WHEN i.namespace LIKE 'chatlas-%' THEN 'Chatlas archive' ELSE 'ChatGPT' END,m.role,NULL,NULL,'text'
      FROM imported_nodes n JOIN messages m ON m.id=n.messageId LEFT JOIN import_meta i ON i.messageId=m.id;

    CREATE TABLE messages_new (
      id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES conversations(id),
      parentId TEXT, role TEXT NOT NULL CHECK(role IN ('user','assistant')),
      text TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal > 0),
      status TEXT NOT NULL CHECK(status IN
        ('pending','streaming','completed','failed','incomplete','interrupted','cancelled')),
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
      UNIQUE (conversationId,ordinal), UNIQUE (conversationId,id),
      FOREIGN KEY (conversationId,parentId) REFERENCES messages(conversationId,id),
      CHECK (role != 'user' OR status = 'completed')
    ) STRICT;
    INSERT INTO messages_new SELECT * FROM messages;
    PRAGMA legacy_alter_table=ON;
    DROP TABLE messages;
    ALTER TABLE messages_new RENAME TO messages;
    PRAGMA legacy_alter_table=OFF;

    CREATE TRIGGER valid_parent BEFORE INSERT ON messages BEGIN
      SELECT RAISE(ABORT,'Invalid parent') WHERE NEW.parentId IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM messages WHERE id=NEW.parentId AND conversationId=NEW.conversationId
          AND ordinal<NEW.ordinal AND status='completed'
      );
      SELECT RAISE(ABORT,'Invalid import') WHERE EXISTS (SELECT 1 FROM import_history WHERE messageId=NEW.id)
        AND (NEW.status!='completed' OR NOT EXISTS (SELECT 1 FROM conversations WHERE id=NEW.conversationId AND source IS NOT NULL));
      SELECT RAISE(ABORT,'Invalid native role') WHERE NOT EXISTS (SELECT 1 FROM import_history WHERE messageId=NEW.id)
        AND ((NEW.parentId IS NULL AND NEW.role!='user') OR
          EXISTS (SELECT 1 FROM messages WHERE id=NEW.parentId AND role=NEW.role));
      SELECT RAISE(ABORT,'Empty body') WHERE NEW.status='completed' AND length(trim(NEW.text))=0 AND
        NOT EXISTS (SELECT 1 FROM import_history WHERE messageId=NEW.id AND kind IN ('attachment','omitted'));
    END;
    CREATE TRIGGER immutable_identity BEFORE UPDATE OF id,conversationId,parentId,role,ordinal,createdAt
      ON messages BEGIN SELECT RAISE(ABORT,'Immutable message'); END;
    CREATE TRIGGER active_answer BEFORE UPDATE ON messages WHEN NOT (
      OLD.status IN ('pending','streaming') AND OLD.role='assistant' AND
      substr(NEW.text,1,length(OLD.text))=OLD.text AND
      (NEW.status!='completed' OR length(trim(NEW.text))>0) AND
      EXISTS (SELECT 1 FROM attempts WHERE answerId=OLD.id AND status=NEW.status)
      OR OLD.text='' AND OLD.status='completed' AND NEW.status='completed' AND length(trim(NEW.text))>0 AND
        EXISTS (SELECT 1 FROM import_history WHERE messageId=OLD.id AND kind IN ('attachment','omitted'))
    ) BEGIN SELECT RAISE(ABORT,'Frozen message'); END;
    CREATE TRIGGER extend_path AFTER UPDATE OF status ON messages
      WHEN NEW.status='completed' AND NEW.role='assistant' BEGIN
        UPDATE conversations SET mainId=NEW.id WHERE id=NEW.conversationId AND classified=1 AND
          mainId IS (SELECT parentId FROM messages WHERE id=NEW.parentId);
      END;
    DROP VIEW completed_messages;
    CREATE VIEW completed_messages AS ${completedMessages};
    CREATE TRIGGER index_new_msg AFTER INSERT ON messages WHEN NEW.status='completed' AND length(NEW.text)>0 BEGIN
      INSERT INTO search_items(id,conversationId,kind,revision,body,at,author,model)
        SELECT * FROM completed_messages WHERE id=NEW.id;
    END;
    CREATE TRIGGER index_completed_msg AFTER UPDATE OF status,text ON messages
      WHEN NEW.status='completed' AND length(NEW.text)>0 BEGIN
      INSERT INTO search_items(id,conversationId,kind,revision,body,at,author,model)
        SELECT * FROM completed_messages WHERE id=NEW.id;
    END;
    ALTER TABLE import_archive ADD COLUMN sourceParent TEXT;
    ALTER TABLE import_archive ADD COLUMN batch TEXT;
    ALTER TABLE import_archive ADD COLUMN provider TEXT;
    CREATE INDEX recovery_by_chat ON import_archive(conversationId,sourceParent);
    CREATE TRIGGER IF NOT EXISTS remove_recovery_index AFTER DELETE ON import_archive BEGIN
      DELETE FROM search_items WHERE id=OLD.id AND kind='archive';
    END;
    CREATE TABLE import_groups (
      namespace TEXT NOT NULL, source TEXT NOT NULL, projectId TEXT NOT NULL, folderId TEXT,
      mode TEXT NOT NULL, PRIMARY KEY(namespace,source)
    ) STRICT;
    CREATE TABLE import_mappings (signature TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data))) STRICT;
    CREATE TABLE import_blobs (digest TEXT PRIMARY KEY, size INTEGER NOT NULL, mime TEXT NOT NULL) STRICT;
    CREATE TABLE import_chunks (digest TEXT NOT NULL REFERENCES import_blobs(digest) ON DELETE CASCADE,
      part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(digest,part)) STRICT;
    CREATE TABLE import_files (
      id TEXT PRIMARY KEY, messageId TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      source TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('available','missing','skipped','unverified')),
      digest TEXT REFERENCES import_blobs(digest), UNIQUE(messageId,source)
    ) STRICT;
    CREATE INDEX import_file_digest ON import_files(digest);
    CREATE TRIGGER release_import_blob AFTER DELETE ON import_files WHEN OLD.digest IS NOT NULL BEGIN
      DELETE FROM import_blobs WHERE digest=OLD.digest AND NOT EXISTS (SELECT 1 FROM import_files WHERE digest=OLD.digest);
    END;
    PRAGMA user_version=13;
  `)
  check(!db.prepare('PRAGMA foreign_key_check').get(),'storage')
}
