// A rule loaded into a session is counted once as shown, a search can be held to a time, and no pass can rewrite
// memory wholesale.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyOps } from '../src/apply.mjs';
import { openDb } from '../src/db.mjs';
import { add } from '../src/memory.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';
import { sandbox } from './helpers.mjs';

const NOW = '2026-10-25T12:00:00.000Z';
const at = (day) => `${day}T09:00:00.000Z`;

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

test('a rule handed to a session is counted once as shown, however many sessions load it — by the block, or by its project\'s card; a fact is on neither and is not counted', () => {
  const s = sandbox();
  s.addProject('simba', 'simba');
  s.sumo(['add', 'fact', 'deploys go to the staging cluster first', '--project', 'simba']);
  s.sumo(['add', 'rule', 'keep answers short']);
  s.sumo(['add', 'rule', 'tag every simba release', '--project', 'simba']);
  s.sumo(['add', 'rule', 'never push to main', '--pin']);
  const use = (id) => s.sql((db) => ({ ...db.prepare('SELECT hits, last_hit_at FROM memories WHERE id = ?').get(id) }));
  assert.deepEqual(use(2), { hits: 0, last_hit_at: null });

  const block = s.hook('session-start', { session_id: 'sess-u', source: 'startup', cwd: s.root }).out;
  assert.match(block, /^- m4 never push to main\n- m2 keep answers short$/m, 'pinned first, then in the order they were said');
  assert.equal(use(2).hits, 1);
  assert.ok(Date.parse(use(2).last_hit_at) > 0, 'when it was first loaded is kept');
  assert.equal(use(3).hits, 0, 'another project\'s rule was not in this block');

  const shown = s.hook('prompt', { session_id: 'sess-u', prompt: 'ship the simba release', cwd: s.root });
  assert.match(shown.out, /^rules — they hold for all work here:\n- m3 tag every simba release$/m);
  assert.doesNotMatch(shown.out, /staging cluster/, 'a fact is looked up, never put on the card');
  assert.deepEqual([use(3).hits, use(1).hits], [1, 0]);

  // Loaded again and again, it is still counted once: being in every block is not being used more.
  const first = use(2).last_hit_at;
  s.hook('session-start', { session_id: 'sess-v', source: 'startup', cwd: s.root });
  s.hook('prompt', { session_id: 'sess-v', prompt: 'and tag simba too', cwd: s.root });
  assert.deepEqual([use(2), use(3).hits], [{ hits: 1, last_hit_at: first }, 1]);
});

test('search can be held to what was said or changed since a day, or before one', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'the deploy script lives in ops/deploy.sh']);
  s.sumo(['add', 'fact', 'the deploy target is the staging cluster']);
  s.sumo(['add', 'fact', 'the deploy needs the VPN up']);
  const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString();
  const dayOf = (n) => daysAgo(n).slice(0, 10);
  s.sql((db) => {
    const set = db.prepare('UPDATE memories SET created_at = ?, valid_from = ? WHERE id = ?');
    set.run(daysAgo(200), daysAgo(200), 1);
    set.run(daysAgo(20), daysAgo(20), 2);
    set.run(daysAgo(2), daysAgo(2), 3);
  });
  const ids = (run) => {
    assert.equal(run.code, 0, run.err);
    return [...run.out.matchAll(/^m(\d+) /gm)].map((m) => Number(m[1])).sort((a, b) => a - b);
  };

  assert.deepEqual(ids(s.sumo(['search', 'deploy'])), [1, 2, 3]);
  assert.deepEqual(ids(s.sumo(['search', 'deploy', '--since', '7d'])), [3]);
  assert.deepEqual(ids(s.sumo(['search', 'deploy', '--since', '30d'])), [2, 3]);
  assert.deepEqual(ids(s.sumo(['search', 'deploy', '--since', dayOf(20)])), [2, 3]);
  assert.deepEqual(ids(s.sumo(['search', 'deploy', '--before', dayOf(100)])), [1]);
  assert.deepEqual(ids(s.sumo(['search', 'deploy', '--since', dayOf(200), '--before', dayOf(199)])), [1], 'the day named by --since is in, the day named by --before is not');
  assert.match(s.sumo(['search', 'deploy', '--since', dayOf(199), '--before', dayOf(198)]).out, /^nothing in memory for: deploy/);

  // Replacing a memory changes it: retired today, it was last changed today, whenever it was first said.
  s.sumo(['add', 'fact', 'the deploy script lives in ops/release.sh', '--supersedes', 'm1']);
  assert.deepEqual(ids(s.sumo(['search', 'deploy', '--since', '7d'])), [3, 4]);
  assert.deepEqual(ids(s.sumo(['search', 'deploy', '--since', '7d', '--all'])), [1, 3, 4]);

  for (const [flag, value, why] of [
    ['--since', 'yesterday', /--since takes a day \(YYYY-MM-DD\) or a number of days back \(7d\)/],
    ['--since', '2026-02-30', /--since takes a day/],
    ['--since', '0d', /--since takes a day/],
    ['--before', '7d', /--before takes a day \(YYYY-MM-DD\)/],
    ['--before', '10/01/2026', /--before takes a day/],
  ]) {
    const run = s.sumo(['search', 'deploy', flag, value]);
    assert.equal(run.code, 2, `${flag} ${value}`);
    assert.match(run.err, why);
  }
  // The journal is held to a time the same way: a turn typed today is since a week ago, and not before today.
  s.hook('prompt', { session_id: 'one', prompt: 'the deploy went out late on friday' });
  assert.match(s.sumo(['search', 'deploy', '--turns', '--since', '7d']).out, /^t1 \[you said\] the deploy went out late on friday · /);
  assert.match(s.sumo(['search', 'deploy', '--turns', '--before', dayOf(0)]).out, /^nothing in the journal for: deploy/);
  assert.match(s.sumo(['search', '--help']).out, /\[--since <YYYY-MM-DD\|Nd>\] \[--before <YYYY-MM-DD>\]/);
  assert.match(s.sumo(['help', 'search']).out, /sumo search <query> .*\[--since <YYYY-MM-DD\|Nd>\] \[--before <YYYY-MM-DD>\]/);
});

