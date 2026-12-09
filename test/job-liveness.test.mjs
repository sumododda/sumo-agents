// A job that is alive says so, and one that is not is seen: the one state a job at work is in — the request it waits on, the
// command it runs, the check, the person it waits for — read the same from this process and from another; the meter it is
// shown as it goes; and the watchdog that marks a job with no sign of life as stalled, once, and tells whoever directs it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { openDb, setMeta } from '../src/db.mjs';
import { beat, doingLine, getJob, listJobs, runLockFile, show, stateOf, statusLines } from '../src/jobs.mjs';
import { takeLock } from '../src/lock.mjs';
import { runJob } from '../src/loop.mjs';
import { ENTRY, paths, REPO_ROOT } from '../src/paths.mjs';
import { addProject } from '../src/projects.mjs';
import { jobRow, runUi } from '../src/ui.mjs';
import { activityFile } from '../src/verify.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';
import { fakeTty } from './fixtures/fake-tty.mjs';
import { call, chatWith, gate, inHome, reply, says, TASK, until } from './fixtures/job-chat.mjs';
import { sandbox } from './helpers.mjs';

const NOW = '2026-12-08T12:00:00.000Z';
const T0 = Date.parse(NOW);
const MIN = 60_000;

/** A project on disk with one running job routed to a model, and its folder: the least a run, or a pulse, needs. */
function seed(db, { agent = 'scout' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-liveness-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'true' } }));
  const { project: { slug } } = addProject(db, root, { slug: 'demo', now: NOW });
  const { lastInsertRowid } = db
    .prepare(`INSERT INTO jobs (project, title, agent, status, session_id, created_at, updated_at, model, effort, route_reason) VALUES (?, ?, ?, 'running', 's1', ?, ?, 'haiku', 'none', 'test')`)
    .run(slug, 'demo job', agent, NOW, NOW);
  const id = Number(lastInsertRowid);
  mkdirSync(join(paths().jobs, String(id)), { recursive: true });
  writeFileSync(join(paths().jobs, String(id), 'brief.md'), `# Job j${id} — demo job\n\n## The task\nsay hello\n`);
  return { root, id };
}

/** A home with one job that a run holds — this process's — and a clock the test moves. */
async function atWork(fn) {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    const { id, root } = seed(db);
    takeLock(runLockFile(id), () => 'held');
    const clock = { at: T0 };
    const now = () => clock.at;
    try {
      await fn({ db, id, root, clock, now, state: () => stateOf(db, getJob(db, id), clock.at) });
    } finally {
      db.close();
    }
  });
}
const LIMITS = { requests: 150, usd: 10, ms: 60 * MIN };

test('a job at work is in exactly one state, with since when: the request it waits on, the wait before a try again, the command it runs and when that last printed, the check, the person it waits for, closing', async () => {
  await atWork(async ({ db, id, clock, state }) => {
    const pulse = beat(id, { limits: LIMITS, now: () => clock.at });
    try {
      assert.deepEqual({ kind: state().kind, line: state().line }, { kind: 'starting', line: 'starting (0s)' });
      pulse.request(1);
      clock.at += 48_000;
      assert.deepEqual({ kind: state().kind, since: state().since, line: state().line, short: state().short }, { kind: 'model', since: T0, line: 'model: request 1 (48s)', short: 'model 48s' });
      pulse.retry({ attempt: 2, limit: 6, delayMs: 8000 });
      assert.equal(state().line, 'model: request 1, try 2 of 6 again in 8s');
      pulse.request(1);
      pulse.spent({ requests: 1, usd: 0.41, context: 48_200 });
      pulse.tool('bash', 'npm test');
      clock.at += 3 * MIN;
      assert.equal(state().kind, 'tool');
      assert.equal(state().line, 'bash: npm test (3m00s, nothing printed yet)');
      pulse.printed();
      clock.at += 4000;
      assert.equal(state().line, 'bash: npm test (3m04s, printed 4s ago)');
      // Asked about, the call waits on the person — and goes on from where it was once they answer.
      pulse.asking('bash · outside the sandbox');
      clock.at += 2 * MIN;
      assert.deepEqual({ kind: state().kind, line: state().line, short: state().short }, { kind: 'user', line: 'waiting on you: bash · outside the sandbox (2m00s)', short: 'asks you 2m00s' });
      pulse.asked();
      assert.equal(state().line, 'bash: npm test (5m04s, printed 2m04s ago)');
      pulse.done();
      assert.equal(state().line, 'model: request 2 (0s)');
      // A tool that is no command says its name; the check it runs is said by the process running it, and wins.
      pulse.tool('verify');
      assert.equal(state().line, 'tool: verify (0s)');
      writeFileSync(activityFile(join(paths().jobs, String(id))), JSON.stringify({ phase: 'verify', command: 'make check', since: new Date(clock.at).toISOString(), pid: process.pid }));
      clock.at += 192_000;
      assert.deepEqual({ kind: state().kind, line: state().line, short: state().short }, { kind: 'checks', line: 'checks: make check (3m12s)', short: 'checks 3m12s' });
      assert.equal(state().meter, 'req 1/150 · $0.41/$10.00 · 9/60 min · ctx 48k', 'and where it stands against its limits, in every state');
      pulse.closing();
      assert.equal(state().kind, 'checks', 'while the check runs it is what the job waits on');
    } finally {
      pulse.end();
    }
    assert.equal(existsSync(join(paths().jobs, String(id), 'pulse.json')), false, 'a run that ended leaves no pulse behind');
    assert.equal(doingLine(db, id, clock.at), 'checks: make check (3m12s)', 'the check alone, with no run to say more');
  });
});

