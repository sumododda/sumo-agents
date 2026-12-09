// A database as it stood before memory had two kinds: schema 19, with the five types and no archived state.
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { REPO_ROOT } from '../../src/paths.mjs';

/** Makes `file` a schema-19 database, empty, and hands it back open: the test fills it, closes it, and lets sumo migrate it. */
export function database19(file) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec(readFileSync(join(REPO_ROOT, 'test', 'fixtures', 'schema-19.sql'), 'utf8'));
  db.exec('PRAGMA user_version = 19');
  return db;
}

/**
 * One memory as 0.9.0 stored it. `own` is what the user said to remember (no extractor drew it); otherwise the pass
 * derived it. Returns its id.
 */
export function oldMemory(db, { type, body, scope = 'global', state = 'active', own = false, pinned = 0, topic = null, keys = null, quote = null, turn = null, hits = 0, at = '2026-09-01T00:00:00.000Z', heldFor = null, scanKey = null, title = null }) {
  const provenance = scanKey ? 'scanned' : state === 'unconfirmed' ? 'inferred' : type === 'gotcha' && !own ? 'observed' : 'stated';
  const importance = { preference: 0.8, procedure: 0.8, decision: 0.7, gotcha: 0.6, fact: 0.5 }[type];
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO memories (type, scope, title, body, topic, keys, provenance, state, pinned, importance, scan_key, written_by, source_turn, source_quote,
                             valid_from, invalid_at, created_at, hits, held_for, derived_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(type, scope, title, body, topic, keys, provenance, state, pinned, importance, scanKey, own ? 'chat-model' : scanKey ? 'scanner' : 'scribe', turn, quote, at, ['active', 'unconfirmed'].includes(state) ? null : at, at, hits, heldFor, own || scanKey ? null : 'v0');
  db.prepare(`INSERT INTO memory_events (ts, memory_id, op, actor) VALUES (?, ?, 'added', ?)`).run(at, Number(lastInsertRowid), own ? 'chat-model' : 'scribe');
  return Number(lastInsertRowid);
}
