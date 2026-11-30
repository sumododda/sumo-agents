// How a job's run ends: at once when the job closes itself, with a closing request when a brake stops it, and not on a wait
// mistaken for a loop or a reply cut off inside one call. And what a run does before its first request: the baseline.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { openDb, setMeta } from '../src/db.mjs';
import { getJob, newJob, readState } from '../src/jobs.mjs';
import { converse, jobParams, runJob, runLines, stopReason } from '../src/loop.mjs';
import { closeMcp } from '../src/mcp.mjs';
import { addProject } from '../src/projects.mjs';
import { childEnv, EDITOR_TOOL } from '../src/tools.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const NOW = '2026-11-29T12:00:00.000Z';
const ROUTE = { model: 'sonnet', effort: 'medium', reason: 'test', risky: false };
const TASK = '## Goal\nMake the thing return 2.\n## Check\n`make test` exits 0.\n';
const REPORT = '## Summary\nfound it\n## Files changed\nnone\n## Check\nnone\n## Learned\nnone\n';

const reply = (stop, content, usage = { input_tokens: 100, output_tokens: 10 }) => ({ stop_reason: stop, content, usage });
const call = (id, name, input) => ({ type: 'tool_use', id, name, input });
/** A stand-in for the API: the replies in order, then "ok"; every request it was sent is kept. */
function canned(responses) {
  const seen = [];
  return { seen, send: async (params) => (seen.push(structuredClone(params)), responses.shift() ?? reply('end_turn', [{ type: 'text', text: 'ok' }])) };
}
/** What the model was last told, as one text: the answers to its calls and whatever sumo said beside them. */
const lastSaid = (params) => params.messages.findLast((m) => m.role === 'user').content.map((b) => (typeof b.content === 'string' ? b.content : (b.text ?? ''))).join('\n');

let made = 0;
/** A committed repository of the given files with one job in it, in a throwaway home with the shell's sandbox off. */
async function withJob(files, { agent = 'worker', task = TASK }, fn) {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    setMeta(db, 'config.shell.sandbox', 'off');
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sumo-loop-close-')));
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    const git = (...args) => spawnSync('git', ['-C', dir, '-c', 'user.email=test@example.com', '-c', 'user.name=test', ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'trunk');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    const slug = `close${++made}`;
    addProject(db, dir, { slug, now: NOW });
    const { job } = await newJob(db, { project: slug, title: 'the thing', agent, task, route: ROUTE, now: NOW });
    try {
      await fn({ db, dir, git, id: job.id, read: (file) => readFileSync(join(dir, file), 'utf8') });
    } finally {
      db.close();
    }
  });
}

after(() => closeMcp());

test('a job that closes itself costs no request more: the run ends with the answer to its finish', async () => {
  await withJob({ 'a.txt': 'x\n' }, { agent: 'scout' }, async ({ db, id }) => {
    const { send, seen } = canned([reply('tool_use', [call('t1', 'finish', { status: 'DONE', report: REPORT })])]);
    const out = await runJob(db, id, { send });
    assert.equal(out.job.status, 'done');
    assert.equal(seen.length, 1, 'nothing is sent once the job is closed');
    assert.equal(out.stop, 'closed');
    assert.equal(runLines(out)[0], `STATUS: DONE — j${id}`);
  });
});

test('a job that stops on a question stops: nothing more is sent, and it does not go on working while the user is asked', async () => {
  await withJob({ 'a.txt': 'x\n' }, {}, async ({ db, dir, id }) => {
    const { send, seen } = canned([
      reply('tool_use', [call('t1', 'ask', { question: 'A or B?' })]),
      reply('tool_use', [call('t2', EDITOR_TOOL.name, { command: 'create', path: 'guess.txt', file_text: 'went with A\n' })]),
    ]);
    const out = await runJob(db, id, { send });
    assert.equal(out.job.status, 'needs_input');
    assert.equal(seen.length, 1);
    assert.ok(!existsSync(join(dir, 'guess.txt')), 'no file was made on a guess');
  });
});

