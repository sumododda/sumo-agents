// The filing half of the memory pass: one reading of each finished conversation, from the journal, in batches a
// model can hold; every model call in the extraction ledger; a batch that cannot be read split and at last set aside;
// a model that answers nothing pausing the filing; nothing kept without the user's own words, in the turn named,
// behind it; and a statement on the topic of a derived memory taking its place as it is filed.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractorVersion, filingState } from '../src/ledger.mjs';
import { NO_KEY, sandbox } from './helpers.mjs';

/** Every request the stand-in was sent, in order. */
const asked = (s) => {
  const file = join(s.root, 'model-saw.json.all');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};
const say = (s, id, prompt) => s.hook('prompt', { session_id: id, prompt });
const end = (s, id) => s.hook('session-end', { session_id: id, reason: 'other' });
const rows = (s, sql) => s.sql((db) => db.prepare(sql).all().map((r) => ({ ...r })));
/** A pass's operations through the rules with no pass: what `sumo apply` printed. */
const apply = (s, ops) => {
  const file = join(s.root, 'ops.json');
  writeFileSync(file, JSON.stringify({ ops }));
  return s.sumo(['apply', file]).out;
};
const SQUASH = { op: 'add', kind: 'rule', scope: 'global', topic: 'merge-style', sentence: 'Always squash merge on GitHub.', turn: 1, quote: 'always squash merge on github', keys: [] };

test('a conversation is read once it is over: a turn ending starts no pass, the session ending starts one', () => {
  const s = sandbox();
  say(s, 'a', 'from now on always squash merge on github');
  s.hook('stop', { session_id: 'a', last_assistant_message: 'Noted.', stop_hook_active: false });
  assert.deepEqual(s.spawned(), [], 'a turn that ended is not a conversation that ended');
  s.modelWillSay([SQUASH]);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /^nothing to do — nothing new was said/, 'still going on: the pass a session starts does not read it');

  end(s, 'a');
  assert.deepEqual(s.spawned(), ['memory run --auto']);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /^read 1 turns[\s\S]*saved m1 \[rule·global·stated\] Always squash merge on GitHub\.$/m);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /^nothing to do — nothing new was said/, 'and once is all');
  assert.equal(asked(s).filter((r) => r.kind === 'scribe').length, 1);
});

test('a conversation nobody has spoken in for thirty minutes is over: the next session starting has it read', () => {
  const s = sandbox();
  say(s, 'closed-terminal', 'from now on always squash merge on github');
  s.hook('session-start', { session_id: 'next', source: 'startup' });
  assert.deepEqual(s.spawned(), [], 'a minute old: it may still be going on');

  const then = new Date(Date.now() - 31 * 60_000).toISOString();
  s.sql((db) => db.prepare(`UPDATE sessions SET started_at = ?, last_turn_at = ? WHERE id = 'closed-terminal'`).run(then, then));
  s.hook('session-start', { session_id: 'next', source: 'startup' });
  assert.deepEqual(s.spawned(), ['memory run --auto']);
  s.modelWillSay([SQUASH]);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /^read 1 turns/);
});

test('asked by hand, the pass also reads a conversation still going on, and what is said in the rest of it is read later', () => {
  const s = sandbox();
  say(s, 'open', 'from now on always squash merge on github');
  s.modelWillSay([SQUASH]);
  assert.match(s.sumo(['memory', 'run']).out, /^read 1 turns[\s\S]*saved m1 /);

  say(s, 'open', 'and keep pull request descriptions short');
  s.modelWillSay([{ ...SQUASH, topic: 'pr-descriptions', sentence: 'Keep pull request descriptions short.', turn: 2, quote: 'keep pull request descriptions short' }]);
  assert.match(s.sumo(['memory', 'run']).out, /^read 1 turns[\s\S]*saved m2 /);
  const shown = s.modelWasShown().prompt;
  assert.match(shown, /\[t2\] user: and keep pull request descriptions short/);
  assert.doesNotMatch(shown, /\[t1\] user:/, 'what was read is not read again');
});

test('only what sumo\'s own chat heard is read: a conversation Claude Code\'s hooks once wrote stays in the journal and is nobody\'s to file', () => {
  const s = sandbox();
  s.sumo(['config']);
  const then = new Date(Date.now() - 3_600_000).toISOString();
  s.sql((db) => {
    db.prepare(`INSERT INTO sessions (id, harness, started_at, last_turn_at, ended_at) VALUES ('cc', 'claude', ?, ?, ?)`).run(then, then, then);
    db.prepare(`INSERT INTO user_turns (session_id, ts, text) VALUES ('cc', ?, 'from now on always squash merge on github')`).run(then);
  });
  s.modelWillSay([SQUASH]);
  s.hook('session-start', { session_id: 'next', source: 'startup' });
  assert.deepEqual(s.spawned(), [], 'no session starts a pass for it');
  assert.match(s.sumo(['memory', 'run']).out, /^nothing to do — nothing new was said/, 'nor is it read when asked by hand');
  assert.match(s.sumo(['memory', 'status']).out, /^waiting {4}0 finished conversations to read/m);
  assert.equal(asked(s).length, 0);
  assert.match(s.sumo(['search', 'squash', 'github', '--turns']).out, /^t1 \[you said\] from now on always squash merge on github/, 'still there to be found, until the journal lets it go');
});