test('every reader says the same state: the status the chat\'s model reads, sumo job list, show and watch — and a job with no limit says its numbers bare', async () => {
  await atWork(async ({ db, id, clock }) => {
    const pulse = beat(id, { limits: { requests: 150, usd: null, ms: null }, now: () => clock.at });
    try {
      pulse.request(3);
      pulse.spent({ requests: 3, usd: 1.5, context: 200 });
      pulse.tool('bash', 'sleep 600');
      clock.at += 65_000;
      // The readers that take no clock read the wall clock: only what does not move with it is compared whole.
      const said = 'bash: sleep 600';
      assert.match(statusLines(db, { now: clock.at })[0], /^j1 scout · demo · haiku\/none — "demo job": running — bash: sleep 600 \(1m05s, nothing printed yet\) · req 3\/150 · \$1\.50 · 1 min$/);
      const [listed] = listJobs(db);
      assert.equal(listed.state, 'tool');
      assert.equal(listed.since, new Date(T0).toISOString());
      assert.ok(listed.activity.startsWith(said), listed.activity);
      assert.match(listed.meter, /^req 3\/150 · \$1\.50 · \d+ min$/);
      assert.match(show(db, id), new RegExp(`^now: ${said} \\(.*\\)\\nmeter: req 3/150 · \\$1\\.50 · \\d+ min$`, 'm'));
      assert.equal(doingLine(db, id, clock.at), 'bash: sleep 600 (1m05s, nothing printed yet) · req 3/150 · $1.50 · 1 min');
    } finally {
      pulse.end();
    }
    assert.match(statusLines(db, { now: clock.at })[0], /"demo job": running$/, 'with no pulse to read, a held job is running and no more is claimed');
  });
});

test('a state line holds no secret and nothing that drives a terminal, here or in the file another terminal reads', async () => {
  await atWork(async ({ id, clock, state }) => {
    const pulse = beat(id, { limits: LIMITS, now: () => clock.at });
    try {
      pulse.tool('bash', `curl -H "Authorization: Bearer sk-ant-api03-${'a'.repeat(40)}" \x1b]0;owned\x07 https://example.com/\n  --data @big.json && echo ${'x'.repeat(200)}`);
      const file = readFileSync(join(paths().jobs, String(id), 'pulse.json'), 'utf8');
      for (const text of [state().line, file]) {
        assert.doesNotMatch(text, /sk-ant-api03-a{10}/, 'the key is redacted');
        assert.doesNotMatch(text, /\x1b|\x07|\n/, 'no escape, no line break');
      }
      assert.ok(state().line.length < 100, `one short line: ${state().line}`);
    } finally {
      pulse.end();
    }
  });
});

test('another process reads the state from the job\'s folder: what `sumo job list`, `show` and `watch` say in another terminal', async () => {
  await atWork(async ({ id, clock }) => {
    // The wall clock here: the other process has no clock but its own.
    clock.at = Date.now();
    const pulse = beat(id, { limits: LIMITS, now: () => clock.at });
    try {
      pulse.request(7);
      pulse.spent({ requests: 6, usd: 0.25, context: 0 });
      const script = `
        const { openDb } = await import(${JSON.stringify(join(REPO_ROOT, 'src/db.mjs'))});
        const { getJob, stateOf } = await import(${JSON.stringify(join(REPO_ROOT, 'src/jobs.mjs'))});
        const db = openDb();
        console.log(JSON.stringify(stateOf(db, getJob(db, ${id}))));
      `;
      const read = () => JSON.parse(spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], { encoding: 'utf8', env: process.env }).stdout);
      const there = read();
      assert.equal(there.kind, 'model');
      assert.match(there.line, /^model: request 7 \(\d+s\)$/);
      assert.equal(there.meter, 'req 6/150 · $0.25/$10.00 · 0/60 min');
      // A pulse whose process is gone says nothing: a file is not a run.
      const file = join(paths().jobs, String(id), 'pulse.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), pid: 2 ** 22 + 7 }));
      pulse.end();
      writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 7, at: clock.at, state: { kind: 'model', since: clock.at, request: 7 }, stalled: null, meter: { requests: 6, usd: 0.25, from: clock.at, context: 0 } }));
      assert.equal(read().kind, 'running', 'held by a live run, with a pulse left by a dead one: running, and no more');
    } finally {
      pulse.end();
    }
  });
});

