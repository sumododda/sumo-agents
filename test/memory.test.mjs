import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { add, score } from '../src/memory.mjs';
import { REPO_ROOT } from '../src/paths.mjs';
import { redact } from '../src/redact.mjs';
import { overlap } from '../src/text.mjs';
import { HAS_PTY, sandbox } from './helpers.mjs';

test('a fact is found by a differently-worded question; a rule is not looked up — the block carries it — unless it is asked for outright', () => {
  const s = sandbox();
  assert.match(s.sumo(['add', 'fact', 'pushes to main are refused by the server; a change lands through a pull request']).out, /^saved m1 \[fact·global·stated\]/);
  assert.match(s.sumo(['add', 'rule', 'never push to main; always open a pull request']).out, /^saved m2 \[rule·global·stated\]/);

  const found = s.sumo(['search', 'how should I be pushing changes']);
  assert.equal(found.code, 0, found.err);
  assert.match(found.out, /^m1 \[fact·global·stated\] pushes to main are refused/);
  assert.doesNotMatch(found.out, /^m2 /m);
  assert.match(s.sumo(['search', 'how should I be pushing changes', '--type', 'rule']).out, /^m2 \[rule·global·stated\] never push to main/m);
});

test('the kinds from before there were two are still taken, each read as the kind it became, with a line saying so', () => {
  const s = sandbox();
  const said = [['preference', 'rule', 'keep replies short'], ['decision', 'fact', 'the docs moved to mkdocs'], ['gotcha', 'fact', 'the staging database listens on port 5433']];
  for (const [i, [word, kind, text]] of said.entries()) {
    const run = s.sumo(['add', word, text]);
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, `saved m${i + 1} [${kind}·global·stated] ${text}\n"${word}" is read as ${kind}: memory has two kinds now, rule and fact\n`);
  }
  assert.doesNotMatch(s.sumo(['add', 'fact', 'said as what it is']).out, /is read as/);
  // And in a search that names one.
  assert.match(s.sumo(['search', 'replies short', '--type', 'preference']).out, /^m1 \[rule·/);
});

test('asking about something never said gets an explicit "nothing", and nothing is kept of what was asked', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'the office is closed on fridays']);

  const miss = s.sumo(['search', 'kubernetes deployment strategy ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8']);
  assert.equal(miss.code, 0);
  assert.match(miss.out, /^nothing in memory for: kubernetes deployment strategy/);
  for (const file of ['memory.db', 'memory.db-wal']) {
    if (existsSync(join(s.home, file))) assert.equal(readFileSync(join(s.home, file)).includes('kubernetes'), false, `${file} holds the search`);
  }
});

test('superseding keeps the history and hides the old memory by default', () => {
  const s = sandbox();
  s.addProject('simba');
  s.sumo(['add', 'fact', 'simba uses bun as its package manager', '--project', 'simba']);
  const replaced = s.sumo(['add', 'fact', 'simba uses pnpm as its package manager', '--project', 'simba', '--supersedes', 'm1']);
  assert.equal(replaced.code, 0, replaced.err);

  const now = s.sumo(['search', 'package manager', '--project', 'simba']).out;
  assert.match(now, /pnpm/);
  assert.doesNotMatch(now, /bun/);

  assert.match(s.sumo(['search', 'package manager', '--project', 'simba', '--all']).out, /m1 \[fact·simba·stated·superseded\]/);

  const history = s.sumo(['history', 'm2']).out.trim().split('\n');
  assert.equal(history.length, 2);
  assert.match(history[0], /^m1 .*superseded .*bun/);
  assert.match(history[1], /^m2 .*active .*pnpm/);
  assert.match(s.sumo(['show', 'm1']).out, /superseded by: m2/);
});

