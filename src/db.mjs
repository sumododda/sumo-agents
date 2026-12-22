import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { registerCredentialNames } from './auth.mjs';
import { homeProblem, paths } from './paths.mjs';
import { DatabaseSync } from './sqlite.mjs';

/**
 * One entry per schema version, applied in order and never edited once shipped.
 * Each phase of the plan adds its own tables here rather than the first one
 * guessing at all of them. An entry is SQL, or a function of the database for a
 * step plain SQL cannot make re-runnable (see addColumnsIfMissing).
 */
const MIGRATIONS = [
  `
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

  -- AUTOINCREMENT so a purged id is never handed out again: "m12" must not
  -- come to mean a different memory than the one someone remembers.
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
  ) STRICT;

  CREATE INDEX memories_scope_state ON memories(scope, state);
  CREATE UNIQUE INDEX memories_active_scan_key ON memories(scope, scan_key)
    WHERE scan_key IS NOT NULL AND state = 'active';

  CREATE VIRTUAL TABLE memories_fts USING fts5(
    title, cue, body, topic,
    content='memories', content_rowid='id', tokenize='porter unicode61'
  );

  CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, title, cue, body, topic)
    VALUES (new.id, new.title, new.cue, new.body, new.topic);
  END;

  CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, cue, body, topic)
    VALUES ('delete', old.id, old.title, old.cue, old.body, old.topic);
  END;

  -- Only the indexed columns: a search bumps hits on every row it returns, and
  -- that must not rewrite the index.
  CREATE TRIGGER memories_fts_update AFTER UPDATE OF title, cue, body, topic ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, cue, body, topic)
    VALUES ('delete', old.id, old.title, old.cue, old.body, old.topic);
    INSERT INTO memories_fts(rowid, title, cue, body, topic)
    VALUES (new.id, new.title, new.cue, new.body, new.topic);
  END;

  CREATE TABLE search_misses (
    ts    TEXT NOT NULL,
    query TEXT NOT NULL,
    scope TEXT NOT NULL
  ) STRICT;
  `,

  // 2 — sessions: what was said, what was shown, what got done, what the cheap model cost.
  `
  CREATE TABLE sessions (
    id                TEXT PRIMARY KEY,
    harness           TEXT NOT NULL,
    cwd               TEXT,
    transcript_path   TEXT,
    started_at        TEXT NOT NULL,
    last_turn_at      TEXT,
    ended_at          TEXT,
    dream_state       TEXT NOT NULL DEFAULT 'pending' CHECK (dream_state IN ('pending', 'done'))
  ) STRICT;

  CREATE TABLE user_turns (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    ts         TEXT NOT NULL,
    text       TEXT NOT NULL,
    redacted   INTEGER NOT NULL DEFAULT 0,
    scribed    INTEGER NOT NULL DEFAULT 0
  ) STRICT;

  CREATE INDEX user_turns_pending ON user_turns(scribed, session_id);

  CREATE VIRTUAL TABLE user_turns_fts USING fts5(
    text, content='user_turns', content_rowid='id', tokenize='porter unicode61'
  );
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
  ) STRICT;

  -- Things only the user can settle, surfaced at session start until they stop being true.
  CREATE TABLE notices (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    kind       TEXT NOT NULL,
    memory_a   INTEGER REFERENCES memories(id) ON DELETE CASCADE,
    memory_b   INTEGER REFERENCES memories(id) ON DELETE CASCADE,
    note       TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  `,

  // 3 — delegated jobs. The files live in ~/.sumo-agents/jobs/<id>/; this is the index.
  `
  CREATE TABLE jobs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project    TEXT NOT NULL REFERENCES projects(slug) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    agent      TEXT NOT NULL CHECK (agent IN ('scout', 'worker')),
    status     TEXT NOT NULL CHECK (status IN ('running', 'needs_input', 'done', 'failed', 'abandoned')),
    session_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  `,

  // 4 — a workflow may name, as a regular expression, the shell commands it must come before.
  `
  ALTER TABLE memories ADD COLUMN gate TEXT;
  `,

  // 5 — a third kind of sub-agent: the reviewer. SQLite cannot alter a CHECK, so the table is rebuilt; ids are kept.
  `
  CREATE TABLE jobs_next (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project    TEXT NOT NULL REFERENCES projects(slug) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    agent      TEXT NOT NULL CHECK (agent IN ('scout', 'worker', 'reviewer')),
    status     TEXT NOT NULL CHECK (status IN ('running', 'needs_input', 'done', 'failed', 'abandoned')),
    session_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  INSERT INTO jobs_next (id, project, title, agent, status, session_id, created_at, updated_at)
    SELECT id, project, title, agent, status, session_id, created_at, updated_at FROM jobs;
  -- A job's files live in a directory named by its id, so an id must never be handed out twice:
  -- carry the counter over, not just the rows that happen to be left.
  DELETE FROM sqlite_sequence WHERE name = 'jobs_next';
  INSERT INTO sqlite_sequence (name, seq) SELECT 'jobs_next', seq FROM sqlite_sequence WHERE name = 'jobs';
  DROP TABLE jobs;
  ALTER TABLE jobs_next RENAME TO jobs;
  `,

  // 6 — a job's chosen model and effort, why, whether it is a retry, and — once reviewed — how many
  // Important findings it drew. The agent CHECK is unchanged; these are all nullable, so a job
  // created before this migration keeps printing nothing for its route.
  `
  ALTER TABLE jobs ADD COLUMN model TEXT;
  ALTER TABLE jobs ADD COLUMN effort TEXT;
  ALTER TABLE jobs ADD COLUMN route_reason TEXT;
  ALTER TABLE jobs ADD COLUMN important INTEGER;
  ALTER TABLE jobs ADD COLUMN retry_of INTEGER REFERENCES jobs(id) ON DELETE SET NULL;
  `,

  // 7 — the ledger splits cached input from fresh and names the job and session a call belonged to.
  // All nullable: a row from before this migration, or a backend that reports no cache, reads as NULL.
  // job_id has no REFERENCES on purpose: the ledger outlives the jobs it counts.
  (db) => addColumnsIfMissing(db, 'model_runs', [
    'cache_read_tokens INTEGER',
    'cache_creation_tokens INTEGER',
    'job_id INTEGER',
    'session_id TEXT',
  ]),

  // 8 — a memory may carry search terms beside the user's words: what it is about, in words it does not use itself.
  // They are searched, never shown as the user's words. A full-text table takes no new column, so the index is made
  // again with them, and filled from every memory already stored.
  (db) => {
    addColumnsIfMissing(db, 'memories', ['keys TEXT']);
    db.exec(`
      DROP TRIGGER IF EXISTS memories_fts_insert;
      DROP TRIGGER IF EXISTS memories_fts_delete;
      DROP TRIGGER IF EXISTS memories_fts_update;
      DROP TABLE IF EXISTS memories_fts;

      CREATE VIRTUAL TABLE memories_fts USING fts5(
        title, cue, body, topic, keys,
        content='memories', content_rowid='id', tokenize='porter unicode61'
      );
      INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');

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
    `);
  },
  // 9 — whether the router called a job's work risky (security, credentials, money, migrations, concurrency): 1 or 0, so such
  // work is reviewed once it is done. Nullable: a job routed before this migration was never asked.
  (db) => addColumnsIfMissing(db, 'jobs', ['risky INTEGER']),
  // 10 — why a request wrote its context to the cache again when the cache should have held it: gap, prefix, cleared, model
  // or unknown (cost.mjs). Nullable: a request that found its context, a conversation's first, or a row from before this.
  (db) => addColumnsIfMissing(db, 'model_runs', ['cache_cause TEXT']),
  // 11 — two memories the tidy pass has had judged (dream.mjs): same, replaces, conflict or unrelated, so a pair is put to
  // the model once. Either memory going takes the pair with it.
  `
  CREATE TABLE IF NOT EXISTS memory_pairs (
    a         INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    b         INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    label     TEXT NOT NULL,
    judged_at TEXT NOT NULL,
    PRIMARY KEY (a, b)
  ) STRICT;
  `,
  // 12 — the writer and the tidier are one memory pass with one setting, memory.model. The writer's choice is kept: it is
  // the one that runs after every turn (the user who turned it off still has it off). The tidier's alone is not taken —
  // it would move every turn's filing onto the model chosen for a weekly tidy, a paid one perhaps. The old keys go.
  `
  INSERT OR IGNORE INTO meta (key, value) SELECT 'config.memory.model', value FROM meta WHERE key = 'config.scribe.model';
  DELETE FROM meta WHERE key IN ('config.scribe.model', 'config.dream.model');
  `,
  // 13 — what a conversation read past the machine (a web search or fetch, an MCP server), one tool name a line, each
  // once: what the memory pass files from its replies is held for the user (sessions.mjs, apply.mjs). On the session's
  // own row, not in meta: the pass runs in a process of its own and reads it with the session's turns. Nullable: a
  // conversation that read nothing, or one from before this.
  (db) => addColumnsIfMissing(db, 'sessions', ['outside_read TEXT']),
  // 14 — why a memory is held for the user beyond being a guess: 'outside' when what it says came from a conversation that
  // read the web or an MCP server. Only the user confirms such a one: the model that read the page may not vouch for it.
  (db) => addColumnsIfMissing(db, 'memories', ['held_for TEXT']),
  // 15 — fewer settings. chat.plain and chat.motion are one, chat.screen: plain wins, then a motion turned off is still.
  // model.source, model.repo and model.file are one, model.url, the address they made (the defaults of the time fill in a
  // part not set) — the same file is fetched. prime.budget, scratch.days, jobs.escalate and guides.auto are fixed now.
  `
  INSERT OR IGNORE INTO meta (key, value)
    SELECT 'config.chat.screen', CASE WHEN EXISTS (SELECT 1 FROM meta WHERE key = 'config.chat.plain' AND value = 'on') THEN 'plain' ELSE 'still' END
    WHERE EXISTS (SELECT 1 FROM meta WHERE (key = 'config.chat.plain' AND value = 'on') OR (key = 'config.chat.motion' AND value = 'off'));
  INSERT OR IGNORE INTO meta (key, value)
    SELECT 'config.model.url',
      COALESCE((SELECT value FROM meta WHERE key = 'config.model.source'), 'https://huggingface.co') || '/' ||
      COALESCE((SELECT value FROM meta WHERE key = 'config.model.repo'), 'Qwen/Qwen3-4B-GGUF') || '/resolve/main/' ||
      COALESCE((SELECT value FROM meta WHERE key = 'config.model.file'), 'Qwen3-4B-Q4_K_M.gguf')
    WHERE EXISTS (SELECT 1 FROM meta WHERE key IN ('config.model.source', 'config.model.repo', 'config.model.file'));
  DELETE FROM meta WHERE key IN ('config.chat.plain', 'config.chat.motion', 'config.model.source', 'config.model.repo', 'config.model.file',
    'config.prime.budget', 'config.scratch.days', 'config.jobs.escalate', 'config.guides.auto');
  `,
  // 16 — memory in layers. The journal is the source of truth: a turn is kept whole (full_len is how long it was before
  // any cut), stamped with the project it was about, and carries a digest (sha) of its session, time and words, so an
  // event kept aside while the database could not be written is replayed without ever landing twice; the assistant's
  // final replies are kept beside the turns (replies), searchable like them. What a model drew from the journal is
  // marked (memories.derived_by, the extractor's version; NULL is what the user said to remember) and every pass over
  // a conversation is written down before it runs (extractions), so one that died or failed is seen. memory_events is
  // each change of a memory's state from here on, started from what the state columns already say. Guesses are no
  // longer kept: the ones still waiting are rejected here, once — their rows and history stay — except what is held
  // because the conversation read the web or an MCP server (held_for), which only the user settles.
  (db) => {
    addColumnsIfMissing(db, 'user_turns', ['project TEXT', 'full_len INTEGER', 'sha TEXT']);
    addColumnsIfMissing(db, 'memories', ['derived_by TEXT']);
    db.exec(`
      -- ADD COLUMN takes no UNIQUE: the index says it. Rows from before carry no digest, and any number of those may.
      CREATE UNIQUE INDEX IF NOT EXISTS user_turns_sha ON user_turns(sha) WHERE sha IS NOT NULL;
      CREATE INDEX IF NOT EXISTS user_turns_session ON user_turns(session_id, id);

      CREATE TABLE IF NOT EXISTS replies (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        ts         TEXT NOT NULL,
        text       TEXT NOT NULL,
        project    TEXT,
        full_len   INTEGER,
        sha        TEXT UNIQUE
      ) STRICT;
      CREATE INDEX IF NOT EXISTS replies_session ON replies(session_id, id);

      CREATE VIRTUAL TABLE IF NOT EXISTS replies_fts USING fts5(
        text, content='replies', content_rowid='id', tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS replies_fts_insert AFTER INSERT ON replies BEGIN
        INSERT INTO replies_fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS replies_fts_delete AFTER DELETE ON replies BEGIN
        INSERT INTO replies_fts(replies_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;

      -- Written 'running' before the model is called: one still 'running' after its process died is a failure.
      -- first_turn and last_turn are user_turns ids, both ends included.
      CREATE TABLE IF NOT EXISTS extractions (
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
      CREATE INDEX IF NOT EXISTS extractions_session ON extractions(session_id, extractor_version, status);

      -- memory_id has no REFERENCES on purpose: the history of a memory outlives a purge of it (ids are never handed
      -- out twice), so nothing here may hold a memory's words. run_id is the extractions row a pass made the change in.
      CREATE TABLE IF NOT EXISTS memory_events (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        ts        TEXT NOT NULL,
        memory_id INTEGER NOT NULL,
        op        TEXT NOT NULL,
        actor     TEXT NOT NULL,
        run_id    INTEGER,
        reason    TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS memory_events_memory ON memory_events(memory_id, id);
    `);
    // What follows reads the rows as they are and is done once: a history already begun is not begun again, should
    // this step ever be run against a database that has had it.
    if (db.prepare('SELECT 1 FROM memory_events LIMIT 1').get()) return;
    db.exec(`
      -- What a model filed and the user never made their own is derived, by the extractor from before versions were
      -- kept. One the user confirmed is stated and keeps no quote (memory.mjs): that one is theirs now.
      UPDATE memories SET derived_by = 'v0'
        WHERE derived_by IS NULL AND written_by IN ('scribe', 'dream', 'worker') AND NOT (provenance = 'stated' AND source_quote IS NULL);

      -- History so far, as the state columns tell it: when each memory came, and how it ended if it has.
      INSERT INTO memory_events (ts, memory_id, op, actor, reason)
        SELECT created_at, id, 'added', written_by, 'backfilled' FROM memories ORDER BY id;
      INSERT INTO memory_events (ts, memory_id, op, actor, reason)
        SELECT valid_from, id, 'confirmed', 'user', 'backfilled' FROM memories
        WHERE written_by IN ('scribe', 'dream', 'worker') AND provenance = 'stated' AND source_quote IS NULL AND state != 'unconfirmed' ORDER BY id;
      INSERT INTO memory_events (ts, memory_id, op, actor, reason)
        SELECT COALESCE(invalid_at, created_at), id,
               CASE state WHEN 'superseded' THEN 'superseded' WHEN 'invalid' THEN 'forgotten' ELSE 'rejected' END, 'unknown', 'backfilled'
        FROM memories WHERE state IN ('superseded', 'invalid', 'rejected') ORDER BY id;

      -- A conversation the old writer had read to its end is not read again as if new.
      INSERT INTO extractions (session_id, extractor_version, status, attempts, first_turn, last_turn, started_at, ended_at)
        SELECT session_id, 'v0', 'ok', 1, MIN(id), MAX(id), MIN(ts), MAX(ts) FROM user_turns GROUP BY session_id HAVING MIN(scribed) = 1;
    `);
    // The guesses still waiting, rejected once, at one moment: the history's line and the row say the same time. The
    // event first: it names the rows while they are still waiting.
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO memory_events (ts, memory_id, op, actor, reason)
         SELECT ?, id, 'rejected', 'migration', 'a guess still waiting when guesses stopped being kept'
         FROM memories WHERE state = 'unconfirmed' AND held_for IS NULL ORDER BY id`,
    ).run(now);
    db.prepare("UPDATE memories SET state = 'rejected', invalid_at = ? WHERE state = 'unconfirmed' AND held_for IS NULL").run(now);
  },
  // 17: two things migration 16 got wrong, mended for a database that has had it — 16 itself stays as it ran.
  (db) => {
    const now = new Date().toISOString();
    // 16 rejected everything still waiting with no hold named. A pass's guess was meant; a memory or a taught workflow
    // the model's shell had saved, which the user had not yet answered, was not. Those it rejected — its own line of
    // the history says which — wait for the user again, under the name that hold has now. One the user has touched
    // since is no longer `rejected` and is left alone.
    const held = db
      .prepare(
        `SELECT m.id FROM memories m WHERE m.state = 'rejected' AND m.written_by = 'chat-model'
           AND EXISTS (SELECT 1 FROM memory_events e WHERE e.memory_id = m.id AND e.op = 'rejected' AND e.actor = 'migration') ORDER BY m.id`,
      )
      .all();
    for (const { id } of held) {
      db.prepare(`UPDATE memories SET state = 'unconfirmed', held_for = 'shell', invalid_at = NULL WHERE id = ?`).run(id);
      db.prepare(`INSERT INTO memory_events (ts, memory_id, op, actor, reason) VALUES (?, ?, 'held', 'migration', 'saved by the model''s shell and never answered: it waits for the user again')`).run(now, id);
    }
    // 16 counted a conversation as read only when the old writer had read all of it. Of one half read, the turns it
    // had got to (`scribed`) and no pass has covered since are covered now, each run of them, so only the rest is owed.
    db.exec(`
      INSERT INTO extractions (session_id, extractor_version, status, attempts, first_turn, last_turn, started_at, ended_at)
        SELECT session_id, 'v0', 'ok', 1, MIN(id), MAX(id), MIN(ts), MAX(ts)
        FROM (SELECT id, session_id, ts, was_read,
                     ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY id) - ROW_NUMBER() OVER (PARTITION BY session_id, was_read ORDER BY id) AS run
              FROM (SELECT t.id, t.session_id, t.ts,
                           (t.scribed = 1 AND NOT EXISTS (SELECT 1 FROM extractions x WHERE x.session_id = t.session_id AND x.status IN ('ok', 'quarantined')
                                                            AND t.id BETWEEN x.first_turn AND x.last_turn)) AS was_read
                    FROM user_turns t))
        WHERE was_read = 1 GROUP BY session_id, run ORDER BY MIN(id);
    `);
  },
  // 18 — MCP servers, a row each: the spec as mcp.json held it (a command with its args and env, or a url with its headers
  // or token, and the allow list), as JSON. The file is brought in once, the first time the servers are read (mcp.mjs), and
  // never read again: the model's shell could make a file of that name, never a row here.
  `
  CREATE TABLE IF NOT EXISTS mcp_servers (
    name TEXT PRIMARY KEY,
    spec TEXT NOT NULL
  ) STRICT;
  `,
  // 19 — the job graph, and what an open job waits on. `after_jobs`: the jobs this one was made to follow, as a JSON list of
  // ids, kept for good so a list can say "after j12". `queued`: 1 while it has not been started — code starts it once every
  // job it follows has closed DONE (jobs.mjs `startQueued`); null once started, or for a job made to run at once.
  // `waits`: why a job that stopped on a question waits — `question`, or `accept:<kind>` when its DONE could not be verified
  // and it asks for the work to be taken as it stands; null while it waits on nothing. All nullable: a job from before has none.
  (db) => addColumnsIfMissing(db, 'jobs', ['after_jobs TEXT', 'queued INTEGER', 'waits TEXT']),
  // 20 — two kinds of memory, and a state for what is put away. A rule is how the user wants things done; a fact is
  // something true the code cannot say; a workflow (`procedure`) stays what it was. Every memory is carried over by
  // code, none lost: a preference is a rule, and so is a decision the user pinned (pinned meant "first in the block",
  // where only rules are now); every other decision, fact and trap is a fact. Its words, its quote, its state and its
  // history stay, and the kind it had is written in its history (`retyped`, "was decision"). `archived` is the new
  // state: put away by age, by a full scope or by `sumo memory adopt` — not shown, not counted, found with --archived.
  // A topic meant a shelf ("git") and now names the one matter a memory is about, so the old word moves to the search
  // terms, where it still finds the memory. What only served the pair judge and the eval goes: the notices, the judged
  // pairs and the recorded misses, with their meta. SQLite cannot alter a CHECK, so the table is rebuilt; ids are kept.
  // And one memory to a topic from here on, by an index (ONE_TOPIC).
  (db) => {
    // Done once: a table that already knows `archived` has had this step, and a second run would read its rules — no
    // longer called preferences — as facts, and take its topics for shelves.
    if (db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories'`).get().sql.includes(`'archived'`)) return db.exec(ONE_TOPIC);
    const now = new Date().toISOString();
    db.exec('DROP TABLE IF EXISTS memories_next');
    db.prepare(
      `INSERT INTO memory_events (ts, memory_id, op, actor, reason)
         SELECT ?, id, 'retyped', 'migration', 'was ' || type FROM memories WHERE type IN ('preference', 'decision', 'gotcha') ORDER BY id`,
    ).run(now);
    db.exec(`
      DROP TABLE IF EXISTS notices;
      DROP TABLE IF EXISTS memory_pairs;
      DROP TABLE IF EXISTS search_misses;
      DELETE FROM meta WHERE key LIKE 'notice.asked.%' OR key IN ('dream.repeats_cursor', 'dream.named_pairs', 'dream.keys_cursor', 'memory.eval', 'heard_at.claude', 'used.claude', 'heard.claude_told_at');

      CREATE TABLE memories_next (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        type           TEXT NOT NULL CHECK (type IN ('rule', 'fact', 'procedure')),
        scope          TEXT NOT NULL,
        title          TEXT,
        cue            TEXT,
        body           TEXT NOT NULL,
        topic          TEXT,
        provenance     TEXT NOT NULL CHECK (provenance IN ('stated', 'observed', 'scanned', 'inferred')),
        state          TEXT NOT NULL CHECK (state IN ('active', 'unconfirmed', 'superseded', 'invalid', 'rejected', 'archived')),
        pinned         INTEGER NOT NULL DEFAULT 0,
        importance     REAL NOT NULL,
        scan_key       TEXT,
        written_by     TEXT NOT NULL,
        source_session TEXT,
        source_turn    INTEGER,
        source_quote   TEXT,
        valid_from     TEXT NOT NULL,
        invalid_at     TEXT,
        superseded_by  INTEGER REFERENCES memories_next(id) ON DELETE SET NULL,
        created_at     TEXT NOT NULL,
        hits           INTEGER NOT NULL DEFAULT 0,
        last_hit_at    TEXT,
        gate           TEXT,
        keys           TEXT,
        held_for       TEXT,
        derived_by     TEXT
      ) STRICT;
      INSERT INTO memories_next (id, type, scope, title, cue, body, topic, provenance, state, pinned, importance, scan_key, written_by,
                                 source_session, source_turn, source_quote, valid_from, invalid_at, superseded_by, created_at, hits, last_hit_at,
                                 gate, keys, held_for, derived_by)
        SELECT id,
               CASE WHEN type = 'procedure' THEN 'procedure' WHEN type = 'preference' OR (type = 'decision' AND pinned = 1) THEN 'rule' ELSE 'fact' END,
               scope, title, cue, body,
               CASE WHEN type = 'procedure' THEN topic END,
               provenance, state, pinned,
               CASE WHEN type = 'procedure' OR type = 'preference' OR (type = 'decision' AND pinned = 1) THEN 0.8 ELSE 0.6 END,
               scan_key, written_by, source_session, source_turn, source_quote, valid_from, invalid_at, superseded_by, created_at, hits, last_hit_at,
               gate,
               CASE WHEN type = 'procedure' OR topic IS NULL OR instr(', ' || lower(COALESCE(keys, '')) || ',', ', ' || lower(topic) || ',') > 0 THEN keys
                    WHEN keys IS NULL THEN lower(topic) ELSE keys || ', ' || lower(topic) END,
               held_for, derived_by
        FROM memories ORDER BY id;
      -- An id is never handed out twice: the counter is carried over, not just the rows that are left.
      DELETE FROM sqlite_sequence WHERE name = 'memories_next';
      INSERT INTO sqlite_sequence (name, seq) SELECT 'memories_next', seq FROM sqlite_sequence WHERE name = 'memories';

      DROP TRIGGER IF EXISTS memories_fts_insert;
      DROP TRIGGER IF EXISTS memories_fts_delete;
      DROP TRIGGER IF EXISTS memories_fts_update;
      DROP TABLE IF EXISTS memories_fts;
      DROP TABLE memories;
      ALTER TABLE memories_next RENAME TO memories;

      CREATE INDEX memories_scope_state ON memories(scope, state);
      CREATE UNIQUE INDEX memories_active_scan_key ON memories(scope, scan_key)
        WHERE scan_key IS NOT NULL AND state = 'active';

      CREATE VIRTUAL TABLE memories_fts USING fts5(
        title, cue, body, topic, keys,
        content='memories', content_rowid='id', tokenize='porter unicode61'
      );
      INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');
      -- A memory in force is given its topic a moment after it is stored, and the index keeps a changed entry's words
      -- until it next merges unless told to drop them at once: told here, for good, so a purge finds nothing left behind.
      INSERT INTO memories_fts(memories_fts, rank) VALUES ('secure-delete', 1);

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
    `);
    db.exec(ONE_TOPIC);
    // A home with something an adoption would act on waits for `sumo memory adopt`: rules and facts in force to sort,
    // or a journal reaching past the thirty days it is kept (sessions.mjs). Until the user has seen and taken its plan,
    // nothing is put away for its age and no turn is pruned — months of history do not go on an upgrade alone. A home
    // with neither waits for nothing: marked all the same, it could never have been adopted, and never tidied.
    const kept = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const old = db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM memories WHERE scan_key IS NULL AND type != 'procedure' AND state = 'active')
              + (SELECT COUNT(*) FROM user_turns WHERE ts < ?1) + (SELECT COUNT(*) FROM replies WHERE ts < ?1) AS n`,
      )
      .get(kept).n;
    if (old > 0) db.prepare(`INSERT INTO meta (key, value) VALUES ('memory.adopt', 'due') ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
  },
  // 21: a topic is held once in a scope whatever the kind. Schema 20 held it once to a kind, so a correction the pass
  // sorted as the other kind — "slate uses pnpm" a rule, "slate moved to bun" a fact — stood beside what it corrected,
  // both in force on one topic. Where a rule and a fact share one, the newer keeps it; the older stays in force without
  // (code cannot know which of the two the user still means), found by its words. Run again, it changes nothing.
  (db) => {
    db.exec(`
      UPDATE memories SET topic = NULL
        WHERE type != 'procedure' AND state = 'active' AND topic IS NOT NULL
          AND id NOT IN (SELECT MAX(id) FROM memories WHERE type != 'procedure' AND state = 'active' AND topic IS NOT NULL GROUP BY scope, topic);
      DROP INDEX IF EXISTS memories_one_topic;
      CREATE UNIQUE INDEX memories_one_topic ON memories(scope, topic)
        WHERE topic IS NOT NULL AND state = 'active' AND type != 'procedure';
    `);
  },
];