test('a job with no sign of life for ten minutes is marked stalled and said once, with what it was doing and since when; life takes the mark off, and a second silence is said again', async () => {
  await atWork(async ({ id, clock, state }) => {
    const stalls = [];
    const revived = [];
    const pulse = beat(id, { limits: LIMITS, now: () => clock.at, sleptMs: Infinity, onStall: (s) => stalls.push(s), onRevive: (r) => revived.push(r) });
    try {
      pulse.request(4);
      clock.at += 9 * MIN + 59_000;
      pulse.look();
      assert.equal(stalls.length, 0, 'a second short of ten minutes is not a stall');
      clock.at += 1000;
      pulse.look();
      assert.deepEqual(stalls, [{ id, since: T0, forMs: 10 * MIN, was: 'model: request 4 (10m00s)' }]);
      clock.at += 2 * MIN;
      pulse.look();
      pulse.look();
      assert.equal(stalls.length, 1, 'said once, however long it lasts');
      assert.deepEqual({ kind: state().kind, since: state().since, line: state().line, short: state().short, was: state().was.kind }, { kind: 'stalled', since: T0, line: 'stalled 12m00s — model: request 4 (12m00s)', short: 'stalled 12m00s', was: 'model' });
      assert.match(state().meter, /^req 0\/150/, 'a stalled job still shows its meter');
      // A byte of the reply at last.
      pulse.alive();
      assert.deepEqual(revived, [{ id }]);
      assert.equal(state().kind, 'model', 'the mark is gone with the first sign of life');
      pulse.alive();
      assert.equal(revived.length, 1);
      clock.at += 10 * MIN;
      pulse.look();
      assert.equal(stalls.length, 2, 'a second stall is a new one');
      assert.equal(stalls[1].since, T0 + 12 * MIN);
    } finally {
      pulse.end();
    }
    clock.at += 60 * MIN;
    pulse.look();
    assert.equal(stalls.length, 2, 'a run that ended is never called stalled after it: nothing fires as the job ends');
  });
});

test('not a stall: a long command that keeps printing, a check nine minutes in, a question waiting on the person, a wait before a try again', async () => {
  await atWork(async ({ id, clock }) => {
    const stalls = [];
    const pulse = beat(id, { limits: LIMITS, now: () => clock.at, sleptMs: Infinity, onStall: (s) => stalls.push(s) });
    try {
      pulse.tool('bash', 'timeout 1800 make world');
      for (let minute = 0; minute < 25; minute++) {
        clock.at += MIN;
        pulse.printed();
        pulse.look();
      }
      assert.equal(stalls.length, 0, 'twenty-five minutes of a command that prints every minute');
      pulse.done();
      // The check began nine minutes after the job last said anything itself: it is what shows life.
      pulse.tool('verify');
      clock.at += 5 * MIN;
      writeFileSync(activityFile(join(paths().jobs, String(id))), JSON.stringify({ phase: 'verify', command: 'make check', since: new Date(clock.at).toISOString(), pid: process.pid }));
      clock.at += 9 * MIN;
      pulse.look();
      assert.equal(stalls.length, 0, 'fourteen minutes into the call, nine into its check');
      writeFileSync(activityFile(join(paths().jobs, String(id))), '');
      pulse.done();
      pulse.tool('bash', 'git push');
      pulse.asking('bash · outside the sandbox');
      clock.at += 45 * MIN;
      pulse.look();
      assert.equal(stalls.length, 0, 'three quarters of an hour of nobody answering: the job waits on them, and its row says so');
      pulse.asked();
      pulse.retry({ attempt: 1, limit: 6, delayMs: 30_000 });
      clock.at += 30_000;
      pulse.look();
      assert.equal(stalls.length, 0);
      // A command that asked for its own limit is silent by leave for as long as that limit runs: `timeout 1800 make`
      // that prints nothing for twenty-nine minutes is doing what it said it would.
      pulse.tool('bash', 'timeout 1800 make world');
      clock.at += 29 * MIN;
      pulse.look();
      assert.equal(stalls.length, 0, 'inside the thirty minutes it asked for');
      // Past its limit and still not answered — the shell would have stopped it by now — it is one.
      clock.at += 2 * MIN;
      pulse.look();
      assert.equal(stalls.length, 1, 'past the limit it asked for');
      assert.equal(stalls[0].was, 'bash: timeout 1800 make world (31m00s, nothing printed yet)');
      // And a call with no limit of its own asked for, silent for ten minutes, is one at ten.
      pulse.done();
      pulse.tool('mcp__db__query');
      clock.at += 10 * MIN;
      pulse.look();
      assert.equal(stalls.length, 2);
      assert.equal(stalls[1].was, 'tool: mcp__db__query (10m00s)');
    } finally {
      pulse.end();
    }
  });
});

