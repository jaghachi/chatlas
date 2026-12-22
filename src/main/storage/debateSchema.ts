import { currentItems } from './librarySchema'

// Runs own their attempts. Neither discussion history nor provisional output
// is part of searchable chat history, memory, external grants or branch shares.
export const debateSchema=`
  DROP VIEW active_materials;
  CREATE VIEW active_materials AS ${currentItems};
  CREATE TABLE debate_runs(
    id TEXT PRIMARY KEY,conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    projectId TEXT NOT NULL,cardId TEXT UNIQUE NOT NULL,origin TEXT,predecessor TEXT,groupName TEXT NOT NULL,
    setup TEXT NOT NULL CHECK(json_valid(setup)),seal TEXT NOT NULL,round INTEGER NOT NULL CHECK(round BETWEEN 1 AND 5),
    state TEXT NOT NULL CHECK(state IN ('running','paused','blocked','interrupted','cancelled','sealed','revoked')),
    created INTEGER NOT NULL,updated INTEGER NOT NULL,problem TEXT CHECK(json_valid(problem))
  ) STRICT;
  CREATE INDEX debate_origin ON debate_runs(conversationId,origin,created);
  CREATE TABLE debate_members(
    run TEXT NOT NULL REFERENCES debate_runs(id) ON DELETE CASCADE,participantId TEXT UNIQUE NOT NULL,
    ordinal INTEGER NOT NULL,slotId TEXT NOT NULL,PRIMARY KEY(run,participantId),UNIQUE(run,slotId),UNIQUE(run,ordinal)
  ) STRICT;
  CREATE TABLE debate_rounds(
    run TEXT NOT NULL REFERENCES debate_runs(id) ON DELETE CASCADE,number INTEGER NOT NULL CHECK(number BETWEEN 1 AND 5),
    template INTEGER NOT NULL,participants TEXT NOT NULL CHECK(json_valid(participants)),opened INTEGER NOT NULL,closed INTEGER,
    PRIMARY KEY(run,number)
  ) STRICT;
  CREATE TABLE debate_slots(
    run TEXT NOT NULL,round INTEGER NOT NULL,participantId TEXT NOT NULL,accepted TEXT UNIQUE,
    PRIMARY KEY(run,round,participantId),FOREIGN KEY(run,round) REFERENCES debate_rounds(run,number) ON DELETE CASCADE,
    FOREIGN KEY(run,participantId) REFERENCES debate_members(run,participantId) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE debate_attempts(
    id TEXT PRIMARY KEY,run TEXT NOT NULL,round INTEGER NOT NULL,participantId TEXT NOT NULL,attempt INTEGER NOT NULL,
    started INTEGER NOT NULL,ended INTEGER,status TEXT NOT NULL CHECK(status IN
      ('streaming','completed','invalid','failed','cancelled','incomplete','interrupted')),
    text TEXT NOT NULL,digest TEXT NOT NULL,estimate INTEGER NOT NULL,parsed TEXT CHECK(json_valid(parsed)),
    correction TEXT CHECK(json_valid(correction)),validation TEXT,failure TEXT,reportedModel TEXT,
    uncertain INTEGER NOT NULL DEFAULT 0,queued INTEGER NOT NULL DEFAULT 0,
    UNIQUE(run,round,participantId,attempt),
    FOREIGN KEY(run,round,participantId) REFERENCES debate_slots(run,round,participantId) ON DELETE CASCADE
  ) STRICT;
  CREATE UNIQUE INDEX one_open_debate_slot ON debate_attempts(run,round,participantId) WHERE status='streaming';
  CREATE TRIGGER debate_accept BEFORE UPDATE OF accepted ON debate_slots
    WHEN OLD.accepted IS NOT NULL OR NOT EXISTS(SELECT 1 FROM debate_attempts a
      WHERE a.id=NEW.accepted AND a.run=NEW.run AND a.round=NEW.round AND a.participantId=NEW.participantId
      AND a.status='completed' AND a.parsed IS NOT NULL AND length(trim(a.text))>0)
    BEGIN SELECT RAISE(ABORT,'Invalid slot'); END;
  CREATE TABLE peer_deliveries(
    id TEXT PRIMARY KEY,run TEXT NOT NULL,round INTEGER NOT NULL,recipient TEXT NOT NULL,source TEXT NOT NULL,
    ordinal INTEGER NOT NULL,UNIQUE(run,round,recipient,source),UNIQUE(run,round,recipient,ordinal),
    FOREIGN KEY(run,round,recipient) REFERENCES debate_slots(run,round,participantId) ON DELETE CASCADE,
    FOREIGN KEY(source) REFERENCES debate_attempts(id) ON DELETE CASCADE
  ) STRICT;
  CREATE TRIGGER prior_round_only BEFORE INSERT ON peer_deliveries
    WHEN NOT EXISTS(SELECT 1 FROM debate_slots s JOIN debate_rounds r ON r.run=s.run AND r.number=s.round
      WHERE s.accepted=NEW.source AND s.run=NEW.run AND s.round=NEW.round-1 AND s.participantId<>NEW.recipient
        AND r.closed IS NOT NULL)
    BEGIN SELECT RAISE(ABORT,'Invalid delivery'); END;
  CREATE TABLE debate_items(
    run TEXT NOT NULL,label TEXT NOT NULL,participantId TEXT NOT NULL,attemptId TEXT NOT NULL REFERENCES debate_attempts(id) ON DELETE CASCADE,
    item TEXT NOT NULL CHECK(json_valid(item)),PRIMARY KEY(run,label),
    FOREIGN KEY(run,participantId) REFERENCES debate_members(run,participantId) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE debate_positions(
    run TEXT NOT NULL,item TEXT NOT NULL,participantId TEXT NOT NULL,attemptId TEXT NOT NULL REFERENCES debate_attempts(id) ON DELETE CASCADE,
    position TEXT NOT NULL CHECK(position IN ('agree','object','conditional','unresolved')),reason TEXT NOT NULL,
    PRIMARY KEY(run,item,participantId),FOREIGN KEY(run,item) REFERENCES debate_items(run,label) ON DELETE CASCADE,
    FOREIGN KEY(run,participantId) REFERENCES debate_members(run,participantId) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE debate_actions(
    run TEXT NOT NULL REFERENCES debate_runs(id) ON DELETE CASCADE,operation TEXT PRIMARY KEY,digest TEXT NOT NULL,
    data TEXT NOT NULL CHECK(json_valid(data)),UNIQUE(run,digest)
  ) STRICT;
  CREATE TABLE debate_events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,run TEXT NOT NULL REFERENCES debate_runs(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,action TEXT NOT NULL,attemptId TEXT
  ) STRICT;
  CREATE INDEX debate_event_order ON debate_events(run,seq);
  PRAGMA user_version=9;
`

export const interruptDebates=`
  UPDATE debate_runs SET state='interrupted',problem='{"issue":"restarted"}',updated=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE state='running' OR id IN (SELECT run FROM debate_attempts WHERE status='streaming');
  UPDATE debate_attempts SET status='interrupted',failure='restarted',uncertain=1,queued=0,
    ended=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE status='streaming';
`
