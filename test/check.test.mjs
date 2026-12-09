// Memory checking itself: failure is loud. An index that lost what was said, conversations nobody reads, a pass that
// died and replies that never reach the journal each fail a check, and each says what to do. How long ago the user
// was heard is said and is never a fault: the chat records in process, so silence is the chat not in use.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { startOf } from '../src/scribe.mjs';
import { memoryCheck, memoryHealth, memoryHealthLine, memoryStatus } from '../src/check.mjs';
import { setModel } from '../src/catalog.mjs';
import { openDb, setMeta } from '../src/db.mjs';
import { emptyRun, extractorVersion, notePass } from '../src/ledger.mjs';
import { add } from '../src/memory.mjs';
import { paths } from '../src/paths.mjs';
import { prime } from '../src/prime.mjs';
import { endSession, ensureSession, recordReply, recordTurn } from '../src/sessions.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';
import { sandbox } from './helpers.mjs';

const NOW = '2026-11-17T12:00:00.000Z';
const ago = (days, from = NOW) => new Date(Date.parse(from) - days * 86_400_000).toISOString();
/** Filing as it stands when all is well, for a check that is about something else. */
const FILING = { paused: false, reason: null, failures: 0, quarantined: 0, junkRate: null, lastOkAt: null };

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

/** One turn heard some days ago, in a session of sumo's chat or one Claude Code's hooks once wrote — and, when that is over two days, read by the pass of its day: these are about hearing, and a conversation left unread that long is a fault of its own. */
function heard(db, harness, days, text = 'we deploy the billing service on fridays') {
  const id = `${harness}-${days}`;
  ensureSession(db, { id, harness, now: ago(days) });
  const turn = recordTurn(db, { sessionId: id, text, now: ago(days) });
  if (days > 2) db.prepare(`INSERT INTO extractions (session_id, extractor_version, status, attempts, first_turn, last_turn, started_at, ended_at) VALUES (?, 'v0', 'ok', 1, ?, ?, ?, ?)`).run(id, turn, turn, ago(days), ago(days));
  return turn;
}

const named = (checks, name) => checks.find((c) => c.name === name);

test('how long ago the user was heard is said and is never a fault: nothing heard yet, five weeks of silence, sumo commands run from Claude Code all the while — no line fails or names a harness, and the block says nothing of it', async () => {
  await withDb(async (db) => {
    const never = memoryHealthLine(memoryHealth(db, NOW), NOW);
    assert.deepEqual({ ok: never.ok, fail: never.fail, label: never.label }, { ok: true, fail: false, label: 'memory: nothing heard yet · nothing filed yet' });

    heard(db, 'sumo', 35);
    const quiet = memoryHealthLine(memoryHealth(db, NOW), NOW);
    assert.deepEqual({ ok: quiet.ok, fail: quiet.fail, fix: quiet.fix }, { ok: true, fail: false, fix: '' }, 'the chat records in process: its silence is the user not using it');
    assert.match(quiet.label, /^memory: last heard 35d ago · /, 'how long ago is information');
    assert.doesNotMatch(quiet.label, /Claude Code|sumo chat/);
    assert.doesNotMatch(prime(db, { now: NOW }), /heard/, 'and the block says nothing of it');
  });
  await withDb(async (db) => {
    // What Claude Code's hooks once wrote stays in the journal: it is when the user was last heard, until the chat hears more.
    heard(db, 'claude', 8);
    assert.match(memoryHealthLine(memoryHealth(db, NOW), NOW).label, /^memory: last heard 8d ago · /);
    heard(db, 'sumo', 0);
    assert.match(memoryHealthLine(memoryHealth(db, NOW), NOW).label, /^memory: last heard just now · /);
  });

  // Run from Claude Code's shell, a command says nothing of being heard, leaves no mark of it, and fails no status.
  const s = sandbox();
  s.hook('prompt', { session_id: 'c1', prompt: 'the billing export runs at midnight' });
  const then = new Date(Date.now() - 35 * 86_400_000).toISOString();
  s.sql((db) => {
    db.prepare('UPDATE user_turns SET ts = ?').run(then);
    db.prepare('UPDATE sessions SET started_at = ?, last_turn_at = ?').run(then, then);
    db.prepare(`DELETE FROM meta WHERE key LIKE 'heard%'`).run();
    db.prepare(`INSERT INTO extractions (session_id, extractor_version, status, attempts, first_turn, last_turn, started_at, ended_at) VALUES ('c1', 'v0', 'ok', 1, 1, 1, ?, ?)`).run(then, then);
  });
  const inside = { extraEnv: { CLAUDECODE: '1' } };
  for (const args of [['search', 'billing'], ['prime'], ['memory', 'status']]) {
    const run = s.sumo(args, inside);
    assert.deepEqual([run.code, run.err], [0, ''], args.join(' '));
  }
  assert.deepEqual(s.sql((db) => db.prepare(`SELECT key FROM meta WHERE key LIKE 'used.%' OR key LIKE 'heard.%'`).all()), [], 'no note that it was used from there');
  const status = s.sumo(['memory', 'status']);
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /^ok {4}memory: last heard 35d ago · last filed 35d ago$/m);
  assert.doesNotMatch(status.out, /^heard /m, 'no row of who is heard: there is one who can be');
  assert.doesNotMatch(s.sumo(['prime']).out, /heard/);
});

