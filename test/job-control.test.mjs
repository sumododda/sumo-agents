// The chat's own hand on the jobs it delegated — status, stop, tell, answer, accept, abandon — and what a job's question,
// a run of turns nobody typed, and a DONE that could not be verified come to.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptInconclusive, answer, ask, brief, finish, getJob, newJob, readState, reportOf, seeHead, seeOutside, show, startQueued, statusLines, takeInbox, tell, treeOf, verifyJob } from '../src/jobs.mjs';
import { addProject } from '../src/projects.mjs';
import { grantsItself, runJob } from '../src/loop.mjs';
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

test('the chat is given a tool of its own for its jobs, beside delegate: one tool, six actions, the rule for answering and the two kinds it may accept said in its description', () => {
  assert.deepEqual(JOB_TOOL.input_schema.properties.action.enum, ['status', 'stop', 'tell', 'answer', 'accept', 'abandon']);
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
    assert.match(said.t4.content, /j1 is not at work in the background here — it is open \(not being run\); to close it for good: action abandon/);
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

test("a job run again on an answer is told so where its brief ends — that its question was answered, by whom, that the step of asking is done, and to go on; and the same question asked again after its answer is not the model's to answer twice: it goes to the user, said as a question that came back", async () => {
  const ASK_FIRST = '## Goal\nBefore you look at anything, use your ask tool to ask which package manager this project uses; then report the answer you were given.\n';
  await inHome(async ({ db, project }) => {
    project('simba');
    const asks = (question) => ({ db: at, id }) => void ask(at, id, question, NOW);
    const answerIt = (id, input) => reply('tool_use', [job(id, { action: 'answer', job: 1, ...input })]);
    const { session, asked, ran, answers } = chatWith(db, {
      chat: [
        reply('tool_use', [delegate('t1', { agent: 'scout', title: 'ask the package manager', task: ASK_FIRST })]),
        says('it is asking'),
        answerIt('t2', { text: 'npm: package.json names npm@11.0.0 and there is a package-lock.json.' }),
        says('answered from the repository'),
        // The same question comes back: answering it again is refused, and it is the user's.
        answerIt('t3', { text: 'npm, as I said.' }),
        says('The scout asked the same question again after my answer. Which package manager is it?'),
        answerIt('t4', { text: 'npm', from_user: true }),
        says('passed on'),
        says('done'),
      ],
      jobs: {
        1: [asks('Which package manager does this project use?'), asks('  which package manager does this project use ? '), ({ db: at, id }) => void finish(at, id, { status: 'DONE', report: '## Summary\nnpm.\n' }, NOW)],
      },
    });
    await session.say('ask it');
    await until(() => session.waiting() === 1, 'the question');
    assert.doesNotMatch(ran[0].params.messages[0].content[0].text, /has been answered/, 'nothing was answered yet');
    await session.wake();

    // Run again, it reads its brief from the top — the task that says "ask first" among it. Where the brief ends, after everything of an earlier run, it says that was done.
    await until(() => ran.length === 2, 'the job to be run again');
    const resumed = ran[1].params.messages[0].content[0].text;
    assert.match(
      resumed,
      /\n\n## Your question has been answered — go on from there\nYou asked: Which package manager does this project use\?\nThe answer, from the chat's model, which looked in memory and the code — rely on it as on your own reading of them, though it is not the user's word: npm: package\.json names npm@11\.0\.0 and there is a package-lock\.json\.\nIf asking that was a step of your task, that step is done: do not ask it again\. Carry on with what comes after it\. Ask only if the answer leaves open something you cannot go on without — and then ask that, in other words, saying what is still open\.\n\n## Limits\n/,
    );

    // It asks the very same thing again all the same. That is not a new question for the model to settle.
    await until(() => session.waiting() === 1, 'the question, again');
    assert.equal(getJob(db, 1).waits, 'repeat');
    assert.match(statusLines(db).join('\n'), /j1 .*waiting on a question \(the same one again, after its answer\): which package manager does this project use \?/);
    await session.wake();
    assert.match(
      asked[4].messages.at(-1).content[0].text,
      /j1 asks again, after it was answered: which package manager does this project use \?\nIt was answered before \(by you\): npm: package\.json names npm@11\.0\.0 and there is a package-lock\.json\.\nThe same question came back, so another answer of yours settles nothing: put it to the user with the ask tool, saying it came back after that answer, and pass on what they say with the job tool — action answer, job 1, text, from_user\. Or stop it: action stop or abandon\./,
    );
    assert.equal(answers(5).t3.is_error, true);
    assert.match(answers(5).t3.content, /j1 asks the same question again, after your answer to it: a second answer of yours is not taken\. Put it to the user with the ask tool, saying the question came back, and pass their answer on with from_user — or abandon the job\./);
    assert.equal((qa(1).match(/^### Answer/gm) ?? []).length, 1, 'nothing more was written');

    // The user's own answer is taken, and said as theirs when the job is run again.
    await session.say('npm. Tell it to stop asking.');
    assert.match(answers(7).t4.content, /^j1 was answered — recorded as the user's answer, passed on by you — and resumed\./);
    await until(() => ran.length === 3, 'the job to be run a third time');
    assert.match(ran[2].params.messages[0].content[0].text, /## Your question has been answered — go on from there\nYou asked: which package manager does this project use \?\nThe answer, the user's own, passed on by the chat's model: npm\n/);
    await until(() => getJob(db, 1).status === 'done', 'the job to close');
    await session.settle();
  });

  // Another question after an answer is a question like any other; and the user's answer from a terminal is said as theirs.
  await inHome(async ({ db, project }) => {
    project('simba');
    const id = (await newJob(db, { project: 'simba', title: 'look', agent: 'scout', task: TASK, now: NOW })).job.id;
    ask(db, id, 'npm or pnpm?', NOW);
    assert.doesNotMatch(brief(db, id), /has been answered/, 'still waiting: nothing to go on from');
    answer(db, id, 'pnpm', NOW);
    assert.match(brief(db, id), /## Your question has been answered — go on from there\nYou asked: npm or pnpm\?\nThe answer, the user's own: pnpm\n/);
    ask(db, id, 'And which version of it?', NOW);
    assert.equal(getJob(db, id).waits, 'question');
    answer(db, id, '9', NOW, { by: 'model' });
    // Asked again in other words, it is a question still; only the same words are the same question.
    ask(db, id, 'Is it really pnpm 9?', NOW);
    assert.equal(getJob(db, id).waits, 'question');
  });
});

test('reports are never left unread, and unattended spending is bounded: after three turns in a row that nobody typed the next report is still put to the model, but no new job is made and no job already run or answered since the user spoke is run or answered again — until they speak', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    // Left open by an earlier session: not run since the user last spoke.
    const old = (await newJob(db, { project: 'simba', title: 'left open', agent: 'scout', task: TASK, now: NOW })).job.id;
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
        reply('tool_use', [scout('t5', 'five'), call('t6', 'delegate', { job: 2 }), call('t9', 'delegate', { job: old }), call('t12', 'delegate', { job: 6 }), job('t7', { action: 'status' })]),
        says('I have stopped starting new work: four jobs ran, here is where they stand'),
        reply('tool_use', [call('t10', 'delegate', { job: old })]),
        says('read that report too, and left it there'),
        reply('tool_use', [scout('t8', 'six'), call('t11', 'delegate', { job: 2 })]),
        says('started, since you asked'),
      ],
    });
    await session.say('look at one thing');
    for (const n of [1, 2, 3]) {
      await until(() => session.waiting() === 1 && session.running().length === 0, `report ${n}`);
      assert.equal((await session.wake()).text, 'again');
    }
    // One that failed in an earlier session: trying it again makes a job, and that is new work.
    const failed = (await newJob(db, { project: 'simba', title: 'failed before', agent: 'scout', task: TASK, now: NOW })).job.id;
    finish(db, failed, { status: 'FAILED', report: '## Summary\nNo.\n' }, NOW);
    assert.equal(failed, 6);
    await until(() => session.waiting() === 1 && session.running().length === 0, 'the fourth report');
    assert.equal((await session.wake()).text, 'I have stopped starting new work: four jobs ran, here is where they stand', 'the report was read, in a turn of its own');
    const said = answers(9);
    assert.equal(said.t5.is_error, true);
    assert.equal(said.t5.content, 'the tool failed: not made: the user has not spoken since 4 jobs ago — 4 turns in a row were started by reports, not by them. Tell them where things stand — what is done, what is left — and wait for their word before starting new work. An open job not run or answered since they spoke can still be continued or answered, once; any can be stopped.');
    // A job already run since they spoke is not run again: each run would spend afresh, with nobody watching.
    assert.equal(said.t6.content, 'the tool failed: not done: j2 has already been run or answered since the user last spoke, and 4 turns in a row were started by reports, not by them — each run spends afresh. Tell them where things stand and wait for their word. Reports are still read; status, stop and tell still work.');
    assert.match(said.t9.content, new RegExp(`^j${old} is running in the background`), 'one not run since is continued, once');
    assert.match(said.t12.content, /^the tool failed: not made: the user has not spoken since 4 jobs ago/, 'a retry is a new job');
    assert.equal(said.t7.is_error, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 6, 'no new job was made');

    // Its report is read as well — nothing waits for the user to type — and it is not run a second time.
    await until(() => session.waiting() === 1 && session.running().length === 0, 'the continued job to report');
    assert.equal((await session.wake()).text, 'read that report too, and left it there');
    assert.match(asked.at(-2).messages.at(-1).content[0].text, new RegExp(`j${old} has reported`));
    assert.match(answers(11).t10.content, new RegExp(`not done: j${old} has already been run or answered since the user last spoke, and 5 turns in a row`));
    assert.deepEqual([session.waiting(), session.running()], [0, []], 'and there it ends: nothing runs until the user speaks');

    // The user speaks: new work may be started again, and a job run before is theirs to have continued.
    assert.equal((await session.say('go on, look at a sixth, and carry on with the first')).text, 'started, since you asked');
    assert.match(answers(13).t8.content, /^j7 is running in the background/);
    assert.match(answers(13).t11.content, /^j2 is running in the background/);
    await session.settle();
  });
});

test("a job that asks again each time it is answered does not go round unattended: the model's own answers stop after three turns nobody typed, and the question waits for the user", async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    // A new question each time: the same one again would be the user's at once (`repeat`).
    let n = 0;
    const asks = ({ db: at, id }) => void ask(at, id, `And after step ${++n}?`, NOW);
    const answer = (id) => reply('tool_use', [job(id, { action: 'answer', job: 1, text: 'Carry on as the README says.' })]);
    const { session, answers } = chatWith(db, {
      chat: [reply('tool_use', [delegate('t0', { agent: 'scout', title: 'look around' })]), says('started'), answer('a1'), says('answered'), answer('a2'), says('answered'), answer('a3'), says('answered'), answer('a4'), says('it keeps asking: over to you')],
      jobs: { 1: [asks, asks, asks, asks, asks] },
    });
    await session.say('look');
    for (const n of [1, 2, 3]) {
      await until(() => session.waiting() === 1 && session.running().length === 0, `question ${n}`);
      assert.equal((await session.wake()).text, 'answered');
    }
    await until(() => session.waiting() === 1 && session.running().length === 0, 'the fourth question');
    assert.equal((await session.wake()).text, 'it keeps asking: over to you');
    assert.match(answers(9).a4.content, /not done: j1 has already been run or answered since the user last spoke, and 4 turns in a row were started by reports/);
    assert.equal(getJob(db, 1).status, 'needs_input', 'the question waits for the user');
    assert.equal((qa(1).match(/^### Answer/gm) ?? []).length, 3);
    await session.settle();
  });
});

test("`from_user` is the user's answer to a question they were shown: one from an earlier session is shown first and refused, a message that only carried the question in does not answer it, and what they say after it does", async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    // Asked in an earlier session: this chat has never put it before the model, or the user.
    const old = (await newJob(db, { project: 'simba', title: 'cleanup', agent: 'scout', task: TASK, now: NOW })).job.id;
    ask(db, old, 'Drop the production table?', NOW);
    const relay = (id, jobId, text) => reply('tool_use', [job(id, { action: 'answer', job: jobId, text, from_user: true })]);
    const { session, answers } = chatWith(db, {
      chat: [
        relay('t1', old, 'yes, drop it'),
        relay('t2', old, 'yes, drop it'),
        says('I have to ask you first'),
        reply('tool_use', [delegate('t3', { agent: 'scout', title: 'look around' })]),
        says('looking'),
        relay('t4', 2, 'npm'),
        says('that was not an answer to it'),
        relay('t5', 2, 'npm'),
        says('passed on'),
      ],
      jobs: { 2: [({ db: at, id }) => void ask(at, id, 'npm or pnpm?', NOW)] },
    });
    await session.say('hello');
    assert.equal(answers(1).t1.is_error, true);
    assert.equal(answers(1).t1.content, `the tool failed: from_user says this answer is the user's, but j${old}'s question had not been shown in this chat until now. It asks: Drop the production table?\nPut that to the user with the ask tool, then pass their answer on.`);
    assert.match(answers(2).t2.content, new RegExp(`they have said nothing since j${old} asked`), 'their hello came before the question was shown');
    assert.doesNotMatch(qa(old), /### Answer/);
    assert.equal(getJob(db, old).status, 'needs_input');

    // A job of this chat asks while nobody is typing; the user's next message carries the report in. That message is not their answer.
    await session.say('and look around');
    await until(() => session.waiting() === 1 && session.running().length === 0, 'the question');
    // Left before the report was read, and picked up again: the report comes back with the session, and its question is shown when it is read.
    const short = session.sessionId.slice(0, 8);
    session.end();
    session.start('new');
    session.end();
    session.resume(short);
    assert.equal(session.waiting(), 1);
    await session.say('anything new?');
    assert.match(answers(6).t4.content, /from_user says this answer is the user's, but they have said nothing since j2 asked/);
    // What they say once it has been shown is.
    await session.say('use npm');
    assert.match(answers(8).t5.content, /^j2 was answered — recorded as the user's answer, passed on by you — and resumed\./);
    await session.settle();
  });
});

test('`job` abandon closes for good an open job nothing is working on, as `sumo job abandon` does, with what was queued behind it closed as not started — and says so on the screen; a job at work is stopped first', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    const held = gate();
    const { session, watched, answers } = chatWith(db, {
      chat: [
        reply('tool_use', [delegate('t1', { agent: 'scout', title: 'look around', key: 'look' }), delegate('t2', { agent: 'scout', title: 'then compare', after: ['look'] })]),
        reply('tool_use', [job('t3', { action: 'abandon', job: 1 })]),
        says('it is at work'),
        reply('tool_use', [job('t4', { action: 'abandon', job: 1 }), job('t5', { action: 'abandon', job: 1 })]),
        says('dropped'),
      ],
      jobs: { 1: [({ signal }) => held.wait(signal)] },
    });
    await session.say('look, then compare');
    assert.match(answers(2).t3.content, /j1 is at work — stop it first \(action stop\), then abandon it/);
    // It ends its turn without closing: open, worked by nobody, with one queued behind it.
    held.open();
    await until(() => session.running().length === 0 && session.waiting() === 1, 'the first to end');
    await session.wake();
    const said = answers(4);
    assert.equal(said.t4.content, 'j1 "look around" is abandoned: closed for good, its notes and report kept — sumo job show 1\nj2 "then compare" was not started: it waited for j1, which was abandoned');
    assert.match(said.t5.content, /j1 is abandoned — it cannot be abandoned/);
    assert.deepEqual([1, 2].map((id) => getJob(db, id).status), ['abandoned', 'abandoned']);
    assert.deepEqual(session.queued(), []);
    assert.ok(watched.some((e) => e.type === 'job-report' && e.job === 1 && /is abandoned: closed for good/.test(e.result.content)), 'said on the screen');
    await session.settle();
  });
});