test('adding something close to an existing memory shows it, and the two can be linked afterwards', () => {
  const s = sandbox();
  s.sumo(['add', 'rule', 'use npm for installing packages']);
  const second = s.sumo(['add', 'rule', 'use pnpm for installing packages, never npm']);
  assert.match(second.out, /similar — if m2 replaces one: sumo supersede <old-id> m2/);
  assert.match(second.out, /\n {2}m1 \[rule·global·stated\] use npm/);

  assert.match(s.sumo(['supersede', 'm1', 'm2']).out, /^superseded m1/);
  assert.doesNotMatch(s.sumo(['search', 'installing packages', '--type', 'rule']).out, /m1 /);

  const unrelated = s.sumo(['add', 'rule', 'write commit messages in the imperative mood']);
  assert.doesNotMatch(unrelated.out, /similar/);
});

test('two sentences about the same thing are recognised despite different word forms', () => {
  assert.equal(overlap('uses pnpm for installing packages', 'use pnpm to install a package'), 1);
  assert.equal(overlap('pushed the fixes', 'pushing a fix'), 1);
  assert.equal(overlap('never push to main', 'write tests first'), 0);
  assert.equal(overlap('the class compiles', 'classes compile'), 1);
});

test("one project's memory never appears in another project's search — only a count does", () => {
  const s = sandbox();
  s.addProject('simba');
  s.addProject('slate');
  s.sumo(['add', 'fact', 'integration tests need REDIS_URL set', '--project', 'simba']);

  for (const args of [['search', 'integration tests redis'], ['search', 'integration tests redis', '--project', 'slate']]) {
    const out = s.sumo(args).out;
    assert.match(out, /^nothing in memory for/);
    assert.doesNotMatch(out, /REDIS_URL/);
    assert.match(out, /^all the words: simba \(1\) — search there with --project simba$/m, 'every word is in simba: a count, and where to look');
  }

  assert.match(s.sumo(['search', 'integration tests redis', '--project', 'simba']).out, /REDIS_URL/);
  assert.match(s.sumo(['search', 'integration tests redis', '--everywhere']).out, /REDIS_URL/);
});

test('a project can be named by its alias, and an unknown project is refused', () => {
  const s = sandbox();
  s.addProject('proj-simba', 'simba');
  assert.match(s.sumo(['add', 'fact', 'ships behind a feature flag', '--project', 'simba']).out, /\[fact·proj-simba·stated\]/);

  const unknown = s.sumo(['add', 'fact', 'anything', '--project', 'nope']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /unknown project "nope"/);
});

test('ranking: the project being worked on beats global, and what was stated beats what was scanned', () => {
  const now = '2026-09-17T00:00:00.000Z';
  const base = { rank: -1, scope: 'global', provenance: 'stated', type: 'fact', importance: 0.6, valid_from: now };
  const ctx = { projectScope: 'project:simba', now, bestRank: -1 };

  assert.ok(score({ ...base, scope: 'project:simba' }, ctx) > score(base, ctx));
  assert.ok(score(base, ctx) > score({ ...base, scope: 'project:slate' }, ctx));
  assert.ok(score(base, ctx) > score({ ...base, provenance: 'scanned' }, ctx));

  // Age does not rank: a fact nobody uses is put away after sixty days, and one still used is as true as a new one.
  assert.equal(score(base, ctx), score({ ...base, valid_from: '2024-09-17T00:00:00.000Z' }, ctx));

  // Trust outweighs a moderately better text match, but not a far better one.
  const scanned = { ...base, type: 'fact', provenance: 'scanned' };
  const stated = { ...base, type: 'fact' };
  assert.ok(score({ ...stated, rank: -0.7 }, ctx) > score({ ...scanned, rank: -1 }, ctx));
  assert.ok(score({ ...stated, rank: -0.2 }, ctx) < score({ ...scanned, rank: -1 }, ctx));
});