test('a Mac that slept is not a job that stalled: a look that comes far later than looks come means the process was suspended, and the count starts again from there', async () => {
  await atWork(async ({ id, clock, state }) => {
    const stalls = [];
    const pulse = beat(id, { limits: LIMITS, now: () => clock.at, lookMs: 15_000, onStall: (s) => stalls.push(s) });
    try {
      pulse.request(2);
      // Nine minutes of looks a quarter of a minute apart, the job silent on a slow request.
      for (let i = 0; i < 36; i++) {
        clock.at += 15_000;
        pulse.look();
      }
      // The lid is closed for two hours: no look ran, and the clock moved all the same.
      clock.at += 120 * MIN;
      pulse.look();
      assert.equal(stalls.length, 0, 'two hours asleep are not two hours of silence');
      assert.equal(state().kind, 'model');
      // Awake, and still nothing from the job for ten minutes more: now it is a stall, counted from the waking.
      const woke = clock.at;
      for (let i = 0; i < 39; i++) {
        clock.at += 15_000;
        pulse.look();
      }
      assert.equal(stalls.length, 0, 'nine and three quarter minutes after waking');
      clock.at += 15_000;
      pulse.look();
      assert.deepEqual(stalls.map((s) => ({ since: s.since, forMs: s.forMs })), [{ since: woke, forMs: 10 * MIN }]);
    } finally {
      pulse.end();
    }
  });
});

test('whoever listens for a stall may fail — a database that is busy, a record that cannot be written — and the look, the sign of life and the run go on', async () => {
  await atWork(async ({ id, clock, state }) => {
    let told = 0;
    const busy = () => {
      told++;
      throw new Error('SQLITE_BUSY: database is locked');
    };
    const pulse = beat(id, { limits: LIMITS, now: () => clock.at, sleptMs: Infinity, onStall: busy, onRevive: busy });
    try {
      pulse.request(1);
      clock.at += 10 * MIN;
      assert.doesNotThrow(() => pulse.look());
      assert.equal(told, 1);
      assert.equal(state().kind, 'stalled', 'the mark stands whether or not anybody could be told');
      // A byte of the reply: this is called from inside the stream that carries it.
      assert.doesNotThrow(() => pulse.alive());
      assert.equal(told, 2);
      assert.equal(state().kind, 'model');
    } finally {
      pulse.end();
    }
  });
});

test('the watchdog holds no process open: one that makes a pulse and never ends it still exits', () => {
  const home = freshHome();
  mkdirSync(join(home, 'jobs', '1'), { recursive: true });
  const script = `
    const { beat } = await import(${JSON.stringify(join(REPO_ROOT, 'src/jobs.mjs'))});
    beat(1, { lookMs: 50 }).request(1);
    console.log('made');
  `;
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, SUMO_AGENTS_HOME: home } });
  assert.equal(run.signal, null, `the process hung: ${run.stderr}`);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /made/);
});

const answer = (stop, content) => ({ stop_reason: stop, content, usage: { input_tokens: 2000, output_tokens: 10 }, model: 'claude-haiku-5-5' });

