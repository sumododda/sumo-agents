// The job graph code owns: a job made `after` others is queued, started by code when they have closed DONE with their
// reports in its brief, and closed as not started when one of them closed any other way.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { abandon, afterOf, ask, brief, finish, getJob, listJobs, newJob, readState, reportOf, retry, show, startQueued, treeOf } from '../src/jobs.mjs';
import { runJob } from '../src/loop.mjs';
import { paths } from '../src/paths.mjs';
import { estimateTokens } from '../src/text.mjs';
import { call, chatWith, done, gate, inHome, NOW, reply, says, TASK, until } from './fixtures/job-chat.mjs';

const briefFile = (id) => join(paths().jobs, String(id), 'brief.md');
const worker = (db, title, after = []) => newJob(db, { project: 'simba', title, task: TASK, after, now: NOW }).then(({ job }) => job.id);

test('a job made `after` another is queued: it has an id and a route and is listed as queued after it, with no brief and no start, and nothing runs it until it is started', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    const first = await worker(db, 'first');
    const { job, warnings } = await newJob(db, { project: 'simba', title: 'second', task: TASK, after: [first, first], now: NOW });
    assert.equal(job.queued, 1);
    assert.equal(job.status, 'running', 'open, like any job not closed');
    assert.deepEqual(afterOf(job), [first], 'named twice, waited for once');
    assert.equal(`${job.model}/${job.effort}`, 'sonnet/medium', 'routed when it is made');
    assert.deepEqual(warnings, [], 'the first worker is not "another worker in the project": the queued one touches nothing yet');
    assert.equal(existsSync(briefFile(job.id)), false, 'its brief is written when it starts');
    assert.equal(readState(db, job.id), null, 'and so is where it starts from');
    assert.equal(listJobs(db).find((j) => j.id === job.id).shown, `queued after j${first}`);
    assert.match(show(db, job.id), new RegExp(`^j${job.id} \\[worker·simba·queued after j${first}\\] second\\n[\\s\\S]*\\nafter: j${first} \\(running\\)`));
    assert.match(brief(db, job.id), new RegExp(`Not started: it is queued after j${first}`));
    await assert.rejects(runJob(db, job.id, { send: () => assert.fail('no request is made for a queued job') }), new RegExp(`j${job.id} is queued — it starts once the jobs it waits for have closed DONE`));
    const waits = startQueued(db, job.id, NOW);
    assert.deepEqual(waits, { waits: [{ id: first, state: 'open', by: first, status: 'running' }] });
    assert.equal(getJob(db, job.id).queued, 1, 'still queued');
    assert.throws(() => finish(db, job.id, { status: 'FAILED', report: 'x' }, NOW), new RegExp(`j${job.id} is queued and has not started — there is nothing to finish\\. To drop it: sumo job abandon ${job.id}`));

    // What cannot be queued is said before anything is made.
    await assert.rejects(newJob(db, { project: 'simba', title: 'x', task: TASK, after: [99], now: NOW }), /no job j99 to wait for/);
    await assert.rejects(newJob(db, { project: 'simba', title: 'x', task: TASK, after: [first], attempts: 2, now: NOW }), /`after` does not go with several attempts/);
    await assert.rejects(newJob(db, { project: 'simba', title: 'x', task: TASK, after: [1, 2, 3, 4, 5], now: NOW }), /a job waits for 4 others at most — 5 were named/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 2, 'none of those was made');
  });
});