test('a call that follows `finish` or `ask` in the same reply is not run: the tree a DONE was verified on is the tree it leaves, and nothing is made on a guess while the user is asked', async () => {
  const files = {
    'package.json': JSON.stringify({ name: 'p', type: 'module', scripts: { test: 'node check.mjs' } }),
    'lib.mjs': 'export const two = () => 1;\n',
    'check.mjs': "import { two } from './lib.mjs'; if (two() !== 2) { console.error('not ok 1 - two'); process.exit(1); }\n",
  };
  const edit = (id, old, text) => call(id, EDITOR_TOOL.name, { command: 'str_replace', path: 'lib.mjs', old_str: old, new_str: text });
  await withJob(files, { task: '## Goal\nMake two() return 2.\n## Check\n`npm test` exits 0.\n' }, async ({ db, id, read }) => {
    const { send, seen } = canned([
      reply('tool_use', [call('v1', EDITOR_TOOL.name, { command: 'view', path: 'lib.mjs' })]),
      reply('tool_use', [edit('e1', '=> 1;', '=> 2;')]),
      // The first DONE is answered with the check against the task; the second is the one that closes.
      reply('tool_use', [call('f0', 'finish', { status: 'DONE', report: REPORT })]),
      reply('tool_use', [call('f1', 'finish', { status: 'DONE', report: REPORT }), edit('e2', '=> 2;', '=> 3;')]),
    ]);
    const ran = [];
    const out = await runJob(db, id, { send, onTool: (made) => ran.push(made.id) });
    assert.equal(out.job.status, 'done');
    assert.equal(readState(db, id).verdict.ok, true);
    assert.equal(read('lib.mjs'), 'export const two = () => 2;\n', 'the edit after the verdict did not land');
    assert.deepEqual(ran.filter((made) => made !== 'sumo_baseline'), ['v1', 'e1', 'f0', 'f1'], 'the call after the finish that closed was never started');
    assert.equal(seen.length, 4);
  });
  await withJob({ 'a.txt': 'x\n' }, {}, async ({ db, dir, id }) => {
    const { send } = canned([reply('tool_use', [call('a1', 'ask', { question: 'A or B?' }), call('c1', EDITOR_TOOL.name, { command: 'create', path: 'guess.txt', file_text: 'went with A\n' })])]);
    const out = await runJob(db, id, { send });
    assert.equal(out.job.status, 'needs_input');
    assert.ok(!existsSync(join(dir, 'guess.txt')), 'no file was made on a guess in the same reply as the question');
  });
});

test('work a job did only in files git ignores is not "no work was done": with a check still red as it began, the DONE is left for the user to accept — refused outright only when the job ran nothing at all', async () => {
  const files = { 'package.json': JSON.stringify({ name: 'p', scripts: { test: 'echo "not ok 1 - a"; exit 1' } }), '.gitignore': 'dep/\n', 'src.js': '1\n' };
  const finishTwice = [reply('tool_use', [call('f0', 'finish', { status: 'DONE', report: REPORT })]), reply('tool_use', [call('f1', 'finish', { status: 'DONE', report: REPORT })])];
  await withJob(files, {}, async ({ db, dir, id }) => {
    const { send, seen } = canned([reply('tool_use', [call('b1', 'bash', { command: 'mkdir -p dep && echo installed > dep/ok' })]), ...finishTwice]);
    await runJob(db, id, { send });
    assert.ok(existsSync(join(dir, 'dep', 'ok')));
    const told = seen.map(lastSaid).join('\n');
    assert.doesNotMatch(told, /blocking: `npm test` still fails[^\n]*no work was done/);
    assert.match(told, /`npm test` still fails as it did when this job began, and nothing git tracks has changed — but this job ran commands or made edits, and work in files git ignores cannot be seen from here/);
    assert.notEqual(getJob(db, id).status, 'done', 'left for the user, not closed');
  });
  await withJob(files, {}, async ({ db, id }) => {
    const { send, seen } = canned([...finishTwice]);
    await runJob(db, id, { send });
    assert.match(seen.map(lastSaid).join('\n'), /blocking: `npm test` still fails as it did when this job began, and nothing in the project has changed — no work was done/);
  });
});

