-- The database as sumo 0.9.0 made it (schema 19), dumped from one: what a migration test starts from.
CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;
CREATE TABLE projects (
    slug            TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    path            TEXT NOT NULL UNIQUE,
    remote          TEXT,
    status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    created_at      TEXT NOT NULL,
    last_touched_at TEXT,
    scanned_at      TEXT
  ) STRICT;
CREATE TABLE project_aliases (
    alias TEXT PRIMARY KEY,
    slug  TEXT NOT NULL REFERENCES projects(slug) ON DELETE CASCADE
  ) STRICT;
CREATE TABLE memories (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    type           TEXT NOT NULL CHECK (type IN ('preference', 'fact', 'decision', 'gotcha', 'procedure')),
    scope          TEXT NOT NULL,
    title          TEXT,
    cue            TEXT,
    body           TEXT NOT NULL,
    topic          TEXT,
    provenance     TEXT NOT NULL CHECK (provenance IN ('stated', 'observed', 'scanned', 'inferred')),
    state          TEXT NOT NULL CHECK (state IN ('active', 'unconfirmed', 'superseded', 'invalid', 'rejected')),
    pinned         INTEGER NOT NULL DEFAULT 0,
    importance     REAL NOT NULL,
    scan_key       TEXT,
    written_by     TEXT NOT NULL,
    source_session TEXT,
    source_turn    INTEGER,
    source_quote   TEXT,
    valid_from     TEXT NOT NULL,
    invalid_at     TEXT,
    superseded_by  INTEGER REFERENCES memories(id) ON DELETE SET NULL,
    created_at     TEXT NOT NULL,
    hits           INTEGER NOT NULL DEFAULT 0,
    last_hit_at    TEXT
  , gate TEXT, keys TEXT, held_for TEXT, derived_by TEXT) STRICT;
CREATE INDEX memories_scope_state ON memories(scope, state);
CREATE UNIQUE INDEX memories_active_scan_key ON memories(scope, scan_key)
    WHERE scan_key IS NOT NULL AND state = 'active';
CREATE TABLE search_misses (
    ts    TEXT NOT NULL,
    query TEXT NOT NULL,
    scope TEXT NOT NULL
  ) STRICT;
CREATE TABLE sessions (
    id                TEXT PRIMARY KEY,
    harness           TEXT NOT NULL,
    cwd               TEXT,
    transcript_path   TEXT,
    started_at        TEXT NOT NULL,
    last_turn_at      TEXT,
    ended_at          TEXT,
    dream_state       TEXT NOT NULL DEFAULT 'pending' CHECK (dream_state IN ('pending', 'done'))
  , outside_read TEXT) STRICT;
CREATE TABLE user_turns (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    ts         TEXT NOT NULL,
    text       TEXT NOT NULL,
    redacted   INTEGER NOT NULL DEFAULT 0,
    scribed    INTEGER NOT NULL DEFAULT 0
  , project TEXT, full_len INTEGER, sha TEXT) STRICT;
CREATE INDEX user_turns_pending ON user_turns(scribed, session_id);
CREATE VIRTUAL TABLE user_turns_fts USING fts5(
    text, content='user_turns', content_rowid='id', tokenize='porter unicode61'
  )
/* user_turns_fts(text) */;
CREATE TRIGGER user_turns_fts_insert AFTER INSERT ON user_turns BEGIN
    INSERT INTO user_turns_fts(rowid, text) VALUES (new.id, new.text);
  END;
CREATE TRIGGER user_turns_fts_delete AFTER DELETE ON user_turns BEGIN
    INSERT INTO user_turns_fts(user_turns_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
CREATE TABLE session_injections (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    slug       TEXT NOT NULL,
    ts         TEXT NOT NULL,
    PRIMARY KEY (session_id, slug)
  ) STRICT;
CREATE TABLE checkpoints (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT,
    project    TEXT NOT NULL REFERENCES projects(slug) ON DELETE CASCADE,
    done       TEXT NOT NULL,
    next_step  TEXT,
    ts         TEXT NOT NULL
  ) STRICT;
CREATE INDEX checkpoints_project_ts ON checkpoints(project, ts);
CREATE TABLE model_runs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ts            TEXT NOT NULL,
    kind          TEXT NOT NULL,
    model         TEXT NOT NULL,
    input_tokens  INTEGER,
    output_tokens INTEGER,
    cost_usd      REAL,
    ok            INTEGER NOT NULL,
    note          TEXT
  , cache_read_tokens INTEGER, cache_creation_tokens INTEGER, job_id INTEGER, session_id TEXT, cache_cause TEXT) STRICT;
