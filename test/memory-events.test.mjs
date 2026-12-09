// Every change of a memory's state leaves one line of history, and what the user made theirs is never an extractor's.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../src/db.mjs';
import { add, archive, archiveUnused, confirm, forget, get, reject, relabel, revive, supersede } from '../src/memory.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const NOW = '2026-11-18T12:00:00.000Z';
const LATER = '2026-11-19T12:00:00.000Z';

async function withDb(fn) {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      await fn(db);
    } finally {
      db.close();
    }
  });
}

const events = (db, id) => db.prepare('SELECT ts, op, actor, run_id, reason FROM memory_events WHERE memory_id = ? ORDER BY id').all(id).map((e) => ({ ...e }));
/** A pass's row, as the extractor writes one before it files anything. */
function run(db) {
  db.prepare(`INSERT INTO sessions (id, harness, started_at) VALUES ('s1', 'sumo', ?)`).run(NOW);
  return Number(db.prepare(`INSERT INTO extractions (session_id, extractor_version, status, attempts, started_at) VALUES ('s1', 'x1', 'running', 1, ?)`).run(NOW).lastInsertRowid);
}

test('a memory the user said to remember is primary, and its history starts with who wrote it', async () => {
  await withDb((db) => {
    const { memory } = add(db, { type: 'rule', body: 'never push to main', now: NOW });
    assert.equal(memory.derived_by, null);
    assert.deepEqual(events(db, memory.id), [{ ts: NOW, op: 'added', actor: 'chat-model', run_id: null, reason: null }]);
  });
});

test('a memory an extractor drew from the journal carries its version and the pass that filed it', async () => {
  await withDb((db) => {
    const runId = run(db);
    const { memory } = add(db, { type: 'fact', body: 'simba deploys from the release branch', writtenBy: 'scribe', derivedBy: 'x1', runId, now: NOW });
    assert.equal(memory.derived_by, 'x1');
    assert.deepEqual(events(db, memory.id), [{ ts: NOW, op: 'added', actor: 'scribe', run_id: runId, reason: null }]);
  });
});

test('replacing a memory is one line in the old one\'s history, naming what replaced it — whether it is added in its place or linked after', async () => {
  await withDb((db) => {
    const runId = run(db);
    const old = add(db, { type: 'fact', body: 'simba uses bun', now: NOW }).memory;
    const next = add(db, { type: 'fact', body: 'simba uses pnpm', writtenBy: 'scribe', derivedBy: 'x1', runId, supersedes: old.id, now: LATER }).memory;
    assert.deepEqual(events(db, old.id).at(-1), { ts: LATER, op: 'superseded', actor: 'scribe', run_id: runId, reason: `by m${next.id}` });

    const a = add(db, { type: 'rule', body: 'tabs in go files', now: NOW }).memory;
    const b = add(db, { type: 'rule', body: 'gofmt decides the indentation', now: NOW }).memory;
    supersede(db, a.id, b.id, LATER, { actor: 'user' });
    assert.deepEqual(events(db, a.id).map((e) => [e.op, e.actor, e.reason]), [['added', 'chat-model', null], ['superseded', 'user', `by m${b.id}`]]);
    supersede(db, b.id, next.id, LATER);
    assert.equal(events(db, b.id).at(-1).actor, 'sumo', 'nobody named: sumo did it');
  });
});

test('forgetting is one line, by whoever the caller says; forgetting it twice adds none', async () => {
  await withDb((db) => {
    const { memory } = add(db, { type: 'fact', body: 'the staging box is the mac mini', now: NOW });
    forget(db, memory.id, { now: LATER, actor: 'user' });
    forget(db, memory.id, { now: LATER, actor: 'user' });
    assert.deepEqual(events(db, memory.id).slice(1), [{ ts: LATER, op: 'forgotten', actor: 'user', run_id: null, reason: null }]);
  });
});

test('a purge leaves a line that it happened and none of the words', async () => {
  await withDb((db) => {
    const { memory } = add(db, { type: 'fact', body: 'the door code is zq7hunter2vault', now: NOW });
    forget(db, memory.id, { purge: true, now: LATER, actor: 'user' });
    const kept = events(db, memory.id);
    assert.deepEqual(kept.map((e) => e.op), ['added', 'purged']);
    assert.doesNotMatch(JSON.stringify(kept), /zq7hunter2vault|door/);
  });
});