test('filing that is paused makes the health line a warning that says why', async () => {
  await withDb(async (db) => {
    heard(db, 'sumo', 0);
    const paused = { ...FILING, paused: true, reason: 'the last 3 passes failed (the API answered 529) — sumo memory run reads again by hand', failures: 3, junkRate: 0.25, lastOkAt: ago(2) };
    const line = memoryHealthLine(memoryHealth(db, NOW, { filing: paused }), NOW);
    assert.deepEqual({ ok: line.ok, fail: line.fail }, { ok: false, fail: false });
    assert.equal(line.label, 'memory: last heard just now · last filed 2d ago, filing paused · 25% of what was filed was thrown out');
    assert.match(line.fix, /^filing is paused: the last 3 passes failed \(the API answered 529\)/);
  });
});

test('every check passes on a memory that is well: the three indexes, the canary, the backup, the passes, the replies and the filing', async () => {
  await withDb(async (db) => {
    const turn = heard(db, 'sumo', 0.1, 'the invoice exporter crashes whenever a customer has umlauts in the billing address');
    recordReply(db, { sessionId: 'sumo-0.1', text: 'The exporter assumes latin-1; switching the writer to utf-8 fixes the crash.', now: ago(0.09) });
    const checks = memoryCheck(db, NOW);
    assert.deepEqual(checks.map((c) => c.name), ['index:memories_fts', 'index:user_turns_fts', 'index:replies_fts', 'canary', 'backup', 'passes', 'replies', 'filing']);
    assert.deepEqual(checks.filter((c) => !c.ok), []);
    assert.ok(checks.every((c) => typeof c.label === 'string' && c.fix === ''), 'a check that passes names no fix');
    assert.equal(named(checks, 'canary').label, `the newest turn (t${turn}) is found by its own words`);
  });
});

test('an index that no longer holds what was said fails its check and the canary, names the rebuild, and --fix rebuilds it', async () => {
  await withDb(async (db) => {
    const turn = heard(db, 'sumo', 0.1, 'the invoice exporter crashes whenever a customer has umlauts in the billing address');
    const { text } = db.prepare('SELECT text FROM user_turns WHERE id = ?').get(turn);
    // The turn is in the journal and gone from its index: what a half-written page or a restore gone wrong leaves.
    db.prepare(`INSERT INTO user_turns_fts(user_turns_fts, rowid, text) VALUES ('delete', ?, ?)`).run(turn, text);

    const broken = memoryCheck(db, NOW, { filing: FILING });
    assert.equal(named(broken, 'index:user_turns_fts').ok, false);
    assert.equal(named(broken, 'index:user_turns_fts').fix, 'rebuild it: sumo memory check --fix');
    assert.equal(named(broken, 'index:memories_fts').ok, true, 'each index is judged by itself');
    assert.equal(named(broken, 'canary').ok, false);
    assert.match(named(broken, 'canary').label, new RegExp(`^the newest turn \\(t${turn}\\) is not found by its own words \\(`));
    assert.match(named(broken, 'canary').fix, /sumo memory check --fix/);

    const mended = memoryCheck(db, NOW, { fix: true, filing: FILING });
    assert.deepEqual(mended.filter((c) => !c.ok), []);
    assert.equal(named(mended, 'index:user_turns_fts').label, 'search index user_turns_fts (rebuilt)');
    assert.deepEqual(memoryCheck(db, NOW, { filing: FILING }).filter((c) => !c.ok), [], 'and it stays mended');
  });
});