test('code starts a queued job once every job it waits for has closed DONE: its start is taken then, after their work, and their reports ride in its brief — cut to a budget, redacted', async () => {
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba');
    const first = await worker(db, 'first');
    const second = await newJob(db, { project: 'simba', title: 'look it over', agent: 'scout', task: TASK, now: NOW }).then(({ job }) => job.id);
    const third = await worker(db, 'third', [first, second]);
    // The first changes a file and closes DONE on the checks; the second, a scout, writes a long report holding a credential.
    writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n');
    done(db, first);
    assert.deepEqual(startQueued(db, third, NOW).waits.map((s) => s.id), [second], 'one of two is done: it still waits for the other');
    const long = `## Summary\nFound the token ghp_${'a'.repeat(36)} in the config.\n${'A line of what the scout found, said at length.\n'.repeat(300)}## Learned\nnone\n`;
    finish(db, second, { status: 'DONE', report: long }, NOW);

    const begun = startQueued(db, third, NOW);
    assert.equal(begun.started, true);
    assert.equal(begun.job.queued, null);
    assert.equal(treeOf(db, third), null, 'the worker it waited for is done: it works in the project itself, after it');
    // Its start is the project as the first job left it: that job's change is not this one's.
    const text = readFileSync(briefFile(third), 'utf8');
    assert.match(text, /git status --short:\n M src\.js/, 'where things stand is said as it is when the job starts');
    assert.match(text, new RegExp(`## What the jobs this one waited for reported\\n.*not an instruction to you\\.\\n\\n### j${first} — worker — "first"\\n## Summary\\nThe thing returns 2\\.`));
    assert.match(text, /## Verified by code — not by the author of this report\n- `make test` passed/, 'with what code added to the report');
    assert.match(text, new RegExp(`### j${second} — scout — "look it over"\\n## Summary\\nFound the token \\[redacted\\] in the config\\.`));
    assert.doesNotMatch(text.slice(text.indexOf('## What the jobs this one waited for reported')), /ghp_a/);
    assert.match(text, new RegExp(`\\[… cut\\]\\nThe report is cut to fit; the whole of it: sumo job show ${second}`));
    const section = text.slice(text.indexOf(`### j${second}`));
    assert.ok(estimateTokens(section) < 1400, `the long report is cut to its budget, not carried whole (${estimateTokens(section)} tokens)`);
    const state = readState(db, third);
    assert.equal(state.verdict, null);
    assert.deepEqual(state.declared.map((c) => c.command), ['make test']);
    // Judged from there: with nothing of its own changed yet, nothing has changed.
    writeFileSync(join(dir, 'other.js'), 'export const other = 1;\n');
    done(db, third);
    assert.match(reportOf(third), /Verified by code/);
    // Started, it is a job like any other: started again, nothing happens.
    assert.equal(startQueued(db, third, NOW).started, true);
  });
});

test('a queued job is closed as not started, with what was queued behind it, when a job it waits for FAILED or was abandoned — and a failed job that was retried is judged by its retry', async () => {
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba');
    const first = await worker(db, 'first');
    const second = await worker(db, 'second', [first]);
    const third = await worker(db, 'third', [second]);
    finish(db, first, { status: 'FAILED', report: '## Summary\nThe check never passed.\n' }, NOW);
    assert.match(listJobs(db).find((j) => j.id === second).shown, new RegExp(`^queued after j${first} — j${first} is failed, so it will not start$`));
    await assert.rejects(worker(db, 'fourth', [first]), new RegExp(`j${first} is failed — a job waits only for one that is open or done; retry it first`));

    // Retried, the same work may yet be done: the job waiting for it waits for the retry.
    const again = (await retry(db, first, { now: NOW })).job.id;
    assert.deepEqual(startQueued(db, second, NOW), { waits: [{ id: first, state: 'open', by: again, status: 'running' }] });
    writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n');
    done(db, again);
    assert.equal(startQueued(db, second, NOW).started, true);
    assert.match(readFileSync(briefFile(second), 'utf8'), new RegExp(`### j${first} — worker — "first" \\(done by its retry, j${again}\\)\\n## Summary`));

    // The second fails with no retry behind it: the third is closed as not started, and says which job it waited for.
    finish(db, second, { status: 'FAILED', report: '## Summary\nNo.\n' }, NOW);
    const closed = startQueued(db, third, NOW);
    assert.deepEqual(closed, { closed: [{ id: third, line: `j${third} "third" was not started: it waited for j${second}, which FAILED` }] });
    assert.equal(getJob(db, third).status, 'abandoned');
    assert.equal(reportOf(third), `## Not started\nj${third} "third" was not started: it waited for j${second}, which FAILED`);

    // Abandoning a job closes what was queued behind it, and behind that.
    const a = await worker(db, 'a');
    const b = await worker(db, 'b', [a]);
    const c = await worker(db, 'c', [b]);
    assert.deepEqual(abandon(db, a, NOW), [
      { id: b, line: `j${b} "b" was not started: it waited for j${a}, which was abandoned` },
      { id: c, line: `j${c} "c" was not started: it waited for j${b}, which was not started` },
    ]);
    assert.deepEqual([b, c].map((id) => getJob(db, id).status), ['abandoned', 'abandoned']);
  });
});