test('a memory held for the user stays out of search until they say yes, and is gone for good on no', () => {
  const s = sandbox();
  s.sumo(['config']);
  s.sql((db) => {
    const insert = db.prepare(
      `INSERT INTO memories (type, scope, body, provenance, state, importance, written_by, valid_from, created_at, held_for, derived_by)
       VALUES ('fact', 'global', ?, 'inferred', 'unconfirmed', 0.6, 'worker', ?, ?, 'outside', 'x1')`,
    );
    const at = new Date().toISOString();
    insert.run('prefers short pull request descriptions', at, at);
    insert.run('prefers tabs over spaces', at, at);
  });

  assert.match(s.sumo(['search', 'pull request descriptions']).out, /^nothing in memory/);

  assert.match(s.sumo(['confirm', 'm1']).out, /^confirmed m1 \[fact·global·stated\]/);
  assert.equal(s.sql((db) => db.prepare('SELECT derived_by FROM memories WHERE id = 1').get().derived_by), null, 'confirmed, it is the user\'s: no pass rewrites it, no full scope puts it away');
  assert.match(s.sumo(['search', 'pull request descriptions']).out, /m1 /);

  assert.match(s.sumo(['reject', 'm2']).out, /^rejected m2/);
  assert.match(s.sumo(['search', 'tabs spaces']).out, /^nothing in memory/);
  assert.equal(s.sumo(['confirm', 'm2']).code, 1);
});