test('a backup that failed, or is over two weeks old with something to lose, fails its check; a new memory with none yet does not', async () => {
  await withDb(async (db) => {
    assert.equal(named(memoryCheck(db, NOW, { filing: FILING }), 'backup').ok, true, 'nothing to lose yet');
    heard(db, 'sumo', 20);
    const never = named(memoryCheck(db, NOW, { filing: FILING }), 'backup');
    assert.deepEqual({ ok: never.ok, label: never.label, fix: never.fix }, { ok: false, label: 'no backup yet, and memory goes back 20 days', fix: 'sumo backup' });

    setMeta(db, 'last_backup', ago(3));
    assert.deepEqual({ ...named(memoryCheck(db, NOW, { filing: FILING }), 'backup') }, { name: 'backup', ok: true, label: 'last backup 3d ago', fix: '' });
    setMeta(db, 'last_backup', ago(15));
    const old = named(memoryCheck(db, NOW, { filing: FILING }), 'backup');
    assert.deepEqual({ ok: old.ok, label: old.label }, { ok: false, label: 'last backup 15d ago' });
    assert.match(old.fix, /sumo backup$/);

    setMeta(db, 'last_backup', ago(1));
    setMeta(db, 'backup.failed', 'ENOSPC: no space left on device');
    const failed = named(memoryCheck(db, NOW, { filing: FILING }), 'backup');
    assert.deepEqual({ ok: failed.ok, label: failed.label }, { ok: false, label: 'the weekly backup could not be written (ENOSPC: no space left on device)' });
  });
});

test('a memory pass left running by a process that died fails its check; one that started a minute ago is still at work', async () => {
  await withDb(async (db) => {
    heard(db, 'sumo', 1);
    const run = (minutes) => db.prepare(`INSERT INTO extractions (session_id, extractor_version, status, attempts, started_at) VALUES ('sumo-1', 'v1', 'running', 1, ?)`).run(new Date(Date.parse(NOW) - minutes * 60_000).toISOString());
    run(1);
    assert.equal(named(memoryCheck(db, NOW, { filing: FILING }), 'passes').ok, true);
    run(120);
    const dead = named(memoryCheck(db, NOW, { filing: FILING }), 'passes');
    assert.equal(dead.ok, false);
    assert.match(dead.label, /^1 memory pass left running by a process that died \(since 2026-11-17T10:00\)$/);
    assert.equal(dead.fix, 'sumo memory run reads those conversations again');
  });
});

test('a memory pass that has held its lock for over half an hour fails the check, naming its process; one at work for minutes does not', async () => {
  await withDb(async (db) => {
    heard(db, 'sumo', 1);
    // This test's own process holds it, as a pass at work would: its pid, and when it started.
    const lock = join(paths().home, 'scribe.lock');
    writeFileSync(lock, `${process.pid} ${startOf(process.pid)}`);
    const heldFor = (minutes) => {
      const then = new Date(Date.parse(NOW) - minutes * 60_000);
      utimesSync(lock, then, then);
      return named(memoryCheck(db, NOW, { filing: FILING }), 'passes');
    };
    assert.equal(heldFor(5).ok, true);
    const stuck = heldFor(45);
    assert.equal(stuck.ok, false);
    assert.equal(stuck.label, `the memory pass has been held by process ${process.pid} for 45 minutes`);
    assert.equal(stuck.fix, `a pass takes minutes: if process ${process.pid} is stuck, end it (kill ${process.pid}) and the next pass takes over`);
  });
});

