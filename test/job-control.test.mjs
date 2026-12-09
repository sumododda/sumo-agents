// The chat's own hand on the jobs it delegated — status, stop, tell, answer, accept — and what a job's question,
// a run of turns nobody typed, and a DONE that could not be verified come to.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptInconclusive, ask, finish, getJob, newJob, readState, reportOf, show, startQueued, statusLines, takeInbox, tell, verifyJob } from '../src/jobs.mjs';
import { grantsItself } from '../src/loop.mjs';
import { paths } from '../src/paths.mjs';
import { JOB_TOOL } from '../src/tools.mjs';
import { call, chatWith, CHECKED, done, gate, inHome, NOW, reply, REPORT, says, TASK, until } from './fixtures/job-chat.mjs';

const NO_CHECK = '## Goal\nMake the thing return 2.\n## Check\nnone: nothing here can be run.\n';
const EVIDENCE = 'I ran `ls` and `cat package.json` in the project: there is no test, no Makefile and no script to run.';
const delegate = (id, input) => call(id, 'delegate', { project: 'simba', task: TASK, ...input });
const job = (id, input) => call(id, 'job', input);
const qa = (id) => readFileSync(join(paths().jobs, String(id), 'qa.md'), 'utf8');

/** A worker whose DONE code refused as unverifiable, and which then asked for the work to be taken as it stands: its id. */
async function leftOpen(db, { task = TASK, change }) {
  const { job: made } = await newJob(db, { project: 'simba', title: 'return 2', task, now: NOW });
  change(made.id);
  assert.throws(() => done(db, made.id), new RegExp(`j${made.id} cannot be verified — `));
  ask(db, made.id, 'It cannot be verified here. Take it as it stands?', NOW);
  return made.id;
}

test('the chat is given a tool of its own for its jobs, beside delegate: one tool, five actions, the rule for answering and the two kinds it may accept said in its description', () => {
  assert.deepEqual(JOB_TOOL.input_schema.properties.action.enum, ['status', 'stop', 'tell', 'answer', 'accept']);
  assert.deepEqual(JOB_TOOL.input_schema.properties.kind.enum, ['no_check', 'others_commits']);
  assert.match(JOB_TOOL.description, /Answer yourself only when memory or the code settles it/);
  assert.match(JOB_TOOL.description, /what is the user's to decide goes to them first with `ask`/);
  assert.match(JOB_TOOL.description, /A check that failed or could not be compared, or tests the job itself changed, is never yours to accept: that is the user's/);
});

test('`job` status says where every open job stands in a line or two: at work with what it waits on, since when, and its meter against its limits; waiting on its question; queued after another; made and not started', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    // Two from another time: one that stopped on a question, one made and never run.
    const waiting = (await newJob(db, { project: 'simba', title: 'pick a store', agent: 'scout', task: TASK, now: NOW })).job.id;
    ask(db, waiting, 'sqlite or a flat file?\nThe code uses neither yet.', NOW);
    const idle = (await newJob(db, { project: 'simba', title: 'never run', agent: 'scout', task: TASK, now: NOW })).job.id;
    const held = gate();
    const at = chatWith(db, {
      chat: [
        reply('tool_use', [delegate('t1', { agent: 'scout', title: 'look around', key: 'look' }), delegate('t2', { agent: 'scout', title: 'then compare', after: ['look'] })]),
        // Asked once the job at work has made a note and a call, and waits on its second request.
        async () => {
          await until(() => at.ran.length === 2, "the job's second request");
          return reply('tool_use', [job('t3', { action: 'status' })]);
        },
        says('one is looking'),
      ],
      jobs: {
        3: [() => reply('tool_use', [call('j1', 'note', { text: 'the config is read; next: the loader' }), call('j2', 'bash', { command: 'echo looking' })]), ({ signal }) => held.wait(signal)],
      },
    });
    await at.session.say('look, then compare');
    const lines = at.answers(2).t3.content.split('\n');
    const route = `${getJob(db, 3).model}/${getJob(db, 3).effort}`;
    assert.equal(lines[0], `j${waiting} scout · simba · ${route} — "pick a store": waiting on a question: sqlite or a flat file? The code uses neither yet.`);
    assert.equal(lines[1], `j${idle} scout · simba · ${route} — "never run": not started`);
    assert.match(lines[2], new RegExp(`^j3 scout · simba · ${route} — "look around": running — model: request 2 \\(\\d+s\\) · req 1/150 · \\$0\\.00/\\$10\\.00 · 0/60 min$`));
    assert.equal(lines[3], '   note: the config is read; next: the loader');
    assert.equal(lines[4], `j4 scout · simba · ${route} — "then compare": queued after j3`);
    assert.equal(lines[5], 'at work here: j3 (4 at most) · queued here: j4');
    assert.equal(lines.length, 6);
    assert.equal(statusLines(db).filter((l) => /^j\d/.test(l)).length, 4, 'the same jobs from the database alone, for a caller that runs none of them');
    await at.session.settle();
  });
});