test('a memory waits unconfirmed only when it is held for the user, and only for a reason that is named — an outside read, a save from the model\'s shell, a matter their own memory settles, a full scope; a guess is refused, and nothing else in the code holds one', () => {
  const s = sandbox();
  s.sumo(['config']);
  s.sql((db) => {
    assert.throws(() => add(db, { type: 'rule', body: 'probably likes tabs', provenance: 'inferred' }), /a guess is not kept/);
    assert.throws(() => add(db, { type: 'rule', body: 'probably likes tabs', heldFor: 'hunch' }), /unknown reason to hold a memory "hunch" — one of: outside, shell, own, full$/);
    assert.throws(() => add(db, { type: 'preference', body: 'likes tabs' }), /unknown type "preference" — one of: rule, fact, procedure/, 'the store knows two kinds and the workflow; the old words are the command line\'s to read');
    const outside = add(db, { type: 'fact', body: 'the vendor api allows ten requests a minute', heldFor: 'outside', writtenBy: 'scribe', derivedBy: 'x1' }).memory;
    assert.deepEqual([outside.state, outside.provenance, outside.held_for], ['unconfirmed', 'inferred', 'outside']);
    assert.equal(add(db, { type: 'fact', body: 'the staging server runs on the mac mini', writtenBy: 'scribe', derivedBy: 'x1' }).memory.state, 'active', 'what the pass files is active, or it is not filed');
  });
  // From the model's shell, what the user never typed: held, said why, and theirs once they say yes.
  const shell = s.sumo(['add', 'rule', 'always rebase before review'], { extraEnv: { SUMO_TOOL: '1' } });
  assert.match(shell.out, /held as unconfirmed/);
  assert.deepEqual({ ...s.sql((db) => db.prepare('SELECT state, held_for FROM memories WHERE id = 3').get()) }, { state: 'unconfirmed', held_for: 'shell' });
  assert.match(s.sumo(['confirm', 'm3']).out, /^confirmed m3 \[rule·global·stated\]/);
  assert.deepEqual({ ...s.sql((db) => db.prepare('SELECT state, provenance, derived_by FROM memories WHERE id = 3').get()) }, { state: 'active', provenance: 'stated', derived_by: null });
  assert.deepEqual(s.sql((db) => db.prepare(`SELECT held_for FROM memories WHERE state = 'unconfirmed'`).all().map((r) => r.held_for)), ['outside']);

  // The code itself: one door sets the state (memory.add, from heldFor), and the one statement that holds a job's
  // gotchas after the fact names the outside read in the same breath. The migrations are history, not a path.
  const src = join(REPO_ROOT, 'src');
  const writers = readdirSync(src)
    .filter((f) => f.endsWith('.mjs') && f !== 'db.mjs')
    .flatMap((f) => readFileSync(join(src, f), 'utf8').split('\n').filter((l) => /SET [^`]*state = 'unconfirmed'|'unconfirmed' *:|\? *'unconfirmed'/.test(l)).map((l) => [f, l.trim()]));
  assert.deepEqual(writers.map(([f]) => f).sort(), ['jobs.mjs', 'memory.mjs'], writers.map(([f, l]) => `${f}: ${l}`).join('\n'));
  assert.match(writers.find(([f]) => f === 'jobs.mjs')[1], /held_for = 'outside'/);
  assert.match(writers.find(([f]) => f === 'memory.mjs')[1], /^heldFor \? 'unconfirmed' : 'active',$/);
});

test('a forgotten memory is said as forgotten, not by the name it is stored under', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'a fact to let go']);
  assert.match(s.sumo(['forget', 'm1']).out, /^forgot m1 \[fact·global·stated·forgotten\] a fact to let go$/m);
});

test('forget hides a memory but keeps the record; purge erases it, and its id is never reused', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'the staging database lives on host alpha']);
  s.sumo(['add', 'fact', 'the office wifi password hint is the cat']);

  assert.match(s.sumo(['forget', 'm1']).out, /^forgot m1 .*forgotten/);
  assert.match(s.sumo(['search', 'staging database']).out, /^nothing in memory/);
  assert.match(s.sumo(['show', 'm1']).out, /host alpha/);

  assert.match(s.sumo(['forget', 'm2', '--purge', '--yes']).out, /^purged m2/);
  assert.equal(s.sumo(['show', 'm2']).code, 1);
  assert.match(s.sumo(['search', 'wifi password', '--all']).out, /^nothing in memory/);

  assert.match(s.sumo(['add', 'fact', 'something new']).out, /^saved m3 /);
});

test('purge leaves nothing of what it erased in the database files: not the memory, not the sentence, not their index entries', () => {
  const s = sandbox();
  const secret = 'zq7hunter2vault'; // a shape the scrubber does not know, which is when purge is needed
  s.hook('prompt', { session_id: 'sess-p', prompt: `the staging login is admin / ${secret}, remember that` });
  s.modelWillSay([{ op: 'add', kind: 'fact', scope: 'global', topic: 'staging-login', sentence: `The staging login is admin / ${secret}.`, turn: 1, quote: `the staging login is admin / ${secret}`, keys: [] }]);
  assert.match(s.sumo(['memory', 'run']).out, /saved m1 /);
  assert.equal(s.sql((db) => db.prepare('SELECT source_turn FROM memories WHERE id = 1').get().source_turn), 1);

  assert.match(s.sumo(['forget', 'm1', '--purge', '--yes']).out, /^purged m1/);
  for (const file of ['memory.db', 'memory.db-wal']) {
    const path = join(s.home, file);
    if (existsSync(path)) assert.equal(readFileSync(path).includes(secret), false, `${file} still holds the purged words`);
  }
});

test('secrets are scrubbed before storage, while paths and commit hashes survive', () => {
  const s = sandbox();
  const added = s.sumo(['add', 'fact', 'the deploy key is sk-abcdefghijklmnopqrstuvwxyz123456 and api_key=hunter2hunter2']);
  assert.match(added.out, /redacted 2 secret-looking values/);
  const stored = s.sql((db) => db.prepare('SELECT body FROM memories WHERE id = 1').get().body);
  assert.doesNotMatch(stored, /sk-abc|hunter2/);
  assert.match(stored, /\[redacted\]/);

  const harmless =
    'see /Users/sumo/projects/some-very-long-directory-name/src/components/BriefingGenerator.tsx at 4f2a9c1e8b7d6f5a4c3b2a1908f7e6d5c4b3a291';
  assert.deepEqual(redact(harmless), { text: harmless, count: 0 });
});

test('a workflow is taught once, found by its cue, and shown in full', () => {
  const s = sandbox();
  const steps = '1. run the tests\n2. bump the version\n3. open a PR with the changelog\n';
  const learned = s.sumo(['learn', 'ship it', '--cue', 'ship it'], { input: steps });
  assert.equal(learned.code, 0, learned.err);
  assert.match(learned.out, /^saved m1 \[proc·global·stated\] "ship it" — when: ship it/);

  assert.match(s.sumo(['search', 'ship it', '--type', 'workflow']).out, /m1 \[proc/);
  assert.match(s.sumo(['search', 'ship it']).out, /^nothing in memory for: ship it/, 'a workflow is not a fact: it is named in the block, and searched only by name');
  assert.match(s.sumo(['show', 'm1']).out, /2\. bump the version/);

  assert.equal(s.sumo(['learn', 'empty one'], { input: '' }).code, 2);
  assert.equal(s.sumo(['add', 'procedure', 'x']).code, 2);
});

test('export renders a readable view grouped by project and kind, and a complete JSON dump', () => {
  const s = sandbox();
  s.addProject('simba');
  s.sumo(['add', 'rule', 'be concise']);
  s.sumo(['add', 'fact', 'tests need REDIS_URL', '--project', 'simba']);
  s.sumo(['add', 'fact', 'old fact']);
  s.sumo(['forget', 'm3']);

  const md = s.sumo(['export']).out;
  assert.match(md, /^# Memory/);
  assert.match(md, /## Global\n\n### Rules\n\n- be concise _\(m1 · stated · \d{4}-\d{2}-\d{2}\)_/);
  assert.match(md, /## Project: simba \(\/tmp\/projects\/simba\)\n\n### Facts\n\n- tests need REDIS_URL/);
  assert.doesNotMatch(md, /old fact/);

  const dump = JSON.parse(s.sumo(['export', '--json']).out);
  assert.equal(dump.memories.length, 3);
  assert.equal(dump.projects[0].slug, 'simba');
});

test('backup writes a private snapshot and keeps only the newest five', () => {
  const s = sandbox();
  s.sumo(['add', 'rule', 'be concise']);
  for (let i = 0; i < 7; i++) assert.equal(s.sumo(['backup']).code, 0);

  const dir = join(s.home, 'backups');
  const files = readdirSync(dir);
  assert.equal(files.length, 5);
  assert.equal(statSync(join(dir, files[0])).mode & 0o777, 0o600);
});

test('a wrong first guess gets an answer complete enough to make the second one right', () => {
  const s = sandbox();

  // The docs say "workflow", the store says "procedure": either word, tried with add, gets the whole recipe at once.
  for (const word of ['workflow', 'procedure']) {
    const run = s.sumo(['add', word, 'PR creation: run CI, then open the PR']);
    assert.equal(run.code, 2);
    assert.match(run.err, /saved with sumo learn, not sumo add/);
    assert.match(run.err, /sumo learn "<short title>" --cue ".*" \[--gate '<regex>'\] \[--project S\] <<'EOF'\n1\. first step/);
  }

  // An unknown kind is shown only what add really accepts — never one add would then refuse.
  const unknown = s.sumo(['add', 'opinion', 'x']);
  assert.match(unknown.err, /unknown kind "opinion" — rule \(how you want things done\) or fact \(something true to know\); for a workflow: sumo learn/);
  assert.doesNotMatch(unknown.err, /procedure/);

  // Asking any command for help is never an error.
  for (const args of [['learn', '--help'], ['learn', 'some title', '--help'], ['job', '-h'], ['search', '--help'], ['add', '--help']]) {
    const run = s.sumo(args);
    assert.deepEqual([run.code, run.err], [0, ''], args.join(' '));
    assert.match(run.out, /^sumo /);
  }
  assert.match(s.sumo(['learn', '--help']).out, /steps come on stdin/);

  s.sumo(['learn', 'ship it', '--cue', 'ship it'], { input: '1. run the tests\n2. tag it\n' });
  assert.match(s.sumo(['search', 'ship', '--type', 'workflow']).out, /m1 \[proc/);
});

test('mistakes in how sumo is called exit 2 with a plain message', () => {
  const s = sandbox();
  for (const [args, message] of [
    [['frobnicate'], /unknown command/],
    [['add', 'opinion', 'x'], /unknown kind "opinion"/],
    [['search', 'x', '--projct', 'y'], /unknown option --projct/],
    [['search', 'x', '--project'], /--project needs a value/],
    [['show', 'twelve'], /not a memory id/],
    [['add', 'fact', '   '], /nothing to remember/],
  ]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.err}`);
    assert.match(run.err, message);
  }
});

test('purge reaches every backup: none of them holds the erased words afterwards, not even in its search index', () => {
  const s = sandbox();
  const secret = 'zanzibarquux'; // one word: the full-text index keeps it whole
  assert.match(s.sumo(['add', 'rule', `Always use ${secret} for deploys`]).out, /saved m1 /);
  s.sumo(['backup']);
  const purged = s.sumo(['forget', 'm1', '--purge', '--yes']);
  assert.match(purged.out, /^purged m1 — erased, not recoverable, and from 1 backup;/m);
  for (const file of readdirSync(join(s.home, 'backups'))) {
    assert.equal(readFileSync(join(s.home, 'backups', file)).includes(secret), false, `${file} still holds the purged words`);
  }
});

test('purge reaches the copies a restore or an upgrade set aside, too: none of them holds the erased words afterwards', () => {
  const s = sandbox();
  const secret = 'quokkavelvet';
  s.sumo(['add', 'rule', `Always use ${secret} for deploys`]);
  s.sumo(['backup']);
  const [copy] = readdirSync(join(s.home, 'backups'));
  const aside = ['memory.db.pre-v13.bak', 'memory.db.damaged-2026-10-28T05-07-26-518Z', 'memory.db.replaced-2026-10-28T05-08-00-000Z'];
  for (const name of aside) copyFileSync(join(s.home, 'backups', copy), join(s.home, name));
  const purged = s.sumo(['forget', 'm1', '--purge', '--yes']);
  assert.match(purged.out, /^purged m1 — erased, not recoverable, and from 4 backups;/m);
  for (const name of aside) assert.equal(readFileSync(join(s.home, name)).includes(secret), false, `${name} still holds the purged words`);
});

test('a memory typed at a terminal is written by the user; one added from a shell with no terminal — another harness\'s model — is not', { skip: !HAS_PTY && 'no python3 pty here' }, () => {
  const s = sandbox();
  assert.equal(s.typed(['add', 'fact', 'typed by hand'], '', 'never asked').code, 0);
  s.sumo(['add', 'fact', 'added by a tool']);
  assert.match(s.sumo(['show', 'm1']).out, /^written by: user$/m);
  assert.match(s.sumo(['show', 'm2']).out, /^written by: chat-model$/m);
});

test('erasing for good asks first: with no terminal and no --yes nothing is erased, and the way to go on is said', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'a fact worth keeping']);
  const refused = s.sumo(['forget', 'm1', '--purge']);
  assert.equal(refused.code, 2);
  assert.equal(refused.err, 'sumo: erasing m1 for good cannot be undone, so it asks first — run it in a terminal, or add --yes\n');
  assert.match(s.sumo(['show', 'm1']).out, /a fact worth keeping/);
});