test('conversations kept without the assistant\'s replies fail a check — those of sumo\'s own chat, counted only from when replies were kept, never one interrupted turn, and never the ones Claude Code\'s hooks once wrote', async () => {
  await withDb(async (db) => {
    // From before replies were kept: turns without a digest. They are not what this check is about.
    for (const n of [1, 2, 3, 4]) {
      ensureSession(db, { id: `old-${n}`, now: ago(40 + n) });
      db.prepare(`INSERT INTO user_turns (session_id, ts, text) VALUES (?, ?, 'from before the journal kept replies')`).run(`old-${n}`, ago(40 + n));
    }
    assert.equal(named(memoryCheck(db, NOW, { filing: FILING }), 'replies').ok, true);

    // What Claude Code's hooks once wrote, its prompts and never a reply: nothing writes those any more, and nothing could mend one.
    for (const n of [1, 2, 3]) heard(db, 'claude', n);
    assert.equal(named(memoryCheck(db, NOW, { filing: FILING }), 'replies').ok, true);

    // sumo's own chat: answered every time but once.
    for (const n of [1, 2, 3]) {
      heard(db, 'sumo', n);
      if (n > 1) recordReply(db, { sessionId: `sumo-${n}`, text: `an answer, number ${n}`, now: ago(n) });
    }
    assert.equal(named(memoryCheck(db, NOW, { filing: FILING }), 'replies').ok, true, 'one turn interrupted is not a chat whose replies are lost');

    // Its turns arrive, its replies no longer do.
    for (const n of [0.5, 0.6, 0.7]) heard(db, 'sumo', n);
    const missing = named(memoryCheck(db, NOW, { filing: FILING }), 'replies');
    assert.equal(missing.ok, false);
    assert.equal(missing.label, "conversations kept without the assistant's replies: 4 of the last 6");
    assert.equal(missing.fix, "the chat's replies are not reaching the journal — logs/hook.log says what failed");

    // A conversation still going has not been answered yet.
    heard(db, 'sumo', 0.001);
    assert.equal(named(memoryCheck(db, NOW, { filing: FILING }), 'replies').label, missing.label);
  });
});

test('filing that is paused fails its check with the reason; turns set aside and the share thrown out are said without failing it', async () => {
  await withDb(async (db) => {
    const said = named(memoryCheck(db, NOW, { filing: { ...FILING, failures: 1, quarantined: 2, junkRate: 0.125 } }), 'filing');
    assert.deepEqual({ ...said }, { name: 'filing', ok: true, label: 'filing is on — 1 pass failed in a row, 2 turns set aside after failing three times, 13% of what was filed was thrown out', fix: '' });

    // Through the ledger itself: three passes that failed pause it.
    for (let n = 0; n < 3; n++) notePass(db, { ok: false, error: 'the API answered 529: overloaded' });
    const paused = named(memoryCheck(db, NOW), 'filing');
    assert.equal(paused.ok, false);
    assert.match(paused.label, /^filing is paused — 3 passes failed in a row/);
    assert.match(paused.fix, /the API answered 529: overloaded/);
  });
});

test('sumo memory check prints every check and exits 1 when one fails; --fix rebuilds the index and it passes again', () => {
  const s = sandbox();
  s.hook('prompt', { session_id: 'c1', prompt: 'the invoice exporter crashes whenever a customer has umlauts in the billing address' });
  const well = s.sumo(['memory', 'check']);
  assert.equal(well.code, 0, well.out);
  assert.match(well.out, /^ok {4}memory: last heard just now · nothing filed yet$/m);
  assert.match(well.out, /^ok {4}search index replies_fts$/m);
  assert.match(well.out, /^ok {4}the newest turn \(t1\) is found by its own words$/m);
  assert.doesNotMatch(well.out, /FAIL|warn/);

  s.sql((db) => db.exec(`INSERT INTO user_turns_fts(user_turns_fts, rowid, text) SELECT 'delete', id, text FROM user_turns`));
  const broken = s.sumo(['memory', 'check']);
  assert.equal(broken.code, 1);
  assert.match(broken.out, /^FAIL {2}search index user_turns_fts: .* — rebuild it: sumo memory check --fix$/m);
  assert.match(broken.out, /^FAIL {2}the newest turn \(t1\) is not found by its own words/m);

  const fixed = s.sumo(['memory', 'check', '--fix']);
  assert.equal(fixed.code, 0, fixed.out);
  assert.match(fixed.out, /^ok {4}search index user_turns_fts \(rebuilt\)$/m);
  assert.equal(s.sumo(['memory', 'check']).code, 0);
  assert.match(s.sumo(['memory', '--help']).out, /check \[--fix\] \| adopt \[--apply <plan> \[--yes\]\]/);
});