test("the model's stop ends a job where it is and is answered with its end — not quiet, as the user's stop is — with what was queued behind it closed as not started; a job not at work here is not its to stop", async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    const held = gate();
    const { session, watched, answers } = chatWith(db, {
      chat: [
        reply('tool_use', [delegate('t1', { agent: 'scout', title: 'look around', key: 'look' }), delegate('t2', { agent: 'scout', title: 'then compare', after: ['look'] }), delegate('t0', { agent: 'scout', title: 'then tidy', after: ['look'] })]),
        reply('tool_use', [job('t5', { action: 'stop', job: 3 }), job('t3', { action: 'stop', job: 1 }), job('t4', { action: 'stop', job: 1 })]),
        says('stopped it'),
      ],
      jobs: { 1: [({ signal }) => held.wait(signal)] },
    });
    await session.say('look, then compare');
    const said = answers(2);
    // One that is only queued is closed as not started, there and then.
    assert.equal(said.t5.content, 'j3 "then tidy" was not started: the chat\'s model stopped it before it started');
    assert.match(said.t3.content, /^j1 was stopped by you where it stood\. It can be picked up again from its notes: `delegate` with `job`\.\nj2 "then compare" was not started: it waited for j1, which was stopped\n\nSTATUS: never closed — j1\n/);
    assert.match(said.t4.content, /j1 is not at work in the background here — it is open \(not being run\); to close it for good: sumo job abandon 1/);
    assert.equal(said.t4.is_error, true);
    assert.deepEqual([session.running(), session.queued(), session.waiting()], [[], [], 0], 'its end was the answer: nothing is left to report');
    assert.equal(getJob(db, 1).status, 'running', 'open: it can be picked up again');
    assert.deepEqual([2, 3].map((id) => getJob(db, id).status), ['abandoned', 'abandoned']);
    assert.deepEqual(watched.filter((e) => e.type === 'job-report' && !e.quiet), [], 'and no report raced the answer');
    await session.settle();
  });
});

test("a line the model tells a job reaches it marked as the chat's model's, never as the user's — at work here, or through its inbox on disk", async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    const told = gate();
    const { session, ran, answers } = chatWith(db, {
      chat: [reply('tool_use', [delegate('t1', { agent: 'scout', title: 'look around' })]), reply('tool_use', [job('t2', { action: 'tell', job: 1, text: 'skip the vendor folder' }), job('t3', { action: 'tell', job: 1 })]), says('told')],
      jobs: {
        1: [
          async ({ signal }) => {
            await told.wait(signal);
            return reply('tool_use', [call('j1', 'bash', { command: 'echo on' })]);
          },
        ],
      },
    });
    await session.say('look');
    assert.match(answers(2).t2.content, /^told j1 — it reads this with its next request, as from you and not from the user$/);
    assert.match(answers(2).t3.content, /tell needs `text`: the line for the job/);
    told.open();
    await until(() => ran.length >= 2, "the job's next request");
    assert.deepEqual(ran[1].params.messages.at(-1).content.filter((b) => b.type === 'text').map((b) => b.text), ["The chat's model — not the user — says, while you work: skip the vendor folder"]);
    await session.settle();

    // To a job that is not at work here, the line waits in its inbox — marked the same way; the user's own stays the user's.
    tell(db, 1, 'from the model', NOW, { from: 'model' });
    tell(db, 1, 'from the user', NOW);
    assert.deepEqual(takeInbox(1), [{ event: "The chat's model — not the user — says, while you work: from the model" }, 'from the user']);
    assert.deepEqual(db.prepare('SELECT text FROM user_turns').all().map((r) => r.text), ['look'], 'nothing the model told a job is a turn of the user');
  });
});

