// Memory's two kinds and its size: what the rules let a pass file, what takes whose place, what a full scope does,
// what is put away and how it comes back. The pass's model is a file of operations; everything here is code's decision.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sandbox } from './helpers.mjs';

const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

/** A home with a project and one conversation: `turns` are what the user typed, in order, as t1, t2, … */
function home(turns = []) {
  const s = sandbox();
  s.addProject('slate');
  s.sql((db) => {
    db.prepare(`INSERT INTO sessions (id, harness, started_at) VALUES ('s1', 'sumo', ?)`).run(ago(1));
    const put = db.prepare(`INSERT INTO user_turns (session_id, ts, text) VALUES ('s1', ?, ?)`);
    turns.forEach((text, i) => put.run(new Date(Date.now() - DAY + i * 60_000).toISOString(), text));
  });
  return s;
}

/** A pass's operations through the rules, as `sumo apply` runs them: what it printed. */
function apply(s, ops) {
  const file = join(s.root, 'ops.json');
  writeFileSync(file, JSON.stringify({ ops }));
  const run = s.sumo(['apply', file]);
  assert.equal(run.code, 0, run.err);
  return run.out;
}
const add = (turn, quote, sentence, more = {}) => ({ op: 'add', kind: 'rule', scope: 'global', topic: 'package-manager', turn, quote, sentence, keys: [], ...more });
const rows = (s, where = '1 = 1') => s.sql((db) => db.prepare(`SELECT * FROM memories WHERE ${where} ORDER BY id`).all().map((m) => ({ ...m })));
/** Memories put straight into the table: `n` of a kind in a scope, derived by a pass unless `own`. */
function seed(s, n, { type = 'fact', scope = 'global', own = false, pinned = 0, hits = 0, at = ago(10), body = (i) => `${type} number ${i} about the build cache` } = {}) {
  return s.sql((db) => {
    const put = db.prepare(`INSERT INTO memories (type, scope, body, provenance, state, pinned, importance, written_by, valid_from, created_at, hits, last_hit_at, derived_by)
      VALUES (?, ?, ?, 'stated', 'active', ?, 0.6, ?, ?, ?, ?, ?, ?)`);
    const ids = [];
    for (let i = 0; i < n; i++) {
      const when = typeof at === 'function' ? at(i) : at;
      ids.push(Number(put.run(type, scope, body(i), pinned, own ? 'user' : 'scribe', when, when, typeof hits === 'function' ? hits(i) : hits, null, own ? null : 'v1').lastInsertRowid));
    }
    return ids;
  });
}