test('at a terminal, erasing for good shows the memory and goes ahead only when its id is typed back', { skip: !HAS_PTY && 'no python3 pty here' }, () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'a fact worth keeping']);
  const declined = s.typed(['forget', 'm1', '--purge'], 'yes', ':');
  assert.match(declined.out, /m1 \[fact·global·stated\] a fact worth keeping\nErase m1 for good, from every backup too\? Type m1 to confirm:/);
  assert.match(declined.out, /sumo: nothing was erased — the answer was not m1/);
  assert.equal(declined.code, 1);
  assert.match(s.sumo(['show', 'm1']).out, /a fact worth keeping/);
  const done = s.typed(['forget', 'm1', '--purge'], 'm1', ':');
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /purged m1 — erased, not recoverable/);
});

test('a backup that cannot be cleaned whole is left as it was and named, never half-purged', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const s = sandbox();
  s.hook('prompt', { session_id: 'sess-o', prompt: 'the old vault word is quokkaglimmer, remember that' });
  s.modelWillSay([{ op: 'add', kind: 'fact', scope: 'global', topic: 'vault-word', sentence: 'The old vault word is quokkaglimmer.', turn: 1, quote: 'the old vault word is quokkaglimmer', keys: [] }]);
  assert.match(s.sumo(['memory', 'run']).out, /saved m1 /);
  s.sumo(['backup']);
  const [file] = readdirSync(join(s.home, 'backups'));
  const old = new DatabaseSync(join(s.home, 'backups', file));
  old.exec('DROP TABLE user_turns_fts');
  old.close();
  const purged = s.sumo(['forget', 'm1', '--purge', '--yes']);
  assert.match(purged.out, /still in 1 backup that could not be cleaned — delete it by hand/);
  const after = new DatabaseSync(join(s.home, 'backups', file));
  assert.equal(after.prepare('SELECT COUNT(*) AS n FROM memories WHERE id = 1').get().n, 1, 'the memory is still there, not half-removed');
  after.close();
});