const TOOLS = ['eslint', 'prettier', 'vitest', 'webpack', 'rollup', 'docker', 'podman', 'terraform', 'pulumi', 'bazel', 'gradle', 'maven'];

/**
 * A global memory with `filler` unrelated memories beside it and one rule per tool, each on a topic of its own and
 * derived by a pass — only such a memory is a pass's to rewrite — and, for each tool, the user's turn that says the
 * matter anew, with the pass's operation for it: the same topic, so it takes the memory's place.
 */
function rewriteOf(db, { filler, tools }) {
  for (let i = 0; i < filler; i++) add(db, { type: 'fact', body: `unrelated fact number ${i} about item${i}`, now: at('2026-09-01') });
  const turns = new Map();
  const ops = tools.map((tool, i) => {
    add(db, { type: 'rule', body: `Pin ${tool} at major version one.`, topic: `${tool}-version`, derivedBy: 'old00000', now: at('2026-09-01') });
    const turn = { id: 1000 + i, session_id: 'side-by-side', text: `pin ${tool} at major version two` };
    turns.set(turn.id, turn);
    return { op: 'add', kind: 'rule', scope: 'global', topic: `${tool}-version`, sentence: `Pin ${tool} at major version two.`, turn: turn.id, quote: `pin ${tool} at major version two`, keys: [] };
  });
  return { ops, turns };
}

const active = (db) => db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE state = 'active'`).get().n;
const rewritten = (db) => db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE state = 'superseded'`).get().n;

test('a pass rewrites a few memories at a time, never more than ten: past that none is rewritten, and what the user said is kept beside what it would have replaced', async () => {
  await withDb((db) => {
    // Eleven of 51: under a quarter, but more than ten at once.
    const { ops, turns } = rewriteOf(db, { filler: 40, tools: TOOLS.slice(0, 11) });
    const before = active(db);

    const { applied, dropped, refused } = applyOps(db, ops, { source: 'scribe', turns, now: NOW });
    assert.equal(refused, 'this pass would rewrite 11 memories at once, more than 10: a rewrite that wide is not taken from a model');
    assert.deepEqual(dropped, []);
    assert.equal(applied.length, 11);
    assert.match(applied[0], /^saved m\d+ \[rule·global·stated\] Pin eslint at major version two\. — m41 is left as it is: this pass would rewrite 11 memories at once, more than 10: a rewrite that wide is not taken from a model$/);
    assert.equal(active(db), before + 11, 'nothing the user said was lost');
    assert.equal(rewritten(db), 0, 'and nothing was retired: the first try was undone whole');
  });
});