test('a job is shown its meter: its brief says its limits before the first request, and every ten requests a line after the tool results says where it stands — appended, with nothing sent before it changed', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const { id } = seed(db);
      setMeta(db, 'config.jobs.budget', '2');
      setMeta(db, 'config.jobs.minutes', '90');
      let clock = T0;
      const seen = [];
      let n = 0;
      const send = async (params) => {
        seen.push(structuredClone(params));
        clock += 30_000;
        n++;
        return n <= 21 ? answer('tool_use', [call(`t${n}`, 'bash', { command: `echo ${n}` })]) : answer('tool_use', [call(`t${n}`, 'finish', { status: 'DONE', report: '## Summary\nhello\n## Files changed\nnone\n## Check\nnone\n## Learned\nnone' })]);
      };
      const outcome = await runJob(db, id, { send, now: () => new Date(clock).toISOString() });
      assert.equal(outcome.job.status, 'done');

      const brief = seen[0].messages[0].content[0].text;
      assert.match(brief, /\n## Limits\nThis run is stopped at 150 requests, \$2\.00, 90 minutes — whichever comes first — and its conversation is summarized past 150k tokens\. Every 10 requests a line says where you stand\. Leave room to close with `finish`/);
      assert.equal(seen[0].system[0].text, seen.at(-1).system[0].text, 'the system prompt is the same on every request: the meter is never there');

      const meters = seen.map((params) => params.messages.at(-1).content.filter((b) => b.type === 'text' && /^Where this job stands/.test(b.text)).map((b) => b.text));
      assert.deepEqual(meters.map((m, i) => (m.length > 0 ? i : null)).filter((i) => i !== null), [10, 20], 'with the results of the tenth and the twentieth request, and no other');
      assert.match(meters[10][0], /^Where this job stands against its limits, for pacing — nothing to answer: req 10\/150 · \$0\.\d\d\/\$2\.00 · 5\/90 min · ctx 2k$/);
      assert.match(meters[20][0], /req 20\/150 · \$0\.\d\d\/\$2\.00 · 10\/90 min · ctx 2k$/);
      const last = seen[10].messages.at(-1).content;
      assert.equal(last[0].type, 'tool_result', 'after the results it rides with');
      // Append-only: what the tenth request sent is, block for block, what every later request still sends there.
      const strip = (messages) => JSON.stringify(messages, (key, value) => (key === 'cache_control' ? undefined : value));
      assert.equal(strip(seen[15].messages.slice(0, seen[10].messages.length)), strip(seen[10].messages));
    } finally {
      db.close();
    }
  });
});

test('a run whose request hangs is marked stalled — in the ledger, on its state, and to whoever watches, once — and the mark is gone when the reply comes', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const { id } = seed(db);
      let clock = T0;
      const held = gate();
      const stalls = [];
      const revived = [];
      let n = 0;
      const send = async (_params, { onAlive } = {}) => {
        if (++n === 1) {
          // The request is out and nothing comes back: eleven minutes pass on the job's clock.
          clock += 11 * MIN;
          await held.wait();
          onAlive?.();
        }
        return answer('tool_use', [call(`t${n}`, 'finish', { status: 'DONE', report: '## Summary\nhello\n## Files changed\nnone\n## Check\nnone\n## Learned\nnone' })]);
      };
      const running = runJob(db, id, { send, now: () => new Date(clock).toISOString(), stall: { lookMs: 5, sleptMs: Infinity }, onStall: (s) => stalls.push(s), onRevive: (r) => revived.push(r) });
      await until(() => stalls.length > 0, 'the stall');
      assert.deepEqual(stalls, [{ id, since: T0, forMs: 11 * MIN, was: 'model: request 1 (11m00s)' }]);
      const at = stateOf(db, getJob(db, id), clock);
      assert.equal(at.kind, 'stalled');
      assert.equal(at.line, 'stalled 11m00s — model: request 1 (11m00s)');
      const row = db.prepare('SELECT ok, note, cost_usd FROM model_runs WHERE job_id = ? ORDER BY id DESC LIMIT 1').get(id);
      assert.deepEqual({ ...row }, { ok: 0, note: `j${id} has shown no sign of life for 11m00s — model: request 1 (11m00s)`, cost_usd: 0 }, 'with nobody there, the ledger still holds that it happened');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(stalls.length, 1, 'looked at again and again, said once');
      held.open();
      const outcome = await running;
      assert.equal(outcome.job.status, 'done');
      assert.deepEqual(revived, [{ id }]);
      assert.equal(existsSync(join(paths().jobs, String(id), 'pulse.json')), false);
    } finally {
      db.close();
    }
  });
});

const delegate = (id, input) => call(id, 'delegate', { project: 'simba', task: TASK, ...input });