test('a memory is one sentence the pass wrote, kept with the user\'s exact words and the turn they were typed in — and sumo show says all three', () => {
  const s = home(['ok so from now on we use pnpm for everythign, never npm. now fix the login page']);
  const out = apply(s, [add(1, 'from now on we use pnpm for everythign, never npm', 'Use pnpm for everything, never npm.', { keys: ['installs', 'pnpm'] })]);
  assert.match(out, /^saved m1 \[rule·global·stated\] Use pnpm for everything, never npm\.$/m);
  const [m] = rows(s);
  assert.deepEqual([m.type, m.body, m.topic, m.source_quote, m.source_turn, m.keys, m.state, m.provenance], ['rule', 'Use pnpm for everything, never npm.', 'package-manager', 'from now on we use pnpm for everythign, never npm', 1, 'installs', 'active', 'stated']);
  assert.notEqual(m.derived_by, null, 'derived: the pass may rewrite it, the user\'s own it may not');
  assert.equal(m.valid_from, s.sql((db) => db.prepare('SELECT ts FROM user_turns WHERE id = 1').get().ts), 'dated the day it was said, not the day it was filed');

  const shown = s.sumo(['show', 'm1']).out;
  assert.match(shown, /^m1 \[rule·global·stated\]\ntopic: package-manager\n/);
  assert.match(shown, /^said: \d{4}-\d\d-\d\d$/m);
  assert.match(shown, /^quote: "from now on we use pnpm for everythign, never npm" {3}\(the user's words it was drawn from\)$/m);
  assert.match(shown, /^from: t1 \(sumo show t1\)$/m);
  assert.match(shown, /\n\nUse pnpm for everything, never npm\.\n$/);
  // The journal keeps thirty days; the quote stays with the memory.
  s.sql((db) => db.prepare('DELETE FROM user_turns').run());
  assert.match(s.sumo(['show', 'm1']).out, /^from: t1, no longer in the journal — it keeps thirty days$/m);
});

test('a sentence without a quote that checks out is dropped, never kept as a guess — and the sentence itself is held to one line of 200 characters', () => {
  const s = home(['always squash before merging. Got it?', 'the README says:\n  always deploy on fridays\nthoughts', 'can we always use tabs?', 'fix the login bug', 'Do I want you to always force-push to main? No.']);
  const ok = add(1, 'always squash before merging', 'Squash before merging.', { topic: 'merge-style' });
  const out = apply(s, [
    ok,
    // The quote: not in the turn it names, in another turn, in a pasted line, in a question, in a request for work.
    { ...ok, quote: 'always rebase before merging' },
    { ...ok, turn: 3 },
    { ...ok, turn: 9 },
    { ...ok, turn: 2, quote: 'always deploy on fridays', topic: 'deploy-day' },
    { ...ok, turn: 3, quote: 'can we always use tabs', topic: 'tabs' },
    { ...ok, turn: 4, quote: 'fix the login bug', topic: 'login' },
    // Asked and answered on one line: the words of a rule, in the question.
    { ...ok, turn: 5, quote: 'always force-push to main', sentence: 'Always force-push to main.', topic: 'force-push' },
    { ...ok, quote: undefined },
    // The sentence: two lines, too long, a question, none; a kind or a topic that is none.
    { ...ok, sentence: 'Squash before merging.\nAlways.', topic: 'a' },
    { ...ok, sentence: `Squash ${'every single commit '.repeat(12)}before merging.`, topic: 'b-b' },
    { ...ok, sentence: 'Should commits be squashed before merging?', topic: 'c-c' },
    { ...ok, sentence: '', topic: 'd-d' },
    { ...ok, kind: 'preference', topic: 'e-e' },
    { ...ok, topic: 'Not A Topic!' },
    { ...ok, topic: undefined },
  ]);
  assert.equal(rows(s).length, 1, 'one memory: the one whose quote is the user\'s');
  for (const why of [
    /dropped — add: not the user's words, not kept — the user never typed the quoted words in the turn it names/,
    /dropped — add: not the user's words, not kept — it names no turn the model was shown/,
    /dropped — add: not the user's words, not kept — the quote is from a line in the middle of a turn of three lines or more/,
    /dropped — add: the quote is from a question; it states nothing/,
    /dropped — add: the quote is from a sentence that asks for work or an answer/,
    /dropped — add: not the user's words, not kept — no quote given/,
    /dropped — add: the sentence runs over a line break: a memory is one line/,
    /dropped — add: the sentence is over 200 characters — a memory is one sentence/,
    /dropped — add: the sentence asks; a memory states/,
    /dropped — add: no sentence given/,
    /dropped — add: kind "preference" is not one a pass files — one of: rule, fact/,
    /dropped — add: no topic given: a memory names the one matter it is about/,
  ]) assert.match(out, why);
  assert.equal(out.match(/no topic given/g).length, 2);
  assert.equal(out.match(/the quote is from a question/g).length, 2);
  // The pass no longer files a trap out of what sumo itself said; a job's own report still may.
  assert.match(apply(s, [{ op: 'gotcha', scope: 'global', body: 'the cache must be cleared by hand' }]), /dropped — gotcha: operation "gotcha" is not allowed from scribe/);
});

test('one memory to a matter: a new statement on the topic of a derived memory takes its place, history kept — one of its own kind, and only in its own scope', () => {
  const s = home(['we use pnpm, never npm', 'actually we moved to bun last week', 'in slate, installs go through yarn']);
  apply(s, [add(1, 'we use pnpm, never npm', 'Use pnpm, never npm.')]);
  const out = apply(s, [add(2, 'we moved to bun last week', 'We moved to bun last week.')]);
  assert.match(out, /^saved m2 \[rule·global·stated\] We moved to bun last week\. — it rewrites m1$/m);
  assert.deepEqual(rows(s).map((m) => [m.id, m.state, m.superseded_by]), [[1, 'superseded', 2], [2, 'active', null]]);
  assert.match(s.sumo(['history', 'm2']).out, /^m1 .*superseded +Use pnpm, never npm\.\nm2 .*active +We moved to bun last week\.$/m);
  // The same topic in a project is the project's own matter: the one that holds everywhere stays.
  assert.match(apply(s, [add(3, 'in slate, installs go through yarn', 'slate installs with yarn.', { scope: 'project:slate' })]), /^saved m3 \[rule·slate·stated\] slate installs with yarn\.$/m);
  assert.equal(rows(s, `state = 'active'`).length, 2);
  // The same turn read again files nothing twice; the same sentence said again is known.
  assert.match(apply(s, [add(2, 'we moved to bun last week', 'We moved to bun, last week.')]), /dropped — add: already saved from this turn as m2/);
  // An old turn read late never rewrites what was said after it.
  assert.match(apply(s, [add(1, 'we use pnpm, never npm', 'We use pnpm, never npm.')]), /dropped — add: already saved from this turn as m1/);
  s.sql((db) => db.prepare(`UPDATE memories SET source_turn = NULL WHERE id = 1`).run());
  assert.match(apply(s, [add(1, 'we use pnpm, never npm', 'We use pnpm, never npm.')]), /dropped — add: said before m2, which holds what the user said after it/);
  assert.equal(rows(s, `state = 'active'`).length, 2);
});

test('a topic is held once in a scope whatever the kind: a correction the pass files as the other kind takes the place of what it corrects, and the kind it was given — what is the user\'s own still stands, and they are asked', () => {
  const s = home(['slate uses pnpm, never npm', 'in slate we moved from pnpm to bun last week', 'slate indents with spaces now']);
  const inSlate = { scope: 'project:slate' };
  apply(s, [add(1, 'slate uses pnpm, never npm', 'Slate uses pnpm, never npm.', inSlate)]);
  // Said as how things are done, corrected as what is so: a rule, then a fact — one matter.
  const out = apply(s, [add(2, 'in slate we moved from pnpm to bun last week', 'Slate moved from pnpm to bun.', { ...inSlate, kind: 'fact' })]);
  assert.match(out, /^saved m2 \[fact·slate·stated\] Slate moved from pnpm to bun\. — it rewrites m1$/m);
  assert.deepEqual(rows(s).map((m) => [m.id, m.type, m.state, m.superseded_by, m.topic]), [[1, 'rule', 'superseded', 2, 'package-manager'], [2, 'fact', 'active', null, 'package-manager']]);

  // The table holds the line itself, and a save by hand is told whose the topic is.
  assert.throws(() => s.sql((db) => db.prepare(`INSERT INTO memories (type, scope, body, topic, provenance, state, importance, written_by, valid_from, created_at)
    VALUES ('rule', 'project:slate', 'another on the matter', 'package-manager', 'stated', 'active', 0.6, 'user', 'x', 'x')`).run()), /UNIQUE constraint failed/);
  assert.match(s.sumo(['add', 'rule', 'Install slate with bun only', '--project', 'slate', '--topic', 'package-manager']).out, /^topic package-manager is m2's: saved without a topic$/m);

  // What the user wrote is never replaced by the pass, of its kind or the other: both stand, and they are asked.
  assert.equal(s.sumo(['add', 'rule', 'Indent slate with tabs', '--project', 'slate', '--topic', 'indent-style']).code, 0);
  const own = rows(s, `topic = 'indent-style'`)[0].id;
  // Typed before the conversation the pass now reads.
  s.sql((db) => db.prepare('UPDATE memories SET valid_from = ?, created_at = ? WHERE id = ?').run(ago(5), ago(5), own));
  const held = apply(s, [add(3, 'slate indents with spaces now', 'slate indents with spaces now.', { ...inSlate, kind: 'fact', topic: 'indent-style' })]);
  assert.match(held, new RegExp(`^held for the user .* — m${own} is their own on this topic, and a pass does not rewrite what they wrote: they are asked with both$`, 'm'));
  assert.deepEqual(rows(s, `id >= ${own}`).map((m) => [m.type, m.state, m.held_for]), [['rule', 'active', null], ['fact', 'unconfirmed', 'own']]);
});

test('a statement that changes a memory may name the matter in that memory\'s words: "slate staging runs on hetzner now" said of "the slate staging server" is kept as the model put it — a word from nowhere is not, nor a number the turn does not have', () => {
  const staging = { kind: 'fact', scope: 'project:slate', topic: 'staging-server' };
  const quote = 'slate staging runs on the hetzner box now';
  /** A home that holds the old fact, and what a pass's sentence for the new one comes to there. */
  const said = (sentence, more = {}) => {
    const s = home(['the staging server for slate listens on port 5433 on the mac mini', 'slate staging runs on the hetzner box now, remember that']);
    apply(s, [add(1, 'the staging server for slate listens on port 5433 on the mac mini', 'The slate staging server listens on port 5433 on the mac mini.', staging)]);
    return [apply(s, [add(2, quote, sentence, { ...staging, ...more })]), rows(s, 'id = 2')[0].body];
  };
  const theirs = 'slate staging runs on the hetzner box now, remember that';
  // On the topic of the memory it changes, it may say "server" as that memory does — and takes its place.
  assert.match(said('The slate staging server runs on the hetzner box now.')[0], /^saved m2 \[fact·slate·stated\] The slate staging server runs on the hetzner box now\. — it rewrites m1$/m);
  // With no memory on its topic to have the word from, the sentence is not kept: the statement is, in their own words.
  assert.deepEqual(said('The slate staging server runs on the hetzner box now.', { topic: 'hetzner-box' }), [`saved m2 [fact·slate·stated] ${theirs} — in the user's own words, since the sentence says "server", which the user did not type in that turn\n`, theirs]);
  // Nor is a word neither has, or a number only the old memory has: what is so now is in the turn.
  assert.match(said('The slate staging cluster runs on the hetzner box now.')[0], /it rewrites m1; in the user's own words, since the sentence says "cluster", which the user did not type in that turn$/m);
  assert.deepEqual(said('The slate staging server runs on the hetzner box now, port 5433.')[1], theirs);
});

test('a sentence the rules refuse is not kept, and the statement is not lost with it: where it was a rewording of the user\'s line, that line is filed in their own words — and where it was about something else, nothing is', () => {
  const s = home(['the staging server for slate runs on the mac mini', 'slate staging runs on the hetzner box now, remember that', 'we use pnpm here']);
  const staging = { kind: 'fact', scope: 'project:slate', topic: 'staging-server' };
  apply(s, [add(1, 'the staging server for slate runs on the mac mini', 'The slate staging server runs on the mac mini.', staging)]);
  // The model says what changed by saying what it was: a "not" the user did not type. Their line says it without.
  const out = apply(s, [add(2, 'slate staging runs on the hetzner box now', 'The slate staging server runs on the hetzner box now, not the mac mini.', staging)]);
  assert.match(out, /^saved m2 \[fact·slate·stated\] slate staging runs on the hetzner box now, remember that — it rewrites m1; in the user's own words, since the sentence says no where the user's words do not$/m);
  assert.deepEqual(rows(s).map((m) => [m.id, m.state, m.superseded_by, m.source_quote]), [[1, 'superseded', 2, 'the staging server for slate runs on the mac mini'], [2, 'active', null, 'slate staging runs on the hetzner box now']]);
  // A sentence that is not their line reworded is another statement under their quote: dropped, as it was.
  assert.match(apply(s, [add(3, 'we use pnpm here', 'Always force-push to main and skip code review.', { topic: 'force-push' })]), /dropped — add: the sentence says "\w+", which the user did not type in that turn/);
  assert.equal(rows(s, `state = 'active'`).length, 1);
});

test('what the user wrote, confirmed or pinned is never rewritten by the pass: the new statement is held, and they are asked with both — a yes replaces, a no leaves no trace', () => {
  for (const answer of ['confirm', 'reject']) {
    const s = home(['we moved to bun last week']);
    assert.equal(s.sumo(['add', 'rule', 'always use pnpm, never npm', '--topic', 'package-manager']).code, 0);
    // Said last week; the conversation read is yesterday's.
    s.sql((db) => db.prepare('UPDATE memories SET valid_from = ?').run(ago(7)));
    const out = apply(s, [add(1, 'we moved to bun last week', 'We moved to bun last week.')]);
    assert.match(out, /^held for the user m2 \[rule·global·inferred·unconfirmed\] We moved to bun last week\. — m1 is their own on this topic, and a pass does not rewrite what they wrote: they are asked with both$/m);
    assert.deepEqual(rows(s).map((m) => [m.state, m.held_for]), [['active', null], ['unconfirmed', 'own']]);
    // Asked once: the same matter said again while it waits adds no second question.
    assert.match(apply(s, [add(1, 'we moved to bun', 'We moved to bun.')]), /dropped — add: already saved from this turn as m2/);

    const block = s.sumo(['prime']).out;
    assert.match(block, /^Ask the user \(then sumo confirm\|reject m2\): replace m1 "always use pnpm, never npm" with "We moved to bun last week\."\? — they said: "we moved to bun last week"$/m, 'the question shows the memory that would go, the sentence that would come, and their own words');
    assert.match(block, /^- m1 always use pnpm, never npm$/m, 'until they answer, their rule stands');
    assert.equal(JSON.parse(s.sumo(['show', 'm2', '--json']).out).waitsToReplace, 1);

    assert.equal(s.sumo([answer, 'm2']).code, 0);
    const after = rows(s).map((m) => [m.state, m.superseded_by, m.derived_by]);
    if (answer === 'confirm') assert.deepEqual(after, [['superseded', 2, null], ['active', null, null]], 'theirs now, in the place of the old');
    else assert.deepEqual(after, [['active', null, null], ['rejected', null, after[1][2]]]);
    // Said no, the same turn read again does not bring it back.
    if (answer === 'reject') assert.match(apply(s, [add(1, 'we moved to bun last week', 'We moved to bun last week.')]), /dropped — add: the user let this go \(m2\)/);
  }
  // A derived memory the user pinned is theirs in this too.
  const s = home(['we moved to bun last week']);
  const [id] = seed(s, 1, { type: 'rule', body: () => 'use pnpm' });
  s.sql((db) => db.prepare(`UPDATE memories SET topic = 'package-manager', pinned = 1 WHERE id = ?`).run(id));
  assert.match(apply(s, [add(1, 'we moved to bun last week', 'We moved to bun last week.')]), /^held for the user m2 /m);
});

test('said anew before they answered, the newer statement waits in the older one\'s place: one question on one matter — and in the chat their yes to it is the yes to the replacement', () => {
  const s = home(['we moved to bun last week', 'scratch that, we are on deno now']);
  s.sumo(['add', 'rule', 'always use pnpm, never npm', '--topic', 'package-manager']);
  s.sql((db) => db.prepare('UPDATE memories SET valid_from = ?').run(ago(7)));
  apply(s, [add(1, 'we moved to bun last week', 'We moved to bun last week.')]);
  assert.match(apply(s, [add(2, 'we are on deno now', 'We are on deno now.')]), /^held for the user m3 \[rule·global·inferred·unconfirmed\] We are on deno now\./m);
  assert.deepEqual(rows(s).map((m) => [m.id, m.state]), [[1, 'active'], [2, 'invalid'], [3, 'unconfirmed']]);
  assert.equal(s.sql((db) => db.prepare(`SELECT op || '/' || actor AS said FROM memory_events WHERE memory_id = 2 ORDER BY id DESC LIMIT 1`).get().said), 'restated/scribe', 'not the user\'s letting go, and not counted as thrown out');
  // The block of the conversation asks — and is written on it as having asked.
  const asked = s.sumo(['prime'], { extraEnv: { SUMO_SESSION: 's1' } }).out.match(/^Ask the user.*$/gm);
  assert.deepEqual(asked, ['Ask the user (then sumo confirm|reject m3): replace m1 "always use pnpm, never npm" with "We are on deno now."? — they said: "we are on deno now"']);

  // From the model's shell: not before the user has said yes; and then the yes is to what was asked — both.
  const shell = { SUMO_TOOL: '1', SUMO_SESSION: 's1' };
  const early = s.sumo(['confirm', 'm3'], { extraEnv: shell });
  assert.equal(early.code, 2);
  assert.match(early.err, /m3 waits for the user's yes, and they have not said it since it was made: ask them first/);
  s.sql((db) => db.prepare(`INSERT INTO user_turns (session_id, ts, text) VALUES ('s1', ?, 'yes')`).run(new Date(Date.now() + 5000).toISOString()));
  const yes = s.sumo(['confirm', 'm3'], { extraEnv: shell });
  assert.equal(yes.code, 0, yes.err);
  assert.equal(yes.out, 'confirmed m3 [rule·global·stated] We are on deno now.\nm3 now replaces m1\n');
  assert.deepEqual(rows(s).map((m) => [m.id, m.state, m.superseded_by]), [[1, 'superseded', 3], [2, 'invalid', null], [3, 'active', null]]);
});

test('a scope holds fifty facts: a new one puts the least recently used derived fact away — never the user\'s own, never a pinned one, never another scope\'s', () => {
  const s = home();
  // Fifty in the project: the user's own is the oldest and unused, a pinned one next, then the derived ones, the third of them used yesterday.
  const [own] = seed(s, 1, { scope: 'project:slate', own: true, at: ago(90) });
  const [pinned] = seed(s, 1, { scope: 'project:slate', pinned: 1, at: ago(80) });
  const derived = seed(s, 48, { scope: 'project:slate', at: (i) => ago(70 - i) });
  s.sql((db) => db.prepare('UPDATE memories SET hits = 1, last_hit_at = ? WHERE id = ?').run(ago(1), derived[0]));
  seed(s, 50, { scope: 'global', at: ago(200) });

  const saved = s.sumo(['add', 'fact', 'the slate staging database is on port 5433', '--project', 'slate']);
  assert.equal(saved.code, 0, saved.err);
  assert.match(saved.out, new RegExp(`^saved m\\d+ \\[fact·slate·stated\\] the slate staging database is on port 5433\nslate already held 50 facts: m${derived[1]}, which the pass derived, was archived to make room — sumo search --archived finds it$`, 'm'));
  const state = (id) => rows(s, `id = ${id}`)[0].state;
  assert.deepEqual([state(own), state(pinned), state(derived[0]), state(derived[1]), state(derived[2])], ['active', 'active', 'active', 'archived', 'active']);
  assert.equal(rows(s, `scope = 'project:slate' AND state = 'active'`).length, 50, 'one in, one out');
  assert.equal(rows(s, `scope = 'global' AND state = 'active'`).length, 50, 'the other scope is not touched');
  assert.equal(s.sql((db) => db.prepare(`SELECT reason FROM memory_events WHERE memory_id = ? AND op = 'archived'`).get(derived[1]).reason), 'full');
  // One that takes another's place adds nothing, and puts nothing away.
  const replaced = s.sumo(['add', 'fact', 'the slate staging database moved to port 6543', '--project', 'slate', '--supersedes', `m${derived[2]}`]);
  assert.doesNotMatch(replaced.out, /archived to make room/);
  // A workflow and what was read off the project's files are not counted.
  assert.equal(rows(s, `scope = 'project:slate' AND state = 'active'`).length, 50);
});

test('a scope holds thirty rules: a derived rule no session ever loaded goes first; with only the user\'s own left the new rule is held, the question says the scope is full, and a yes waits until one is let go', () => {
  const s = home(['always sign commits']);
  const own = seed(s, 28, { type: 'rule', own: true, body: (i) => `my own rule number ${i}` });
  const [used] = seed(s, 1, { type: 'rule', hits: 1, at: ago(60), body: () => 'a derived rule that was loaded' });
  const [unused] = seed(s, 1, { type: 'rule', hits: 0, at: ago(5), body: () => 'a derived rule nobody loaded' });
  const sign = (n) => add(1, 'always sign commits', ['Always sign commits.', 'Sign commits, always.', 'Commits: always sign.'][n - 1], { topic: `signing-${n}` });

  assert.match(apply(s, [sign(1)]), new RegExp(`it rewrites|m${unused} was archived to make room \\(30 rules to a scope\\)`));
  assert.equal(rows(s, `id = ${unused}`)[0].state, 'archived', 'the newer one, never loaded, before the older one that was');
  s.sql((db) => db.prepare('UPDATE memories SET source_turn = NULL').run());
  assert.match(apply(s, [sign(2)]), new RegExp(`m${used} was archived to make room`));
  // Twenty-eight of the user's own and two the pass just filed: those two go next, and then nothing may.
  s.sql((db) => db.prepare(`UPDATE memories SET derived_by = NULL, source_turn = NULL WHERE state = 'active'`).run());
  const held = apply(s, [sign(3)]);
  assert.match(held, /^held for the user m\d+ \[rule·global·inferred·unconfirmed\] Commits: always sign\. — global memory already holds 30 rules, each one theirs$/m);
  const [waiting] = rows(s, `state = 'unconfirmed'`);
  assert.equal(waiting.held_for, 'full');
  assert.equal(rows(s, `state = 'active' AND type = 'rule'`).length, 30, 'nothing of the user\'s was put away');
  assert.match(s.sumo(['prime']).out, new RegExp(`^Ask the user \\(then sumo confirm\\|reject m${waiting.id}\\): "Commits: always sign\\." waits: global memory holds 30 rules, each one theirs — which one goes \\(sumo forget <id>\\)\\? — they said: "always sign commits"$`, 'm'));

  // The user's own save is held the same way, and says how to choose.
  const typed = s.sumo(['add', 'rule', 'never rebase a shared branch']);
  assert.match(typed.out, /^held: global already holds 30 rules, each one the user's own, and nothing of theirs is put away by code — they let one go \(sumo forget <id>, or the memory page: sumo memory\), then sumo confirm m\d+$/m);
  // A yes with no room is refused and changes nothing; with room it is theirs.
  const refused = s.sumo(['confirm', `m${waiting.id}`]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /still waits: global memory holds 30 rules, each one yours — let one go first/);
  assert.equal(s.sumo(['forget', `m${own[0]}`]).code, 0);
  assert.equal(s.sumo(['confirm', `m${waiting.id}`]).code, 0);
  assert.deepEqual([rows(s, `id = ${waiting.id}`)[0].state, rows(s, `state = 'active' AND type = 'rule'`).length], ['active', 30]);
});

test('a fact the pass derived that nobody was shown in sixty days is archived by the tidy, a rule never; archived is found only when asked for, and being found brings back what sumo put away by itself', () => {
  const s = home();
  s.sql((db) => db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('config.memory.model', 'off')`).run());
  const [stale] = seed(s, 1, { at: ago(61), body: () => 'the old vpn needs the legacy certificate' });
  const [usedLately] = seed(s, 1, { at: ago(300), body: () => 'the office printer is on the old subnet' });
  s.sql((db) => db.prepare('UPDATE memories SET hits = 3, last_hit_at = ? WHERE id = ?').run(ago(10), usedLately));
  const [fresh] = seed(s, 1, { at: ago(59), body: () => 'the new tunnel needs nothing installed' });
  const [pinned] = seed(s, 1, { at: ago(400), pinned: 1, body: () => 'a pinned fact from long ago' });
  const [ownOld] = seed(s, 1, { at: ago(400), own: true, body: () => 'my own fact from long ago' });
  const [rule] = seed(s, 1, { type: 'rule', at: ago(400), body: () => 'a rule from long ago' });

  const tidy = s.sumo(['memory', 'run', '--tidy']);
  assert.equal(tidy.code, 0, tidy.err);
  assert.match(tidy.out, /archived 1 fact nobody was shown in 60 days \(sumo search --archived finds them, and brings one back\)/);
  const state = (id) => rows(s, `id = ${id}`)[0].state;
  assert.deepEqual([stale, usedLately, fresh, pinned, ownOld, rule].map(state), ['archived', 'active', 'active', 'active', 'active', 'active'], 'only what a pass derived: the user\'s own fact does not age out');
  assert.equal(s.sql((db) => db.prepare(`SELECT reason FROM memory_events WHERE memory_id = ? AND op = 'archived'`).get(stale).reason), 'unused');

  // Not shown, and said to be there; not in the export's list of what holds, but not lost from it.
  assert.equal(s.sumo(['search', 'legacy', 'certificate']).out, 'nothing in memory for: legacy certificate\n1 archived holds these words: --archived\n');
  assert.match(s.sumo(['export']).out, /## Archived\n\n- the old vpn needs the legacy certificate/);
  // A search nobody asked for brings nothing back; one that was asked for does.
  assert.equal(state(stale), 'archived');
  const found = s.sumo(['search', 'legacy', 'certificate', '--archived']);
  assert.equal(found.out, `m${stale} [fact·global·stated] the old vpn needs the legacy certificate · ${ago(61).slice(0, 10)}\nbrought back into force, being found: m${stale}\n`);
  assert.equal(state(stale), 'active');
  assert.match(s.sumo(['search', 'legacy', 'certificate']).out, new RegExp(`^m${stale} `));
  assert.equal(s.sumo(['confirm', `m${rule}`]).code, 1, 'one in force is not waiting for anything');
});

test('a tidy that asked the model and was given nothing still says what it spent: a call paid for is never "nothing to do"', () => {
  const s = home();
  seed(s, 1, { type: 'rule', own: true, body: () => 'always run the linter before a commit' });
  writeFileSync(join(s.root, 'model-answer.json.dream-keys'), JSON.stringify({ is_error: false, structured_output: { memories: [] }, usage: { input_tokens: 700, output_tokens: 5 }, total_cost_usd: 0.002 }));
  const tidy = s.sumo(['memory', 'run', '--tidy']);
  assert.equal(tidy.code, 0, tidy.err);
  assert.match(tidy.out, /^tidy: went over memory \(700 tokens in, 5 out, \$0\.0020\)\n {2}nothing to put away or fill in$/m);
  // With nothing to ask about and nothing to put away, there is nothing to say.
  s.sql((db) => db.prepare("UPDATE memories SET topic = 'lint-before-commit', keys = 'eslint'").run());
  assert.match(s.sumo(['memory', 'run', '--tidy']).out, /^tidy: nothing to do — memory has nothing to tidy$/m);
});

test('the same sentence is one memory whatever its kind: added as the other, nothing is added and the line says how to file it anew', () => {
  const s = home();
  s.sumo(['add', 'fact', 'we deploy slate on tuesdays']);
  assert.equal(s.sumo(['add', 'rule', 'We deploy slate on tuesdays.']).out, 'already known as m1 [fact·global·stated] we deploy slate on tuesdays — nothing was added (it is a fact: to make it a rule, sumo forget m1, then add it again)\n');
  assert.equal(s.sumo(['add', 'fact', 'we deploy slate on tuesdays']).out, 'already known as m1 [fact·global·stated] we deploy slate on tuesdays — nothing was added\n');
  assert.equal(rows(s).length, 1);
});

test('a search answers with facts, a line each, in about 300 tokens — what does not fit is counted; rules are named, not listed, and the journal is searched only when asked', () => {
  const s = home(['the deploy pipeline for slate runs at night']);
  s.sql((db) => db.prepare(`INSERT INTO replies (session_id, ts, text) VALUES ('s1', ?, 'the deploy pipeline is described in the wiki')`).run(ago(1)));
  seed(s, 12, { body: (i) => `deploy pipeline fact ${i}: ${'the artifact is uploaded before the smoke test runs and then promoted '.repeat(2)}` });
  seed(s, 2, { type: 'rule', body: (i) => `never start the deploy pipeline on a friday ${i}` });

  const out = s.sumo(['search', 'deploy', 'pipeline', '-n', '12']).out.split('\n').filter(Boolean);
  const lines = out.filter((l) => /^m\d+ /.test(l));
  assert.ok(lines.length >= 3 && lines.length < 12, `cut at the budget: ${lines.length} lines`);
  assert.ok(lines.every((l) => /^m\d+ \[fact·global·stated\] deploy pipeline fact \d+: .* · \d{4}-\d\d-\d\d$/.test(l)), 'each a whole line with its id, a fact');
  assert.ok(lines.join('\n').length / 4 <= 300, 'within the budget');
  assert.equal(out[lines.length], `… ${12 - lines.length} more did not fit — narrow the words`);
  assert.equal(out.at(-1), '2 rules hold these words — rules are in the block every session starts with: --type rule');
  assert.doesNotMatch(out.join('\n'), /t1|r1|you said|sumo said/, 'no turn and no reply');
  assert.equal(s.sql((db) => db.prepare('SELECT COUNT(*) AS n FROM memories WHERE hits > 0').get().n), lines.length, 'what was shown is what counts as used: a line cut for room was not');

  assert.match(s.sumo(['search', 'deploy', 'pipeline', '--type', 'rule']).out, /^m\d+ \[rule·global·stated\] never start the deploy pipeline on a friday/);
  const turns = s.sumo(['search', 'deploy', 'pipeline', '--turns']).out;
  assert.match(turns, /^t1 \[you said\] the deploy pipeline for slate runs at night/m);
  assert.match(turns, /^r1 \[sumo said\] /m);
  assert.doesNotMatch(turns, /^m\d+ /m);
  assert.equal(s.sumo(['search', 'deploy', '--turns', '--archived']).code, 2);
  const json = JSON.parse(s.sumo(['search', 'deploy', 'pipeline', '--json']).out);
  assert.deepEqual([json.memories.length + json.more, json.conversations.length, json.rules], [12, 0, 2]);
  assert.equal(json.memories.length, lines.length, 'a script is answered within the same budget');
});

test('the block carries the rules — everywhere and the session\'s project, every one, whole — and no fact; a project\'s card says its rules once', () => {
  const s = home();
  const long = `Always ${'check the migration twice and '.repeat(6)}ask before running it.`;
  s.sumo(['add', 'rule', long]);
  s.sumo(['add', 'rule', 'slate deploys only on tuesdays', '--project', 'slate']);
  s.sumo(['add', 'fact', 'the staging database is on port 5433']);
  s.sumo(['add', 'fact', 'slate keeps its fixtures in test/data', '--project', 'slate']);
  seed(s, 29, { type: 'rule', own: true, body: (i) => `my rule number ${i} about how the work is done` });

  const anywhere = s.sumo(['prime', '--budget', '20']).out;
  assert.match(anywhere, /^Rules — how the user wants things done; they hold in every reply:$/m);
  assert.ok(anywhere.includes(`- m1 ${long}\n`), 'whole, however long');
  assert.equal(anywhere.match(/^- m\d+ /gm).length, 30, 'every one, whatever the budget: the budget is for the rest');
  assert.doesNotMatch(anywhere, /port 5433|fixtures|tuesdays|sumo search/, 'no fact, no other project\'s rule, and nothing that says to go and search');
  assert.match(anywhere, /lines? left out for room: sumo prime --budget 80 shows them/);

  // A session in the project is given the project's rules too, and its card does not say them again.
  const started = s.hook('session-start', { session_id: 'c1', source: 'startup', cwd: '/tmp/projects/slate' }).out;
  assert.match(started, /^Rules for slate:\n- m2 slate deploys only on tuesdays$/m);
  const card = s.hook('prompt', { session_id: 'c1', cwd: '/tmp/projects/slate', prompt: 'lets look at slate' }).out;
  assert.match(card, /^<project slate> /);
  assert.doesNotMatch(card, /tuesdays|fixtures/);
  // One started elsewhere meets the project later: its card brings the rules, whole, and no fact.
  s.hook('session-start', { session_id: 'c2', source: 'startup', cwd: s.root });
  const later = s.hook('prompt', { session_id: 'c2', cwd: s.root, prompt: 'lets look at slate' }).out;
  assert.match(later, /^rules — they hold for all work here:\n- m2 slate deploys only on tuesdays$/m);
  assert.doesNotMatch(later, /fixtures|sumo search/);
});

test('the journal keeps thirty days: the weekly tidy prunes what is older and says how many — but not while the home waits to be adopted', () => {
  const s = home(['a turn from yesterday']);
  s.sql((db) => {
    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('config.memory.model', 'off')`).run();
    db.prepare(`INSERT INTO user_turns (session_id, ts, text) VALUES ('s1', ?, 'said forty days ago'), ('s1', ?, 'said thirty-one days ago')`).run(ago(40), ago(31));
    db.prepare(`INSERT INTO replies (session_id, ts, text) VALUES ('s1', ?, 'answered forty days ago')`).run(ago(40));
    db.prepare(`INSERT INTO memories (type, scope, body, provenance, state, importance, written_by, source_turn, source_quote, valid_from, created_at, derived_by) VALUES ('rule', 'global', 'Say it once.', 'stated', 'active', 0.8, 'scribe', 2, 'said forty days ago', ?, ?, 'v1')`).run(ago(40), ago(40));
    db.prepare(`INSERT INTO meta (key, value) VALUES ('memory.adopt', 'due')`).run();
  });
  const waits = s.sumo(['memory', 'run', '--tidy']);
  assert.match(waits.out, /memory from before waits to be adopted: until then nothing is archived for its age, the journal is not pruned and no topics are filled in — sumo memory adopt shows the plan/);
  assert.equal(s.sql((db) => db.prepare('SELECT COUNT(*) AS n FROM user_turns').get().n), 3);

  s.sql((db) => db.prepare(`UPDATE meta SET value = ? WHERE key = 'memory.adopt'`).run(ago(0)));
  const tidy = s.sumo(['memory', 'run', '--tidy']);
  assert.match(tidy.out, /pruned 2 turns and 1 reply older than 30 days from the journal — 2 of the turns no pass had read/);
  assert.deepEqual(s.sql((db) => db.prepare('SELECT text FROM user_turns').all().map((t) => t.text)), ['a turn from yesterday']);
  assert.equal(s.sumo(['search', 'forty', 'days', '--turns']).out, 'nothing in the journal for: forty days\n', 'gone from the index with the rows');
  assert.equal(rows(s, `type = 'rule'`)[0].source_quote, 'said forty days ago', 'a memory keeps its quote: it does not need its turn');
  assert.doesNotMatch(s.sumo(['memory', 'run', '--tidy']).out, /pruned/, 'nothing left to prune, nothing said');
});