test('doctor carries the memory checks and fails on any of them — never on silence alone, nor on a command run from Claude Code', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  s.sumo(['setup', '--bin-dir', binDir]);
  const path = { extraEnv: { PATH: `${binDir}:${process.env.PATH}` } };
  s.hook('prompt', { session_id: 'c1', prompt: 'the invoice exporter crashes whenever a customer has umlauts in the billing address' });
  // A session's start makes the weekly backup; made here, so the backup's own check is not what fails below.
  s.sumo(['backup']);

  const well = s.sumo(['doctor'], path);
  assert.equal(well.code, 0, well.out);
  assert.match(well.out, /^ok {4}memory: last heard just now · nothing filed yet$/m);
  for (const label of ['search index memories_fts', 'search index user_turns_fts', 'search index replies_fts', 'the newest turn \\(t1\\) is found by its own words', 'no memory pass was left unfinished', 'filing is on']) {
    assert.match(well.out, new RegExp(`^ok {4}memory: ${label}$`, 'm'));
  }

  // Quiet: the one turn ever heard was 35 days ago — read by the pass of that day. Said, and no failure.
  const then = new Date(Date.now() - 35 * 86_400_000).toISOString();
  s.sql((db) => {
    db.prepare('UPDATE user_turns SET ts = ?').run(then);
    db.prepare('UPDATE sessions SET started_at = ?, last_turn_at = ?').run(then, then);
    db.prepare(`INSERT INTO extractions (session_id, extractor_version, status, attempts, first_turn, last_turn, started_at, ended_at) VALUES ('c1', 'v0', 'ok', 1, 1, 1, ?, ?)`).run(then, then);
  });
  const quiet = s.sumo(['doctor'], path);
  assert.equal(quiet.code, 0, quiet.out);
  assert.match(quiet.out, /^ok {4}memory: last heard 35d ago · last filed 35d ago$/m);
  assert.equal(s.sumo(['memory', 'status'], path).code, 0);

  // A command run from inside Claude Code, five weeks after that turn: sumo hears nothing there, and that is no fault.
  s.sumo(['search', 'invoice exporter'], { extraEnv: { ...path.extraEnv, CLAUDECODE: '1' } });
  assert.equal(s.sumo(['doctor'], path).code, 0);
  assert.equal(s.sumo(['memory', 'status'], path).code, 0);
  assert.equal(s.sumo(['memory', 'check'], path).code, 0);

  // An index that lost what was said: a check of the layer fails the run by itself.
  s.sql((db) => db.exec(`INSERT INTO user_turns_fts(user_turns_fts, rowid, text) SELECT 'delete', id, text FROM user_turns`));
  const broken = s.sumo(['doctor'], path);
  assert.equal(broken.code, 1);
  assert.match(broken.out, /^FAIL {2}memory: search index user_turns_fts: .* — rebuild it: sumo memory check --fix$/m);
  assert.match(s.sumo(['doctor', '--report'], path).out, /^FAIL {2}memory: search index user_turns_fts/m, 'the report carries the same lines');
});

test('doctor says a month-old project scan as a warning on the memory line, with the rescan to run', () => {
  const s = sandbox();
  s.hook('prompt', { session_id: 'c1', prompt: 'we ship on fridays' });
  const then = new Date(Date.now() - 40 * 86_400_000).toISOString();
  s.sql((db) => db.prepare(`INSERT INTO projects (slug, name, path, created_at, scanned_at) VALUES ('old', 'old', '/nowhere/old', ?, ?)`).run(then, then));
  assert.match(s.sumo(['doctor']).out, /^warn {2}memory: last heard just now · nothing filed yet · 1 project scan over 7 days old \(old, 40d\) — rescan: sumo project rescan old$/m);
});