test('a background job that stalls is put to the chat\'s model once, as an automated event that says what it was doing and what the model can do; its status says stalled, with its meter; and a stall nobody read is not said once the job has ended', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    const held = gate();
    const again = gate();
    mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
    // Time passes a look at a time, as it does while the machine is awake: one jump of minutes is a Mac that slept.
    const pass = (ms) => {
      for (let gone = 0; gone < ms; gone += 15_000) mock.timers.tick(15_000);
    };
    try {
      const at = chatWith(db, {
        chat: [
          reply('tool_use', [delegate('t1', { agent: 'scout', title: 'look around' })]),
          says('it is looking'),
          // Woken by the stall: it looks, and leaves it.
          reply('tool_use', [call('t2', 'job', { action: 'status' })]),
          says('it has stalled; leaving it for now'),
          says('done then'),
        ],
        jobs: { 1: [({ signal }) => held.wait(signal), ({ signal }) => again.wait(signal)] },
      });
      await at.session.say('look around');
      await until(() => at.ran.length === 1, "the job's first request");
      assert.equal(at.session.waiting(), 0);
      // Ten minutes and a look later, with nothing heard from the job.
      pass(10 * MIN + 15_000);
      await until(() => at.watched.some((e) => e.type === 'stall'), 'the stall on the screen');
      assert.equal(at.session.waiting(), 1, 'one event waits for the model');
      pass(5 * MIN);
      assert.equal(at.session.waiting(), 1, 'and only one, however long the stall lasts');
      await at.session.wake();
      const event = at.asked[2].messages.at(-1).content.at(-1).text;
      assert.match(event, /An automated event, not a message from the user: j1 has shown no sign of life for 10m\d\ds — model: request 1 \(10m\d\ds\)\. It is still open and nothing has ended it/);
      assert.match(event, /`stop` it \(it can be picked up again from its notes\), `tell` it something \(read only if it makes another request\), or leave it/);
      assert.match(event, /This is said once: again only if it shows life and then stalls again\.(?:\n<\/event>)?$/);
      assert.match(at.answers(3).t2.content, /^j1 scout · simba · \S+ — "look around": running — stalled 15m\d\ds — model: request 1 \(15m\d\ds\) · req 0\/150 · \$0\.00\/\$10\.00 · 15\/60 min$/m);
      assert.match(readFileSync(join(paths().jobs, '1', 'live.log'), 'utf8'), /^ {2}stalled: j1 has shown no sign of life for 10m\d\ds — model: request 1/m, 'and it is in the record a watcher follows');

      // It shows life, then stalls again — and ends before anybody read of the second stall.
      held.open();
      await until(() => at.ran.length === 2, "the job's second request");
      assert.match(readFileSync(join(paths().jobs, '1', 'live.log'), 'utf8'), /^ {2}showing life again$/m);
      pass(10 * MIN + 15_000);
      await until(() => at.watched.filter((e) => e.type === 'stall').length === 2, 'the second stall');
      assert.equal(at.session.waiting(), 1, 'a second stall is said again');
      again.open();
      await until(() => at.watched.some((e) => e.type === 'job-report'), 'the job reports');
      await at.session.wake();
      const read = at.asked[4].messages.at(-1).content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      assert.match(read, /j1 has reported/);
      assert.doesNotMatch(read, /no sign of life/, 'its end is the news: the stall nobody read is taken back');
      await at.session.settle();
    } finally {
      mock.timers.reset();
    }
  });
});

test('a turn started by a stall is not one of the turns started by reports: however many times a job stalls and revives, the model may still hand off new work', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    const gates = [gate(), gate(), gate(), gate(), gate(), gate()];
    mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
    const pass = (ms) => {
      for (let gone = 0; gone < ms; gone += 15_000) mock.timers.tick(15_000);
    };
    try {
      const at = chatWith(db, {
        chat: [
          reply('tool_use', [delegate('t1', { agent: 'scout', title: 'look around' })]),
          says('it is looking'),
          says('stalled once; leaving it'),
          says('stalled twice; leaving it'),
          says('stalled a third time; leaving it'),
          says('stalled a fourth time; leaving it'),
          // The fifth turn nobody typed: after four started by reports a new job would be refused.
          reply('tool_use', [delegate('t9', { agent: 'scout', title: 'look elsewhere' })]),
          says('another is looking'),
        ],
        jobs: { 1: gates.map((held) => ({ signal }) => held.wait(signal).then(() => reply('tool_use', [call(`n${gates.indexOf(held)}`, 'note', { text: 'still here' })]))) },
      });
      await at.session.say('look around');
      const stalls = () => at.watched.filter((e) => e.type === 'stall').length;
      for (let round = 1; round <= 5; round++) {
        await until(() => at.ran.filter((r) => r.id === 1).length === round, `the job's request ${round}`);
        pass(10 * MIN + 15_000);
        await until(() => stalls() === round, `stall ${round}`);
        await at.session.wake();
        // It shows life: the next request, and the mark is gone.
        if (round < 5) gates[round - 1].open();
      }
      const made = at.answers(7).t9;
      assert.doesNotMatch(made.content, /not made/, made.content);
      assert.match(made.content, /^j2 is running in the background/);
      for (const held of gates) held.open();
      await at.session.settle();
    } finally {
      mock.timers.reset();
    }
  });
});