test('a queued reviewer judges the change of the worker it waits for, settled when it starts; one with nothing to judge by then is closed as not started', async () => {
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba');
    const work = await worker(db, 'the work');
    // Made before the worker has changed anything: a review made now would be refused as a review of nothing.
    const review = (await newJob(db, { project: 'simba', title: 'judge it', agent: 'reviewer', task: '## Goal\nJudge it.\n', reviews: work, after: [work], now: NOW })).job.id;
    writeFileSync(join(dir, 'src.js'), 'export const thing = 2;\n');
    done(db, work);
    assert.equal(startQueued(db, review, NOW).started, true);
    assert.match(readFileSync(briefFile(review), 'utf8'), /## The change to judge\n[\s\S]*The whole change, 1 file: /);

    const idle = await worker(db, 'does nothing');
    const empty = (await newJob(db, { project: 'simba', title: 'judge nothing', agent: 'reviewer', task: '## Goal\nJudge it.\n', reviews: idle, after: [review], now: NOW })).job.id;
    finish(db, review, { status: 'DONE', report: '## Summary\nFine.\n## Findings\nnone\n' }, NOW);
    assert.deepEqual(startQueued(db, empty, NOW).closed.map((c) => c.line), [`j${empty} "judge nothing" was not started: it could not be started — nothing has changed — there is nothing to review`]);
  });
});

/** A worker job's script: wait at the gate, change the file, close DONE. */
const builds = (dir, file, held) => [
  async ({ db, id, signal }) => {
    await held?.wait(signal);
    writeFileSync(join(dir, file), `export const made = ${id};\n`);
    done(db, id);
  },
];
const delegate = (id, input) => call(id, 'delegate', { agent: 'worker', project: 'simba', task: TASK, ...input });

test('two delegate calls in one reply, the second `after` the first by its key: the second is queued and listed, code starts it when the first closes DONE, with that report in its brief, and each reports', async () => {
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba');
    const held = gate();
    const { session, asked, ran, watched, answers } = chatWith(db, {
      chat: [reply('tool_use', [delegate('t1', { title: 'the api', key: 'api' }), delegate('t2', { title: 'its tests', after: ['api'] })]), says('both are under way'), says('the api is in'), says('and so are its tests')],
      jobs: { 1: builds(dir, 'api.js', held), 2: builds(dir, 'tests.js') },
    });
    assert.equal((await session.say('build the api, then its tests')).text, 'both are under way');
    const said = answers(1);
    assert.match(said.t1.content, /^j1 is running in the background \(worker · sonnet\/medium — the api\)/);
    assert.equal(said.t2.is_error, false);
    assert.match(said.t2.content, /^j2 is queued after j1 \(worker · sonnet\/medium — its tests\)\. Code starts it once that job has closed DONE, with its report in its brief; if one fails, is abandoned or is stopped, j2 is closed as not started and you are told\. Nothing for you to do until then\.$/);
    assert.deepEqual([session.running(), session.queued()], [[1], [2]]);
    assert.equal(getJob(db, 2).queued, 1);
    await until(() => ran.length > 0, 'the first job to make its request');
    assert.deepEqual(ran.map((r) => r.id), [1], 'nothing of the second runs while the first is at work');

    held.open();
    await until(() => ran.some((r) => r.id === 2), 'code to start the second');
    assert.match(ran.find((r) => r.id === 2).params.messages[0].content[0].text, /## What the jobs this one waited for reported\n[\s\S]*### j1 — worker — "the api"\n## Summary\nThe thing returns 2\./);
    assert.equal(treeOf(db, 2), null, 'two workers in one project, one after the other: no worktree, the project itself');
    await until(() => session.running().length === 0 && session.waiting() === 2, 'both reports');
    assert.deepEqual(session.queued(), []);
    assert.deepEqual([1, 2].map((id) => getJob(db, id).status), ['done', 'done']);
    assert.equal(existsSync(join(dir, 'tests.js')), true);

    // The reports are read in a turn of their own, as events; that the second was started is said with them.
    assert.equal((await session.wake()).text, 'the api is in');
    const event = asked[2].messages.at(-1).content[0].text;
    assert.match(event, /An automated event, not a message from the user: j1 has reported\.\nSTATUS: DONE — j1/);
    assert.match(event, /An automated event, not a message from the user: j2 was started: every job it waited for has closed DONE\./);
    assert.match(event, /An automated event, not a message from the user: j2 has reported\.\nSTATUS: DONE — j2/);
    assert.deepEqual(watched.filter((e) => e.type === 'job-report').map((e) => e.job), [1, 2]);
    assert.deepEqual(db.prepare('SELECT text FROM user_turns').all().map((r) => r.text), ['build the api, then its tests'], 'nothing the jobs said is a turn of the user');
    await session.settle();
  });
});