test('the same sentence added twice is one memory, whichever kind it is added as: the second add names the one there and stores nothing, while a different sentence or another project is its own', () => {
  const s = sandbox();
  s.addProject('slate');
  assert.match(s.sumo(['add', 'rule', 'Keep replies short']).out, /^saved m1 /);
  for (const again of ['Keep replies short', 'Keep replies short.', '  Keep  replies short ']) {
    const run = s.sumo(['add', 'rule', again]);
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, 'already known as m1 [rule·global·stated] Keep replies short — nothing was added\n');
  }
  assert.equal(s.sql((db) => db.prepare('SELECT count(*) AS n FROM memories').get().n), 1);
  assert.equal(s.sumo(['prime']).out.match(/Keep replies short/g).length, 1, 'once in the block a session starts with');
  // Compared as a save is held against what the user typed: another case is the same sentence, another word is not.
  assert.match(s.sumo(['add', 'rule', 'KEEP REPLIES SHORT!']).out, /^already known as m1 /);
  assert.match(s.sumo(['add', 'rule', 'Keep replies shorter']).out, /^saved m2 /);
  // A rule and a fact that say one sentence are one memory: a second copy would be a second line somewhere.
  assert.match(s.sumo(['add', 'fact', 'Keep replies short']).out, /^already known as m1 \[rule·/);
  assert.match(s.sumo(['add', 'rule', 'Keep replies short', '--project', 'slate']).out, /^saved m3 /);
  // Forgotten, it can be said again; and a replacement named is made.
  s.sumo(['forget', 'm1']);
  assert.match(s.sumo(['add', 'rule', 'Keep replies short']).out, /^saved m4 /);
  assert.match(s.sumo(['add', 'rule', 'Keep replies short', '--supersedes', 'm4']).out, /^already known as m4 /, 'nor is it made as a replacement of itself');
});