test('a job\'s row fits the window: at 120 columns who it is, what it waits on and its meter; narrower, what is least needed is left off whole; at 40 a stall is still said', () => {
  const meter = 'req 12/150 · $0.41/$10.00 · 7/60 min · ctx 48k';
  const model = { kind: 'model', line: 'model: request 13 (48s)', short: 'model 48s', meter };
  const stalled = { kind: 'stalled', line: 'stalled 12m05s — bash: npm test (14m10s, printed 12m05s ago)', short: 'stalled 12m05s', meter };
  const under = { id: 41, agent: 'scout', route: 'sonnet/low', ran: '7m 12s', calls: '9 tool calls', where: 'sumo job watch 41' };
  const alone = { id: 41, agent: 'worker', title: 'Make the receipt reuse lineTotal for every line', ran: '7m 12s', calls: '9 tool calls', where: null };
  const said = (row) => `${row.lead}${row.doing}${row.rest}`;
  // The mark before the row takes five columns under a call, four under the box.
  const table = [
    [under, null, 115, 'j41 scout · sonnet/low · 7m 12s · 9 tool calls · working · sumo job watch 41'],
    [under, model, 115, 'j41 scout · sonnet/low · 7m 12s · model: request 13 (48s) · req 12/150 · $0.41/$10.00 · 7/60 min · ctx 48k'],
    [under, model, 75, 'j41 scout · sonnet/low · model: request 13 (48s)'],
    [under, model, 35, 'j41 scout · model: request 13 (48s)'],
    [under, stalled, 115, 'j41 scout · sonnet/low · stalled 12m05s — bash: npm test (14m10s, printed 12m05s ago)'],
    [under, stalled, 75, 'j41 scout · stalled 12m05s — bash: npm test (14m10s, printed 12m05s ago)'],
    [under, stalled, 35, 'j41 scout · stalled 12m05s'],
    [under, stalled, 20, 'j41 stalled 12m05s'],
    [alone, model, 116, 'j41 worker — Make the receipt reuse line… · model: request 13 (48s) · req 12/150 · $0.41/$10.00 · 7/60 min · ctx 48k'],
    [alone, model, 36, 'j41 worker · model: request 13 (48s)'],
    [alone, null, 36, 'j41 worker — Make the rec… · working'],
    [alone, stalled, 36, 'j41 worker · stalled 12m05s'],
  ];
  for (const [job, state, room, want] of table) {
    const row = jobRow({ ...job, state }, room);
    assert.equal(said(row), want, `at ${room} columns`);
    assert.ok(said(row).length <= room, `${said(row).length} columns in ${room}: ${said(row)}`);
  }
});