test('a memory the user confirms becomes theirs: active, stated, primary — and a rejected one says who rejected it', async () => {
  await withDb((db) => {
    const held = add(db, { type: 'fact', body: 'the vendor api allows ten requests a minute', heldFor: 'outside', writtenBy: 'scribe', derivedBy: 'x1', now: NOW }).memory;
    assert.equal(held.state, 'unconfirmed');
    const yes = confirm(db, held.id, { now: LATER });
    assert.deepEqual([yes.state, yes.provenance, yes.derived_by], ['active', 'stated', null]);
    assert.deepEqual(events(db, held.id).at(-1), { ts: LATER, op: 'confirmed', actor: 'user', run_id: null, reason: null });

    const other = add(db, { type: 'fact', body: 'the vendor sandbox resets nightly', heldFor: 'outside', writtenBy: 'scribe', derivedBy: 'x1', now: NOW }).memory;
    reject(db, other.id, LATER, { actor: 'user' });
    assert.equal(get(db, other.id).derived_by, 'x1', 'a rejected one stays what it was');
    assert.deepEqual(events(db, other.id).at(-1), { ts: LATER, op: 'rejected', actor: 'user', run_id: null, reason: null });
  });
});

test('a fact put away for never being shown says so in its history, as sumo\'s doing and not the user\'s — and so does its coming back', async () => {
  await withDb((db) => {
    const old = add(db, { type: 'fact', body: 'the linter chokes on generated files', provenance: 'observed', writtenBy: 'worker', derivedBy: 'worker', now: '2026-09-01T00:00:00.000Z' }).memory;
    assert.equal(archiveUnused(db, NOW), 1);
    assert.deepEqual([get(db, old.id).state, get(db, old.id).invalid_at], ['archived', NOW]);
    assert.deepEqual(events(db, old.id).at(-1), { ts: NOW, op: 'archived', actor: 'sumo', run_id: null, reason: 'unused' });
    assert.equal(archiveUnused(db, NOW), 0, 'and once is all');

    const back = revive(db, old.id, { actor: 'user', now: LATER });
    assert.deepEqual([back.state, back.invalid_at, back.last_hit_at], ['active', null, LATER], 'in force again, and used as of now: it is not put away again tomorrow');
    assert.deepEqual(events(db, old.id).at(-1), { ts: LATER, op: 'revived', actor: 'user', run_id: null, reason: null });
    assert.throws(() => revive(db, old.id), /m\d+ is active — only an archived memory is brought back/);

    // Put away with a reason of the user's, the reason is what its history keeps.
    archive(db, old.id, { reason: 'adopt: stale', actor: 'adopt', now: LATER });
    assert.deepEqual(events(db, old.id).at(-1), { ts: LATER, op: 'archived', actor: 'adopt', run_id: null, reason: 'adopt: stale' });
    assert.throws(() => archive(db, old.id, { reason: 'unused' }), /m\d+ is archived — only an active memory can be archived/);
  });
});

test('a memory filed under the other kind keeps its row and its words, and its history says what it was; filed as it is, nothing is written', async () => {
  await withDb((db) => {
    const { memory } = add(db, { type: 'fact', body: 'we ship on tuesdays', now: NOW });
    assert.equal(relabel(db, memory.id, { type: 'fact', actor: 'adopt', now: LATER }).type, 'fact');
    assert.equal(events(db, memory.id).length, 1, 'as it already is: no line');
    const rule = relabel(db, memory.id, { type: 'rule', topic: 'ship-day', actor: 'adopt', now: LATER });
    assert.deepEqual([rule.id, rule.type, rule.topic, rule.body, rule.importance], [memory.id, 'rule', 'ship-day', 'we ship on tuesdays', 0.8]);
    assert.deepEqual(events(db, memory.id).at(-1), { ts: LATER, op: 'retyped', actor: 'adopt', run_id: null, reason: 'was fact' });
    // A topic of none leaves the one it has; a workflow is not a kind to file a memory under.
    assert.equal(relabel(db, memory.id, { type: 'fact', actor: 'adopt', now: LATER }).topic, 'ship-day');
    assert.throws(() => relabel(db, memory.id, { type: 'procedure' }), /is filed as a rule or a fact/);
  });
});