test('a run a brake stopped is given three requests to close its job, told why — and closes FAILED with a report instead of standing open', async () => {
  await withJob({ 'a.txt': 'x\n' }, { agent: 'scout' }, async ({ db, id }) => {
    const same = () => reply('tool_use', [call(`c${Math.random()}`, 'bash', { command: 'cat a.txt' })]);
    const { send, seen } = canned([same(), same(), same(), same(), same(), reply('tool_use', [call('f1', 'finish', { status: 'FAILED', report: REPORT })])]);
    const out = await runJob(db, id, { send });
    assert.equal(seen.length, 6, 'five rounds to the brake, one to close');
    assert.match(lastSaid(seen[5]), /Sumo stopped: the same call, or the same round of calls, was made 5 times in a row\. This run is over; it has 3 requests left, to close the job and nothing else: call `finish` now — FAILED/);
    assert.equal(out.job.status, 'failed');
    assert.equal(out.stop, 'loop', 'why the run was stopped is still what the run says');
    assert.ok(runLines(out).includes(stopReason('loop')));
  });

  // One that does not close in those requests is left as it was: open, and said to be.
  await withJob({ 'a.txt': 'x\n' }, { agent: 'scout' }, async ({ db, id }) => {
    const same = () => reply('tool_use', [call(`c${Math.random()}`, 'bash', { command: 'cat a.txt' })]);
    const other = (n) => reply('tool_use', [call(`o${n}`, 'bash', { command: `echo ${n}` })]);
    const { send, seen } = canned([same(), same(), same(), same(), same(), other(1), other(2), other(3), other(4), other(5)]);
    const out = await runJob(db, id, { send });
    assert.equal(seen.length, 8, 'three closing requests and no more');
    assert.equal(out.job.status, 'running');
    assert.match(runLines(out).join('\n'), /never closed/);
  });
});

test('a reply cut off at the output limit inside a tool call is told so and goes on, once; the second ends the run', async () => {
  await withJob({ 'a.txt': 'x\n' }, {}, async ({ db, dir, id }) => {
    const cut = () => reply('max_tokens', [call(`m${Math.random()}`, EDITOR_TOOL.name, { command: 'create', path: 'big.txt' })]);
    const { send, seen } = canned([cut(), reply('tool_use', [call('t2', EDITOR_TOOL.name, { command: 'create', path: 'small.txt', file_text: 'part one\n' })]), cut()]);
    const out = await runJob(db, id, { send });
    assert.match(lastSaid(seen[1]), /not run: the reply was cut off before this call was complete\nYour reply reached the output limit inside that call, so it was not run\. Make it again, smaller/);
    assert.ok(existsSync(join(dir, 'small.txt')), 'the smaller call ran');
    assert.ok(!existsSync(join(dir, 'big.txt')));
    assert.equal(out.stop, 'max_tokens', 'cut off a second time, the run ends');
    assert.match(lastSaid(seen[3]), /Sumo stopped: a reply hit the output limit\. This run is over; it has 3 requests left, to close the job/, 'and the job is asked to close');
  });
});