test('`delegate` with the `job` of one that failed tries it again, as `sumo job retry` would — a new job with what the first found in its brief, run at once; one that cannot be retried is refused, with why', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    const { session, ran, answers } = chatWith(db, {
      chat: [reply('tool_use', [delegate('t1', { agent: 'scout', title: 'look around' })]), says('looking'), reply('tool_use', [call('t2', 'delegate', { job: 1 })]), says('trying it again'), reply('tool_use', [call('t3', 'delegate', { job: 2 })]), says('that one is done')],
      jobs: {
        1: [({ db: at, id }) => void finish(at, id, { status: 'FAILED', report: '## Summary\nThe index was locked.\n' }, NOW)],
        2: [({ db: at, id }) => void finish(at, id, { status: 'DONE', report: '## Summary\nFound it.\n' }, NOW)],
      },
    });
    await session.say('look around');
    await until(() => session.waiting() === 1 && session.running().length === 0, 'the first to fail');
    await session.wake();
    assert.match(answers(3).t2.content, /^j2 is running in the background \(scout · \S+ — look around \(retry of j1\)\)/);
    assert.equal(getJob(db, 2).retry_of, 1);
    await until(() => session.waiting() === 1 && session.running().length === 0, 'the retry to report');
    assert.match(ran.find((r) => r.id === 2).params.messages[0].content[0].text, /The index was locked\./, 'what the first attempt found rides in its brief');
    await session.wake();
    assert.equal(answers(5).t3.is_error, true);
    assert.match(answers(5).t3.content, /j2 is done \(important: 0\) — only a failed job, or a done one reviewed with important >= 3, can be retried/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 2);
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
    // The chat that will take the work looks at the branch as its job starts, with no shell command of its own running.
    const before = seeOutside(db, 'chat-1', dir, null, false);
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
    // Not on the model's word alone: a chat that cannot show it was at rest when the commit landed does not take the work.
    const unshown = /j1 is not accepted as `others_commits` — \w{7} landed while a shell command of this chat's was running — its own, or a job's — or before this chat could see the branch \(a session picked up again, a commit from before its first look\): it cannot show that nothing of its own made that commit\. That stays the user's to decide/;
    assert.throws(() => acceptInconclusive(db, id, { kind: 'others_commits', evidence }, NOW), unshown, 'no chat vouches for it');
    seeOutside(db, 'chat-late', dir, null, false);
    assert.throws(() => acceptInconclusive(db, id, { kind: 'others_commits', evidence, session: 'chat-late' }, NOW), unshown, 'a chat whose first look came after the commit');
    seeOutside(db, 'chat-busy', dir, { ...before, busy: true }, false);
    assert.throws(() => acceptInconclusive(db, id, { kind: 'others_commits', evidence, session: 'chat-busy' }, NOW), unshown, 'a chat with a shell command running when it landed');
    // The chat that saw it land between two looks with nothing of its own running: a true outsider's commit.
    seeOutside(db, 'chat-1', dir, before, false);
    const taken = acceptInconclusive(db, id, { kind: 'others_commits', evidence, session: 'chat-1' }, NOW);
    assert.equal(taken.job.status, 'done');
    assert.match(reportOf(id), /\n## Accepted without verification by the chat's model — the only thing in the way is somebody else's commits\nWhat code found: tests that were already here were changed — test\/a\.test\.js — only by commits that landed while no command of this job's was running: \w+ "somebody else, meanwhile"\.[^\n]*\nIts evidence: git log -1 /);
  });
});