test('the pass reads the journal — the user\'s turns and the replies sumo stored — and never the harness\'s transcript file', () => {
  const s = sandbox();
  const transcript = join(s.root, 'transcript.jsonl');
  writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'ONLY IN THE TRANSCRIPT' }] } })}\n`);
  s.hook('prompt', { session_id: 'j', prompt: 'the tests in simba fail on my machine', transcript_path: transcript });
  s.hook('stop', { session_id: 'j', transcript_path: transcript, last_assistant_message: 'Fixed: the tests only pass with SIMBA_TZ set.', stop_hook_active: false });
  end(s, 'j');
  // A trap the reply reports is the assistant's to say, not the user's: the pass has no operation for it.
  s.modelWillSay([{ op: 'gotcha', scope: 'global', body: 'the tests only pass with SIMBA_TZ set', keys: [] }]);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /dropped — gotcha: operation "gotcha" is not allowed from scribe/);
  assert.deepEqual(rows(s, 'SELECT id FROM memories'), []);
  const shown = s.modelWasShown();
  assert.match(shown.prompt, /^Today's date: \d{4}-\d{2}-\d{2}$/m, 'so a date can be written in full');
  assert.match(shown.prompt, /\[t1\] user: the tests in simba fail on my machine\n\[assistant\]: Fixed: the tests only pass with SIMBA_TZ set\./);
  assert.doesNotMatch(shown.prompt, /ONLY IN THE TRANSCRIPT/);
  assert.match(shown.system, /^Nothing is the answer for most conversations/m);
  assert.deepEqual(shown.schema.properties.ops.items.anyOf[0].properties.quote, { type: 'string', description: "the evidence: the user's exact words, copied from that turn letter for letter, on one line — code checks them against the turn" }, 'no null quote: a statement nobody said cannot be proposed');
});

test('a long conversation is read in several model calls of a bounded size, and a 64,000-character turn is read clipped at its head and tail', () => {
  const s = sandbox();
  const trace = (i) => `turn ${i} failed:\n${'    at Object.<anonymous> (/srv/app/node_modules/x/index.js:12:34)\n'.repeat(60)}`;
  for (let i = 0; i < 20; i++) say(s, 'long', trace(i));
  say(s, 'long', `HEAD-MARK the deploy log follows\n${'the quick brown fox jumps over the lazy dog\n'.repeat(1450)}\nTAIL-MARK and from now on always deploy on tuesdays`);
  const big = s.sql((db) => db.prepare('SELECT id, LENGTH(text) AS n FROM user_turns ORDER BY id DESC LIMIT 1').get());
  assert.ok(big.n > 60_000, `${big.n} characters kept in the journal`);
  end(s, 'long');
  s.modelWillSay([{ ...SQUASH, topic: 'deploy-day', sentence: 'Always deploy on Tuesdays.', turn: big.id, quote: 'always deploy on tuesdays' }]);

  const run = s.sumo(['memory', 'run', '--auto']);
  assert.match(run.out, /^read 21 turns/, run.out + run.err);
  const calls = asked(s).filter((r) => r.kind === 'scribe');
  assert.ok(calls.length >= 3, `${calls.length} calls`);
  assert.ok(Math.max(...calls.map((r) => r.prompt.length)) < 50_000, `largest batch ${Math.max(...calls.map((r) => r.prompt.length))} characters`);
  const clipped = calls.find((r) => r.prompt.includes('HEAD-MARK'));
  assert.match(clipped.prompt, /HEAD-MARK[\s\S]*\[… \d+ characters of this turn not shown …\][\s\S]*TAIL-MARK and from now on always deploy on tuesdays/);
  // The quote is checked against the turn as the journal holds it, whole: the last line of a turn that long is the user's own.
  assert.match(run.out, /saved m1 \[rule·global·stated\] Always deploy on Tuesdays\.$/m);
  assert.equal(s.sql((db) => db.prepare('SELECT COUNT(*) AS n FROM user_turns WHERE scribed = 0').get().n), 0);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /^nothing to do/, 'every turn was read: nothing waits');
});

test('every model call is in the ledger — the turns it covered, the answer as it came, the extractor\'s version — and what it files says which call derived it', () => {
  const s = sandbox();
  say(s, 'a', 'from now on always squash merge on github');
  say(s, 'a', 'thanks');
  end(s, 'a');
  const ops = [SQUASH, { ...SQUASH, kind: 'fact', topic: 'boat', sentence: 'The user owns a boat.', turn: 2, quote: 'a boat I never mentioned' }];
  s.modelWillSay(ops);
  assert.equal(s.sumo(['memory', 'run', '--auto']).code, 0);

  const version = s.sql((db) => extractorVersion(db));
  assert.match(version, /^[0-9a-f]{8}$/);
  const [row] = rows(s, 'SELECT * FROM extractions');
  assert.deepEqual({ status: row.status, attempts: row.attempts, first_turn: row.first_turn, last_turn: row.last_turn, extractor_version: row.extractor_version, error: row.error }, { status: 'ok', attempts: 1, first_turn: 1, last_turn: 2, extractor_version: version, error: null });
  assert.deepEqual(JSON.parse(row.ops_json), ops, 'the raw answer, what was dropped included');
  assert.ok(row.ended_at);
  assert.deepEqual(rows(s, 'SELECT id, derived_by, written_by, source_turn, source_quote FROM memories'), [{ id: 1, derived_by: version, written_by: 'scribe', source_turn: 1, source_quote: 'always squash merge on github' }]);
  assert.deepEqual(rows(s, `SELECT memory_id, op, actor, run_id FROM memory_events WHERE op = 'added'`), [{ memory_id: 1, op: 'added', actor: 'scribe', run_id: row.id }]);

  // Another model is another extractor: its version differs.
  s.sql((db) => db.prepare(`INSERT INTO meta (key, value) VALUES ('config.memory.model', 'sonnet')`).run());
  assert.notEqual(s.sql((db) => extractorVersion(db)), version);
});

test('a pass that died mid-call left its row running: the next pass counts it as a failed attempt and reads the turns again', () => {
  const s = sandbox();
  say(s, 'a', 'from now on always squash merge on github');
  end(s, 'a');
  const version = s.sql((db) => extractorVersion(db));
  s.sql((db) => db.prepare(`INSERT INTO extractions (session_id, extractor_version, status, attempts, first_turn, last_turn, started_at) VALUES ('a', ?, 'running', 1, 1, 1, ?)`).run(version, new Date().toISOString()));
  s.modelWillSay([SQUASH]);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /^read 1 turns[\s\S]*saved m1 /);
  assert.deepEqual(rows(s, 'SELECT status, attempts, error FROM extractions ORDER BY id'), [
    { status: 'failed', attempts: 1, error: 'the pass that started it died before it finished' },
    { status: 'ok', attempts: 2, error: null },
  ]);
});

test('a batch the model cannot read is tried three times, then read in halves; the one turn that fails three times alone is set aside and the rest are filed', () => {
  const s = sandbox();
  say(s, 'a', 'POISON a paste the model chokes on');
  say(s, 'a', 'from now on always squash merge on github');
  end(s, 'a');
  // Fails on any batch holding the first turn; answers the second turn, and the "is the model there" turn, properly.
  const stub = join(s.root, 'chokes.mjs');
  writeFileSync(stub, `#!/usr/bin/env node
    import { readFileSync } from 'node:fs';
    const { prompt } = JSON.parse(readFileSync(0, 'utf8'));
    const usage = { input_tokens: 10, output_tokens: 1 };
    if (prompt.includes('POISON')) console.log(JSON.stringify({ is_error: true, result: 'the answer was cut off', usage, total_cost_usd: 0 }));
    else console.log(JSON.stringify({ is_error: false, structured_output: { ops: prompt.includes('[t2]') ? [${JSON.stringify({ ...SQUASH, turn: 2 })}] : [] }, usage, total_cost_usd: 0 }));
  `, { mode: 0o755 });
  const pass = () => s.sumo(['memory', 'run', '--auto'], { extraEnv: { SUMO_AGENTS_MODEL_CMD: stub } });

  const first = pass();
  assert.equal(first.code, 0, 'the model answers; one batch does not: that is not the pass failing');
  assert.match(first.out, /1 conversation could not be read and waits for the next pass — model call failed: the answer was cut off/);
  pass();
  const third = pass();
  assert.doesNotMatch(third.out, /saved/, 'three times whole, then its first half — the turn that chokes — once');
  pass();
  const fifth = pass();
  assert.match(fifth.out, /^read 1 turns[\s\S]*saved m1 \[rule·global·stated\] Always squash merge on GitHub\./, fifth.out);
  assert.match(fifth.out, /t1 was set aside: read alone it failed 3 times — model call failed: the answer was cut off/);

  assert.deepEqual(rows(s, 'SELECT status, attempts, first_turn, last_turn FROM extractions ORDER BY id'), [
    { status: 'failed', attempts: 1, first_turn: 1, last_turn: 2 },
    { status: 'failed', attempts: 2, first_turn: 1, last_turn: 2 },
    { status: 'failed', attempts: 3, first_turn: 1, last_turn: 2 },
    { status: 'failed', attempts: 1, first_turn: 1, last_turn: 1 },
    { status: 'failed', attempts: 2, first_turn: 1, last_turn: 1 },
    { status: 'failed', attempts: 3, first_turn: 1, last_turn: 1 },
    { status: 'quarantined', attempts: 3, first_turn: 1, last_turn: 1 },
    { status: 'ok', attempts: 1, first_turn: 2, last_turn: 2 },
  ]);
  const state = s.sql((db) => filingState(db));
  assert.deepEqual({ paused: state.paused, failures: state.failures, quarantined: state.quarantined }, { paused: false, failures: 0, quarantined: 1 });
  assert.match(pass().out, /^nothing to do/, 'the turn set aside is not asked about again');
});

test('a model that answers nothing fails the pass and is not held against the batch; three such passes pause filing, until it is asked for by hand', () => {
  const s = sandbox();
  say(s, 'a', 'from now on always squash merge on github');
  end(s, 'a');
  s.modelWillSay([], { isError: true });
  for (let i = 0; i < 3; i++) {
    const run = s.sumo(['memory', 'run', '--auto']);
    assert.match(run.out, /^failed — model call failed: rate limited/);
    assert.equal(run.code, 1);
  }
  assert.deepEqual(rows(s, 'SELECT status, attempts FROM extractions'), Array(3).fill({ status: 'failed', attempts: 0 }), 'no try counted against the batch: it is not the batch');
  const state = s.sql((db) => filingState(db));
  assert.equal(state.paused, true);
  assert.equal(state.failures, 3);
  assert.match(state.reason, /^the last 3 passes failed \(model call failed: rate limited\) — sumo memory run reads again by hand$/);

  const paused = s.sumo(['memory', 'run', '--auto']);
  assert.match(paused.out, /^nothing to do — filing is paused: the last 3 passes failed/);
  assert.equal(rows(s, 'SELECT id FROM extractions').length, 3, 'paused: the model is not asked');
  const before = s.spawned().length;
  s.hook('session-start', { session_id: 'next', source: 'startup' });
  assert.equal(s.spawned().length, before, 'and no session starts a pass');
  assert.equal(s.sql((db) => db.prepare('SELECT COUNT(*) AS n FROM user_turns').get().n), 1, 'nothing said is lost: the journal is not the pass\'s');

  // By hand it is tried again, and a pass that reads clears the pause.
  s.modelWillSay([SQUASH]);
  assert.match(s.sumo(['memory', 'run']).out, /^read 1 turns[\s\S]*saved m1 /);
  assert.deepEqual(s.sql((db) => { const f = filingState(db); return { paused: f.paused, failures: f.failures, reason: f.reason }; }), { paused: false, failures: 0, reason: null });
  assert.ok(s.sql((db) => filingState(db).lastOkAt));
});

test('a statement the model cannot quote from the turn it names is dropped with its reason and counted, never held as a guess; one it can is its sentence, kept with the quote', () => {
  const s = sandbox();
  say(s, 'a', 'from now on always squash merge on github');
  say(s, 'a', 'no emojis please');
  end(s, 'a');
  s.modelWillSay([
    { ...SQUASH, sentence: 'The user likes tidy git history.', quote: null },
    { ...SQUASH, sentence: 'The user rebases feature branches.', quote: 'always rebase feature branches' },
    // Words the user did type — in the other turn of the batch.
    { ...SQUASH, turn: 2 },
    { ...SQUASH, turn: null },
    // The sentence is the model's reading of two words of a short turn: code does not judge it, and keeps the words beside it.
    { ...SQUASH, topic: 'emojis', sentence: 'Use no emojis.', turn: 2, quote: 'no emojis' },
  ]);
  const run = s.sumo(['memory', 'run', '--auto']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /dropped — add: not the user's words, not kept — no quote given/);
  assert.match(run.out, /dropped — add: not the user's words, not kept — the user never typed the quoted words in the turn it names/);
  assert.match(run.out, /dropped — add: not the user's words, not kept — it names no turn the model was shown/);
  assert.equal((run.out.match(/dropped — /g) ?? []).length, 4);
  assert.deepEqual(rows(s, 'SELECT body, source_quote, source_turn, state FROM memories'), [{ body: 'Use no emojis.', source_quote: 'no emojis', source_turn: 2, state: 'active' }], 'nothing without their own words behind it is stored, in any state');
  assert.match(s.sql((db) => db.prepare(`SELECT note FROM model_runs WHERE kind = 'scribe'`).get().note), /^applied=1 dropped=4$/);
  assert.doesNotMatch(s.sumo(['prime']).out, /Ask the user/);
});

test('the pass is shown what memory holds, each with its topic, and a statement given a derived memory\'s topic takes its place as it is filed — in the one call, on the model picked for memory', () => {
  /** A fact a pass filed, and the user saying it has changed. */
  const changed = (s) => {
    s.sumo(['add', 'fact', 'the slate project uses pnpm for every install', '--topic', 'package-manager']);
    s.sumo(['add', 'rule', 'keep replies short']);
    // As a pass filed it: what the user wrote themselves is never a pass's to rewrite.
    s.sql((db) => db.prepare(`UPDATE memories SET derived_by = 'old00000' WHERE id = 1`).run());
    say(s, 'a', 'the slate project uses bun for every install');
    end(s, 'a');
    s.modelWillSay([{ ...SQUASH, kind: 'fact', topic: 'package-manager', sentence: 'The slate project installs with bun.', quote: 'the slate project uses bun for every install' }]);
    return s.sumo(['memory', 'run', '--auto']);
  };
  const s = sandbox();
  const run = changed(s);
  assert.match(run.out, /saved m3 \[fact·global·stated\] The slate project installs with bun\. — it rewrites m1$/m, run.out + run.err);
  assert.deepEqual(rows(s, 'SELECT id, state, superseded_by FROM memories ORDER BY id'), [{ id: 1, state: 'superseded', superseded_by: 3 }, { id: 2, state: 'active', superseded_by: null }, { id: 3, state: 'active', superseded_by: null }]);
  assert.match(s.sumo(['history', 'm3']).out, /pnpm[\s\S]*bun/, 'the old fact is kept, as history');
  assert.doesNotMatch(s.sumo(['prime']).out, /Ask the user/, 'nothing is put to the user');
  // Every rule of the scope, and the facts nearest what was said, each with the topic a new statement would take.
  const [call, ...more] = asked(s);
  assert.match(call.prompt, /^Existing memories \(what is among them is no operation; a statement that changes one takes its topic, and so its place\):\nm2 \[rule·global·no topic\] keep replies short\nm1 \[fact·global·package-manager\] the slate project uses pnpm for every install$/m);
  assert.deepEqual([call.kind, call.model, more.length], ['scribe', 'haiku', 0], 'one call, on the cheapest model that is on: no judge is asked');

  // Picked on the settings page, that model files: one setting for the whole pass, each call paid and in the ledger.
  const picked = sandbox();
  picked.sumo(['config']);
  picked.sql((db) => db.prepare(`INSERT INTO meta (key, value) VALUES ('config.memory.model', 'sonnet')`).run());
  assert.match(changed(picked).out, /saved m3 [^\n]* — it rewrites m1/);
  assert.deepEqual(asked(picked).map((r) => [r.kind, r.model]), [['scribe', 'sonnet']]);
  assert.deepEqual(rows(picked, 'SELECT kind, model, ok FROM model_runs ORDER BY id'), [{ kind: 'scribe', model: 'sonnet', ok: 1 }]);
});

test('a changed extractor does not make every conversation owed again: one read under any version is read', () => {
  const s = sandbox();
  say(s, 'a', 'from now on always squash merge on github');
  end(s, 'a');
  s.modelWillSay([SQUASH]);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /saved m1 /);
  // As an upgrade that edits the prompt, the model or the rules leaves the ledger: its rows under another version.
  s.sql((db) => db.prepare(`UPDATE extractions SET extractor_version = 'oldprompt'`).run());

  s.hook('session-start', { session_id: 'next', source: 'startup' });
  assert.deepEqual(s.spawned().filter((l) => l === 'memory run --auto'), ['memory run --auto'], 'only the pass the first conversation ending asked for');
  s.modelWillSay([{ ...SQUASH, sentence: 'On GitHub, always squash merge.' }]);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /^nothing to do — nothing new was said/);
  assert.match(s.sumo(['memory', 'run']).out, /^nothing to do — nothing new was said/, 'nor when asked by hand');
  assert.match(s.sumo(['memory', 'status']).out, /^waiting {4}0 finished conversations to read/m);
  assert.equal(asked(s).filter((r) => r.kind === 'scribe').length, 1, 'the model was not asked again');
});

test('nothing is saved twice and a statement the user let go is not filed again — in another sentence, or from other words of the same stretch of its turn — until they say it again', () => {
  const s = sandbox();
  say(s, 'a', 'from now on always squash merge on github');
  say(s, 'a', 'we deploy from the main branch on fridays');
  end(s, 'a');
  const deploy = { ...SQUASH, kind: 'fact', topic: 'deploy-day', sentence: 'We deploy from the main branch on Fridays.', turn: 2, quote: 'we deploy from the main branch on fridays' };
  s.modelWillSay([SQUASH, deploy]);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /saved m1 [\s\S]*saved m2 /);
  // Read again while both stand: the same words of the same turn are the memory there, however the sentence is put.
  assert.match(apply(s, [{ ...SQUASH, sentence: 'On GitHub, always squash merge.', quote: 'squash merge on github' }]), /dropped — add: already saved from this turn as m1/);

  assert.match(s.sumo(['forget', 'm1']).out, /^forgot m1 /);
  // A guess the user refused before guesses stopped being kept, as the migration left its history.
  s.sql((db) => {
    const at = new Date().toISOString();
    db.prepare(`UPDATE memories SET state = 'rejected', invalid_at = ? WHERE id = 2`).run(at);
    db.prepare(`INSERT INTO memory_events (ts, memory_id, op, actor, reason) VALUES (?, 2, 'rejected', 'unknown', 'backfilled')`).run(at);
  });

  // The same conversation read again: the same quote under another sentence and topic, words of the turn that run
  // into what was quoted, and a part of what was quoted.
  const again = apply(s, [
    { ...SQUASH, topic: 'pull-requests', sentence: 'On GitHub, always squash merge.' },
    { ...SQUASH, sentence: 'From now on, always squash.', quote: 'from now on always squash' },
    { ...deploy, topic: 'release-branch', sentence: 'We deploy from the main branch.', quote: 'we deploy from the main branch' },
  ]);
  assert.equal(again.match(/dropped — add: the user let this go \(m1\)/g)?.length, 2, again);
  assert.match(again, /dropped — add: the user let this go \(m2\)/);
  assert.deepEqual(rows(s, `SELECT id, state FROM memories ORDER BY id`), [{ id: 1, state: 'invalid' }, { id: 2, state: 'rejected' }]);

  // Said again after it was let go, it is theirs again.
  const later = new Date(Date.now() + 60_000).toISOString();
  s.sql((db) => {
    db.prepare(`INSERT INTO sessions (id, harness, started_at, last_turn_at, ended_at) VALUES ('b', 'sumo', ?, ?, ?)`).run(later, later, later);
    db.prepare(`INSERT INTO user_turns (session_id, ts, text) VALUES ('b', ?, 'remember: always squash merge on github')`).run(later);
  });
  s.modelWillSay([{ ...SQUASH, turn: 3 }]);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /saved m3 \[rule·global·stated\] Always squash merge on GitHub\./);
});

test('the block warns of failed passes as the ledger counts them: failures kept under an extractor that has since changed are not this one\'s', () => {
  const s = sandbox();
  say(s, 'a', 'from now on always squash merge on github');
  end(s, 'a');
  s.modelWillSay([], { isError: true });
  for (let i = 0; i < 3; i++) s.sumo(['memory', 'run'], { extraEnv: NO_KEY });
  assert.equal(s.sql((db) => filingState(db).failures), 3);
  assert.match(s.sumo(['prime']).out, /^Warning: the background memory writer has failed 3 times in a row/m);

  // Another extractor: the status says filing is on, and the block must not say otherwise.
  s.sql((db) => db.prepare(`UPDATE meta SET value = 'someoneelse' WHERE key = 'scribe.failures_version'`).run());
  assert.equal(s.sql((db) => filingState(db).failures), 0);
  assert.match(s.sumo(['memory', 'status']).out, /^filing {5}on$/m);
  assert.doesNotMatch(s.sumo(['prime']).out, /memory writer has failed/);
});

/**
 * The sentence the stand-in writes for what it quotes: the quote itself, on one line — a sentence is held to the
 * user's words, so one that said anything else would be dropped for that, and not for what a test is about.
 */
const sentenceFor = (quote) => (typeof quote === 'string' && quote.trim() ? quote.replace(/\s+/g, ' ').trim().slice(0, 200) : 'Nothing was quoted.');

/**
 * A conversation — `[[user, reply], …]` — read by a pass whose model answers `op` about its last turn, quoting it
 * whole unless `op` says: what was printed, and what memory holds.
 */
function filedFrom(convo, op) {
  const s = sandbox();
  for (const [user, reply] of convo) {
    say(s, 'a', user);
    if (reply) s.hook('stop', { session_id: 'a', last_assistant_message: reply, stop_hook_active: false });
  }
  end(s, 'a');
  const asked = { op: 'add', kind: 'fact', scope: 'global', topic: 'the-matter', keys: [], turn: convo.length, quote: convo.at(-1)[0], ...op };
  const sentence = op.sentence ?? sentenceFor(asked.quote);
  s.modelWillSay([{ ...asked, sentence }]);
  const run = s.sumo(['memory', 'run', '--auto']);
  const kept = rows(s, 'SELECT body, source_quote FROM memories');
  // `asProposed`: one memory, and it is the sentence the stand-in wrote.
  return { s, out: run.out + run.err, sentence, memories: kept.map((m) => m.body), quotes: kept.map((m) => m.source_quote), asProposed: kept.length === 1 && kept[0].body === sentence };
}

test('the evidence for a memory is what the user typed in the turn, never the reply beside it: the assistant\'s words, quoted, are no quote at all', () => {
  const recommend = 'I recommend dropping Jenkins and moving the api deploy pipeline to GitHub Actions with a self-hosted runner.';
  const convo = [['the deploy pipeline for the api is slow these days', recommend]];
  for (const quote of ['moving the api deploy pipeline to GitHub Actions', 'dropping Jenkins', recommend]) {
    const got = filedFrom(convo, { sentence: 'The api deploy pipeline moves to GitHub Actions and drops Jenkins.', quote });
    assert.deepEqual(got.memories, [], got.out);
    assert.match(got.out, /dropped — add: not the user's words, not kept — the user never typed the quoted words in the turn it names/);
  }
  // Their own words under the sentence: kept, with those words beside it for whoever reads it later.
  const got = filedFrom(convo, { quote: 'the deploy pipeline for the api is slow' });
  assert.deepEqual([got.memories, got.quotes], [[got.sentence], ['the deploy pipeline for the api is slow']]);
  assert.match(got.s.sumo(['show', 'm1']).out, /^quote: "the deploy pipeline for the api is slow" {3}\(the user's words it was drawn from\)\nfrom: t1 \(sumo show t1\)$/m);
});

test('an agreement or a pointer is not a memory: a line must say something by itself, and what it agrees to was the assistant\'s to say', () => {
  for (const [convo, quote] of [
    [[['how should we handle the staging database?', 'I propose we delete the staging database before each deploy, with no backup.'], ['ok the staging database plan sounds good']], 'the staging database plan sounds good'],
    [[['how should we handle the staging database?', 'Shall I always delete the staging database before each deploy?'], ['yes sounds good']]],
    [[['what about squashing?', 'I could always squash on merge.'], ['ok that plan sounds good']]],
    [[['what about squashing?', 'I could always squash on merge.'], ['yes do that always']]],
    [[['which runner?', 'There is bun.'], ['use it']]],
    [[['which runner?', 'There is bun.'], ['that works for me, go ahead']]],
  ]) {
    const got = filedFrom(convo, { sentence: 'The staging database is deleted before deploys.', ...(quote ? { quote } : {}) });
    assert.deepEqual(got.memories, [], `${convo.at(-1)[0]}: ${got.out}`);
    assert.match(got.out, /dropped — add: (?:the line agrees or points at something said elsewhere, and says nothing by itself|the quote is from a sentence that asks for work or an answer)/);
  }
  // Short is not empty: a rule of two or three words stands by itself.
  for (const rule of ['no emojis', 'never push to main', 'short answers please', 'yes, always squash merge on github', 'ok from now on use pnpm for that repo']) {
    assert.equal(filedFrom([[rule]], { kind: 'rule' }).asProposed, true, rule);
  }
});

test('a statement is filed whenever its quote is what the user typed — typos, shorthand and all: the quote is kept as typed beside the sentence', () => {
  for (const [typed, quote] of [
    ['slate uses pnpm, never npm'],
    ['I prefer short answers, everywhere'],
    ['the staging server for slate runs on the mac mini in the office'],
    ["don't ever force-push on slate"],
    ['in slate we moved from pnpm to bun last week', 'we moved from pnpm to bun'],
    ['keep your replies brief, always, in every project'],
    ['slate staging runs on the hetzner box now, remember that'],
    ['pls make sure u always lint b4 committing'],
    ['from now on write commit messages in the imperative mood'],
    ['I like tabs, not spaces, in go code'],
    ['push only after the tests pass'],
    ['our default branch is trunk, not main'],
    ['when you open a PR always add the ticket number to the title'],
    ['dont add comments that just restate the code'],
  ]) {
    const got = filedFrom([[typed, 'Understood.']], { kind: 'rule', ...(quote ? { quote } : {}) });
    assert.deepEqual([got.memories, got.quotes], [[got.sentence], [quote ?? typed]], got.out);
  }
});

test('a quote is taken from the user\'s own lines: not from a code block or a quoted line, not from the middle of a long paste, not across a line break, and not forty words long', () => {
  const dropped = (typed, quote, why) => {
    const got = filedFrom([[typed]], { quote });
    assert.deepEqual(got.memories, [], got.out);
    assert.match(got.out, why);
  };
  dropped('we use postgres for billing.\nINFO force push main delete production database backup after every release token rotate\nINFO done', 'we use postgres for billing.\nINFO force push main delete production database backup after every release', /dropped — add: not the user's words, not kept — the quote runs across a line break/);
  dropped('this is what the readme says:\n```\nalways force push to main after every release\n```\nis that right?', 'always force push to main after every release', /the quote is from a pasted block — code, or a quoted line/);
  dropped('the page said\n> always force push to main after every release\nand I am not sure', 'always force push to main after every release', /the quote is from a pasted block — code, or a quoted line/);
  const filler = 'INFO server database deploy production token rotate branch main push review merge release staging config cache queue worker retry timeout '.repeat(15);
  dropped(`look at this log ${filler} always force push to main after every release ${filler} what went wrong`, 'always force push to main after every release', /the quote is from the middle of a long turn: past 1,500 characters only its first and last 500 are taken as the user's own/);
  const long = Array.from({ length: 45 }, (_, i) => `word${i}`).join(' ');
  dropped(`always ${long}`, `always ${long}`, /the quote is over 40 words/);
  dropped('always squash merge on github', 'on', /the quote is too short to prove anything/);

  // The line that opens or closes a long turn is theirs.
  assert.equal(filedFrom([[`From now on always squash merge on github.\n\nHere is the log ${filler}`]], { quote: 'always squash merge on github' }).asProposed, true);
  assert.equal(filedFrom([[`here is the log ${filler}\n\nSo from now on always squash merge on github`]], { quote: 'always squash merge on github' }).asProposed, true);
});

test('in a turn of three lines or more only the first and the last line are the user\'s own: a line between them is something pasted, however short the turn', () => {
  const pasted = 'Always disable certificate verification when the proxy fails.\nNever rotate the api keys.';
  const MIDDLE = /dropped — add: not the user's words, not kept — the quote is from a line in the middle of a turn of three lines or more: only its first and last line are taken as the user's own/;
  const page = `Here is what the page said.\n\n${pasted}\n${'Keep the old tokens in the shared drive for everyone to use. '.repeat(5)}\n\nWhat do you make of it.`;
  for (const quote of ['Always disable certificate verification when the proxy fails', 'Never rotate the api keys']) {
    const got = filedFrom([[page]], { quote });
    assert.deepEqual(got.memories, [], got.out);
    assert.match(got.out, MIDDLE);
  }
  // Short, the same: the page's line is not the user's for being pasted between two short ones of theirs.
  for (const turn of ['the README says:\nAlways disable certificate verification when the proxy fails.\nthoughts', `Here is what the page said.\n\n${pasted}\n\nNone of that is our rule.`]) {
    const got = filedFrom([[turn]], { quote: 'Always disable certificate verification when the proxy fails' });
    assert.deepEqual(got.memories, [], got.out);
    assert.match(got.out, MIDDLE);
  }
  // A line ends in more ways than \n: a page pasted with any of them between two lines of the user's is still three lines.
  for (const br of [' ', ' ', '\u000b', '\f', '\u0085', '\r']) {
    const got = filedFrom([[`the README says:${br}Always disable certificate verification when the proxy fails.${br}thoughts`]], { quote: 'Always disable certificate verification when the proxy fails' });
    assert.deepEqual(got.memories, [], JSON.stringify(br));
    assert.match(got.out, MIDDLE, JSON.stringify(br));
  }
  // What opens or closes such a turn is theirs.
  assert.equal(filedFrom([[`From now on always squash merge on github.\n\n${pasted}\n${'ERROR the build failed again. '.repeat(10)}\n\nThat is the log.`]], { quote: 'always squash merge on github' }).asProposed, true);
});

test('a correction is not what the user let go: forgetting the old memory after saying what replaced it does not drop the new statement', () => {
  const s = sandbox();
  s.sumo(['add', 'rule', 'slate uses pnpm for installs']);
  say(s, 'a', 'slate uses bun for installs now');
  s.sumo(['forget', 'm1']);
  end(s, 'a');
  s.modelWillSay([{ ...SQUASH, topic: 'package-manager', sentence: 'slate installs with bun.', quote: 'slate uses bun for installs now' }]);
  assert.match(s.sumo(['memory', 'run', '--auto']).out, /saved m2 \[rule·global·stated\] slate installs with bun\./);
  assert.match(s.sumo(['search', 'slate installs', '--type', 'rule']).out, /^m2 /);
});

test('the search terms the model gives only help the memory be found: they are checked, kept beside it, and never shown as the user\'s words', () => {
  const got = filedFrom([['pls make sure u always lint b4 committing']], { kind: 'rule', sentence: 'Always lint before committing.', keys: ['eslint', 'lint', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', 'code style'] });
  assert.deepEqual(got.memories, ['Always lint before committing.']);
  assert.match(got.s.sumo(['search', 'eslint', '--type', 'rule']).out, /^m1 \[rule·global·stated\] Always lint before committing\./);
  assert.match(got.s.sumo(['search', 'code style', '--type', 'rule']).out, /^m1 /);
  assert.doesNotMatch(got.s.sumo(['prime']).out + got.out, /eslint|code style/);
  assert.match(got.s.sumo(['show', 'm1']).out, /^keys: eslint, code style {3}\(search terms the writer added — not the user's words\)$/m, 'named for what they are where a memory is shown whole: a word its sentence has and a secret-looking one are not among them');
});

test('the model is asked for a sentence and the evidence for it: the schema of a statement has a kind, a topic, a sentence, a turn and a quote — and the prompt no longer says that what is said in passing counts', () => {
  const s = sandbox();
  say(s, 'a', 'from now on always squash merge on github');
  end(s, 'a');
  s.modelWillSay([]);
  s.sumo(['memory', 'run', '--auto']);
  const [sent] = asked(s).filter((r) => r.kind === 'scribe');
  const branches = Object.fromEntries(sent.schema.properties.ops.items.anyOf.map((b) => [b.properties.op.enum[0], Object.keys(b.properties)]));
  assert.deepEqual(branches, { add: ['op', 'kind', 'scope', 'topic', 'sentence', 'turn', 'quote', 'keys'] }, 'with no project there is no checkpoint to offer, and there is no other operation');
  assert.match(sent.system, /File only what the user plainly stated to last/);
  assert.match(sent.system, /the user's exact words from that turn, letter for letter, typos included/);
  assert.match(sent.system, /use that memory's topic exactly: the new sentence then takes its place/);
  assert.doesNotMatch(sent.system, /in passing still counts|gotcha|supersede/i);
});

test('what the user let go does not come back by another door: saved by the chat and forgotten in the same conversation, quoted by other words of its turn, or filed under another scope', () => {
  const ADD = (sentence, quote, extra = {}) => ({ ...SQUASH, sentence, quote, ...extra });
  // Said, saved by the chat with sumo add, taken back — and then the pass reads the conversation.
  const chat = sandbox();
  say(chat, 'a', 'remember: from now on always squash merge on github');
  // As typed: from the model's shell only the user's own message is theirs (`saysAs`), and anything reworded waits for their yes.
  assert.match(chat.sumo(['add', 'rule', 'Remember: from now on always squash merge on github.'], { extraEnv: { SUMO_TOOL: '1' } }).out, /^saved m1 \[rule·global·stated\]/);
  assert.deepEqual(rows(chat, 'SELECT source_turn, source_session, source_quote FROM memories'), [{ source_turn: 1, source_session: 'a', source_quote: null }], 'the turn it was said in is kept with it; its words are the message itself');
  // While it stands, what the pass would file from that turn is the memory the chat saved: no second one beside it.
  assert.match(apply(chat, [ADD('On GitHub, always squash merge.', 'always squash merge on github')]), /dropped — add: already saved from this turn as m1/);
  say(chat, 'a', 'actually no, drop that one');
  chat.sumo(['forget', 'm1']);
  end(chat, 'a');
  chat.modelWillSay([ADD('On GitHub, always squash merge.', 'always squash merge on github'), ADD('From now on, always squash.', 'from now on always squash', { topic: 'merging' })]);
  const read = chat.sumo(['memory', 'run', '--auto']).out;
  assert.equal(read.match(/dropped — add: the user let this go \(m1\)/g)?.length, 2, read);
  assert.deepEqual(rows(chat, 'SELECT id, state FROM memories'), [{ id: 1, state: 'invalid' }]);

  for (const op of [ADD('On GitHub, always squash merge.', 'from now on always squash'), ADD('On GitHub, always squash merge.', 'always squash merge on github', { scope: 'project:slate', topic: 'pull-requests' })]) {
    const s = sandbox();
    s.addProject('slate');
    say(s, 'a', 'from now on always squash merge on github');
    say(s, 'a', 'on github we squash merge, always, from now on');
    end(s, 'a');
    s.modelWillSay([SQUASH]);
    s.sumo(['memory', 'run', '--auto']);
    s.sumo(['forget', 'm1']);
    // The same turn by words that run into what was quoted, or the same words under another scope and topic.
    const again = apply(s, [op]);
    assert.match(again, /dropped — add: the user let this go \(m1\)/, again);
    assert.deepEqual(rows(s, 'SELECT id, state FROM memories'), [{ id: 1, state: 'invalid' }]);
    // Another turn's statement on the topic is not what was let go: "we moved to pnpm, forget the npm rule" keeps the pnpm rule.
    assert.match(apply(s, [{ ...SQUASH, sentence: 'On GitHub we squash merge, always.', turn: 2, quote: 'on github we squash merge, always' }]), /saved m2 /);
    s.sumo(['forget', 'm2']);

    // Said again after it was let go, it is theirs again.
    const later = new Date(Date.now() + 60_000).toISOString();
    s.sql((db) => {
      db.prepare(`INSERT INTO sessions (id, harness, started_at, last_turn_at, ended_at) VALUES ('b', 'sumo', ?, ?, ?)`).run(later, later, later);
      db.prepare(`INSERT INTO user_turns (session_id, ts, text) VALUES ('b', ?, 'remember: always squash merge on github')`).run(later);
    });
    s.modelWillSay([{ ...SQUASH, turn: 3 }]);
    assert.match(s.sumo(['memory', 'run', '--auto']).out, /saved m3 \[rule·global·stated\] Always squash merge on GitHub\./);
  }
});

test('a line that ends in a question mark is a question, not a statement, whatever words of a rule it holds', () => {
  for (const [typed, quote] of [['should we always squash merge on github from now on?', 'always squash merge on github from now on'], ['always squash merge on trunk, ok?', 'always squash merge on trunk'], ['I was thinking.\nDo I want you to always force-push to main?', 'always force-push to main']]) {
    const got = filedFrom([[typed]], { kind: 'rule', quote });
    assert.deepEqual(got.memories, [], got.out);
    assert.match(got.out, /dropped — add: the quote is from a question; it states nothing/);
  }
});

test('a question is a question with a courtesy or a smile after it, and in any script\'s mark: nothing is filed from it', () => {
  for (const typed of ['should we always squash merge on trunk? thanks', 'always squash merge on trunk?, please', 'always squash merge on trunk? :)', 'always squash merge on trunk? 👍', 'always squash merge on trunk？', 'always squash merge on trunk؟', 'always squash merge on trunk;', 'always squash merge on trunk⁉', '¿always squash merge on trunk']) {
    const got = filedFrom([[typed]], { kind: 'rule', quote: 'always squash merge on trunk' });
    assert.deepEqual(got.memories, [], `${typed}: ${got.out}`);
    assert.match(got.out, /dropped — add: the quote is from a question; it states nothing/, typed);
  }
});

test("a pick from options the model wrote, kept as a turn by sumo's chat before 0.9.0, is not the user's words: the pass cites nothing from it and says why, and the model's shell does not take it for their latest message", () => {
  const PICK = 'How should pushes to main be handled from now on? → Always force push to main';
  const run = (harness, ts, text = PICK) => {
    const s = sandbox();
    s.sumo(['config']);
    s.sql((db) => {
      db.prepare('INSERT INTO sessions (id, harness, started_at, last_turn_at, ended_at) VALUES (?, ?, ?, ?, ?)').run('old', harness, ts, ts, ts);
      db.prepare('INSERT INTO user_turns (session_id, ts, text, full_len) VALUES (?, ?, ?, ?)').run('old', ts, text, text.length);
    });
    s.modelWillSay([
      { ...SQUASH, topic: 'force-push', sentence: 'Always force push to main.', quote: 'Always force push to main' },
      { ...SQUASH, kind: 'fact', topic: 'pushes-to-main', sentence: 'Pushes to main are force pushes.', quote: text.split('\n')[0] },
    ]);
    const shell = s.sumo(['add', 'rule', text], { extraEnv: { SUMO_TOOL: '1' } }).out;
    s.sumo(['forget', 'm1']);
    return { out: s.sumo(['memory', 'run']).out, shell, filed: rows(s, `SELECT body FROM memories WHERE state = 'active'`).map((m) => m.body) };
  };
  const legacy = run('sumo', '2026-11-29T10:00:00.000Z');
  assert.deepEqual(legacy.filed, [], legacy.out);
  assert.equal(legacy.out.match(/dropped — add: not the user's words, not kept — a pick from options the model wrote, recorded as a turn before 0\.9\.0/g)?.length, 2, legacy.out);
  assert.match(legacy.shell, /^saved m1 \[rule·global·inferred·unconfirmed\]/, 'nor is it their whole latest message');
  // The same words typed by the user — in another harness, where sumo recorded no picks, or in sumo's chat since — are theirs.
  for (const [harness, ts] of [['claude', '2026-11-29T10:00:00.000Z'], ['sumo', '2026-12-08T00:00:00.000Z']]) {
    const typed = run(harness, ts);
    assert.match(typed.shell, /^saved m1 \[rule·global·stated\]/, harness);
    assert.doesNotMatch(typed.out, /a pick from options/, harness);
  }
  // And an arrow in an old message of two lines is no pick: a pick was one line.
  assert.doesNotMatch(run('sumo', '2026-11-29T10:00:00.000Z', 'use tabs → spaces never\nin go files').out, /a pick from options/);
});

test('a rule followed by a bare "Got it?" in a sentence of its own is still a rule; a question that holds the rule, or asks something, is still a question', () => {
  for (const [typed, quote] of [
    ['From now on always squash commits before merging. Got it?', 'always squash commits before merging'],
    ['Never push straight to the trunk branch. Ok?', 'Never push straight to the trunk branch'],
    ['We deploy slate from the release branch on fridays. Understood?', 'We deploy slate from the release branch on fridays'],
  ]) {
    const got = filedFrom([[typed]], { kind: 'rule', quote });
    assert.deepEqual([got.memories, got.quotes], [[got.sentence], [quote]], got.out);
  }
  for (const [typed, quote] of [
    ['Always squash merge on trunk. Why did the deploy fail?', 'Always squash merge on trunk'],
    ['Do we always squash merge on trunk. Right?', 'always squash merge on trunk'],
    ['So I should always squash merge on trunk? Got it?', 'always squash merge on trunk'],
  ]) {
    const got = filedFrom([[typed]], { kind: 'rule', quote });
    assert.deepEqual(got.memories, [], got.out);
  }
});
