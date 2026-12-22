export const toolSchema = `
  CREATE TABLE tool_policy (projectId TEXT PRIMARY KEY REFERENCES projects(id),enabled INTEGER NOT NULL,revision INTEGER NOT NULL) STRICT;
  CREATE TABLE tool_registry (
    kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL CHECK(json_valid(data)),PRIMARY KEY(kind,id)
  ) STRICT;
  CREATE UNIQUE INDEX paired_key ON tool_registry(json_extract(data,'$.publicKey')) WHERE kind='client';
  CREATE INDEX registry_project ON tool_registry(kind,json_extract(data,'$.projectId'));
  CREATE TABLE invocations (
    id TEXT PRIMARY KEY,subject TEXT NOT NULL,projectId TEXT NOT NULL,operation TEXT NOT NULL,
    context TEXT NOT NULL CHECK(json_valid(context)),hash TEXT NOT NULL,grantId TEXT NOT NULL,stamp TEXT NOT NULL,attempt TEXT,chat TEXT,
    name TEXT NOT NULL,revision INTEGER NOT NULL,destination TEXT NOT NULL,resource TEXT NOT NULL,
    effect TEXT NOT NULL,decision TEXT NOT NULL,approval TEXT,status TEXT NOT NULL,start INTEGER NOT NULL,end INTEGER,
    UNIQUE(subject,operation)
  ) STRICT;
  CREATE INDEX audit_project ON invocations(projectId,start);
  CREATE INDEX audit_attempt ON invocations(attempt);
  CREATE TABLE tool_results (
    id TEXT PRIMARY KEY REFERENCES invocations(id),text TEXT NOT NULL,expires INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE tool_cards (
    cardId TEXT PRIMARY KEY,conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    invocation TEXT NOT NULL REFERENCES invocations(id)
  ) STRICT;
  CREATE TABLE tool_steps (
    id TEXT PRIMARY KEY,attempt TEXT NOT NULL REFERENCES attempts(attemptId) ON DELETE CASCADE,
    step INTEGER NOT NULL,calls TEXT NOT NULL CHECK(json_valid(calls)),UNIQUE(attempt,step)
  ) STRICT;
  CREATE TRIGGER remove_tool_results AFTER DELETE ON conversations BEGIN
    DELETE FROM tool_results WHERE id IN (SELECT id FROM invocations WHERE chat=OLD.id);
  END;
  PRAGMA user_version=7;
`