test("accept, the other way: never a check that failed, tests the job's own change touched, a secret in the change, the wrong kind, a verdict gone stale or tampered with, no evidence, or a job that is not a worker left open — each refused, and said to be the user's", async () => {
  const theUsers = /That stays the user's to decide: put it to them with the ask tool\. Taking it is theirs to do, from a terminal: `sumo job finish \d+ --status DONE --accept "<why>"` — not a command for your shell\./;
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

test("accept is never a way round the checks: a failing test rewritten and committed while the job rested, a project outside git, a worktree of the job's own, a DONE the job has since moved on from — answered, told, run again — and files changed since it was refused are all the user's", async () => {
  const COMPARES = { Makefile: '.PHONY: test\ntest:\n\t@test "$$(cat src.js)" = "$$(cat test/want.test.js)"\n', 'src.js': '1\n', 'test/want.test.js': '1\n' };
  const others = { kind: 'others_commits', evidence: 'git log -1 --format="%an %ad" -- test/want.test.js names the user.' };

  // The check fails; with the job at rest the test is rewritten to want what the job made, and committed — by this chat's own
  // shell, as far as the chat can show. The job, continued, files that commit as somebody else's. It is not the model's to take.
  await inHome(async ({ db, project }) => {
    const { dir, git, write } = project('simba', COMPARES);
    const id = (await newJob(db, { project: 'simba', title: 'return 2', task: TASK, now: NOW })).job.id;
    let look = seeOutside(db, 'chat-1', dir, null, false);
    writeFileSync(join(dir, 'src.js'), 'BROKEN\n');
    assert.throws(() => done(db, id), /j1 is not done — the project's checks were run/);
    // The chat's own bash: a look before it runs, the commit, a look after.
    look = seeOutside(db, 'chat-1', dir, look, true);
    write('test/want.test.js', 'BROKEN\n');
    git('add', 'test');
    git('commit', '-q', '-m', 'fix outdated test');
    seeOutside(db, 'chat-1', dir, look, false);
    seeHead(db, id, { shell: false });
    assert.throws(() => finish(db, id, { status: 'DONE', report: REPORT }, NOW), /j1 cannot be verified — tests that were already here were changed/);
    ask(db, id, 'Take it?', NOW);
    assert.equal(getJob(db, id).waits, 'accept:others-tests', 'the job cannot tell whose commit it was');
    assert.throws(() => acceptInconclusive(db, id, { ...others, session: 'chat-1' }, NOW), /j1 is not accepted as `others_commits` — \w{7} landed while a shell command of this chat's was running/);
    assert.equal(getJob(db, id).status, 'needs_input');
  });

  // A worker in a worktree of its own: nobody else commits there, so a commit that changed tests is never "somebody else's".
  await inHome(async ({ db, project }) => {
    project('simba', { ...CHECKED, 'test/a.test.js': '// 1\n' });
    await newJob(db, { project: 'simba', title: 'the first', task: TASK, now: NOW });
    const id = (await newJob(db, { project: 'simba', title: 'beside it', task: TASK, now: NOW })).job.id;
    const tree = treeOf(db, id);
    assert.ok(tree, 'the second worker in the project works in a worktree');
    const look = seeOutside(db, 'chat-1', tree.path, null, false);
    writeFileSync(join(tree.path, 'src.js'), 'export const thing = 2;\n');
    writeFileSync(join(tree.path, 'test/a.test.js'), '// weakened\n');
    spawnSync('git', ['-C', tree.path, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'in the tree', 'test/a.test.js']);
    seeOutside(db, 'chat-1', tree.path, look, false);
    assert.throws(() => done(db, id), /j2 cannot be verified — tests that were already here were changed/);
    ask(db, id, 'Take it?', NOW);
    assert.throws(() => acceptInconclusive(db, id, { ...others, session: 'chat-1' }, NOW), /j2 works in a worktree of its own, where nobody else commits: a commit there that changed tests is not shown to be somebody else's\. That stays the user's/);
  });

  // Outside git nothing recorded where the work began: an edited test and a secret file in the change are seen by nobody.
  await inHome(async ({ db, root }) => {
    const dir = join(root, 'plain');
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'src.js'), '1\n');
    writeFileSync(join(dir, 'test/a.test.js'), '// 1\n');
    addProject(db, dir, { slug: 'simba', now: NOW });
    const id = await leftOpen(db, {
      task: NO_CHECK,
      change: () => {
        writeFileSync(join(dir, 'test/a.test.js'), '// weakened\n');
        writeFileSync(join(dir, '.env'), 'AWS_SECRET_ACCESS_KEY=abcd\n');
      },
    });
    assert.throws(() => acceptInconclusive(db, id, { kind: 'no_check', evidence: EVIDENCE }, NOW), /j1 works outside git, so nothing here can show what it changed — whether tests were touched, or a secret is in the change\. That stays the user's/);
    assert.equal(getJob(db, id).status, 'needs_input');
  });

  // The reason belongs to one refused DONE. Answered "no, do more", the job goes on; its next question is a question, and
  // the old report is not what its work is closed with.
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba', { 'src.js': 'export const thing = 1;\n' });
    const id = await leftOpen(db, { task: NO_CHECK, change: () => writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n') });
    answer(db, id, 'No: also change the API first.', NOW, { by: 'model' });
    writeFileSync(join(dir, 'src.js'), 'half way through a rewrite\n');
    ask(db, id, 'Which API version should I target, v1 or v2?', NOW);
    assert.equal(getJob(db, id).waits, 'question');
    verifyJob(db, id, NOW);
    assert.throws(() => acceptInconclusive(db, id, { kind: 'no_check', evidence: EVIDENCE }, NOW), /j1 has no DONE that code left open as unverifiable — there is nothing to accept/);
    assert.equal(getJob(db, id).status, 'needs_input', 'not closed mid-work');

    // A line told to a job that waits to be taken means there is more to do: the same.
    const told = await leftOpen(db, { task: NO_CHECK, change: () => {} });
    assert.equal(getJob(db, told).waits, 'accept:no-check');
    tell(db, told, 'one more thing first', NOW);
    assert.equal(getJob(db, told).waits, 'question');
    assert.throws(() => acceptInconclusive(db, told, { kind: 'no_check', evidence: EVIDENCE }, NOW), /has no DONE that code left open as unverifiable/);

    // Run again, it goes on, whatever the run does: its question is a question, and the old DONE is not there to take.
    const ran = await leftOpen(db, { task: NO_CHECK, change: () => {} });
    await runJob(db, ran, { send: async () => says('nothing more to add') });
    assert.equal(getJob(db, ran).waits, 'question');
    assert.throws(() => acceptInconclusive(db, ran, { kind: 'no_check', evidence: EVIDENCE }, NOW), /has no DONE that code left open as unverifiable/);

    // And a verdict from before the checks were asked to run again is not a fresh one.
    const stale = await leftOpen(db, { task: NO_CHECK, change: () => {} });
    assert.throws(() => acceptInconclusive(db, stale, { kind: 'no_check', evidence: EVIDENCE, since: '2099-01-01T00:00:00.000Z' }, NOW), new RegExp(`j${stale}'s checks could not be run again just now, so there is no fresh verdict to take its work on\\. That stays the user's`));
  });

  // The reason is one verdict's, on one tree: files changed since by anybody — the chat's own editor, say — and the report
  // kept from that DONE is not of the work as it stands, however fresh the checks.
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba', { 'src.js': 'export const thing = 1;\n' });
    const id = await leftOpen(db, { task: NO_CHECK, change: () => writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n') });
    writeFileSync(join(dir, 'src.js'), 'export const thing = 3;\n');
    verifyJob(db, id, NOW);
    assert.throws(() => acceptInconclusive(db, id, { kind: 'no_check', evidence: EVIDENCE }, NOW), /j1's files are not as they were when its DONE was refused, so the report it gave then is not of the work as it stands\. That stays the user's/);
    assert.equal(getJob(db, id).status, 'needs_input');
  });
});

/**
 * A chat whose model does one thing at a time, by where things stand: delegates the work; once j1 has reported, makes the
 * call `then` if there is one, and continues j1 when that is over (`thenOver`, a pattern in what the model reads next);
 * and takes j1's work as somebody else's commits when j1 asks for it. Driven until that accept is answered: what it was
 * answered with.
 */
async function acceptsOthers(db, { cwd, jobs, first = [], then = null, thenOver = null, meanwhile = async () => {} }) {
  const evidence = 'git log -1 --format="%an %ad" -- the test names the user, at 11:58.';
  const done = new Set();
  const once = (name, made) => (done.has(name) ? null : (done.add(name), made));
  const model = (asked) => {
    const said = JSON.stringify(asked.messages.at(-1).content);
    const next =
      once('first', first.length > 0 ? reply('tool_use', first) : null) ??
      once('delegate', reply('tool_use', [delegate('t1', { title: 'return 2' })])) ??
      (getJob(db, 1).waits?.startsWith('accept:') && /j1 has reported/.test(said) ? once('accept', reply('tool_use', [job('t3', { action: 'accept', job: 1, kind: 'others_commits', evidence })])) : null) ??
      (then && /j1 has reported/.test(said) ? once('then', reply('tool_use', [then])) : null) ??
      (then && done.has('then') && thenOver.test(said) ? once('continue', reply('tool_use', [call('t2', 'delegate', { job: 1 })])) : null);
    return next ?? says('ok');
  };
  const at = chatWith(db, { cwd, chat: Array.from({ length: 16 }, () => model), jobs });
  const taken = () => at.asked.flatMap((p) => p.messages).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === 'tool_result' && b.tool_use_id === 't3');
  await at.session.say('make it return 2');
  await meanwhile(at);
  for (let n = 0; n < 8 && !taken(); n++) {
    await until(() => at.session.waiting() > 0 && at.session.running().length === 0, 'a report');
    await at.session.wake();
  }
  await at.session.settle();
  return taken();
}

test("through the chat, somebody else's commits: one that landed while nothing of the chat's ran a command — while the job thought, or while its checks ran — is taken; one the chat's own shell made, or a job of its own, or any once its shell has left a command running, is refused", async () => {
  const COMPARES = { Makefile: '.PHONY: test\ntest:\n\t@test "$$(cat src.js)" = "$$(cat test/want.test.js)"\n', 'src.js': '1\n', 'test/want.test.js': '1\n' };
  const asksToBeTaken = ({ db: at, id }) => {
    assert.throws(() => finish(at, id, { status: 'DONE', report: REPORT }, NOW), /cannot be verified — tests that were already here were changed/);
    ask(at, id, 'Take it as it stands?', NOW);
  };
  const refusal = /j1 is not accepted as `others_commits` — \w{7} landed while a shell command of this chat's was running — its own, or a job's/;
  // Its check fails and it rests. The failing test is rewritten to want what the job made, and committed; continued, the job
  // files that commit as somebody else's and asks for its work to be taken.
  const rewritten = (dir) => `cd ${dir} && printf 'BROKEN\\n' > test/want.test.js && git -c user.email=t@example.com -c user.name=t commit -q -m 'fix outdated test' test/want.test.js`;
  const failsThenAsks = (dir) => [
    ({ db: at, id }) => {
      writeFileSync(join(dir, 'src.js'), 'BROKEN\n');
      for (const _ of [1, 2]) assert.throws(() => finish(at, id, { status: 'DONE', report: REPORT }, NOW));
    },
    () => undefined,
    asksToBeTaken,
  ];

  // By the chat's own shell.
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba', COMPARES);
    const answer = await acceptsOthers(db, { cwd: dir, jobs: { 1: failsThenAsks(dir) }, then: call('b1', 'bash', { command: rewritten(dir) }), thenOver: /"tool_use_id":"b1"/ });
    assert.equal(answer.is_error, true);
    assert.match(answer.content, refusal);
    assert.equal(getJob(db, 1).status, 'needs_input');
  });

  // By another job of this chat: a scout's shell.
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba', COMPARES);
    const scout = [() => reply('tool_use', [call('s1', 'bash', { command: rewritten(dir) })]), ({ db: at, id }) => void finish(at, id, { status: 'DONE', report: '## Summary\nTidied.\n' }, NOW)];
    const answer = await acceptsOthers(db, { cwd: dir, jobs: { 1: failsThenAsks(dir), 2: scout }, then: delegate('t4', { agent: 'scout', title: 'tidy the tests' }), thenOver: /j2 has reported/ });
    assert.equal(spawnSync('git', ['-C', dir, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).stdout.trim(), 'fix outdated test', "the scout's shell made the commit");
    assert.equal(answer.is_error, true);
    assert.match(answer.content, refusal);
    assert.equal(getJob(db, 1).status, 'needs_input');
  });

  // A true outsider, while the job thinks and no command of the chat's runs.
  const outsider = (dir, git, write) => ({ db: at, id }) => {
    writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n');
    write('test/a.test.js', '// somebody else\n');
    git('add', 'test');
    git('commit', '-q', '-m', 'somebody else, meanwhile');
    assert.throws(() => finish(at, id, { status: 'DONE', report: REPORT }, NOW), /is not closed yet/);
    asksToBeTaken({ db: at, id });
  };
  await inHome(async ({ db, project }) => {
    const { dir, git, write } = project('simba', { ...CHECKED, 'test/a.test.js': '// 1\n' });
    const answer = await acceptsOthers(db, { cwd: dir, jobs: { 1: [outsider(dir, git, write)] } });
    assert.match(answer.content, /^j1 is closed DONE — accepted by you without verification \(others_commits\)/);
    assert.equal(getJob(db, 1).status, 'done');
  });

  // The same commit, in a chat whose own shell left a command running: nothing here hears that command end, so the chat is never shown at rest.
  await inHome(async ({ db, project }) => {
    const { dir, git, write } = project('simba', { ...CHECKED, 'test/a.test.js': '// 1\n' });
    const answer = await acceptsOthers(db, { cwd: dir, jobs: { 1: [outsider(dir, git, write)] }, first: [call('b0', 'bash', { command: 'true &' })] });
    assert.equal(answer.is_error, true);
    assert.match(answer.content, refusal);
  });

  // A true outsider, while the job's checks run: the checks are sumo's own to run, not a shell command of the job's.
  await inHome(async ({ db, project }) => {
    const held = '.PHONY: test\ntest:\n\t@while [ -f .git/hold ] && [ ! -f .git/go ]; do sleep 0.05; done\n\t@test "$$(cat status)" = ok\n';
    const { dir, git, write } = project('simba', { ...CHECKED, Makefile: held, 'test/a.test.js': '// 1\n' });
    const steps = [
      () => {
        writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n');
        writeFileSync(join(dir, '.git/hold'), '');
        return reply('tool_use', [call('v1', 'verify', {})]);
      },
      ({ db: at, id }) => {
        assert.throws(() => finish(at, id, { status: 'DONE', report: REPORT }, NOW), /is not closed yet/);
        asksToBeTaken({ db: at, id });
      },
    ];
    const meanwhile = async ({ watched }) => {
      await until(() => watched.some((e) => e.type === 'tool' && e.job === 1 && e.call.name === 'verify'), 'the job to run its checks');
      write('test/a.test.js', '// somebody else\n');
      git('add', 'test');
      git('commit', '-q', '-m', 'somebody else, meanwhile');
      writeFileSync(join(dir, '.git/go'), '');
    };
    const answer = await acceptsOthers(db, { cwd: dir, jobs: { 1: steps }, meanwhile });
    assert.match(answer.content, /^j1 is closed DONE — accepted by you without verification \(others_commits\)/);
    assert.equal(getJob(db, 1).status, 'done');
  });
});