/**
 * One memory to a topic, held by the table itself, as schema 20 made it: of the rules and facts in force, a scope
 * has one of a kind on a topic (schema 21 holds it once whatever the kind). Where two share one — a database a development build of this step already sorted — the newest keeps it and
 * the others are left without (they stay findable by their words and search terms): the same every time it is run.
 */
const ONE_TOPIC = `
  UPDATE memories SET topic = NULL
    WHERE type != 'procedure' AND state = 'active' AND topic IS NOT NULL
      AND id NOT IN (SELECT MAX(id) FROM memories WHERE type != 'procedure' AND state = 'active' AND topic IS NOT NULL GROUP BY scope, type, topic);
  CREATE UNIQUE INDEX IF NOT EXISTS memories_one_topic ON memories(scope, type, topic)
    WHERE topic IS NOT NULL AND state = 'active' AND type != 'procedure';
`;

/**
 * ALTER TABLE … ADD COLUMN for each definition whose column the table does not have yet, so a
 * migration that only adds columns can be re-run against any shape of the table — a half-applied
 * upgrade, or a database whose user_version was lowered without undoing what came after it.
 * Every ADD COLUMN migration goes through here.
 */
function addColumnsIfMissing(db, table, defs) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const def of defs) {
    if (!have.has(def.split(/\s+/)[0])) db.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`);
  }
}

export const SCHEMA_VERSION = MIGRATIONS.length;

/** How long one process waits for another to let go of the file before it gives up. */
const BUSY_MS = 3000;

/**
 * Every `sumo` command is a process of its own on this file, and several run at once: the chat, the scribe it
 * wakes, a job in its tab. The wait is set before anything else, so the first statement queues like the rest.
 * secure_delete zeroes what is deleted, so an erased memory does not linger in the file's free space.
 */
export function openDb(file = paths().db) {
  try {
    return opened(file);
  } catch (cause) {
    // A home that is a file, or one sumo may not write, is said as that, with what to do — not as Node's or SQLite's words.
    const said = homeProblem(cause, dirname(file));
    if (said === null) throw cause;
    throw new Error(said, { cause });
  }
}

function opened(file) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // SQLite gives the -wal and -shm files the database's own mode: the file is made private before SQLite first opens
  // it, or they are born readable by everyone (umask 022) and keep the latest writes there.
  try {
    closeSync(openSync(file, 'wx', 0o600));
  } catch (cause) {
    // There already: as it is, whatever it is — SQLite says below when it is not a database it can open.
    if (cause.code !== 'EEXIST') throw cause;
  }
  for (const side of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      if (statSync(side).mode & 0o077) chmodSync(side, 0o600);
    } catch {
      // Not there yet: made with the database's mode when it is.
    }
  }
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout = ${BUSY_MS}; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;`);
  useWal(db);
  const found = schemaVersion(db);
  // A newer sumo's tables are not this one's to write: its migrations would be taken for undone, or its rows misread.
  if (found > MIGRATIONS.length) {
    db.close();
    throw new Error(`the database is from a newer sumo (schema ${found}; this one knows ${MIGRATIONS.length}) — upgrade: npm update -g sumo-agents`);
  }
  try {
    if (found > 0 && found < MIGRATIONS.length) copyAside(db, file, found);
  } catch (cause) {
    db.close();
    throw cause;
  }
  migrate(db);
  registerDbCredentials(db);
  return db;
}