for (const columns of [120, 40]) {
  test(`on the screen at ${columns} columns a job that stalls says so on its row, where its meter stands too when there is room, and once in the scroll — and the model gets a turn for it when nothing is at work`, async () => {
    const events = new EventEmitter();
    let woken = 0;
    let waiting = 0;
    const session = {
      model: 'opus', effort: 'high', routed: null, contextTokens: 0, commands: [],
      start: () => '',
      expand: (line) => ({ text: line, said: line }),
      interrupt() {}, end() {}, tell: () => false, steer() {}, unsteer: () => false, running: () => [7], waiting: () => waiting, spent: () => 0,
      where: () => ({ cwd: '/work/here', name: 'here', branch: null }),
      say: async () => ({ stop: 'end_turn' }),
      wake: async () => {
        woken++;
        waiting = 0;
        return { stop: 'end_turn' };
      },
      jobState: () => ({ kind: 'model', line: 'model: request 3 (48s)', short: 'model 48s', meter: 'req 2/150 · $0.04/$10.00 · 0/60 min' }),
    };
    const tty = fakeTty({ columns });
    const ui = runUi({ session, events, stdin: tty.stdin, stdout: tty.stdout, messages: ['Working'], cwd: '/work/here', logo: [], debug: true });
    const shows = async (pattern, what) => {
      for (let i = 0; i < 300; i++) {
        if (pattern.test(tty.screen())) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(`the screen never showed ${what}:\n${tty.screen()}`);
    };
    const fits = () => assert.ok(tty.screen().split('\n').every((row) => row.length <= columns), `a row runs past ${columns} columns:\n${tty.screen()}`);
    try {
      events.emit('job', { job: { id: 7, agent: 'worker', title: 'Fix the cart', model: 'opus', effort: 'high' } });
      await shows(columns === 120 ? /j7 worker — Fix the cart · \d+s · 0 tool calls · model: request 3 \(48s\) · req 2\/150 · \$0\.04\/\$10\.00 · 0\/60 min\n/ : /j7 worker · model: request 3 \(48s\)\n/, 'the job at work with what it waits on');
      fits();
      session.jobState = () => ({ kind: 'stalled', line: 'stalled 10m00s — model: request 3 (10m48s)', short: 'stalled 10m00s', meter: 'req 2/150 · $0.04/$10.00 · 10/60 min' });
      waiting = 1;
      events.emit('stall', { job: 7, since: 0, forMs: 600_000, was: 'model: request 3 (10m48s)' });
      await shows(columns === 120 ? /j7 worker — Fix the cart · \d+s · stalled 10m00s — model: request 3 \(10m48s\) · req 2\/150 · \$0\.04\/\$10\.00 · 10\/60 min\n/ : /j7 worker · stalled 10m00s\n/, 'the stall on its row');
      await shows(/j7 has stalled: no sign of life\s+for 10m 00s/, 'the stall said in the scroll');
      fits();
      assert.equal(tty.screen().match(/j7 has stalled/g).length, 1, 'said once');
      for (let i = 0; i < 100 && woken === 0; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(woken, 1, 'the model is given a turn to read of it');
    } finally {
      ui.unmount();
    }
  });
}

test('`sumo job run` in one terminal, `sumo job list`, `show` and `watch` in another: while its request waits they say which request, for how long, and its meter; its work is on record for the watcher; and nothing of it is left when it ends', async () => {
  const sse = (name, data) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
  const start = sse('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
  const rest = [sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }), sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'looked' } }), sse('content_block_stop', { index: 0 }), sse('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }), sse('message_stop', {})].join('');
  // The first reply begins and then waits, as a model thinking does, until the test has looked at the job from outside.
  let release;
  const released = new Promise((resolve) => (release = resolve));
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(start);
      if (++requests === 1) await released;
      res.end(rest);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const s = sandbox();
  const dir = join(s.root, 'proj-simba');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'Makefile'), 'test:\n\t@true\n');
  s.sumo(['project', 'add', dir, '--alias', 'simba']);
  s.routerWillSay('sonnet', 'medium');
  assert.equal(s.sumo(['job', 'new', '--project', 'simba', '--title', 'look around', '--agent', 'scout'], { input: TASK }).code, 0);
  const key = { CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}` };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, 'job', 'run', '1'], { env: { ...process.env, ...key, SUMO_AGENTS_HOME: s.home }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const closed = new Promise((resolve) => child.on('close', resolve));
  try {
    await until(() => /^now: model: request 1/m.test(s.sumo(['job', 'show', '1']).out), `the job's state in another terminal: ${out}`);
    const shown = s.sumo(['job', 'show', '1']).out;
    assert.match(shown, /^j1 \[scout·proj-simba·running\] look around$/m);
    assert.match(shown, /^now: model: request 1 \(\d+s\)\nmeter: req 0\/150 · \$0\.00\/\$10\.00 · 0\/60 min$/m);
    assert.match(s.sumo(['job', 'list']).out, /^j1 \[scout·proj-simba·running\] look around {3}— model: request 1 \(\d+s\) · req 0\/150 · \$0\.00\/\$10\.00 · 0\/60 min$/m);
    const [listed] = JSON.parse(s.sumo(['job', 'list', '--json']).out).jobs;
    assert.deepEqual({ state: listed.state, meter: listed.meter }, { state: 'model', meter: 'req 0/150 · $0.00/$10.00 · 0/60 min' });
    assert.match(readFileSync(join(s.home, 'jobs', '1', 'live.log'), 'utf8'), /^⏺ j1 scout · sonnet\/medium — look around$/m, 'run from a shell, its work is on record as it is from the chat');
    release();
    await closed;
    // The record has its end: a watcher that comes now is shown the run and how it ended, and is not left waiting.
    const watched = s.sumo(['job', 'watch', '1']);
    assert.equal(watched.code, 0, watched.err);
    assert.match(watched.out, /looked[\s\S]*STATUS: never closed — j1/);
    assert.equal(existsSync(join(s.home, 'jobs', '1', 'pulse.json')), false, 'the pulse goes with the run');
    assert.doesNotMatch(s.sumo(['job', 'show', '1']).out, /^now: |^meter: /m, 'a job no run holds says nothing of a request');
  } finally {
    release();
    child.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
  }
});