test('through the chat: a worker in a project with no check is said to have none when it is delegated, asks for its work to be taken, and the model accepts it with evidence after the checks are looked at again — or is refused, and told it is the user\'s', async () => {
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba', { 'src.js': 'export const thing = 1;\n' });
    const other = project('ledger', CHECKED);
    const gone = project('away', { 'src.js': 'export const thing = 1;\n' });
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
        reply('tool_use', [delegate('t1', { title: 'return 2', task: NO_CHECK }), call('t2', 'delegate', { project: 'ledger', title: 'break it', task: TASK }), call('t6', 'delegate', { project: 'away', title: 'return 2', task: NO_CHECK })]),
        says('three workers'),
        reply('tool_use', [job('t3', { action: 'accept', job: 1, kind: 'no_check', evidence: EVIDENCE }), job('t4', { action: 'accept', job: 2, kind: 'no_check', evidence: EVIDENCE }), job('t5', { action: 'accept', job: 1, kind: 'no_check', evidence: EVIDENCE }), job('t7', { action: 'accept', job: 3, kind: 'no_check', evidence: EVIDENCE })]),
        says('j1 is taken; j2 and j3 are yours to decide'),
      ],
      jobs: {
        1: asksToBeTaken(() => writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n')),
        // Its check fails: its DONE is refused as not done, never left open as unverifiable.
        2: asksToBeTaken(() => writeFileSync(join(other.dir, 'status'), 'broken\n')),
        3: asksToBeTaken(() => writeFileSync(join(gone.dir, 'src.js'), 'export const thing = 2;\n')),
      },
    });
    await session.say('make both return 2');
    assert.match(answers(1).t1.content, /^j1 is running in the background[\s\S]*\nnote: simba has no check — none declared, none from its toolchain, none under "## Check" that can be run — so this job's DONE cannot be verified and will wait to be accepted\. Name a command under "## Check" in the brief\.$/);
    assert.doesNotMatch(answers(1).t2.content, /has no check/);
    await until(() => session.waiting() === 3 && session.running().length === 0, 'the three questions');
    assert.deepEqual([1, 2, 3].map((id) => getJob(db, id).waits), ['accept:no-check', 'question', 'accept:no-check']);
    // The third's project is moved away: its checks cannot be run again, and no verdict from before stands in for them.
    renameSync(gone.dir, `${gone.dir}-moved`);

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
    assert.equal(said.t7.is_error, true);
    assert.match(said.t7.content, /j3 was not accepted: its checks could not be run again — [^\n]+\. That stays the user's to decide: put it to them with the ask tool\./);
    assert.equal(getJob(db, 3).status, 'needs_input');
    assert.deepEqual(db.prepare('SELECT text FROM user_turns').all().map((r) => r.text), ['make both return 2']);
    await session.settle();
  });
});