test('sumo memory status is one screen that says how memory stands: when the user was last heard, the model the pass runs on, what waits, and why filing is paused', async () => {
  await withDb(async (db) => {
    heard(db, 'claude', 2);
    heard(db, 'sumo', 0.01);
    setMeta(db, 'config.memory.model', 'off');
    const off = await memoryStatus(db, NOW);
    assert.equal(off[0], 'ok    memory: last heard just now · nothing filed yet');
    assert.equal(off[1], `model      off: nothing is filed by itself; what is said stays in the journal for 30 days (sumo search --turns) · extractor ${extractorVersion(db)}`);
    assert.equal(off[2], 'holds      0 rules · 0 facts · 0 archived · journal: 2 turns, kept 30 days');
    assert.equal(off[3], 'waiting    0 finished conversations to read · 0 quarantined turns', 'what Claude Code\'s hooks once wrote is in the journal, and is nobody\'s to read now');
    assert.equal(off[4], 'filing     on');
    assert.match(off[5], /^last tidy {2}never · weekly sweep: never/);
    assert.doesNotMatch(off.join('\n'), /^adopt/m, 'a home that never held memory from before has nothing to adopt');
    assert.doesNotMatch(off.join('\n'), /guess|side by side|turns? to file|Claude Code|spool/, 'what is gone is not said');

    setMeta(db, 'config.memory.model', 'sonnet');
    notePass(db, { ok: false, error: 'rate limited' });
    assert.equal((await memoryStatus(db, NOW))[4], 'filing     on — failed 1 time in a row, pauses at three');
    notePass(db, { ok: false, error: 'rate limited' });
    notePass(db, { ok: false, error: 'rate limited' });
    const paused = await memoryStatus(db, NOW);
    assert.match(paused[0], /^warn {2}memory: .* — filing is paused: the last 3 passes failed \(rate limited\)/);
    assert.match(paused[1], /^model {6}sonnet, as picked \(Memory › Filed by, on the settings page\) · extractor /);
    assert.match(paused[4], /^filing {5}paused — the last 3 passes failed \(rate limited\)/);
    // What it holds is counted as it stands, and a home from before says what waits, with the command.
    add(db, { type: 'rule', body: 'always run the linter', now: NOW });
    add(db, { type: 'fact', body: 'the staging database is on port 5433', now: NOW });
    db.prepare(`UPDATE memories SET state = 'archived' WHERE type = 'fact'`).run();
    setMeta(db, 'memory.adopt', 'due');
    const due = await memoryStatus(db, NOW);
    assert.equal(due[2], 'holds      1 rule · 0 facts · 1 archived · journal: 2 turns, kept 30 days');
    assert.equal(due[3], 'adopt      memory from before waits to be adopted: sumo memory adopt shows the plan — until it is taken nothing is archived for its age and the journal is not pruned');

    // No model picked — or the `local` an older Sumo stored — is the cheapest that is on; with none on, that is said with the way out.
    for (const stored of ['cheapest', 'local']) {
      setMeta(db, 'config.memory.model', stored);
      assert.match((await memoryStatus(db, NOW))[1], /^model {6}haiku, the cheapest that is on \(Memory › Filed by, on the settings page\) · extractor /);
    }
    for (const model of ['haiku', 'sonnet', 'opus', 'fable']) setModel(db, model, false);
    assert.match((await memoryStatus(db, NOW))[1], /^model {6}none — no Claude model is on — turn one on under API models, on the settings page \(sumo config\) · extractor /);
  });
});

test('a spool left in the home by a sumo that still heard Claude Code is read by nothing — no check counts it, the block says nothing of it, doctor says how to be rid of it — and uninstall takes it away with the rest', () => {
  const s = sandbox();
  s.sumo(['config']);
  const spool = join(s.home, 'spool');
  mkdirSync(spool, { mode: 0o700 });
  const waited = new Date(Date.now() - 3 * 3_600_000).toISOString();
  writeFileSync(join(spool, 'events.jsonl'), `${JSON.stringify({ v: 1, at: waited, event: 'prompt', harness: 'claude', session_id: 's1', text: 'said in Claude Code, never written', full_len: 34, redacted: false })}\n`, { mode: 0o600 });
  writeFileSync(join(spool, 'events.bad.jsonl'), '{"why":"not a line of JSON","line":"x"}\n', { mode: 0o600 });

  s.hook('prompt', { session_id: 'c1', prompt: 'the invoice exporter crashes on umlauts' });
  assert.equal(s.sql((db) => db.prepare('SELECT COUNT(*) AS n FROM user_turns').get().n), 1, 'nothing is replayed into the journal');
  const check = s.sumo(['memory', 'check']);
  assert.equal(check.code, 0, check.out);
  assert.doesNotMatch(`${check.out}${s.sumo(['memory', 'status']).out}${s.sumo(['prime']).out}`, /spool|waiting to be written/);

  const doctor = s.sumo(['doctor']).out;
  assert.ok(doctor.includes(`\nwarn  a spool is left from when sumo heard Claude Code: nothing reads it now — it holds what was said there and never reached memory — delete it: rm -r ${spool}\n`), doctor);

  const gone = s.sumo(['uninstall', '--yes']);
  assert.equal(gone.code, 0, gone.err);
  assert.equal(existsSync(spool), false, 'what was said there does not stay behind');
});