test('a memory is pinned and unpinned after it was added: pinned comes first in the block, its history says who did it, and only an active one can be', () => {
  const s = sandbox();
  s.sumo(['add', 'rule', 'write commit messages in the imperative mood']);
  s.sumo(['add', 'rule', 'keep pull request descriptions short']);
  const order = () => s.sumo(['prime']).out.split('\n').filter((l) => l.startsWith('- m')).map((l) => l.slice(2, 4));
  assert.deepEqual(order(), ['m1', 'm2'], 'in the order they were said');
  assert.equal(s.sumo(['pin', 'm2']).out, 'pinned m2 [rule·global·stated·pinned] keep pull request descriptions short\n');
  assert.deepEqual(order(), ['m2', 'm1'], 'pinned first');
  assert.match(s.sumo(['pin', 'm2']).out, /^pinned m2 /, 'twice is once');
  assert.equal(s.sumo(['unpin', 'm2']).out, 'unpinned m2 [rule·global·stated] keep pull request descriptions short\n');
  assert.deepEqual(order(), ['m1', 'm2']);
  assert.deepEqual(s.sql((db) => db.prepare(`SELECT op, actor FROM memory_events WHERE memory_id = 2 AND op LIKE '%pinned' ORDER BY id`).all().map((e) => `${e.op} by ${e.actor}`)), ['pinned by user', 'unpinned by user']);

  s.sumo(['forget', 'm2']);
  const gone = s.sumo(['pin', 'm2']);
  assert.equal(gone.code, 1);
  assert.match(gone.err, /m2 is invalid — only an active memory can be pinned/);
  assert.equal(s.sumo(['pin']).code, 2);
  assert.equal(s.sumo(['pin', 'm1', 'm2']).code, 2);
  assert.match(s.sumo(['pin', 'm1'], { extraEnv: { SUMO_JOB: '3', SUMO_TOOL: '1' } }).err, /a job never writes memory/);
  assert.match(s.sumo(['help']).out, /pin\|unpin/);
  assert.match(s.sumo(['help', 'pin']).out, /sumo pin <id>/);
});