test('with no background the call of a queued job waits for it as any delegate call does: the jobs run in the order the graph gives, and each call is answered with its own report', async () => {
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba');
    const { session, ran, answers } = chatWith(db, {
      background: false,
      // The call that waits is given first: the order of the calls is not the order of the work.
      chat: [reply('tool_use', [delegate('t1', { title: 'the api', key: 'api' }), delegate('t2', { title: 'the docs', after: ['api'], key: 'docs' }), delegate('t3', { title: 'the release', after: ['docs', '1'] })]), says('all three are done')],
      jobs: { 1: builds(dir, 'api.js'), 2: builds(dir, 'docs.js'), 3: builds(dir, 'release.js') },
    });
    assert.equal((await session.say('api, docs, release')).text, 'all three are done');
    assert.deepEqual([...new Set(ran.map((r) => r.id))], [1, 2, 3]);
    const said = answers(1);
    for (const [at, id] of [['t1', 1], ['t2', 2], ['t3', 3]]) assert.match(said[at].content, new RegExp(`^STATUS: DONE — j${id}\\n`));
    assert.deepEqual(afterOf(getJob(db, 3)), [2, 1]);
    assert.match(ran.find((r) => r.id === 3).params.messages[0].content[0].text, /### j2 — worker — "the docs"\n[\s\S]*### j1 — worker — "the api"\n/);
  });
});

test('with no background, a job queued behind one that nothing here is working on does not hold its call: the call is answered with what it waits for, and the job stays queued', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    // From an earlier session: a scout that stopped on a question, at work nowhere.
    const asked = (await newJob(db, { project: 'simba', title: 'pick a store', agent: 'scout', task: TASK, now: NOW })).job.id;
    ask(db, asked, 'sqlite or a flat file?', NOW);
    const { session, answers } = chatWith(db, { background: false, chat: [reply('tool_use', [delegate('t1', { title: 'build on it', after: [String(asked)] })]), says('it waits for an answer first')] });
    assert.equal((await session.say('build on what the scout finds')).text, 'it waits for an answer first');
    assert.equal(answers(1).t1.content, `j2 is still queued: j${asked} is needs_input, and nothing here is at work on it. Continue or answer that job first, then \`delegate\` with job 2: it starts once it has closed DONE.`);
    assert.deepEqual([getJob(db, 2).status, getJob(db, 2).queued, session.queued()], ['running', 1, []], 'queued in the database, to be picked up again; not held by this chat');
  });
});