test('finished conversations left unread for over 48 hours while the writer is on fail memory\'s health, naming how many and what to run — never with the writer off, once read, or while they are fresh', async () => {
  await withDb(async (db) => {
    // Ten that ended with their goodbye; twenty whose terminal was simply closed.
    for (let i = 0; i < 30; i++) {
      ensureSession(db, { id: `old-${i}`, harness: 'sumo', now: ago(40 - i / 10) });
      recordTurn(db, { sessionId: `old-${i}`, text: `from now on always use tool number${i} for task${i}`, now: ago(40 - i / 10) });
      if (i < 10) endSession(db, `old-${i}`, ago(40 - i / 10));
    }
    heard(db, 'sumo', 1.5);
    // Only sumo's own chat is read: a conversation Claude Code's hooks once wrote waits for nobody, however old.
    heard(db, 'claude', 20);
    assert.equal(memoryHealth(db, NOW).unread.count, 30, 'the one heard a day and a half ago is not two days unread, and Claude Code\'s is not unread at all');
    const line = memoryHealthLine(memoryHealth(db, NOW), NOW);
    assert.deepEqual({ ok: line.ok, fail: line.fail }, { ok: false, fail: true });
    assert.match(line.label, / · 30 finished conversations unread for over 48 hours$/);
    assert.equal(line.fix, `30 finished conversations have waited over 48 hours to be read (the oldest since ${ago(40).slice(0, 10)}): sumo memory run reads them, and sumo memory status says whether filing is paused`);

    setMeta(db, 'config.memory.model', 'off');
    assert.equal(memoryHealthLine(memoryHealth(db, NOW), NOW).ok, true, 'nothing is owed to a writer that is off');
    setMeta(db, 'config.memory.model', 'cheapest');
    const were = db.prepare(`SELECT id, started_at, last_turn_at, ended_at FROM sessions WHERE id LIKE 'old-%'`).all();
    db.prepare(`UPDATE sessions SET started_at = ?, last_turn_at = ?, ended_at = CASE WHEN ended_at IS NULL THEN NULL ELSE ? END WHERE id LIKE 'old-%'`).run(ago(1.9), ago(1.9), ago(1.9));
    assert.equal(memoryHealthLine(memoryHealth(db, NOW), NOW).ok, true, 'under two days: the next pass reads them');
    for (const s of were) db.prepare('UPDATE sessions SET started_at = ?, last_turn_at = ?, ended_at = ? WHERE id = ?').run(s.started_at, s.last_turn_at, s.ended_at, s.id);
    db.exec(`INSERT INTO extractions (session_id, extractor_version, status, attempts, first_turn, last_turn, started_at, ended_at)
             SELECT session_id, 'other000', 'ok', 1, MIN(id), MAX(id), MIN(ts), MIN(ts) FROM user_turns WHERE session_id LIKE 'old-%' GROUP BY session_id`);
    assert.equal(memoryHealthLine(memoryHealth(db, NOW), NOW).fail, false, 'read, under whatever extractor: not waiting');
  });
});

test('unread conversations fail sumo memory check, the status and doctor alike', () => {
  const s = sandbox();
  for (let i = 0; i < 3; i++) s.hook('prompt', { session_id: `old${i}`, prompt: `from now on always use tool number${i} for task${i}` });
  const then = new Date(Date.now() - 40 * 86_400_000).toISOString();
  s.sql((db) => {
    db.prepare('UPDATE sessions SET started_at = ?, last_turn_at = ?, ended_at = ?').run(then, then, then);
    db.prepare('UPDATE user_turns SET ts = ?').run(then);
  });
  const said = /^FAIL {2}memory: last heard 40d ago · nothing filed yet · 3 finished conversations unread for over 48 hours — 3 finished conversations have waited over 48 hours to be read \(the oldest since \d{4}-\d\d-\d\d\): sumo memory run reads them/m;
  for (const command of [['memory', 'check'], ['memory', 'status'], ['doctor']]) {
    const run = s.sumo(command);
    assert.equal(run.code, 1, command.join(' '));
    assert.match(run.out, said, command.join(' '));
  }
  // Read, they are no longer owed.
  s.modelWillSay([]);
  assert.match(s.sumo(['memory', 'run']).out, /^read 3 turns/);
  assert.match(s.sumo(['memory', 'status']).out, /^ok {4}memory: last heard 40d ago · last filed just now$/m);
});