test('sumo show names the turn a memory was drawn from, so the words it rests on are one command away', () => {
  const s = sandbox();
  s.hook('prompt', { session_id: 'one', prompt: 'Always squash before merging.' });
  s.sumo(['add', 'rule', 'Always squash before merging'], { extraEnv: { SUMO_TOOL: '1' } });
  assert.match(s.sumo(['show', 'm1']).out, /^from: t1 \(sumo show t1\)$/m);
  s.sumo(['add', 'rule', 'typed by hand, from no turn']);
  assert.doesNotMatch(s.sumo(['show', 'm2']).out, /^from:/m);
});

test("the model's shell saving the same guess again adds no second copy: one memory waits, and the user is asked once", () => {
  const s = sandbox();
  const tool = { extraEnv: { SUMO_TOOL: '1' } };
  assert.match(s.sumo(['add', 'rule', 'the user likes purple themes'], tool).out, /^saved m1 \[rule·global·inferred·unconfirmed\]/);
  for (const again of ['the user likes purple themes', 'the user likes purple themes.']) {
    const run = s.sumo(['add', 'rule', again], tool);
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, 'already held as m1 [rule·global·inferred·unconfirmed] the user likes purple themes — it waits for the user\'s yes (sumo confirm m1); nothing was added\n');
  }
  assert.equal(s.sql((db) => db.prepare('SELECT count(*) AS n FROM memories').get().n), 1);
  assert.equal(s.sumo(['prime']).out.match(/Ask the user/g).length, 1);
  // The user has now said it: saved again, the copy that waited is theirs — confirmed, with the turn they said it in — and there is still one.
  s.hook('prompt', { session_id: 'one', prompt: 'the user likes purple themes' });
  assert.equal(s.sumo(['add', 'rule', 'the user likes purple themes'], tool).out, 'confirmed m1 [rule·global·stated] the user likes purple themes — the user has said it since; nothing was added\n');
  assert.deepEqual(s.sql((db) => db.prepare('SELECT id, state, held_for, source_turn, source_session FROM memories').all().map((m) => ({ ...m }))), [{ id: 1, state: 'active', held_for: 'shell', source_turn: 1, source_session: 'one' }]);
  assert.doesNotMatch(s.sumo(['prime']).out, /Ask the user/);
  // Typed by the user at their own shell, a guess that waits is theirs the same way.
  s.sumo(['add', 'fact', 'the build box is called simba'], tool);
  assert.match(s.sumo(['add', 'fact', 'the build box is called simba']).out, /^confirmed m2 \[fact·global·stated\] the build box is called simba — /);
  assert.equal(s.sql((db) => db.prepare('SELECT count(*) AS n FROM memories').get().n), 2);
});

test('a replacement that memory already holds is not added again: --supersedes puts the old one behind the one there', () => {
  const s = sandbox();
  s.sumo(['add', 'rule', 'slate uses pnpm for installs']);
  s.sumo(['add', 'rule', 'slate uses bun for installs']);
  const run = s.sumo(['add', 'rule', 'slate uses bun for installs.', '--supersedes', 'm1']);
  assert.equal(run.out, 'already known as m2 [rule·global·stated] slate uses bun for installs — nothing was added; it now replaces m1\n');
  assert.deepEqual(s.sql((db) => db.prepare('SELECT id, state, superseded_by FROM memories ORDER BY id').all().map((m) => ({ ...m }))), [{ id: 1, state: 'superseded', superseded_by: 2 }, { id: 2, state: 'active', superseded_by: null }]);
  // Naming itself as what it replaces changes nothing, and says so.
  assert.equal(s.sumo(['add', 'rule', 'slate uses bun for installs', '--supersedes', 'm2']).out, 'already known as m2 [rule·global·stated] slate uses bun for installs — nothing was added\n');
  assert.equal(s.sql((db) => db.prepare('SELECT state FROM memories WHERE id = 2').get().state), 'active');
});