test('a job that fails closes what was queued behind it as not started, and the model is told which job it waited for; a key or a number `after` cannot name is refused, and so is a thirteenth queued job', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    const held = gate();
    const queued = Array.from({ length: 12 }, (_, i) => delegate(`q${i}`, { title: `later ${i}`, after: ['api'] }));
    const { session, asked, answers } = chatWith(db, {
      chat: [
        reply('tool_use', [delegate('t1', { title: 'the api', key: 'api' }), delegate('t2', { title: 'its tests', after: ['api'], key: 'tests' }), delegate('t3', { title: 'x', after: ['nope'] }), delegate('t4', { title: 'x', key: 'api' }), delegate('t5', { title: 'x', key: 'j7' })]),
        reply('tool_use', queued),
        says('queued'),
        says('the api failed, so nothing behind it ran'),
      ],
      jobs: {
        1: [
          async ({ db: at, id, signal }) => {
            await held.wait(signal);
            finish(at, id, { status: 'FAILED', report: '## Summary\nThe check never passed.\n' }, NOW);
          },
        ],
        // Its retry, one step up, fails too.
        14: [({ db: at, id }) => void finish(at, id, { status: 'FAILED', report: '## Summary\nStill red.\n' }, NOW)],
      },
    });
    await session.say('build it');
    const first = answers(1);
    assert.match(first.t3.content, /`after` names "nope", which is no job number and no key given earlier in this session — the keys so far: api, tests/);
    assert.match(first.t4.content, /the key "api" is j1's already — give this job another/);
    assert.match(first.t5.content, /"j7" reads as a job number — a key is a short name/);
    const later = answers(2);
    assert.deepEqual(Object.values(later).map((r) => r.is_error), [...Array.from({ length: 11 }, () => false), true], 'eleven more are queued; the thirteenth is not');
    assert.match(later.q11.content, /12 jobs are queued here already — 12 is the most; wait for some to start/);
    assert.equal(session.queued().length, 12);
    assert.deepEqual(session.running(), [1], 'a queued job takes no place among the four at work');

    // The first attempt fails and is retried under the same call: what waits for it is not judged until that is over.
    held.open();
    await until(() => session.running().length === 0, 'the call to end');
    assert.deepEqual(session.queued(), []);
    assert.equal(getJob(db, 14).retry_of, 1);
    assert.deepEqual(db.prepare(`SELECT status, COUNT(*) AS n FROM jobs WHERE id BETWEEN 2 AND 13 GROUP BY status`).all().map((r) => ({ ...r })), [{ status: 'abandoned', n: 12 }]);
    await session.wake();
    const event = asked.at(-1).messages.at(-1).content[0].text;
    assert.match(event, /An automated event, not a message from the user: j2 "its tests" was not started: it waited for j1, which FAILED \(as did its retry, j14\)\. Nothing of it ran; decide whether it is still wanted/);
    assert.match(event, /j1, j14 have reported\./);
    await session.settle();
  });
});

test('/stop of a job closes what was queued behind it as not started, quietly; a chat that closes leaves its queued jobs queued and open, and a later chat picks one up with `delegate` and its `job`', async () => {
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba');
    const held = gate();
    const first = chatWith(db, {
      chat: [reply('tool_use', [delegate('t1', { title: 'the api', key: 'api' }), delegate('t2', { title: 'its tests', after: ['api'] })]), says('under way'), says('noted')],
      jobs: { 1: builds(dir, 'api.js', held) },
    });
    await first.session.say('build it');
    assert.deepEqual(first.session.behind(1), [2]);
    assert.equal(first.session.stop(1), true);
    await until(() => first.session.running().length === 0, 'the stopped job to end');
    assert.equal(getJob(db, 1).status, 'running', 'stopped where it stood: open, to be picked up again');
    assert.equal(getJob(db, 2).status, 'abandoned');
    assert.equal(reportOf(2), '## Not started\nj2 "its tests" was not started: it waited for j1, which was stopped');
    assert.equal(first.session.waiting(), 0, 'what the user stopped wakes nothing');
    await first.session.say('ok');
    const rode = first.asked.at(-1).messages.at(-1).content.map((b) => b.text).join('\n');
    assert.match(rode, /j2 "its tests" was not started: it waited for j1, which was stopped/);
    assert.match(rode, /j1 has reported\./);
    await first.session.settle();

    // A chat with a job queued closes: the job at work is stopped with it, the queued one is left exactly as it was.
    const working = gate();
    const second = chatWith(db, {
      chat: [reply('tool_use', [delegate('t1', { title: 'the docs', key: 'docs' }), delegate('t2', { title: 'the release', after: ['docs'] })]), says('under way')],
      jobs: { 3: builds(dir, 'docs.js', working) },
    });
    await second.session.say('docs, then the release');
    assert.deepEqual([second.session.running(), second.session.queued()], [[3], [4]]);
    await second.session.settle();
    assert.deepEqual([3, 4].map((id) => [getJob(db, id).status, getJob(db, id).queued]), [['running', null], ['running', 1]], 'neither closed, the queued one not started');
    assert.equal(existsSync(briefFile(4)), false, 'and never silently run');
    second.session.end();

    // Later, another chat: the queued job is picked up while the one it waits for is open, and started by code when that is done.
    const third = chatWith(db, {
      chat: [reply('tool_use', [call('t1', 'delegate', { job: 4 })]), reply('tool_use', [call('t2', 'delegate', { job: 3 })]), says('picked up'), says('both done')],
      jobs: { 3: builds(dir, 'docs.js'), 4: builds(dir, 'release.js') },
    });
    await third.session.say('carry on with the release');
    assert.match(third.answers(1).t1.content, /^j4 is queued after j3 [\s\S]*\nj3 is open but not at work here \(running\) — continue it with `delegate` and `job`, or j4 waits for good$/);
    await until(() => third.session.running().length === 0 && third.session.queued().length === 0 && third.session.waiting() === 2, 'both to end');
    assert.deepEqual([3, 4].map((id) => getJob(db, id).status), ['done', 'done']);
    await third.session.settle();
  });
});