export function registerDbCredentials(db) {
  // Credentials must be protected before a command reads memory, starts a shell or connects to MCP, even if it never lists models.
  try {
    const endpoints = JSON.parse(getMeta(db, 'models.endpoints') ?? '[]');
    if (Array.isArray(endpoints)) registerCredentialNames(endpoints.map((endpoint) => endpoint?.keyEnv));
  } catch {
    // A malformed listing is diagnosed by the endpoint configuration reader.
  }
}

/** How many copies made before a migration are kept: the newest. */
const PRE_MIGRATION_KEPT = 3;
/** How long an empty copy may be another process's copy still being made, before it is taken for one that died half-way. */
const HALF_MADE_MS = 60_000;

/**
 * The database as it is, copied beside it before it is migrated — `<db>.pre-v<N>.bak`, N the version it was at — so an
 * upgrade that goes wrong can be undone by hand. VACUUM INTO writes a consistent copy while others read; it writes into
 * a file made empty and private first, so the copy is never readable by others for a moment. A copy already there was
 * made by a process that got here first. One that cannot be made stops the upgrade, said with why: a migration also
 * changes rows (16 rejected the guesses still waiting), and none runs without the copy that would undo it.
 */
/** Whether the copy at this path is empty and was left a while ago: one a process died making. */
function halfMade(copy) {
  let fd;
  try {
    fd = openSync(copy, 'r');
    const left = fstatSync(fd);
    return left.size === 0 && Date.now() - left.mtimeMs > HALF_MADE_MS;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function copyAside(db, file, version) {
  const copy = `${file}.pre-v${version}.bak`;
  const refused = (cause) =>
    new Error(`the database could not be copied aside before upgrading it (${cause.code ?? cause.message}) — nothing was changed: it is still at schema ${version}, and sumo runs again once a copy can be written beside it (free some disk space): ${file}`, { cause });
  // Made only if it is not there (`wx`): one that is there is kept — except an empty copy left a while ago, which a
  // process died making and is made again; a fresh empty one is another process's at work. What is there is judged
  // through the one descriptor it was opened by, never by its name a second time.
  const make = () => {
    try {
      closeSync(openSync(copy, 'wx', 0o600));
      return true;
    } catch (cause) {
      if (cause.code === 'EEXIST') return false;
      throw refused(cause);
    }
  };
  if (!make()) {
    if (!halfMade(copy)) return;
    rmSync(copy, { force: true });
    if (!make()) return;
  }
  try {
    db.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
  } catch (cause) {
    rmSync(copy, { force: true });
    throw refused(cause);
  }
  const mine = `${basename(file)}.pre-v`;
  const copies = readdirSync(dirname(file))
    .filter((name) => name.startsWith(mine) && name.endsWith('.bak'))
    .map((name) => join(dirname(file), name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  for (const old of copies.slice(PRE_MIGRATION_KEPT)) rmSync(old, { force: true });
}

/**
 * The switch to WAL needs the file to itself, and SQLite does not wait for that the way it waits for a lock:
 * of two processes opening a new database at the same moment, one is told "locked" at once. It asks again.
 */
function useWal(db) {
  const giveUp = Date.now() + BUSY_MS;
  for (;;) {
    try {
      return db.exec('PRAGMA journal_mode = WAL');
    } catch (cause) {
      if (!/database is locked/.test(cause.message) || Date.now() > giveUp) throw cause;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

export function schemaVersion(db) {
  return db.prepare('PRAGMA user_version').get().user_version;
}

/** The version is read again inside each step: a process that waited for another to migrate finds the step already taken. */
function migrate(db) {
  while (schemaVersion(db) < MIGRATIONS.length) {
    tx(db, () => {
      const v = schemaVersion(db);
      if (v >= MIGRATIONS.length) return;
      if (typeof MIGRATIONS[v] === 'function') MIGRATIONS[v](db);
      else db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

const inTransaction = new WeakSet();

/**
 * IMMEDIATE so two sessions writing at once queue on busy_timeout instead of
 * failing mid-way. Re-entrant: a call made inside a transaction joins it, and
 * the outermost call alone commits or rolls back.
 */
export function tx(db, fn) {
  if (inTransaction.has(db)) return fn();
  db.exec('BEGIN IMMEDIATE');
  inTransaction.add(db);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (cause) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // SQLite had already rolled back by itself (a full disk, an I/O error): the reason worth reporting is the first one.
    }
    throw cause;
  } finally {
    inTransaction.delete(db);
  }
}

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
}

export function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, String(value));
}