test('no more than a quarter of the memories in a scope are rewritten at once; what rewrites nothing does not count, and one rewrite is never too many', async () => {
  await withDb((db) => {
    // Four of 12 in global: a third.
    const { ops, turns } = rewriteOf(db, { filler: 8, tools: TOOLS.slice(0, 4) });
    const { applied, dropped, refused } = applyOps(db, ops, { source: 'scribe', turns, now: NOW });
    assert.equal(refused, 'this pass would rewrite 4 of the 12 memories in global, more than a quarter: a rewrite that wide is not taken from a model');
    assert.deepEqual(dropped, []);
    assert.equal(applied.length, 4);
    assert.deepEqual([rewritten(db), active(db)], [0, 16]);
  });

  await withDb((db) => {
    // Ten of 50 are rewritten, under both bounds; an eleventh statement nobody said is dropped, rewrites nothing and is not counted.
    const { ops, turns } = rewriteOf(db, { filler: 39, tools: TOOLS.slice(0, 11) });
    ops[10].quote = 'words the user never typed';
    const { applied, dropped, refused } = applyOps(db, ops, { source: 'scribe', turns, now: NOW });
    assert.equal(refused, null);
    assert.deepEqual(dropped, ["add: not the user's words, not kept — the user never typed the quoted words in the turn it names"]);
    assert.equal(applied.length, 10);
    assert.match(applied[0], /^saved m\d+ \[rule·global·stated\] Pin eslint at major version two\. — it rewrites m40$/);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE state = 'unconfirmed'`).get().n, 0, 'nothing is held as a guess');
    assert.deepEqual([rewritten(db), active(db)], [10, 50], 'one memory left to a matter');
  });

  await withDb((db) => {
    // One of three is a third, but one rewrite is never a rewrite of memory: a small scope can still have a memory replaced.
    const { ops, turns } = rewriteOf(db, { filler: 2, tools: TOOLS.slice(0, 1) });
    assert.deepEqual(applyOps(db, ops, { source: 'scribe', turns, now: NOW }).dropped, []);
    assert.equal(rewritten(db), 1);
  });
});

test('a refused rewrite is said where the pass says what it did, and written to its log', () => {
  const s = sandbox();
  for (const [rule, topic] of [['use tabs for indentation', 'indentation'], ['write commit messages in the present tense', 'commit-tense'], ['keep pull request descriptions short', 'pr-descriptions'], ['run the linter before every commit', 'lint-before-commit']]) s.sumo(['add', 'rule', rule, '--topic', topic]);
  // Filed by a pass, last month: what a pass may rewrite, were it not so many at once.
  s.sql((db) => db.prepare(`UPDATE memories SET derived_by = 'old00000', valid_from = ?`).run(new Date(Date.now() - 30 * 86_400_000).toISOString()));
  s.hook('prompt', { session_id: 'one', prompt: 'from now on use two spaces for indentation' });
  s.hook('prompt', { session_id: 'one', prompt: 'commit messages go in the past tense from now on' });
  s.hook('session-end', { session_id: 'one', reason: 'other' });
  s.modelWillSay([
    { op: 'add', kind: 'rule', scope: 'global', topic: 'indentation', sentence: 'Use two spaces for indentation.', turn: 1, quote: 'use two spaces for indentation', keys: [] },
    { op: 'add', kind: 'rule', scope: 'global', topic: 'commit-tense', sentence: 'Commit messages go in the past tense.', turn: 2, quote: 'in the past tense from now on', keys: [] },
  ]);

  const run = s.sumo(['memory', 'run']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^ {2}saved m5 \[rule·global·stated\] Use two spaces for indentation\. — m1 is left as it is: this pass would rewrite 2 of the 4 memories in global, more than a quarter/m);
  assert.match(run.out, /^ {2}saved m6 [^\n]* — m2 is left as it is/m);
  assert.deepEqual(s.sql((db) => db.prepare(`SELECT id FROM memories WHERE state = 'active' ORDER BY id`).all().map((r) => r.id)), [1, 2, 3, 4, 5, 6], 'nothing was retired, and nothing the user said was lost');
  assert.match(readFileSync(join(s.home, 'logs', 'scribe.log'), 'utf8'), /nothing rewritten — this pass would rewrite 2 of the 4 memories in global/);
});

test('a pass says exactly which memories it wrote — not one already there, not one it dropped, not one a refused rewrite undid — so what it learned can be held by id', async () => {
  await withDb((db) => {
    const there = add(db, { type: 'fact', body: 'the build cache lives in /tmp/cache', now: NOW }).memory.id;
    const worker = applyOps(db, [
      { op: 'gotcha', scope: 'global', body: 'the vendor api allows ten requests a minute' },
      { op: 'gotcha', scope: 'global', body: 'the build cache lives in /tmp/cache' },
      { op: 'add', kind: 'fact', sentence: 'not a worker operation' },
    ], { source: 'worker', turns: new Map(), now: NOW });
    const made = db.prepare(`SELECT * FROM memories WHERE body = 'the vendor api allows ten requests a minute'`).get();
    assert.deepEqual(worker.written, [made.id], 'the new one only: the repeat and the refused operation wrote nothing');
    assert.ok(!worker.written.includes(there));
    assert.deepEqual([made.type, made.provenance, made.derived_by], ['fact', 'observed', 'worker'], 'a trap a job met is a fact, observed, never something the user said');
    assert.deepEqual(worker.dropped, [`gotcha: already known as m${there}`, 'add: operation "add" is not allowed from worker']);

    // A too-wide rewrite is undone and tried again with nothing rewritten: what that second try filed is what was written.
    const { ops, turns } = rewriteOf(db, { filler: 40, tools: TOOLS.slice(0, 11) });
    const from = db.prepare('SELECT MAX(id) AS id FROM memories').get().id;
    const wide = applyOps(db, ops, { source: 'scribe', turns, now: NOW });
    assert.deepEqual(wide.written, db.prepare(`SELECT id FROM memories WHERE id > ? AND state = 'active' ORDER BY id`).all(from).map((m) => m.id));
    assert.equal(wide.written.length, 11);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE id > ?').get(from).n, 11, 'the first try left no row behind');
    assert.deepEqual(applyOps(db, 'not a list', { source: 'worker', turns: new Map(), now: NOW }).written, []);
  });
});