test('ten conversations read in a row with nothing filed is said as a warning — nothing is the normal answer for one conversation, not for ten — until one files something', () => {
  const s = sandbox();
  const read = (from, to, ops) => {
    for (let i = from; i < to; i++) {
      s.hook('prompt', { session_id: `e${i}`, prompt: `from now on always use tool number${i} for task${i}` });
      s.hook('session-end', { session_id: `e${i}` });
    }
    s.modelWillSay(ops);
    for (let i = from; i < to; i += 5) assert.match(s.sumo(['memory', 'run', '--auto']).out, /^read \d+ turns/);
  };
  read(0, 9, []);
  assert.equal(s.sql((db) => emptyRun(db)), 9);
  assert.match(s.sumo(['memory', 'status']).out, /^ok {4}memory: /, 'nine: not yet');
  read(9, 12, []);
  assert.equal(s.sql((db) => emptyRun(db)), 12);
  const said = /^warn {2}memory: last heard just now · last filed just now · the last 12 conversations read filed nothing — nothing is the normal answer for one conversation, not for 12 in a row: sumo memory show prints what the model is sent$/m;
  const check = s.sumo(['memory', 'check']);
  assert.match(check.out, said);
  assert.match(check.out, /^ok {4}filing is on — the last 12 conversations read filed nothing$/m);
  const status = s.sumo(['memory', 'status']);
  assert.match(status.out, said);
  assert.equal(status.code, 0, 'a warning, not a failure');
  assert.match(s.sumo(['doctor']).out, said);

  read(12, 13, [{ op: 'add', kind: 'rule', scope: 'global', topic: 'tool-number', sentence: 'Always use tool number12 for task12.', turn: 13, quote: 'always use tool number12 for task12', keys: [] }]);
  assert.equal(s.sql((db) => emptyRun(db)), 0);
  assert.match(s.sumo(['memory', 'status']).out, /^ok {4}memory: /);
});

test('a prompt that is a slash command is not kept, and still counts as the user being heard', async () => {
  const s = sandbox();
  s.hook('prompt', { session_id: 'c1', prompt: 'the invoice exporter crashes on umlauts' });
  const then = new Date(Date.now() - 3 * 86_400_000).toISOString();
  s.sql((db) => {
    db.prepare('UPDATE user_turns SET ts = ?').run(then);
    db.prepare('UPDATE sessions SET started_at = ?, last_turn_at = ?').run(then, then);
    db.prepare(`DELETE FROM meta WHERE key LIKE 'heard_at.%'`).run();
    // Read by the pass of its day: this is about hearing.
    db.prepare(`INSERT INTO extractions (session_id, extractor_version, status, attempts, first_turn, last_turn, started_at, ended_at) VALUES ('c1', 'v0', 'ok', 1, 1, 1, ?, ?)`).run(then, then);
  });
  assert.match(s.sumo(['memory', 'status']).out, /^ok {4}memory: last heard 3d ago/);

  s.hook('prompt', { session_id: 'c2', prompt: '/fix' });
  assert.equal(s.sql((db) => db.prepare('SELECT COUNT(*) AS n FROM user_turns').get().n), 1, 'not journaled');
  const status = s.sumo(['memory', 'status']);
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /^ok {4}memory: last heard just now/);
});

test('one conversation left open and unread for over two days fails the check even when nothing has started since — the status said "1 finished conversation to read" beside checks that were all ok; a reply counts as the conversation going on', async () => {
  await withDb(async (db) => {
    ensureSession(db, { id: 'long', harness: 'sumo', now: ago(6) });
    for (let d = 6; d >= 3; d--) recordTurn(db, { sessionId: 'long', text: `day ${d}: from now on always use tool number${d} for task${d}`, now: ago(d) });
    recordReply(db, { sessionId: 'long', text: 'Understood.', now: ago(2.01) });
    const line = memoryHealthLine(memoryHealth(db, NOW), NOW);
    assert.deepEqual({ ok: line.ok, fail: line.fail }, { ok: false, fail: true });
    assert.match(line.fix, /^1 finished conversation has waited over 48 hours to be read \(the oldest since \d{4}-\d\d-\d\d\): sumo memory run reads them/);

    // Answered an hour ago, it was still going on then.
    recordReply(db, { sessionId: 'long', text: 'One more thing.', now: ago(0.04) });
    assert.equal(memoryHealthLine(memoryHealth(db, NOW), NOW).ok, true);
  });
});