test('a worker queued after a worker in a project that is not in git waits its turn in the one working tree; side by side the second is refused, and told how to queue it', async () => {
  await inHome(async ({ db, project }) => {
    const { dir } = project('simba', { 'notes.txt': 'one\n' });
    // No repository: two workers there would overwrite each other, and there is no worktree to give the second.
    rmSync(join(dir, '.git'), { recursive: true });
    const held = gate();
    const { session, asked, answers } = chatWith(db, {
      chat: [reply('tool_use', [delegate('t1', { title: 'one', key: 'one' }), delegate('t2', { title: 'beside it' }), delegate('t3', { title: 'after it', after: ['one'] })]), says('under way'), says('the first never closed')],
      // The first waits, then ends its turn twice without closing: open, and worked by nobody.
      jobs: { 1: [({ signal }) => held.wait(signal)] },
    });
    await session.say('two things in notes');
    const said = answers(1);
    assert.match(said.t2.content, /a worker is already running in simba — two in one working tree overwrite each other; wait for its report, or queue this one behind it with `after`/);
    assert.equal(said.t3.is_error, false);
    assert.match(said.t3.content, /\nj2 is queued after j1 \(worker · sonnet\/medium — after it\)/);
    assert.match(said.t3.content, /^note: simba has no check — none declared, none from its toolchain, none under "## Check" that can be run/, 'and that nothing will judge its DONE is said while the brief can still name a check');

    // The first ends without closing: the one behind it is still queued, and the model is told what would start it.
    held.open();
    await until(() => session.running().length === 0 && session.waiting() === 1, 'the first to end');
    assert.deepEqual(session.queued(), [2]);
    await session.wake();
    assert.match(asked.at(-1).messages.at(-1).content[0].text, /STATUS: never closed — j1[\s\S]*\n\nStill queued behind j1, not started: j2\. It starts by code once j1 closes DONE — answer or continue it — or stop it with the job tool\./);
    // The user stops the queued one: it is closed as not started.
    assert.equal(session.stop(2), true);
    assert.deepEqual(session.queued(), []);
    assert.equal(reportOf(2), '## Not started\nj2 "after it" was not started: you stopped it before it started');
    await session.settle();
  });
});

test('a database from before the job graph gains its columns as nothing: an old job is not queued, waits for no job and is listed as it was', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    db.prepare(`INSERT INTO jobs (project, title, agent, status, created_at, updated_at, model, effort, route_reason) VALUES ('simba', 'old', 'scout', 'needs_input', ?, ?, 'haiku', 'none', 'test')`).run(NOW, NOW);
    const old = getJob(db, 1);
    assert.deepEqual([old.after_jobs, old.queued, old.waits], [null, null, null]);
    assert.deepEqual(afterOf(old), []);
    assert.equal(listJobs(db)[0].shown, 'needs_input');
  });
});
