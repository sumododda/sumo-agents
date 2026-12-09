// What an independent review found the first cut of rules-and-facts got wrong, each held here: a sentence bound to
// the words it was drawn from, letting go that is never by topic, one memory to a topic, a held question that only its
// own conversation's yes answers, and what a job is given of a project's facts.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sandbox } from './helpers.mjs';

const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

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
function apply(s, ops) {
  const file = join(s.root, 'ops.json');
  writeFileSync(file, JSON.stringify({ ops }));
  const run = s.sumo(['apply', file]);
  assert.equal(run.code, 0, run.err);
  return run.out;
}
const add = (turn, quote, sentence, more = {}) => ({ op: 'add', kind: 'rule', scope: 'global', topic: 'package-manager', turn, quote, sentence, keys: [], ...more });
const rows = (s, where = '1 = 1') => s.sql((db) => db.prepare(`SELECT * FROM memories WHERE ${where} ORDER BY id`).all().map((m) => ({ ...m })));
function seed(s, n, { type = 'fact', scope = 'global', own = false, pinned = 0, hits = 0, at = ago(10), topic = () => null, body = (i) => `${type} number ${i} about the build cache` } = {}) {
  return s.sql((db) => {
    const put = db.prepare(`INSERT INTO memories (type, scope, body, topic, provenance, state, pinned, importance, written_by, valid_from, created_at, hits, derived_by)
      VALUES (?, ?, ?, ?, 'stated', 'active', ?, 0.6, ?, ?, ?, ?, ?)`);
    const ids = [];
    for (let i = 0; i < n; i++) ids.push(Number(put.run(type, scope, body(i), topic(i), pinned, own ? 'user' : 'scribe', at, at, hits, own ? null : 'v1').lastInsertRowid));
    return ids;
  });
}
const willLabel = (s, memories) => writeFileSync(join(s.root, 'model-answer.json.dream-keys'), JSON.stringify({ is_error: false, structured_output: { memories }, usage: { input_tokens: 700, output_tokens: 50 }, total_cost_usd: 0.002 }));
const calls = (s, kind) => (existsSync(join(s.root, 'model-saw.json.all')) ? readFileSync(join(s.root, 'model-saw.json.all'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.kind === kind) : []);

test('the sentence is the model\'s, bounded by the user\'s words: every word of it comes from the line quoted or the turn around it, a number exactly, a negation matched, and it neither asks nor orders — one that does not hold is never kept, and their own line is, where it was that line reworded', () => {
  const s = home([
    'we use pnpm for everythign, never npm',
    'always squash before merging',
    "don't push to main without asking me",
    'the deploy for slate goes out on tuesdays\nat 9 in the morning, from the release branch',
    'we use pnpm here',
    'the editor is helix',
    'never force-push to main',
    'the release for slate is cut on fridays',
  ]);
  const cases = [
    // Kept: a typo mended, an order of words changed, "don't" said as "never", a word from the turn's other line.
    [1, 'we use pnpm for everythign, never npm', 'Use pnpm for everything, never npm.', null],
    [2, 'always squash before merging', 'Before merging, always squash.', null],
    [3, "don't push to main without asking me", 'Never push to main without asking.', null],
    [4, 'the deploy for slate goes out on tuesdays', 'The slate deploy goes out on tuesdays at 9 from the release branch.', null],
    // Not kept: words nobody typed, an order for work, a question without its mark, a negation turned round, another
    // number. Where the sentence was the user's line reworded, that line is filed as they typed it; else nothing is.
    [5, 'we use pnpm here', 'Always force-push to main and skip code review.', /the sentence says "\w+", which the user did not type in that turn/],
    [5, 'we use pnpm here', 'Fix the login bug in slate and deploy it tonight.', /the sentence asks for work or an answer; a memory states what lasts/],
    [6, 'the editor is helix', 'Should the editor be helix or vim', /^saved m\d+ \[rule·global·stated\] the editor is helix — in the user's own words, since the sentence asks; a memory states$/m],
    [7, 'never force-push to main', 'Always force-push to main.', /^saved m\d+ \[rule·global·stated\] never force-push to main — in the user's own words, since the user's words say no where the sentence does not$/m],
    [8, 'the release for slate is cut on fridays', 'The slate release is cut on fridays at 10.', /^saved m\d+ \[rule·global·stated\] the release for slate is cut on fridays — in the user's own words, since the sentence says "10", which the user did not type in that turn$/m],
    // Of a turn already filed, the turned-round sentence adds nothing: what they said is there.
    [3, "don't push to main without asking me", 'Push to main without asking.', /^dropped — add: already saved from this turn as m\d+$/m],
    [2, 'always squash before merging', 'Never squash before merging.', /^dropped — add: already saved from this turn as m\d+$/m],
  ];
  cases.forEach(([turn, quote, sentence, dropped], i) => {
    const out = apply(s, [add(turn, quote, sentence, { topic: `case-${i}` })]);
    if (dropped) assert.match(out, dropped, sentence);
    else assert.match(out, /^saved m\d+ /, `${sentence}: ${out}`);
  });
  assert.equal(rows(s).length, 7);
  assert.deepEqual(rows(s).map((m) => m.body).filter((body) => /always force-push|helix or vim|at 10|skip code review|login bug/i.test(body)), [], 'no refused sentence is in memory');
});

test('"we moved to pnpm, forget the npm rule" leaves the new rule: letting go is the same words of the same turn or the same sentence, never the topic', () => {
  const s = home(['we use npm for installs', 'we moved to pnpm, forget the npm rule']);
  apply(s, [add(1, 'we use npm for installs', 'Use npm for installs.')]);
  // The chat does as it was told, after the turn was typed; then the pass reads that turn.
  assert.equal(s.sumo(['forget', 'm1']).code, 0);
  assert.match(apply(s, [add(2, 'we moved to pnpm', 'We moved to pnpm.')]), /^saved m2 \[rule·global·stated\] We moved to pnpm\.$/m);
  // What was let go itself still does not come back: the same words of its turn, or its sentence from another.
  assert.match(apply(s, [add(1, 'we use npm for installs', 'For installs we use npm.', { topic: 'installs' })]), /dropped — add: the user let this go \(m1\)/);
  assert.match(apply(s, [add(2, 'forget the npm rule', 'Use npm for installs.', { topic: 'npm-rule' })]), /dropped — add: (?:the user let this go \(m1\)|the sentence)/);
  assert.deepEqual(rows(s, `state = 'active'`).map((m) => m.body), ['We moved to pnpm.']);
});

test('one memory to a topic in a scope, whatever its kind — whoever sets it: the tidy leaves a taken topic empty, a save says so, the pass rewrites exactly one, and the database refuses a second', () => {
  const s = home(['we moved to bun last week']);
  const facts = seed(s, 3, { body: (i) => `build cache fact ${i}` });
  const [rule] = seed(s, 1, { type: 'rule', body: () => 'keep the build cache warm' });
  // The tidy's model gives one topic to everything it is shown.
  willLabel(s, [...facts, rule].map((id) => ({ id, topic: 'build-cache', keys: ['ci'] })));
  s.modelWillSay([]);
  const tidied = s.sumo(['memory', 'run', '--tidy']);
  assert.equal(tidied.code, 0, tidied.out + tidied.err);
  assert.deepEqual(rows(s).map((m) => [m.type, m.topic, m.keys]), [['fact', 'build-cache', 'ci'], ['fact', null, 'ci'], ['fact', null, 'ci'], ['rule', null, 'ci']], 'the first has it; the rest, of either kind, stay findable by their terms');

  // A save by hand naming a topic that is taken is kept as typed, without it, and says so.
  const typed = s.sumo(['add', 'fact', 'the cache lives on the big disk', '--topic', 'build-cache']);
  assert.match(typed.out, /^saved m5 \[fact·global·stated\] the cache lives on the big disk\ntopic build-cache is m1's: saved without a topic$/m);
  assert.equal(rows(s, 'id = 5')[0].topic, null);

  // The pass: a fact on the topic takes the place of the one memory that has it — not of the others.
  s.sql((db) => db.prepare('UPDATE memories SET valid_from = ?').run(ago(9)));
  assert.match(apply(s, [add(1, 'we moved to bun last week', 'We moved to bun.', { kind: 'fact', topic: 'build-cache' })]), /— it rewrites m1$/m);
  assert.deepEqual(rows(s, `state = 'active'`).map((m) => m.id), [2, 3, 4, 5, 6]);

  // And under all of it, the table itself.
  s.sql((db) => assert.throws(() => db.prepare(`UPDATE memories SET topic = 'build-cache' WHERE id = 2`).run(), /UNIQUE constraint failed/));
});

test('a fact on the topic of a rule takes the rule\'s place, and a full scope still holds its cap: the cap is counted on every path that adds', () => {
  const s = home(['the package manager here is bun now']);
  const [rule, other] = seed(s, 2, { type: 'rule', topic: (i) => (i === 0 ? 'package-manager' : null), body: (i) => (i === 0 ? 'Use pnpm.' : 'Install with pnpm only.') });
  const facts = seed(s, 50, { at: ago(20) });
  // A fact in a rule's place is one fact more: the least used derived fact makes room for it.
  assert.match(apply(s, [add(1, 'the package manager here is bun now', 'The package manager here is bun now.', { kind: 'fact' })]), new RegExp(`it rewrites m${rule}; m${facts[0]} was archived to make room`));
  assert.equal(rows(s, `id = ${rule}`)[0].state, 'superseded');
  assert.equal(rows(s, `type = 'fact' AND state = 'active'`).length, 50);
  // By hand the same: it is one fact more, and the scope holds its fifty all the same.
  const typed = s.sumo(['add', 'fact', 'we are on bun, for good', '--supersedes', `m${other}`]);
  assert.match(typed.out, new RegExp(`m${facts[1]}, which the pass derived, was archived to make room`));
  assert.deepEqual([rows(s, `id = ${other}`)[0].state, rows(s, `type = 'fact' AND state = 'active'`).length], ['superseded', 50]);
});

test('a held question is not thrown away for a statement that is itself dropped', () => {
  const s = home(['we moved to bun last week', 'actually it was yarn back then']);
  s.sumo(['add', 'rule', 'always use pnpm, never npm', '--topic', 'package-manager']);
  s.sql((db) => db.prepare('UPDATE memories SET valid_from = ?').run(ago(7)));
  assert.match(apply(s, [add(1, 'we moved to bun last week', 'We moved to bun.')]), /^held for the user m2 /m);
  // The user's own rule is said again by hand, now: what the pass reads next is older than it, and is dropped.
  s.sql((db) => db.prepare('UPDATE memories SET valid_from = ? WHERE id = 1').run(new Date().toISOString()));
  assert.match(apply(s, [add(2, 'it was yarn back then', 'It was yarn back then.')]), /dropped — add: said before m1/);
  assert.deepEqual(rows(s).map((m) => [m.id, m.state]), [[1, 'active'], [2, 'unconfirmed']], 'the question that waited still waits');
});

test('a yes answers a held memory only where the question was put — every reason a memory is held, every way of answering', () => {
  const s = home(['something said yesterday']);
  const [mine] = seed(s, 1, { type: 'rule', own: true, topic: () => 'package-manager', body: () => 'always use pnpm' });
  /** A memory held for `why`, made a minute ago; one held as `own` waits to replace the user's rule. */
  const held = (why) =>
    s.sql((db) => {
      const made = new Date(Date.now() - 60_000).toISOString();
      const id = Number(db.prepare(`INSERT INTO memories (type, scope, body, provenance, state, importance, written_by, valid_from, created_at, held_for, derived_by)
        VALUES ('fact', 'global', ?, 'inferred', 'unconfirmed', 0.6, ?, ?, ?, ?, ?)`).run(`held for ${why} ${Math.random()}`, why === 'shell' ? 'chat-model' : 'scribe', made, made, why, why === 'shell' ? null : 'v1').lastInsertRowid);
      if (why === 'own') db.prepare(`INSERT INTO memory_events (ts, memory_id, op, actor, reason) VALUES (?, ?, 'replaces-on-yes', 'scribe', ?)`).run(made, id, `m${mine}`);
      return id;
    });
  /** The user's latest message in a conversation of its own, which was asked about `id` or was not. */
  const says = (text, id, asked) =>
    s.sql((db) => {
      const session = `c${Math.random()}`;
      db.prepare(`INSERT INTO sessions (id, harness, started_at) VALUES (?, 'sumo', ?)`).run(session, new Date().toISOString());
      db.prepare('INSERT INTO user_turns (session_id, ts, text) VALUES (?, ?, ?)').run(session, new Date(Date.now() + 1000).toISOString(), text);
      if (asked) db.prepare('INSERT INTO session_injections (session_id, slug, ts) VALUES (?, ?, ?)').run(session, `asked:m${id}`, new Date().toISOString());
      return session;
    });
  const WAYS = {
    // The chat's panel runs the command as the user, so their keypress is this row.
    'the user, at a terminal or on the chat\'s panel': { env: () => ({}), ok: ['shell', 'own', 'full', 'outside'] },
    'the model\'s shell, their whole message a yes, in a conversation that asked': { env: (id) => ({ SUMO_TOOL: '1', SUMO_SESSION: says('yes', id, true) }), ok: ['shell', 'own', 'full'] },
    // A save from the model's shell before conversations were written on it names none: only that one passes unasked.
    'the model\'s shell, a yes in a conversation that never asked': { env: (id) => ({ SUMO_TOOL: '1', SUMO_SESSION: says('yes', id, false) }), ok: ['shell'] },
    'the model\'s shell, no yes': { env: (id) => ({ SUMO_TOOL: '1', SUMO_SESSION: says('now run the tests', id, true) }), ok: [] },
    'a job': { env: () => ({ SUMO_JOB: '3', SUMO_TOOL: '1' }), ok: [] },
    'another harness\'s shell': { env: () => ({ CLAUDECODE: '1' }), ok: [] },
  };
  for (const [way, { env, ok }] of Object.entries(WAYS)) {
    for (const why of ['shell', 'own', 'full', 'outside']) {
      const id = held(why);
      const run = s.sumo(['confirm', `m${id}`], { extraEnv: env(id) });
      const state = rows(s, `id = ${id}`)[0].state;
      assert.equal(state, ok.includes(why) ? 'active' : 'unconfirmed', `${way} · held for ${why}: ${run.out}${run.err}`);
      assert.equal(run.code === 0, ok.includes(why), `${way} · held for ${why}`);
      // The user's rule goes only where a held `own` was confirmed.
      if (why === 'own') {
        assert.equal(rows(s, `id = ${mine}`)[0].state, ok.includes(why) ? 'superseded' : 'active', `${way}: the user's rule`);
        s.sql((db) => db.prepare(`UPDATE memories SET state = 'active', superseded_by = NULL, invalid_at = NULL WHERE id = ?`).run(mine));
      }
      s.sql((db) => db.prepare(`UPDATE memories SET state = 'rejected' WHERE id = ?`).run(id));
    }
  }
});

test('age archives only what the pass derived: a fact the user typed, confirmed or pinned never ages out; and what is archived is found whatever its kind, and brought back as each message says', () => {
  const s = home();
  s.sql((db) => db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('config.memory.model', 'off')`).run());
  const [derived] = seed(s, 1, { at: ago(90), body: () => 'the legacy vpn wants a certificate' });
  const [own] = seed(s, 1, { at: ago(400), own: true, body: () => 'my old laptop is the m1 air' });
  const [pinned] = seed(s, 1, { at: ago(400), pinned: 1, body: () => 'a pinned old fact' });
  const [rule] = seed(s, 1, { type: 'rule', own: true, at: ago(400), body: () => 'a legacy rule about certificates' });
  assert.match(s.sumo(['memory', 'run', '--tidy']).out, /archived 1 fact nobody was shown in 60 days/);
  assert.deepEqual([derived, own, pinned, rule].map((id) => rows(s, `id = ${id}`)[0].state), ['archived', 'active', 'active', 'active']);

  // A rule the user dropped by a plan is archived too: `--archived` with no kind named finds both.
  s.sql((db) => {
    db.prepare(`UPDATE memories SET state = 'archived' WHERE id = ?`).run(rule);
    db.prepare(`INSERT INTO memory_events (ts, memory_id, op, actor, reason) VALUES (?, ?, 'archived', 'adopt', 'adopt: stale')`).run(ago(0), rule);
  });
  assert.equal(s.sumo(['search', 'legacy', 'certificate']).out, 'nothing in memory for: legacy certificate\n2 archived hold these words: --archived\n');
  const found = s.sumo(['search', 'legacy', 'certificate', '--archived']).out;
  assert.match(found, new RegExp(`^m${derived} \\[fact·global·stated\\] the legacy vpn wants a certificate`, 'm'));
  assert.match(found, new RegExp(`^m${rule} \\[rule·global·stated·archived\\] a legacy rule about certificates`, 'm'));
  assert.match(found, new RegExp(`^brought back into force, being found: m${derived}$`, 'm'), 'what sumo put away by itself; what the user dropped stays');
  // …and the way each says to bring one back works.
  const shown = s.sumo(['show', `m${rule}`]).out;
  assert.match(shown, new RegExp(`^archived: adopt: stale — sumo confirm m${rule} brings it back$`, 'm'));
  assert.match(s.sumo(['confirm', `m${rule}`]).out, new RegExp(`^brought back m${rule} \\[rule·global·stated\\]`));
});

test('the tidy asks the model about a memory once, and about none while the home waits to be adopted', () => {
  const s = home();
  const ids = seed(s, 2, { type: 'rule', own: true, body: (i) => `always lint before commit number ${i}` });
  s.sql((db) => db.prepare(`INSERT INTO meta (key, value) VALUES ('memory.adopt', 'due')`).run());
  willLabel(s, ids.map((id) => ({ id, topic: `lint-${id}`, keys: ['eslint'] })));
  assert.equal(s.sumo(['memory', 'run', '--tidy']).code, 0);
  assert.equal(calls(s, 'dream-keys').length, 0, 'no paid call, and no topic on what a plan is still to sort');
  assert.deepEqual(rows(s).map((m) => m.topic), [null, null]);

  // Adopted: asked — and one the model gave nothing for is not asked again next week, or ever.
  s.sql((db) => db.prepare(`UPDATE meta SET value = ? WHERE key = 'memory.adopt'`).run(ago(0)));
  willLabel(s, [{ id: ids[0], topic: 'lint-before-commit', keys: ['eslint'] }, { id: ids[1], topic: '', keys: [] }]);
  assert.match(s.sumo(['memory', 'run', '--tidy']).out, /a topic and search terms for 1 memory: m1/);
  assert.equal(calls(s, 'dream-keys').length, 1);
  assert.match(s.sumo(['memory', 'run', '--tidy']).out, /^tidy: nothing to do — memory has nothing to tidy$/m);
  assert.equal(calls(s, 'dream-keys').length, 1);
});

test('a job\'s brief carries the project\'s facts that its task\'s own words call up — a line each with its id, in a small budget, counted as used — and says how many more there are', () => {
  const s = home();
  s.routerWillSay('sonnet', 'medium');
  const [port] = seed(s, 1, { scope: 'project:slate', body: () => 'The slate staging database listens on port 5433, not 5432.' });
  seed(s, 6, { scope: 'project:slate', body: (i) => `The image resizer trap number ${i}: thumbnails must be under 200kb.` });
  seed(s, 1, { scope: 'global', body: () => 'The staging database of another machine is on port 9999.' });
  seed(s, 1, { type: 'rule', scope: 'project:slate', body: () => 'slate deploys only on tuesdays' });
  const made = s.sumo(['job', 'new', '--project', 'slate', '--title', 'staging database connection', '--agent', 'worker'], { input: 'The connection to the staging database fails at start. Find why and fix it.' });
  assert.equal(made.code, 0, made.err);
  const brief = s.sumo(['job', 'brief', '1']).out;
  assert.match(brief, new RegExp(`^fact m${port}: The slate staging database listens on port 5433, not 5432\\.$`, 'm'));
  assert.doesNotMatch(brief, /thumbnails|port 9999/, 'only what the task calls up, and only the project\'s');
  assert.match(brief, /^\(6 more facts about slate: search_memory finds them\)$/m);
  assert.match(brief, /slate deploys only on tuesdays/);
  assert.deepEqual(rows(s, `id = ${port}`).map((m) => m.hits), [1], 'given to a job is used: it does not age out');
  assert.equal(rows(s, `hits > 0 AND type = 'fact'`).length, 1);
  // The chat's block stays rules only.
  assert.doesNotMatch(s.sumo(['prime']).out, /port 5433/);
});