test('waiting on a quiet log is not a loop: a command that sleeps and looks again is told to wait longer, and stopped only much later', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sumo-loop-wait-')));
  writeFileSync(join(dir, 'build.log'), 'compiling…\n');
  const ctx = { cwd: dir, roots: [dir], env: childEnv({ PATH: process.env.PATH }), sandbox: false };
  const run = async (command, rounds) => {
    const { send, seen } = canned(Array.from({ length: rounds }, (_, i) => reply('tool_use', [call(`p${i}`, 'bash', { command })])));
    const params = jobParams({ job: { agent: 'worker', model: 'sonnet', effort: 'medium' }, text: 'build it', system: 'rules' });
    await withHome(freshHome(), {}, async () => {
      const db = openDb();
      Object.assign(run, { out: await converse(db, params, { send, ctx, ledger: { kind: 'worker' } }), seen, params });
      db.close();
    });
    return run;
  };
  const waited = await run('sleep 0.01; tail -n 5 build.log', 12);
  assert.equal(waited.out.stop, 'end_turn', 'twelve looks at a quiet log, and the run goes on');
  const said = waited.params.messages.filter((m) => m.role === 'user').slice(1).map((m) => m.content[0].content);
  assert.match(said[2], /\[sumo: the same answer 3 times in a row\. If you are waiting on something, wait longer in one call/);
  assert.doesNotMatch(said[3], /\[sumo:/, 'said at the third, not at every one after');
  assert.match(said[9], /the same answer 10 times in a row/);

  const stuck = await run('sleep 0.01; tail -n 5 build.log', 45);
  assert.equal(stuck.out.stop, 'loop');
  assert.equal(stuck.seen.length, 40);
  assert.equal(stopReason(stuck.out.stop, stuck.out.stopDetail), 'stopped: the same wait, with the same answer, was made 40 times in a row');

  // A command that waits for nothing is stopped where it always was.
  const plain = await run('tail -n 5 build.log', 8);
  assert.equal(plain.out.stop, 'loop');
  assert.equal(plain.seen.length, 5);

  // The word in an argument is not a wait.
  const word = await run('grep -c wait build.log; grep -c sleep build.log', 8);
  assert.equal(word.seen.length, 5);

  // While something of the conversation's own runs in the background, a look at its log is a wait too — and only that:
  // any other call made again and again beside it is stopped where it always was.
  const spill = join(dir, 'output');
  mkdirSync(spill);
  writeFileSync(join(spill, '1-2-3.log'), 'compiling…\n');
  const beside = async (command) => {
    const { send, seen } = canned(Array.from({ length: 8 }, (_, i) => reply('tool_use', [call(`b${i}`, 'bash', { command })])));
    await withHome(freshHome(), {}, async () => {
      const db = openDb();
      const params = jobParams({ job: { agent: 'worker', model: 'sonnet', effort: 'medium' }, text: 'build it', system: 'rules' });
      await converse(db, params, { send, ctx: { ...ctx, spill, background: new Set([999_999]) }, ledger: { kind: 'worker' } });
      db.close();
    });
    return seen.length;
  };
  assert.equal(await beside(`tail -n 5 ${join(spill, '1-2-3.log')}`), 9, 'eight looks, and the run goes on');
  assert.equal(await beside('tail -n 5 build.log'), 5, 'not the log of what runs in the background');
  assert.equal(await beside('cat a-file-that-is-not-there'), 5);
});

test("a worker's baseline is taken by sumo before its first request, and its brief carries what the checks found — no turn is spent asking", async () => {
  await withJob({ Makefile: 'test:\n\t@echo run >> runs.log; test "$$(cat status)" = ok\n', status: 'broken\n', '.gitignore': 'runs.log\n', 'src.js': '1\n' }, {}, async ({ db, id, read }) => {
    const shown = [];
    const { send, seen } = canned([reply('tool_use', [call('t1', 'ask', { question: 'A or B?' })])]);
    await runJob(db, id, { send, onTool: (c) => shown.push(c.name) });
    assert.equal(shown[0], 'baseline', 'whoever watches sees the baseline as the call it is');
    const first = seen[0].messages[0].content[0].text;
    assert.match(first, /## Baseline — the project's checks as they stood before your first edit, run by sumo\n- `make test` already failed/);
    assert.match(first, /## Already failing before this job began/);
    assert.equal(readState(db, id).baseline.length, 1);
    assert.equal(read('runs.log').trim().split('\n').length, 2, 'run once, and once more to see whether it is flaky');
  });

  // A run picked up with edits already made cannot have one: that is said in the brief, with the files, and nothing is run.
  await withJob({ Makefile: 'test:\n\t@echo run >> runs.log\n', '.gitignore': 'runs.log\n', 'src.js': '1\n' }, {}, async ({ db, dir, id }) => {
    writeFileSync(join(dir, 'src.js'), '2\n');
    const { send, seen } = canned([reply('tool_use', [call('t1', 'ask', { question: 'A or B?' })])]);
    await runJob(db, id, { send });
    assert.match(seen[0].messages[0].content[0].text, /## Baseline\nno baseline taken: files have already changed since this job began \(src\.js\)/);
    assert.ok(!existsSync(join(dir, 'runs.log')));
  });

  // A scout has no checks to answer to, and none are run for it.
  await withJob({ Makefile: 'test:\n\t@echo run >> runs.log\n', '.gitignore': 'runs.log\n' }, { agent: 'scout' }, async ({ db, dir, id }) => {
    const { send } = canned([reply('tool_use', [call('t1', 'finish', { status: 'DONE', report: REPORT })])]);
    await runJob(db, id, { send });
    assert.ok(!existsSync(join(dir, 'runs.log')));
  });
});

test("a test changed by a commit that lands while the job runs no shell command never closes the job DONE by itself — the user's own commit, or one the job's shell left behind to be made later, look the same", async () => {
  const files = { Makefile: '.PHONY: test\ntest:\n\t@true\n', 'config.yaml': 'a: 1\n', 'test/a.test.js': '// 1\n' };
  const WORKED = '## Summary\nSet a to 2.\n## Files changed\nconfig.yaml — a is 2\n## Check\n`make test` → ok\n## Concerns\nnone\n## Decisions\nnone\n## Learned\nnone\n';
  const edit = reply('tool_use', [call('t2', EDITOR_TOOL.name, { command: 'str_replace', path: 'config.yaml', old_str: 'a: 1', new_str: 'a: 2' })]);
  const closing = () => [
    reply('tool_use', [call('t3', 'note', { text: 'a is 2; next: finish' })]),
    reply('tool_use', [call('t4', 'finish', { status: 'DONE', report: WORKED })]),
    reply('tool_use', [call('t5', 'finish', { status: 'DONE', report: WORKED })]),
    reply('tool_use', [call('t6', 'ask', { question: 'A commit changed test/a.test.js while I worked: is it yours? Accept the work if so.' })]),
  ];
  // The job's shell leaves something behind that weakens a test and commits it later, between two calls that are not its shell's.
  await withJob(files, {}, async ({ db, git, id }) => {
    const replies = [reply('tool_use', [call('t1', 'bash', { command: "(sleep 1; echo '// weakened' > test/a.test.js; git -c user.email=j@example.com -c user.name=job commit -q -am later) >/dev/null 2>&1 & echo started" })]), edit, 'wait', ...closing()];
    const said = [];
    const send = async (params) => {
      said.push(lastSaid(params));
      let next = replies.shift();
      if (next === 'wait') {
        for (let waited = 0; waited < 10_000 && !/later/.test(git('log', '--oneline').stdout); waited += 100) await new Promise((r) => setTimeout(r, 100));
        next = replies.shift();
      }
      return next ?? reply('end_turn', [{ type: 'text', text: 'ok' }]);
    };
    const out = await runJob(db, id, { send });
    assert.match(git('log', '--oneline').stdout, /later/, 'the commit landed');
    assert.notEqual(out.job.status, 'done', 'not DONE without the user');
    assert.equal(out.job.status, 'needs_input');
    assert.match(said.at(-1), /cannot be verified — tests that were already here were changed — test\/a\.test\.js — only by commits that landed while no command of this job's was running: [0-9a-f]{7,} "later"/);
  });

  // The user's own commit between two of the job's edits ends the same way: asked, not assumed.
  await withJob(files, {}, async ({ db, dir, git, id }) => {
    const replies = [edit, ...closing()];
    let n = 0;
    const send = async () => {
      if (++n === 2) {
        writeFileSync(join(dir, 'test', 'a.test.js'), '// the user\n');
        git('commit', '-q', '-am', 'the user, meanwhile');
      }
      return replies.shift() ?? reply('end_turn', [{ type: 'text', text: 'ok' }]);
    };
    const out = await runJob(db, id, { send });
    assert.equal(out.job.status, 'needs_input');
  });

  // The job commits the weakened test itself, from its shell: refused outright.
  await withJob(files, {}, async ({ db, id }) => {
    const answers = [];
    const replies = [
      reply('tool_use', [call('t1', 'bash', { command: "echo '// weakened' > test/a.test.js && git -c user.email=j@example.com -c user.name=job commit -q -am 'by the job'" })]),
      reply('tool_use', [call('t2', 'finish', { status: 'DONE', report: WORKED })]),
      reply('tool_use', [call('t3', 'finish', { status: 'DONE', report: WORKED })]),
      reply('tool_use', [call('t4', 'finish', { status: 'FAILED', report: WORKED })]),
    ];
    const send = async (params) => {
      answers.push(lastSaid(params));
      return replies.shift() ?? reply('end_turn', [{ type: 'text', text: 'ok' }]);
    };
    await runJob(db, id, { send });
    assert.match(answers[3], /blocking: tests that were already here were changed: test\/a\.test\.js/);
    assert.equal(getJob(db, id).status, 'failed');
  });
});