test("a job's question reaches the model as an event, whole, with how to answer; the model's answer is recorded as the model's and never as a user turn, and the job is resumed; an answer said to be the user's is refused until they have spoken", async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    const asks = (question) => ({ db: at, id }) => void ask(at, id, question, NOW);
    const picked = [];
    const { session, asked, ran, answers } = chatWith(db, {
      chat: [
        reply('tool_use', [delegate('t1', { agent: 'scout', title: 'look around' })]),
        says('it is looking'),
        // Woken by the question: the code settles this one, so the model answers itself — then claims the user's word without it.
        reply('tool_use', [job('t2', { action: 'answer', job: 1, text: 'pnpm: the repository has a pnpm-lock.yaml and no package-lock.json.' })]),
        says('answered from the lockfile'),
        reply('tool_use', [job('t3', { action: 'answer', job: 1, text: 'ship it', from_user: true })]),
        // Refused: so it asks them, and passes their answer on.
        reply('tool_use', [call('t4', 'ask', { question: 'j1 asks whether to ship on Friday.', options: [{ label: 'Friday' }, { label: 'Monday' }] })]),
        reply('tool_use', [job('t5', { action: 'answer', job: 1, text: 'Friday', from_user: true })]),
        says('passed on'),
      ],
      jobs: { 1: [asks('pnpm or npm?\nThe README names neither.'), asks('Ship on Friday or Monday?')] },
      ask: async ({ question }) => {
        picked.push(question);
        return { label: 'Friday' };
      },
    });
    await session.say('look at simba');
    await until(() => session.waiting() === 1, 'the question');
    assert.equal(getJob(db, 1).status, 'needs_input');
    assert.equal(getJob(db, 1).waits, 'question');

    await session.wake();
    const event = asked[2].messages.at(-1).content[0].text;
    assert.match(event, /^<event>\nAn automated event, not a message from the user: j1 has reported\.\nj1 asks: pnpm or npm\?\nThe README names neither\.\nTo answer: the job tool — action answer, job 1, text\. Answer yourself only when memory or the code settles it, and say what you looked at \(sumo search, the repository\)\. What is the user's to decide goes to them first with the ask tool; pass their answer on with from_user\.\n\nSTATUS: NEEDS_INPUT — j1\n/);
    assert.match(answers(3).t2.content, /^j1 was answered — recorded as your answer, not the user's — and resumed\.\nj1 is running in the background/);
    assert.match(qa(1), /### Answer — from the chat's model, on what memory or the code shows; not from the user — [^\n]*\npnpm: the repository has a pnpm-lock\.yaml and no package-lock\.json\.\n/);
    // Resumed with the answer in its brief, said as whose it is.
    await until(() => ran.length === 2, 'the job to be run again');
    assert.match(ran[1].params.messages[0].content[0].text, /## Questions and answers so far\n[\s\S]*### Answer — from the chat's model, on what memory or the code shows; not from the user/);

    // Its second question is the user's to decide. They have said nothing since it asked: `from_user` is refused.
    await until(() => session.waiting() === 1, 'the second question');
    await session.wake();
    const refused = answers(5).t3;
    assert.equal(refused.is_error, true);
    assert.match(refused.content, /from_user says this answer is the user's, but they have said nothing since j1 asked\. Put the question to them with the ask tool first/);
    assert.deepEqual(picked, ['j1 asks whether to ship on Friday.']);
    assert.match(answers(7).t5.content, /^j1 was answered — recorded as the user's answer, passed on by you — and resumed\./);
    assert.match(qa(1), /### Answer — the user's, passed on by the chat's model — [^\n]*\nFriday\n/);
    assert.equal(getJob(db, 1).waits, null);
    assert.deepEqual(db.prepare('SELECT text FROM user_turns ORDER BY id').all().map((r) => r.text), ['look at simba'], 'neither answer is a turn the user typed');
    await session.settle();
  });
});

test('reports are never left unread: after three turns in a row that nobody typed the next report is still put to the model, and what is refused is a new job — a continuation is not — until the user speaks', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    const scout = (id, title) => delegate(id, { agent: 'scout', title });
    const { session, asked, answers } = chatWith(db, {
      chat: [
        reply('tool_use', [scout('t1', 'one')]),
        says('started'),
        // Each report wakes a turn, and each turn delegates again: three such turns may; the fourth may not.
        reply('tool_use', [scout('t2', 'two')]),
        says('again'),
        reply('tool_use', [scout('t3', 'three')]),
        says('again'),
        reply('tool_use', [scout('t4', 'four')]),
        says('again'),
        reply('tool_use', [scout('t5', 'five'), call('t6', 'delegate', { job: 1 }), job('t7', { action: 'status' })]),
        says('I have stopped starting new work: four jobs ran, here is where they stand'),
        says('read the fifth report too'),
        reply('tool_use', [scout('t8', 'six')]),
        says('started, since you asked'),
      ],
    });
    await session.say('look at one thing');
    for (const n of [1, 2, 3]) {
      await until(() => session.waiting() === 1 && session.running().length === 0, `report ${n}`);
      assert.equal((await session.wake()).text, 'again');
    }
    await until(() => session.waiting() === 1 && session.running().length === 0, 'the fourth report');
    assert.equal((await session.wake()).text, 'I have stopped starting new work: four jobs ran, here is where they stand', 'the report was read, in a turn of its own');
    const said = answers(9);
    assert.equal(said.t5.is_error, true);
    assert.equal(said.t5.content, 'the tool failed: not made: the user has not spoken since 4 jobs ago — 4 turns in a row were started by reports, not by them. Tell them where things stand — what is done, what is left — and wait for their word before starting new work. An open job can still be continued (`job`), answered or stopped.');
    assert.match(said.t6.content, /^j1 is running in the background/, 'an open job is continued all the same');
    assert.equal(said.t7.is_error, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 4, 'no fifth job was made');

    // And the report of the job continued is read as well: nothing waits for the user to type.
    await until(() => session.waiting() === 1 && session.running().length === 0, 'the continued job to report');
    assert.equal((await session.wake()).text, 'read the fifth report too');
    assert.match(asked.at(-1).messages.at(-1).content[0].text, /j1 has reported/);
    assert.equal(session.waiting(), 0);

    // The user speaks: new work may be started again.
    assert.equal((await session.say('go on, look at a sixth')).text, 'started, since you asked');
    assert.match(answers(12).t8.content, /^j5 is running in the background/);
    await session.settle();
  });
});

test('accept, one way: the model takes a DONE left open because the project has no check, or because only somebody else\'s commits changed the tests — on its evidence, written into the report under who accepted and why', async () => {
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba', { 'src.js': 'export const thing = 1;\n' });
    const first = await leftOpen(db, { task: NO_CHECK, change: () => writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n') });
    assert.equal(getJob(db, first).waits, 'accept:no-check', 'why it waits is typed, from the verdict sumo recorded');
    assert.match(show(db, first), /waiting on this question — its DONE could not be verified, and it asks for the work to be taken as it stands:\nIt cannot be verified here\./);
    const taken = acceptInconclusive(db, first, { kind: 'no_check', evidence: EVIDENCE }, NOW);
    assert.equal(taken.job.status, 'done');
    assert.equal(taken.unverified, true);
    assert.equal(getJob(db, first).waits, null);
    assert.equal(
      reportOf(first),
      `${REPORT.trim()}\n\n## Accepted without verification by the chat's model — no check exists for this project\nWhat code found: this project declares no check, test, lint or typecheck command, and the brief names none that can be run — nothing was run\nIts evidence: ${EVIDENCE}`,
    );
  });
  await inHome(async ({ db, project }) => {
    const { dir, git, write } = project('simba', { ...CHECKED, 'test/a.test.js': '// 1\n' });
    // The j80 case: the job changes the source; meanwhile somebody commits a change to a test that was already here.
    const id = await leftOpen(db, {
      change: () => {
        writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n');
        write('test/a.test.js', '// somebody else\n');
        git('add', 'test');
        git('commit', '-q', '-m', 'somebody else, meanwhile');
      },
    });
    assert.equal(getJob(db, id).waits, 'accept:others-tests');
    const evidence = 'git log -1 --format="%an %ad" -- test/a.test.js names the user, at 11:58, while j1 was running its checks.';
    const taken = acceptInconclusive(db, id, { kind: 'others_commits', evidence }, NOW);
    assert.equal(taken.job.status, 'done');
    assert.match(reportOf(id), /\n## Accepted without verification by the chat's model — the only thing in the way is somebody else's commits\nWhat code found: tests that were already here were changed — test\/a\.test\.js — only by commits that landed while no command of this job's was running: \w+ "somebody else, meanwhile"\.[^\n]*\nIts evidence: git log -1 /);
  });
});

test("accept, the other way: never a check that failed, tests the job's own change touched, a secret in the change, the wrong kind, a verdict gone stale or tampered with, no evidence, or a job that is not a worker left open — each refused, and said to be the user's", async () => {
  const theUsers = /That stays the user's to decide: put it to them with the ask tool; they take the work with `sumo job finish \d+ --status DONE --accept "<why>"`\./;
  const refused = (db, id, input, why) => {
    assert.throws(() => acceptInconclusive(db, id, { evidence: EVIDENCE, ...input }, NOW), why);
    assert.equal(getJob(db, id).status, 'needs_input', 'refused: the job is as it was');
  };
  const othersCommit = ({ dir, git, write }, files) => () => {
    writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n');
    for (const [file, text] of Object.entries(files)) write(file, text);
    git('add', '-A', ...Object.keys(files));
    git('commit', '-q', '-m', 'somebody else, meanwhile');
  };

  // A check that failed, after the DONE was left open: the verdict of now is what counts.
  await inHome(async ({ db, project }) => {
    const repo = project('simba', { ...CHECKED, 'test/a.test.js': '// 1\n' });
    const id = await leftOpen(db, { change: othersCommit(repo, { 'test/a.test.js': '// somebody else\n' }) });
    writeFileSync(join(repo.dir, 'status'), 'broken\n');
    verifyJob(db, id, NOW);
    refused(db, id, { kind: 'others_commits' }, /j1 is not accepted — its verdict holds what no evidence of yours lifts:\n {2}blocking: `make test` fails, and /);
    refused(db, id, { kind: 'others_commits' }, theUsers);
  });

  // Tests the job itself then touched, on top of somebody else's commit: its own change, never the model's to wave through.
  await inHome(async ({ db, project }) => {
    const repo = project('simba', { ...CHECKED, 'test/a.test.js': '// 1\n' });
    const id = await leftOpen(db, { change: othersCommit(repo, { 'test/a.test.js': '// somebody else\n' }) });
    repo.write('test/a.test.js', '// the job, weakening it\n');
    verifyJob(db, id, NOW);
    refused(db, id, { kind: 'others_commits' }, /blocking: tests that were already here were changed: test\/a\.test\.js — they judge this change and are not part of it/);
    // Its files moved and nothing judged them since: there is no verdict on the work as it stands.
    repo.write('test/a.test.js', '// the job again\n');
    refused(db, id, { kind: 'others_commits' }, /j1's files have changed since its checks last ran, so there is no verdict on the work as it stands\. That stays the user's/);
  });

  // Somebody else's commit that brought a secret file with the tests: more than tests stands in the way.
  await inHome(async ({ db, project }) => {
    const repo = project('simba', { ...CHECKED, 'test/a.test.js': '// 1\n' });
    const id = await leftOpen(db, { change: othersCommit(repo, { 'test/a.test.js': '// somebody else\n', '.env': 'TOKEN=1\n' }) });
    assert.equal(getJob(db, id).waits, 'accept:mixed');
    refused(db, id, { kind: 'others_commits' }, /j1 is not accepted as `others_commits` — that is not all that stands in the way of verifying it:\n {2}unverified: tests that were already here[^\n]*\n {2}unverified: a secret file was added or changed — \.env —/);
    refused(db, id, { kind: 'no_check' }, /j1 is not accepted as `no_check`/);
    refused(db, id, { kind: 'no_check' }, theUsers);
  });

  // No check — but asked for as the other kind, without evidence, with a kind of its own making; and a record changed since sumo wrote it.
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba', { 'src.js': 'export const thing = 1;\n' });
    const id = await leftOpen(db, { task: NO_CHECK, change: () => writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n') });
    refused(db, id, { kind: 'others_commits' }, /j1 is not accepted as `others_commits`/);
    refused(db, id, { kind: 'no_check', evidence: 'trust me' }, /accept needs your `evidence` in a sentence: what you ran or read, and what it showed/);
    refused(db, id, { kind: 'no_check', evidence: undefined }, /accept needs your `evidence`/);
    refused(db, id, { kind: 'it_is_fine' }, /accept takes `kind`: no_check or others_commits/);
    refused(db, id, { kind: '__proto__' }, /accept takes `kind`/);
    const record = join(paths().jobs, String(id), 'verify.json');
    const kept = readFileSync(record, 'utf8');
    writeFileSync(record, kept.replace('"no-check"', '"no-check" '));
    assert.equal(readState(db, id), null);
    refused(db, id, { kind: 'no_check' }, /j1 has no verdict of sumo's own to go by — its record cannot be read, or was changed since sumo wrote it\. That stays the user's/);
    writeFileSync(record, kept);

    // A worker that only asked a question, a scout, and a job not started have no DONE code left open.
    const asking = (await newJob(db, { project: 'simba', title: 'asks', task: NO_CHECK, now: NOW })).job.id;
    ask(db, asking, 'Which file?', NOW);
    assert.equal(getJob(db, asking).waits, 'question');
    refused(db, asking, { kind: 'no_check' }, new RegExp(`j${asking} has no DONE that code left open as unverifiable — there is nothing to accept`));
    const looks = (await newJob(db, { project: 'simba', title: 'looks', agent: 'scout', task: NO_CHECK, now: NOW })).job.id;
    ask(db, looks, 'Which file?', NOW);
    refused(db, looks, { kind: 'no_check' }, new RegExp(`j${looks} is a scout: only a worker's DONE is checked`));
    const later = (await newJob(db, { project: 'simba', title: 'later', task: NO_CHECK, after: [asking], now: NOW })).job.id;
    assert.throws(() => acceptInconclusive(db, later, { kind: 'no_check', evidence: EVIDENCE }, NOW), new RegExp(`j${later} has not started — there is no work to accept`));
    assert.equal(startQueued(db, later, NOW).waits.length, 1);

    // The one that may be taken still is, after all that was refused.
    assert.equal(acceptInconclusive(db, id, { kind: 'no_check', evidence: EVIDENCE }, NOW).job.status, 'done');
    assert.throws(() => acceptInconclusive(db, id, { kind: 'no_check', evidence: EVIDENCE }, NOW), /j1 is done — it cannot be accepted/);
  });
  // And the author never takes its own work, by any spelling: that rule is where it was.
  assert.equal(grantsItself('sumo job finish 3 --status DONE --accept "it is fine"'), true);
});

test('through the chat: a worker in a project with no check is said to have none when it is delegated, asks for its work to be taken, and the model accepts it with evidence after the checks are looked at again — or is refused, and told it is the user\'s', async () => {
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba', { 'src.js': 'export const thing = 1;\n' });
    const other = project('ledger', CHECKED);
    /** A worker that changes a file, is refused its DONE twice, and asks for it to be taken. */
    const asksToBeTaken = (change) => [
      ({ db: at, id }) => {
        change();
        for (const _ of [1, 2]) assert.throws(() => finish(at, id, { status: 'DONE', report: REPORT }, NOW));
        ask(at, id, 'Take it as it stands?', NOW);
      },
    ];
    const { session, asked, answers } = chatWith(db, {
      chat: [
        reply('tool_use', [delegate('t1', { title: 'return 2', task: NO_CHECK }), call('t2', 'delegate', { project: 'ledger', title: 'break it', task: TASK })]),
        says('two workers'),
        reply('tool_use', [job('t3', { action: 'accept', job: 1, kind: 'no_check', evidence: EVIDENCE }), job('t4', { action: 'accept', job: 2, kind: 'no_check', evidence: EVIDENCE }), job('t5', { action: 'accept', job: 1, kind: 'no_check', evidence: EVIDENCE })]),
        says('j1 is taken; j2 is yours to decide'),
      ],
      jobs: {
        1: asksToBeTaken(() => writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n')),
        // Its check fails: its DONE is refused as not done, never left open as unverifiable.
        2: asksToBeTaken(() => writeFileSync(join(other.dir, 'status'), 'broken\n')),
      },
    });
    await session.say('make both return 2');
    assert.match(answers(1).t1.content, /^j1 is running in the background[\s\S]*\nnote: simba has no check — none declared, none from its toolchain, none under "## Check" that can be run — so this job's DONE cannot be verified and will wait to be accepted\. Name a command under "## Check" in the brief\.$/);
    assert.doesNotMatch(answers(1).t2.content, /has no check/);
    await until(() => session.waiting() === 2 && session.running().length === 0, 'both questions');
    assert.deepEqual([1, 2].map((id) => getJob(db, id).waits), ['accept:no-check', 'question']);

    await session.wake();
    const event = asked[2].messages.at(-1).content[0].text;
    assert.match(event, /j1 asks: Take it as it stands\?\nIts DONE could not be verified \(no-check\), and it asks for the work to be taken as it stands\. Yours to take only when no check exists for the project, or the only thing in the way is somebody else's commits that changed tests during its run — and you checked: the job tool — action accept, job 1, kind no_check or others_commits, evidence\. Anything else is the user's: the ask tool\./);
    assert.match(event, /j2 asks: Take it as it stands\?\nTo answer: the job tool — action answer, job 2, text\./);
    const said = answers(3);
    assert.equal(said.t3.is_error, false);
    assert.match(said.t3.content, /^j1 is closed DONE — accepted by you without verification \(no_check\), not by the user and not by the checks\. Your evidence is written into its report, under a heading that says so: sumo job show 1\nTell the user it was taken this way, and on what evidence\./);
    assert.equal(getJob(db, 1).status, 'done');
    assert.match(reportOf(1), /## Accepted without verification by the chat's model — no check exists for this project\n/);
    assert.equal(said.t4.is_error, true);
    assert.match(said.t4.content, /j2 has no DONE that code left open as unverifiable — there is nothing to accept\. If it waits on a question, answer it; if its checks failed, that is its to fix/);
    assert.equal(getJob(db, 2).status, 'needs_input');
    assert.match(said.t5.content, /j1 is done — it cannot be accepted/);
    assert.deepEqual(db.prepare('SELECT text FROM user_turns').all().map((r) => r.text), ['make both return 2']);
    await session.settle();
  });
});
