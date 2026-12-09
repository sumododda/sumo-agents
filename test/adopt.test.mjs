// `sumo memory adopt`: memory from before there were rules and facts, carried into the new process. The model that
// sorts it is a stand-in; what is decided here is decided by code — which proposals are taken, what of the user's own
// is left alone, that nothing changes without a yes, and that a plan is applied whole or not at all.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { database19, oldMemory } from './fixtures/schema19.mjs';
import { HAS_PTY, sandbox } from './helpers.mjs';

const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

/** What the stand-in answers the nth call of an adoption. */
const willPropose = (s, n, memories) =>
  writeFileSync(join(s.root, `model-answer.json.adopt.${n}`), JSON.stringify({ is_error: false, structured_output: { memories }, usage: { input_tokens: 2000, output_tokens: 900 }, total_cost_usd: 0.01 }));
const keep = (id, action, topic, sentence) => ({ id, action, sentence, topic, into: null, reason: '' });
const merge = (id, into) => ({ id, action: 'merge', sentence: '', topic: '', into, reason: 'says the same' });
const drop = (id, reason) => ({ id, action: 'drop', sentence: '', topic: '', into: null, reason });
const asked = (s) => (existsSync(join(s.root, 'model-saw.json.all')) ? readFileSync(join(s.root, 'model-saw.json.all'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.kind === 'adopt') : []);
const planOf = (out) => /^to take it: sumo memory adopt --apply (.+)$/m.exec(out)?.[1];
const state = (s) => s.sql((db) => db.prepare('SELECT id, type, state, body, topic, superseded_by FROM memories ORDER BY id').all().map((m) => ({ ...m })));

/**
 * A home shaped like the one 0.9.0 left: all five old types, the user's own and what the pass derived, the same thing
 * said twice, a request filed as a fact, a project past its cap, and months of journal. `ids` names them.
 */
function oldHome() {
  const s = sandbox();
  const db = database19(join(s.home, 'memory.db'));
  db.prepare(`INSERT INTO projects (slug, name, path, created_at) VALUES ('slate', 'slate', '/tmp/projects/slate', ?)`).run(ago(120));
  const ids = {
    own: oldMemory(db, { type: 'preference', own: true, body: 'Never add AI attribution to commits or pull requests' }),
    pnpm: oldMemory(db, { type: 'preference', body: 'ok so going forward we use pnpm for everything, never npm, got it', quote: 'we use pnpm for everything, never npm', turn: 3, hits: 4 }),
    pnpmAgain: oldMemory(db, { type: 'preference', body: 'pnpm is the package manager; do not use npm', quote: 'pnpm is the package manager', turn: 9 }),
    docs: oldMemory(db, { type: 'decision', body: 'we decided to move the docs to mkdocs', quote: 'we decided to move the docs to mkdocs', turn: 11 }),
    request: oldMemory(db, { type: 'fact', body: 'fix the login bug in slate before friday', quote: 'fix the login bug in slate', turn: 12 }),
    trap: oldMemory(db, { type: 'gotcha', body: 'the staging db is on port 5433 not 5432, which cost an afternoon', hits: 2 }),
    laptop: oldMemory(db, { type: 'fact', own: true, body: 'my laptop is the m4 air' }),
    workflow: oldMemory(db, { type: 'procedure', own: true, title: 'Before committing', body: '1. lint\n2. test' }),
    scanned: oldMemory(db, { type: 'fact', scope: 'project:slate', scanKey: 'stack', body: 'stack: node 24' }),
  };
  // A project past the cap of fifty facts: fifty-two traps the pass derived, the first two never used and the oldest.
  ids.traps = [];
  for (let i = 0; i < 52; i++) ids.traps.push(oldMemory(db, { type: 'gotcha', scope: 'project:slate', body: `slate trap number ${i}: the cache must be cleared by hand`, at: ago(100 - i), hits: i < 2 ? 0 : 1 }));
  ids.slateOwn = oldMemory(db, { type: 'decision', scope: 'project:slate', own: true, body: 'slate ships on tuesdays' });
  db.prepare(`INSERT INTO sessions (id, harness, started_at) VALUES ('s1', 'sumo', ?)`).run(ago(90));
  const turn = db.prepare(`INSERT INTO user_turns (session_id, ts, text, scribed) VALUES ('s1', ?, ?, 1)`);
  for (let i = 0; i < 6; i++) turn.run(ago(90 - i), `an old turn ${i}`);
  // The pass had read all of them but the last.
  db.prepare(`INSERT INTO extractions (session_id, extractor_version, status, attempts, first_turn, last_turn, started_at, ended_at) VALUES ('s1', 'v0', 'ok', 1, 1, 5, ?, ?)`).run(ago(80), ago(80));
  turn.run(ago(2), 'a turn from this week');
  db.prepare(`INSERT INTO replies (session_id, ts, text) VALUES ('s1', ?, 'an old reply'), ('s1', ?, 'a reply from this week')`).run(ago(89), ago(2));
  db.close();
  // The scopes come in the order they are read: everything first, then the project, forty at a time.
  willPropose(s, 1, [
    keep(ids.own, 'rule', 'ai-attribution', 'Never credit an AI in commits or pull requests.'),
    keep(ids.pnpm, 'rule', 'package-manager', 'Use pnpm for everything, never npm.'),
    merge(ids.pnpmAgain, ids.pnpm),
    keep(ids.docs, 'fact', 'docs-site', 'The docs moved to mkdocs.'),
    drop(ids.request, 'a request for work'),
    keep(ids.trap, 'fact', 'staging-db-port', 'The staging database listens on port 5433, not 5432.'),
    drop(ids.laptop, 'not durable'),
  ]);
  const same = (id, i) => keep(id, 'fact', `slate-cache-${i}`, `slate trap number ${i}: the cache must be cleared by hand`);
  willPropose(s, 2, ids.traps.slice(0, 40).map((id, i) => same(id, i)));
  willPropose(s, 3, [...ids.traps.slice(40).map((id, i) => same(id, 40 + i)), keep(ids.slateOwn, 'rule', 'ship-day', 'slate ships on tuesdays')]);
  return { s, ids };
}

test('the dry run changes nothing: it says what it will spend before it asks, writes memory as it stands and a plan, and prints the drops with their reasons', () => {
  const { s, ids } = oldHome();
  s.sumo(['memory', 'status']);
  const before = state(s);

  const run = s.sumo(['memory', 'adopt']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^asking \w[\w.-]* to read 60 memories in 3 calls — (?:under \$0\.01|about \$\d+\.\d\d); nothing is changed by this\n/, 'the estimate comes first, before any call');
  assert.deepEqual(state(s), before, 'memory is as it was');
  assert.equal(s.sql((db) => db.prepare(`SELECT value FROM meta WHERE key = 'memory.adopt'`).get().value), 'due');
  assert.equal(s.sql((db) => db.prepare('SELECT COUNT(*) AS n FROM user_turns').get().n), 7, 'and so is the journal');

  // Three calls, a scope at a time, each memory shown as what it is.
  const calls = asked(s);
  assert.equal(calls.length, 3);
  assert.match(calls[0].prompt, /^Memories of the user, holding everywhere — propose one entry for each:\n/);
  assert.match(calls[0].prompt, new RegExp(`^\\[m${ids.own}\\] \\(theirs · rule · said 2026-09-01 · never used\\) Never add AI attribution`, 'm'));
  assert.match(calls[0].prompt, new RegExp(`^\\[m${ids.pnpm}\\] \\(derived · rule · said 2026-09-01 · used 4×\\) ok so going forward`, 'm'));
  assert.doesNotMatch(calls[0].prompt, /Before committing|stack: node 24/, 'a workflow and what was read off the project\'s files are not memory to sort');
  assert.match(calls[1].prompt, /^Memories of the project "slate"/);

  assert.match(run.out, /^the plan for 60 memories — nothing has been changed:$/m);
  assert.match(run.out, /^ {2}keep 56: 3 rules, 53 facts \(3 reworded into one clean sentence, 1 moved between rule and fact\)$/m);
  assert.match(run.out, /^ {2}merge 1 · drop 1 · archived by the caps 2$/m);
  assert.match(run.out, /^ {2}yours — typed, confirmed or pinned: 3 memories kept as typed; 2 changes suggested and not taken/m);
  assert.match(run.out, /^ {2}journal: 6 turns and 1 reply older than 30 days would be pruned \(1 of the turns no pass had read\)$/m);
  assert.match(run.out, new RegExp(`^  m${ids.request} "fix the login bug in slate before friday" — a request for work$`, 'm'));
  assert.match(run.out, new RegExp(`^  m${ids.pnpmAgain} "pnpm is the package manager; do not use npm" — said by m${ids.pnpm} `, 'm'));
  // The caps take the least used that a pass derived: the two never shown.
  assert.match(run.out, new RegExp(`^  m${ids.traps[0]} "slate trap number 0[^\\n]*" — slate holds more than 50 facts$`, 'm'));
  assert.match(run.out, new RegExp(`^  m${ids.traps[1]} `, 'm'));
  assert.doesNotMatch(run.out, new RegExp(`^  m${ids.traps[2]} `, 'm'));
  assert.doesNotMatch(run.out, /m4 air.*not durable/, 'what is the user\'s own is not on the drop list');

  // The files: memory as it stood, to read and to restore; and the plan, which says how to edit it.
  const exported = /^memory as it stands, to read: (\S+) · and as a copy: (\S+) /m.exec(run.out);
  assert.match(readFileSync(exported[1], 'utf8'), /- Never add AI attribution to commits or pull requests/);
  assert.ok(existsSync(exported[2]));
  const plan = readFileSync(planOf(run.out), 'utf8');
  assert.match(plan, /^# memory: [0-9a-f]{16}$/m);
  assert.match(plan, /^# A line taken out leaves that memory exactly as it is\./m);
  assert.match(plan, new RegExp(`^keep m${ids.pnpm} rule package-manager \\| Use pnpm for everything, never npm\\.\n#    was: ok so going forward we use pnpm`, 'm'));
  assert.match(plan, new RegExp(`^merge m${ids.pnpmAgain} into m${ids.pnpm}$`, 'm'));
  assert.match(plan, new RegExp(`^drop m${ids.request} \\| a request for work$`, 'm'));
  assert.match(plan, new RegExp(`^archive m${ids.traps[0]} \\| slate holds more than 50 facts$`, 'm'));
  // The user's own: kept as typed, under its own heading — the kind and topic taken, the rewording and the drop only suggested.
  assert.match(plan, new RegExp(`^## Yours, kept as you typed them — 3\nkeep m${ids.own} rule ai-attribution \\| Never add AI attribution to commits or pull requests\n`, 'm'));
  assert.match(plan, new RegExp(`^keep m${ids.laptop} fact - \\| my laptop is the m4 air$`, 'm'));
  assert.match(plan, new RegExp(`^keep m${ids.slateOwn} rule ship-day \\| slate ships on tuesdays$`, 'm'));
  assert.match(plan, new RegExp(`^## Yours, changed — your yes covers every line here — 0\n# Suggested, and not taken[^\\n]*\n# keep m${ids.own} rule ai-attribution \\| Never credit an AI in commits or pull requests\\.\n[^\\n]*\n# drop m${ids.laptop} \\| not durable$`, 'm'));
  assert.equal(readdirSync(join(s.home, 'adopt')).length, 2);
});

test('applying a plan does exactly what it says, once, after a yes: reworded, merged, dropped as an archive, the caps held, the journal pruned — and a plan for memory that has changed is refused', () => {
  const { s, ids } = oldHome();
  const file = planOf(s.sumo(['memory', 'adopt']).out);
  const before = state(s);

  // With nobody to say yes, nothing: it asks first.
  const unasked = s.sumo(['memory', 'adopt', '--apply', file]);
  assert.equal(unasked.code, 2);
  assert.match(unasked.err, /applying a plan rewrites memory, so it asks first — run it in a terminal, or add --yes/);
  assert.deepEqual(state(s), before);

  const run = s.sumo(['memory', 'adopt', '--apply', file, '--yes']);
  assert.equal(run.code, 0, run.err);
  const copy = /^a copy of the database as it was: (\S+) — to undo all of this: sumo backup restore \1$/m.exec(run.out)?.[1];
  assert.ok(copy && existsSync(copy), 'the copy is made first, and the command that puts it back is printed');
  assert.match(run.out, /^adopted: 56 kept \(3 reworded\), 1 merged, 1 dropped, 2 archived by the caps$/m);
  assert.match(run.out, /^journal: 6 turns and 1 reply older than 30 days pruned; from here the weekly tidy keeps it so$/m);

  s.sql((db) => {
    const m = (id) => ({ ...db.prepare('SELECT * FROM memories WHERE id = ?').get(id) });
    const events = (id) => db.prepare('SELECT op, actor, reason FROM memory_events WHERE memory_id = ? ORDER BY id').all(id).map((e) => `${e.op}/${e.actor}/${e.reason}`);
    // Reworded: a new memory in the old one's place, so its history shows what it said — the quote, the day and the use go with it.
    const pnpm = m(m(ids.pnpm).superseded_by);
    assert.equal(m(ids.pnpm).state, 'superseded');
    assert.deepEqual([pnpm.type, pnpm.body, pnpm.topic, pnpm.state, pnpm.source_quote, pnpm.hits, pnpm.derived_by, pnpm.valid_from], ['rule', 'Use pnpm for everything, never npm.', 'package-manager', 'active', 'we use pnpm for everything, never npm', 4, 'v0', '2026-09-01T00:00:00.000Z']);
    assert.ok(events(ids.pnpm).includes(`edited/adopt/by m${pnpm.id}`), 'reworded, not thrown out');
    // Merged: the one left is the reworded one.
    assert.deepEqual([m(ids.pnpmAgain).state, m(ids.pnpmAgain).superseded_by], ['superseded', pnpm.id]);
    // A decision that describes is a fact; a trap is a fact in one clean sentence.
    assert.equal(m(m(ids.docs).superseded_by).body, 'The docs moved to mkdocs.');
    assert.equal(m(m(ids.trap).superseded_by).type, 'fact');
    // Dropped: archived with the reason, never deleted.
    assert.equal(m(ids.request).state, 'archived');
    assert.ok(events(ids.request).includes('archived/adopt/adopt: a request for work'));
    // The user's own: as typed, filed under what it is — its row, no new one.
    assert.deepEqual([m(ids.own).state, m(ids.own).body, m(ids.own).type, m(ids.own).topic, m(ids.own).derived_by], ['active', 'Never add AI attribution to commits or pull requests', 'rule', 'ai-attribution', null]);
    assert.deepEqual([m(ids.laptop).state, m(ids.laptop).body], ['active', 'my laptop is the m4 air'], 'the drop was only suggested');
    assert.deepEqual([m(ids.slateOwn).type, m(ids.slateOwn).state], ['rule', 'active']);
    assert.ok(events(ids.slateOwn).includes('retyped/adopt/was fact'));
    // The caps: the two never used are put away as a full scope puts one away, and the project holds fifty.
    assert.deepEqual([m(ids.traps[0]).state, m(ids.traps[1]).state, m(ids.traps[2]).state], ['archived', 'archived', 'active']);
    assert.ok(events(ids.traps[0]).includes('archived/adopt/full'));
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE scope = 'project:slate' AND type = 'fact' AND state = 'active' AND scan_key IS NULL`).get().n, 50);
    assert.equal(m(ids.traps[5]).topic, 'slate-cache-5', 'kept in its own words, it keeps its row and gains its topic');
    // Kept by their yes, it is wanted as of now: the next tidy does not put away for its age what was just kept.
    assert.ok(m(ids.traps[5]).last_hit_at > m(ids.traps[5]).created_at && pnpm.last_hit_at === m(ids.traps[5]).last_hit_at);
    // Not memory to sort: untouched.
    assert.deepEqual([m(ids.workflow).state, m(ids.scanned).state], ['active', 'active']);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_turns').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM replies').get().n, 1);
    assert.notEqual(db.prepare(`SELECT value FROM meta WHERE key = 'memory.adopt'`).get().value, 'due');
  });
  assert.doesNotMatch(s.sumo(['memory', 'status']).out, /^adopt/m);
  // What was dropped is found when asked for, and nowhere else; the user brings it back.
  assert.match(s.sumo(['search', 'login', 'bug']).out, /^nothing in memory for: login bug\n1 archived holds these words: --archived\n$/);
  assert.match(s.sumo(['search', 'login', 'bug', '--archived']).out, new RegExp(`^m${ids.request} \\[fact·global·stated·archived\\] fix the login bug`));
  assert.equal(s.sql((db) => db.prepare('SELECT state FROM memories WHERE id = ?').get(ids.request).state), 'archived', 'dropped by the user\'s yes, it is not brought back by being found');
  assert.match(s.sumo(['show', `m${ids.request}`]).out, /^archived: adopt: a request for work — sumo confirm m\d+ brings it back$/m);
  assert.match(s.sumo(['confirm', `m${ids.request}`]).out, /^brought back m\d+ \[fact·global·stated\] fix the login bug/);

  // The same plan again: memory is not what it was written for.
  const again = s.sumo(['memory', 'adopt', '--apply', file, '--yes']);
  assert.equal(again.code, 1);
  assert.match(again.err, /memory has changed since this plan was made, so it is not applied[^\n]*Make it again: sumo memory adopt/);
});

test('the plan is the user\'s to edit: a line taken out keeps that memory as it is, and a line that is wrong refuses the whole plan', () => {
  const { s, ids } = oldHome();
  const file = planOf(s.sumo(['memory', 'adopt']).out);
  const plan = readFileSync(file, 'utf8');
  const before = state(s);

  // A sentence over a line's length, a memory that is not there, a merge into one the plan drops: each named, nothing applied.
  writeFileSync(file, plan
    .replace(`keep m${ids.docs} fact docs-site | The docs moved to mkdocs.`, `keep m${ids.docs} fact docs-site | ${'The docs moved. '.repeat(20)}`)
    .replace(`merge m${ids.pnpmAgain} into m${ids.pnpm}`, `merge m${ids.pnpmAgain} into m${ids.request}\ndrop m9999 | no such memory\nforget everything`));
  const wrong = s.sumo(['memory', 'adopt', '--apply', file, '--yes']);
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /the plan is not applied — nothing was changed:/);
  assert.match(wrong.err, /line \d+: the sentence is over 200 characters — a memory is one sentence — keep m\d+ fact docs-site/);
  assert.match(wrong.err, /line \d+: m9999 is not a rule or fact in force — drop m9999/);
  assert.match(wrong.err, /line \d+: not a line of a plan \(keep, merge, drop or archive\) — forget everything/);
  assert.match(wrong.err, new RegExp(`m${ids.pnpmAgain} merges into m${ids.request}, which is not a memory this plan keeps`));
  assert.deepEqual(state(s), before);
  assert.equal(readdirSync(join(s.home, 'backups')).length, 1, 'no copy is made for a plan that is refused: only the dry run\'s');

  // The drop taken out: that memory stays, exactly as it is.
  writeFileSync(file, plan.replace(`drop m${ids.request} | a request for work\n`, ''));
  const run = s.sumo(['memory', 'adopt', '--apply', file, '--yes']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^adopted: 56 kept \(3 reworded\), 1 merged, 0 dropped, 2 archived by the caps$/m);
  assert.deepEqual({ ...s.sql((db) => db.prepare('SELECT type, state, body, topic FROM memories WHERE id = ?').get(ids.request)) }, { type: 'fact', state: 'active', body: 'fix the login bug in slate before friday', topic: null });
});

test('what the user typed, confirmed or pinned is changed only under its own heading — in both directions', () => {
  const { s, ids } = oldHome();
  const file = planOf(s.sumo(['memory', 'adopt']).out);
  const plan = readFileSync(file, 'utf8');
  const before = state(s);
  const ownKeep = `keep m${ids.laptop} fact - | my laptop is the m4 air\n`;

  // Among the other drops, a drop of the user's own refuses the plan; so does rewording it there.
  for (const line of [`drop m${ids.laptop} | not durable\n`, `keep m${ids.laptop} fact - | The laptop is an M4 Air.\n`, `merge m${ids.laptop} into m${ids.trap}\n`]) {
    writeFileSync(file, plan.replace(ownKeep, '').replace('## Drop', `${line}## Drop`));
    const refused = s.sumo(['memory', 'adopt', '--apply', file, '--yes']);
    assert.equal(refused.code, 1, line);
    assert.match(refused.err, new RegExp(`line \\d+: m${ids.laptop} is yours — typed, confirmed or pinned — and is changed only under "Yours, changed"`));
    assert.deepEqual(state(s), before);
  }

  // Moved under the heading, the same lines are the user's own choice: asked about in full, then done.
  writeFileSync(file, plan.replace(ownKeep, '').replace(`# drop m${ids.laptop} | not durable`, `drop m${ids.laptop} | not durable`).replace(`keep m${ids.own} rule ai-attribution | Never add AI attribution to commits or pull requests\n`, '').replace(`# keep m${ids.own} rule`, `keep m${ids.own} rule`));
  if (HAS_PTY) {
    const no = s.typed(['memory', 'adopt', '--apply', file], 'y', 'Type yes to apply:');
    assert.match(no.out, new RegExp(`of your own, 2 changed:\n    m${ids.own} "Never add AI attribution to commits or pull requests" — reworded: "Never credit an AI in commits or pull requests\\."\n    m${ids.laptop} "my laptop is the m4 air" — dropped: not durable`), 'the question shows every change to what is theirs, whole');
    assert.match(no.out, /journal: 6 turns and 1 reply older than 30 days pruned \(1 of the turns no pass had read\)/);
    assert.match(no.out, /nothing was changed/, 'a y is not the yes that was asked for');
    assert.deepEqual(state(s), before);
    const yes = s.typed(['memory', 'adopt', '--apply', file], 'yes', 'Type yes to apply:');
    assert.equal(yes.code, 0, yes.out);
  } else assert.equal(s.sumo(['memory', 'adopt', '--apply', file, '--yes']).code, 0);
  s.sql((db) => {
    assert.equal(db.prepare('SELECT state FROM memories WHERE id = ?').get(ids.laptop).state, 'archived');
    const reworded = db.prepare('SELECT * FROM memories WHERE id = (SELECT superseded_by FROM memories WHERE id = ?)').get(ids.own);
    assert.deepEqual([reworded.body, reworded.derived_by, reworded.provenance, reworded.state], ['Never credit an AI in commits or pull requests.', null, 'stated', 'active'], 'reworded by their own yes, it is still theirs');
  });
});

test('an answer that is wrong is refused whole, asked again with what was wrong, and then its memories are kept as they are', () => {
  const { s, ids } = oldHome();
  // No entry for one memory, a merge into a dropped one, a sentence of two lines, two kept ones on one topic.
  const bad = [
    keep(ids.own, 'rule', 'ai-attribution', 'Never credit an AI.'),
    keep(ids.pnpm, 'rule', 'package-manager', 'Use pnpm.\nNever npm.'),
    merge(ids.pnpmAgain, ids.request),
    keep(ids.docs, 'fact', 'package-manager', 'The docs moved to mkdocs.'),
    drop(ids.request, ''),
    keep(9999, 'fact', 'nothing', 'Not a memory shown.'),
    keep(ids.laptop, 'fact', 'Laptop!', 'The laptop is an M4 Air.'),
  ];
  writeFileSync(join(s.root, 'model-answer.json.adopt.1'), JSON.stringify({ is_error: false, structured_output: { memories: bad }, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 }));
  // The second try of the first batch is the second call: wrong again. The project's two batches follow.
  writeFileSync(join(s.root, 'model-answer.json.adopt.2'), readFileSync(join(s.root, 'model-answer.json.adopt.1')));
  const same = (id, i) => keep(id, 'fact', `slate-cache-${i}`, `slate trap number ${i}: the cache must be cleared by hand`);
  willPropose(s, 3, ids.traps.slice(0, 40).map((id, i) => same(id, i)));
  willPropose(s, 4, [...ids.traps.slice(40).map((id, i) => same(id, 40 + i)), keep(ids.slateOwn, 'rule', 'ship-day', 'slate ships on tuesdays')]);

  const run = s.sumo(['memory', 'adopt']);
  assert.equal(run.code, 0, run.err);
  const calls = asked(s);
  assert.equal(calls.length, 4);
  for (const problem of [`m9999 is not one of the memories shown`, `m${ids.trap} has no entry`, 'the sentence runs over a line break', `m${ids.pnpmAgain} merges into m${ids.request}, which is itself dropped`, `m${ids.docs} and m${ids.pnpm} share the topic package-manager`, `m${ids.request} is dropped without a reason`, '"Laptop!" is no topic']) {
    assert.ok(calls[1].prompt.includes(problem), `told what to mend: ${problem}`);
  }
  assert.match(run.out, /^ {2}not proposed for 7 memories of global \(m1…m7\), kept as they are — the answer was refused: /m);
  const plan = readFileSync(planOf(run.out), 'utf8');
  assert.match(plan, new RegExp(`^keep m${ids.request} fact - \\| fix the login bug in slate before friday$`, 'm'), 'as it is: its kind, no topic, its own words');
  assert.doesNotMatch(plan, /^(?:drop|merge) /m);
  assert.equal(s.sql((db) => db.prepare(`SELECT COUNT(*) AS n FROM model_runs WHERE kind = 'scribe' AND note LIKE 'adopt:%' AND ok = 0`).get().n), 2, 'each refused answer is a failed call in the ledger');
});

test('adopting is the user\'s: refused from the model\'s shell; and with the memory pass off no model is asked — the plan keeps every memory, and only the caps and the journal apply', () => {
  const { s, ids } = oldHome();
  for (const extraEnv of [{ SUMO_TOOL: '1' }, { CLAUDECODE: '1' }]) {
    const refused = s.sumo(['memory', 'adopt'], { extraEnv });
    assert.equal(refused.code, 1);
    assert.match(refused.err, /adopting memory is the user's to do: they run sumo memory adopt themselves/);
    assert.equal(s.sumo(['memory', 'adopt', '--apply', 'x', '--yes'], { extraEnv }).code, 1);
  }
  assert.equal(asked(s).length, 0);

  s.sql((db) => db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('config.memory.model', 'off')`).run());
  const run = s.sumo(['memory', 'adopt']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^the memory pass is off \(memory\.model\): no model is asked, and the plan keeps every memory as it is — only the caps and the journal's 30 days apply\n/);
  assert.equal(asked(s).length, 0);
  assert.match(run.out, /^ {2}keep 57: 3 rules, 54 facts \(0 reworded into one clean sentence, 0 moved between rule and fact\)$/m);
  assert.match(run.out, /^ {2}merge 0 · drop 0 · archived by the caps 3$/m);
  assert.doesNotMatch(run.out, /^spent:/m);
  assert.equal(s.sumo(['memory', 'adopt', '--apply', planOf(run.out), '--yes']).code, 0);
  assert.equal(s.sql((db) => db.prepare('SELECT state FROM memories WHERE id = ?').get(ids.request).state), 'active');
});