CREATE TABLE notices (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    kind       TEXT NOT NULL,
    memory_a   INTEGER REFERENCES memories(id) ON DELETE CASCADE,
    memory_b   INTEGER REFERENCES memories(id) ON DELETE CASCADE,
    note       TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
CREATE TABLE IF NOT EXISTS "jobs" (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project    TEXT NOT NULL REFERENCES projects(slug) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    agent      TEXT NOT NULL CHECK (agent IN ('scout', 'worker', 'reviewer')),
    status     TEXT NOT NULL CHECK (status IN ('running', 'needs_input', 'done', 'failed', 'abandoned')),
    session_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  , model TEXT, effort TEXT, route_reason TEXT, important INTEGER, retry_of INTEGER REFERENCES jobs(id) ON DELETE SET NULL, risky INTEGER, after_jobs TEXT, queued INTEGER, waits TEXT) STRICT;
CREATE VIRTUAL TABLE memories_fts USING fts5(
        title, cue, body, topic, keys,
        content='memories', content_rowid='id', tokenize='porter unicode61'
      )
/* memories_fts(title,cue,body,topic,keys) */;
CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, title, cue, body, topic, keys)
        VALUES (new.id, new.title, new.cue, new.body, new.topic, new.keys);
      END;
CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, cue, body, topic, keys)
        VALUES ('delete', old.id, old.title, old.cue, old.body, old.topic, old.keys);
      END;
CREATE TRIGGER memories_fts_update AFTER UPDATE OF title, cue, body, topic, keys ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, cue, body, topic, keys)
        VALUES ('delete', old.id, old.title, old.cue, old.body, old.topic, old.keys);
        INSERT INTO memories_fts(rowid, title, cue, body, topic, keys)
        VALUES (new.id, new.title, new.cue, new.body, new.topic, new.keys);
      END;
CREATE TABLE memory_pairs (
    a         INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    b         INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    label     TEXT NOT NULL,
    judged_at TEXT NOT NULL,
    PRIMARY KEY (a, b)
  ) STRICT;
CREATE UNIQUE INDEX user_turns_sha ON user_turns(sha) WHERE sha IS NOT NULL;
CREATE INDEX user_turns_session ON user_turns(session_id, id);
CREATE TABLE replies (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        ts         TEXT NOT NULL,
        text       TEXT NOT NULL,
        project    TEXT,
        full_len   INTEGER,
        sha        TEXT UNIQUE
      ) STRICT;
CREATE INDEX replies_session ON replies(session_id, id);
CREATE VIRTUAL TABLE replies_fts USING fts5(
        text, content='replies', content_rowid='id', tokenize='porter unicode61'
      )
/* replies_fts(text) */;
CREATE TRIGGER replies_fts_insert AFTER INSERT ON replies BEGIN
        INSERT INTO replies_fts(rowid, text) VALUES (new.id, new.text);
      END;
CREATE TRIGGER replies_fts_delete AFTER DELETE ON replies BEGIN
        INSERT INTO replies_fts(replies_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;
CREATE TABLE extractions (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        extractor_version TEXT NOT NULL,
        status            TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'quarantined')),
        attempts          INTEGER NOT NULL DEFAULT 0,
        first_turn        INTEGER,
        last_turn         INTEGER,
        ops_json          TEXT,
        error             TEXT,
        started_at        TEXT NOT NULL,
        ended_at          TEXT
      ) STRICT;
CREATE INDEX extractions_session ON extractions(session_id, extractor_version, status);
CREATE TABLE memory_events (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        ts        TEXT NOT NULL,
        memory_id INTEGER NOT NULL,
        op        TEXT NOT NULL,
        actor     TEXT NOT NULL,
        run_id    INTEGER,
        reason    TEXT
      ) STRICT;
CREATE INDEX memory_events_memory ON memory_events(memory_id, id);
CREATE TABLE mcp_servers (
    name TEXT PRIMARY KEY,
    spec TEXT NOT NULL
  ) STRICT;
