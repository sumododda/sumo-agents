// Schema 20: memory's five types become two kinds, and a state for what is put away. The upgrade is code alone and
// loses nothing — each test starts from a database as 0.9.0 made it (schema 19) and lets sumo open it.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { database19, oldMemory } from './fixtures/schema19.mjs';
import { sandbox } from './helpers.mjs';

const STATES = ['active', 'superseded', 'invalid', 'rejected'];

test('the upgrade carries every memory over and loses none: a preference is a rule, a pinned decision too, every other decision, fact and trap a fact — words, quote, state and id kept, the old kind in its history', () => {
  const s = sandbox();
  const db = database19(join(s.home, 'memory.db'));
  db.prepare(`INSERT INTO projects (slug, name, path, created_at) VALUES ('slate', 'slate', '/tmp/projects/slate', '2026-09-01T00:00:00.000Z')`).run();
  const made = [];
  // Every old type in every state it could be in, the user's own and what the pass derived.
  for (const type of ['preference', 'decision', 'fact', 'gotcha']) {
    for (const state of STATES) {
      for (const own of [true, false]) made.push({ type, state, own, id: oldMemory(db, { type, state, own, body: `${type} ${state} ${own ? 'own' : 'derived'} words`, quote: own ? null : `${type} words as typed`, turn: own ? null : 7, topic: 'git', keys: own ? null : 'vcs' }) });
    }
  }
  const pinned = oldMemory(db, { type: 'decision', own: true, pinned: 1, body: 'we ship on tuesdays, decided and pinned' });
  const held = oldMemory(db, { type: 'fact', state: 'unconfirmed', heldFor: 'shell', own: true, body: 'a guess the shell holds for the user', at: new Date().toISOString() });
  const scanned = oldMemory(db, { type: 'fact', scope: 'project:slate', scanKey: 'stack', body: 'stack: node 24, pnpm' });
  const workflow = oldMemory(db, { type: 'procedure', own: true, title: 'Before committing', body: '1. run the linter\n2. run the tests', topic: 'git' });
  const gone = oldMemory(db, { type: 'preference', own: true, body: 'purged later, its id never used again' });
  db.prepare('DELETE FROM memories WHERE id = ?').run(gone);
  db.prepare(`INSERT INTO notices (kind, memory_a, memory_b, note, created_at) VALUES ('lookalike', 1, 2, 'they look alike', '2026-11-01T00:00:00.000Z')`).run();
  db.prepare(`INSERT INTO memory_pairs (a, b, label, judged_at) VALUES (1, 2, 'same', '2026-11-01T00:00:00.000Z')`).run();
  db.prepare(`INSERT INTO search_misses (ts, query, scope) VALUES ('2026-11-01T00:00:00.000Z', 'deploy day', 'global')`).run();
  for (const key of ['notice.asked.1', 'dream.repeats_cursor', 'heard_at.claude', 'used.claude', 'memory.eval']) db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(key, 'x');
  db.prepare(`INSERT INTO meta (key, value) VALUES ('dream.keys_cursor', '12')`).run();
  const before = db.prepare('SELECT id, scope, body, state, pinned, source_turn, source_quote, valid_from, created_at, hits, derived_by, held_for FROM memories ORDER BY id').all();
  db.close();

  const status = s.sumo(['memory', 'status']);
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, /^adopt {6}memory from before waits to be adopted: sumo memory adopt shows the plan/m, 'said where the user looks, with the command');
  assert.ok(existsSync(join(s.home, 'memory.db.pre-v19.bak')), 'the database as it was is copied beside it first');

  s.sql((after) => {
    assert.equal(after.prepare('PRAGMA user_version').get().user_version, 21, 'through this step and the one after it');
    const kept = after.prepare('SELECT id, scope, body, state, pinned, source_turn, source_quote, valid_from, created_at, hits, derived_by, held_for FROM memories ORDER BY id').all();
    assert.deepEqual(kept, before, 'every row is there, as it was — its words, its quote, its state');
    const kind = (id) => after.prepare('SELECT type FROM memories WHERE id = ?').get(id).type;
    const want = { preference: 'rule', decision: 'fact', fact: 'fact', gotcha: 'fact' };
    for (const m of made) assert.equal(kind(m.id), want[m.type], `a ${m.type}, ${m.state}, ${m.own ? 'the user\'s own' : 'derived'}`);
    assert.equal(kind(pinned), 'rule', 'pinned meant "first in the block", where only rules are now');
    assert.equal(kind(held), 'fact');
    assert.equal(kind(scanned), 'fact');
    assert.equal(kind(workflow), 'procedure', 'a taught workflow is not a kind of memory, and stays what it was');

    // The kind it had is in its history, for every memory whose word changed and no other.
    const was = (id) => after.prepare(`SELECT reason FROM memory_events WHERE memory_id = ? AND op = 'retyped' AND actor = 'migration'`).all(id).map((e) => e.reason);
    assert.deepEqual(was(made.find((m) => m.type === 'gotcha').id), ['was gotcha']);
    assert.deepEqual(was(pinned), ['was decision']);
    assert.deepEqual(was(made.find((m) => m.type === 'fact').id), [], 'a fact stays a fact: nothing to say');
    assert.deepEqual(was(workflow), []);

    // A topic was a shelf and now names one matter: the old word is a search term, so the memory is still found by it.
    const one = after.prepare('SELECT topic, keys FROM memories WHERE id = ?').get(made.find((m) => !m.own).id);
    assert.deepEqual({ ...one }, { topic: null, keys: 'vcs, git' });
    assert.equal(after.prepare('SELECT keys FROM memories WHERE id = ?').get(made.find((m) => m.own).id).keys, 'git');
    assert.equal(after.prepare('SELECT topic FROM memories WHERE id = ?').get(workflow).topic, 'git', 'a workflow\'s topic is its own');
    assert.ok(after.prepare(`SELECT COUNT(*) AS n FROM memories_fts WHERE memories_fts MATCH 'git'`).get().n >= made.length, 'the index was built again over the new rows');

    // The new state is taken, and an id purged before is never handed out again.
    const spare = made.find((m) => m.state === 'rejected').id;
    after.prepare(`UPDATE memories SET state = 'archived' WHERE id = ?`).run(spare);
    assert.throws(() => after.prepare(`UPDATE memories SET type = 'preference' WHERE id = ?`).run(spare), /CHECK constraint failed/);
    const next = Number(after.prepare(`INSERT INTO memories (type, scope, body, provenance, state, importance, written_by, valid_from, created_at) VALUES ('fact', 'global', 'a new one', 'stated', 'active', 0.6, 'user', 'x', 'x')`).run().lastInsertRowid);
    assert.ok(next > gone, 'ids go on from the highest ever given');

    // What only served the pair judge and the eval is gone, and nothing else of meta.
    assert.deepEqual(after.prepare(`SELECT name FROM sqlite_master WHERE name IN ('notices', 'memory_pairs', 'search_misses')`).all(), []);
    assert.deepEqual(after.prepare(`SELECT key FROM meta WHERE key LIKE 'notice.%' OR key LIKE '%.claude' OR key IN ('dream.repeats_cursor', 'dream.keys_cursor', 'memory.eval')`).all(), []);
    // One memory to a topic is the table's own line from here on.
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'memories_one_topic'`).get().n, 1);
    assert.deepEqual(after.prepare('PRAGMA foreign_key_check').all(), []);
  });

  // And it works: the rule is in the block, the fact is found, the held guess is still asked.
  const block = s.sumo(['prime']).out;
  assert.match(block, /^- m\d+ preference active own words$/m);
  assert.match(block, /we ship on tuesdays, decided and pinned/);
  assert.doesNotMatch(block, /decision active own words|gotcha active/, 'a fact is never in the block');
  assert.match(block, /Ask the user \(then sumo confirm\|reject m\d+\): saved by the model, and not shown to be their words — keep it\? "a guess the shell holds for the user"/);
  assert.match(s.sumo(['search', 'gotcha', 'active', 'words']).out, /\[fact·global·observed\] gotcha active derived words/);
});

test('schema 21: a topic is held once in a scope whatever the kind — where a rule and a fact in force shared one, the newer keeps it and the older is left without, both still in force', () => {
  const s = sandbox();
  s.sumo(['memory', 'status']);
  const file = join(s.home, 'memory.db');
  const db = new DatabaseSync(file);
  // As schema 20 left it: one memory to a topic of a kind.
  db.exec(`DROP INDEX memories_one_topic;
    CREATE UNIQUE INDEX memories_one_topic ON memories(scope, type, topic) WHERE topic IS NOT NULL AND state = 'active' AND type != 'procedure';`);
  const put = db.prepare(`INSERT INTO memories (type, scope, body, topic, provenance, state, importance, written_by, valid_from, created_at) VALUES (?, ?, ?, ?, 'stated', ?, 0.6, 'scribe', 'x', 'x')`);
  const id = (...row) => Number(put.run(...row).lastInsertRowid);
  const rule = id('rule', 'project:slate', 'Slate uses pnpm, never npm.', 'package-manager', 'active');
  const fact = id('fact', 'project:slate', 'Slate moved from pnpm to bun.', 'package-manager', 'active');
  const elsewhere = id('rule', 'global', 'Use pnpm everywhere.', 'package-manager', 'active');
  const past = id('fact', 'project:slate', 'Slate used yarn once.', 'package-manager', 'superseded');
  db.exec('PRAGMA user_version = 20');
  db.close();

  assert.equal(s.sumo(['memory', 'status']).code, 0);
  assert.ok(existsSync(`${file}.pre-v20.bak`), 'a copy of the database as it was is made first');
  const after = new DatabaseSync(file);
  const topic = (n) => after.prepare('SELECT topic, state FROM memories WHERE id = ?').get(n);
  assert.deepEqual({ ...topic(rule) }, { topic: null, state: 'active' }, 'the older: still in force, and found by its words');
  assert.deepEqual({ ...topic(fact) }, { topic: 'package-manager', state: 'active' });
  assert.equal(topic(elsewhere).topic, 'package-manager', 'another scope\'s matter is its own');
  assert.equal(topic(past).topic, 'package-manager', 'what is no longer in force keeps what it was about');
  assert.match(after.prepare(`SELECT sql FROM sqlite_master WHERE name = 'memories_one_topic'`).get().sql, /ON memories\(scope, topic\)/);
  assert.equal(after.prepare('PRAGMA user_version').get().user_version, 21);
  after.close();
});

test('a home with nothing in it is not asked to adopt; one that was opened by the new sumo first never is', () => {
  const s = sandbox();
  database19(join(s.home, 'memory.db')).close();
  assert.doesNotMatch(s.sumo(['memory', 'status']).out, /adopt/);
  const fresh = sandbox();
  fresh.sumo(['add', 'rule', 'always run the linter before a commit']);
  assert.doesNotMatch(fresh.sumo(['memory', 'status']).out, /^adopt/m);
});

test('a step that stops half-way changes nothing: the upgrade is one transaction, and is taken again whole', () => {
  const s = sandbox();
  const db = database19(join(s.home, 'memory.db'));
  const id = oldMemory(db, { type: 'preference', own: true, body: 'always squash before merging' });
  // A table of the name the step builds, left by nobody knows what: the step clears it and goes on.
  db.exec('CREATE TABLE memories_next (id INTEGER PRIMARY KEY)');
  // And a row the new table refuses: the step fails at the copy, after the notices are dropped and the history written.
  db.exec('PRAGMA ignore_check_constraints = ON');
  const bad = Number(db.prepare(`INSERT INTO memories (type, scope, body, provenance, state, importance, written_by, valid_from, created_at) VALUES ('fact', 'global', 'a state nobody knows', 'stated', 'limbo', 0.5, 'user', 'x', 'x')`).run().lastInsertRowid);
  db.close();

  const failed = s.sumo(['memory', 'status']);
  assert.notEqual(failed.code, 0);
  const raw = new DatabaseSync(join(s.home, 'memory.db'));
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 19, 'still at 19');
  assert.equal(raw.prepare('SELECT type FROM memories WHERE id = ?').get(id).type, 'preference');
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM memory_events WHERE op = 'retyped'`).get().n, 0, 'the history written before the failure went with it');
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'notices'`).get().n, 1);
  raw.exec('PRAGMA ignore_check_constraints = ON');
  raw.prepare('DELETE FROM memories WHERE id = ?').run(bad);
  raw.close();

  assert.equal(s.sumo(['memory', 'status']).code, 0);
  s.sql((after) => {
    assert.equal(after.prepare('SELECT type FROM memories WHERE id = ?').get(id).type, 'rule');
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM memory_events WHERE op = 'retyped'`).get().n, 1, 'written once');
  });
});
