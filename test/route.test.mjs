import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDb } from '../src/db.mjs';
import * as memory from '../src/memory.mjs';
import { REPO_ROOT } from '../src/paths.mjs';
import { addProject } from '../src/projects.mjs';
import { MODELS, setModel } from '../src/catalog.mjs';
import { chooseChatRoute, chooseRoute, routeStats, statsLines } from '../src/route.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const STAND_IN = join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs');
const NOW = '2026-10-05T12:00:00.000Z';

/** A registered project a chooseRoute call can point at. */
function makeProject(db, slug = 'demo') {
  const dir = mkdtempSync(join(tmpdir(), `sumo-agents-route-${slug}-`));
  return addProject(db, dir, { slug }).project;
}

function insertJob(db, { project = 'demo', title = 'x', agent = 'worker', status = 'running', model = null, effort = null, important = null, now = new Date().toISOString() } = {}) {
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO jobs (project, title, agent, status, created_at, updated_at, model, effort, important)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(project, title, agent, status, now, now, model, effort, important);
  return Number(lastInsertRowid);
}

/** Runs `fn` with the router stand-in answering `answer` (or, with no answer, failing). */
async function withRouter(answer, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'sumo-agents-route-'));
  const answerFile = join(dir, 'answer.json');
  if (answer !== undefined) writeAnswer(answerFile, answer);
  return withHome(freshHome(), { SUMO_AGENTS_MODEL_CMD: STAND_IN, STUB_ANSWER: answerFile }, async () => {
    const db = openDb();
    try {
      return await fn(db, makeProject(db, 'routed'));
    } finally {
      db.close();
    }
  });
}

test('the router is asked every time, and its answer is the route', async () => {
  await withRouter({ model: 'opus', effort: 'high', reason: 'novel bug, needs judgment' }, async (db, project) => {
    const route = await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' });
    assert.deepEqual(route, { model: 'opus', effort: 'high', reason: 'router: novel bug, needs judgment; no scorecard: by the rule', risky: false });
  });
});

test('a router call that fails refuses nothing: the job is routed unsorted — routine, in a few files, marked risky so that it is reviewed — and its reason says so', async () => {
  await withRouter(undefined, async (db, project) => {
    const route = await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' });
    assert.deepEqual({ model: route.model, effort: route.effort, risky: route.risky }, { model: 'sonnet', effort: 'medium', risky: true });
    assert.match(route.reason, /^router: not sorted — .*: taken as routine, in a few files, and marked risky so that it is reviewed; no scorecard: by the rule$/s);
  });
});

test('an answer outside the schema is a failure, not a default', async () => {
  await withRouter({ model: 'gpt', effort: 'high', reason: 'x' }, async (db, project) => {
    await assert.rejects(chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' }), /the router failed: the router answered outside its schema/);
  });
});

test('nothing raises the router\'s answer: no reviewer floor, no security floor', async () => {
  await withRouter({ model: 'sonnet', effort: 'low', reason: 'small' }, async (db, project) => {
    const reviewer = await chooseRoute(db, { agent: 'reviewer', project, title: 'x', task: 'y' });
    assert.deepEqual(reviewer, { model: 'sonnet', effort: 'low', reason: 'router: small; no scorecard: by the rule', risky: false });
    const security = await chooseRoute(db, { agent: 'worker', project, title: 'rotate the API key', task: 'handles the payment migration' });
    assert.deepEqual(security, { model: 'sonnet', effort: 'low', reason: 'router: small; no scorecard: by the rule', risky: false });
  });
});

test('a project rule no longer decides — the router does', async () => {
  await withRouter({ model: 'sonnet', effort: 'medium', reason: 'routine' }, async (db, project) => {
    memory.add(db, { type: 'decision', project: project.slug, body: 'worker model opus effort xhigh' });
    const route = await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' });
    assert.deepEqual(route, { model: 'sonnet', effort: 'medium', reason: 'router: routine; no scorecard: by the rule', risky: false });
  });
});

test('a scout is routed like every job: what the router says is what it runs on', async () => {
  await withRouter({ model: 'opus', effort: 'high', reason: 'deep trace' }, async (db, project) => {
    assert.deepEqual(await chooseRoute(db, { agent: 'scout', project, title: 'x', task: 'y' }), { model: 'opus', effort: 'high', reason: 'router: deep trace; no scorecard: by the rule', risky: false });
  });
  await withRouter({ model: 'haiku', effort: 'low', reason: 'a quick look' }, async (db, project) => {
    // While sonnet is on, a scout's first attempt does not run on haiku: the policy says so after the router's reason.
    assert.deepEqual(await chooseRoute(db, { agent: 'scout', project, title: 'x', task: 'y' }), {
      model: 'sonnet',
      effort: 'low',
      reason: "router: a quick look; no scorecard: by the rule; policy: a scout's first attempt starts on sonnet at low effort, not haiku (the router said haiku/low)",
      risky: false,
    });
  });
  await withRouter(undefined, async (db, project) => {
    const unsorted = await chooseRoute(db, { agent: 'scout', project, title: 'x', task: 'y' });
    assert.deepEqual({ model: unsorted.model, effort: unsorted.effort, risky: unsorted.risky }, { model: 'sonnet', effort: 'medium', risky: true }, 'a scout nobody sorted is routed like any job nobody sorted');
  });
});

test('an effort that is not one is outside the schema, on every model: none would silently run on whatever effort the session has', async () => {
  await withRouter({ model: 'haiku', effort: 'none', reason: 'x' }, async (db, project) => {
    await assert.rejects(chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' }), /the router failed: the router answered outside its schema/);
  });
  await withRouter({ model: 'sonnet', effort: 'none', reason: 'x' }, async (db, project) => {
    await assert.rejects(chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' }), /the router failed: the router answered outside its schema/);
  });
  await withRouter({ model: 'haiku', effort: 'low', reason: 'mechanical' }, async (db, project) => {
    assert.deepEqual(await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' }), { model: 'haiku', effort: 'low', reason: 'router: mechanical; no scorecard: by the rule', risky: false });
  });
});

test('the schema the router answers under pairs every model that is on with a real effort', async () => {
  const capture = join(mkdtempSync(join(tmpdir(), 'sumo-agents-route-capture-')), 'saw.json');
  await withRouter({ model: 'sonnet', effort: 'low', reason: 'x' }, async (db, project) => {
    process.env.STUB_CAPTURE = capture;
    try {
      await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' });
    } finally {
      delete process.env.STUB_CAPTURE;
    }
  });
  const { schema } = JSON.parse(readFileSync(capture, 'utf8'));
  assert.deepEqual([schema.properties.model.enum, schema.properties.effort.enum], [['haiku', 'sonnet', 'opus', 'fable'], ['low', 'medium', 'high', 'xhigh', 'max']]);
});

test('the router describes the job before it picks: kind, surface and risky come ahead of the model in every answer', async () => {
  const capture = join(mkdtempSync(join(tmpdir(), 'sumo-agents-route-capture-')), 'saw.json');
  await withRouter({ model: 'sonnet', effort: 'low', reason: 'x' }, async (db, project) => {
    process.env.STUB_CAPTURE = capture;
    try {
      await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' });
    } finally {
      delete process.env.STUB_CAPTURE;
    }
  });
  const { schema } = JSON.parse(readFileSync(capture, 'utf8'));
  assert.deepEqual(Object.keys(schema.properties), ['kind', 'surface', 'risky', 'model', 'effort', 'reason']);
  assert.deepEqual(schema.required, Object.keys(schema.properties));
});

test('a reason is one line of text: missing is outside the schema, a newline is folded', async () => {
  await withRouter({ model: 'sonnet', effort: 'low' }, async (db, project) => {
    await assert.rejects(chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' }), /outside its schema/);
  });
  await withRouter({ model: 'sonnet', effort: 'low', reason: 'small\n  and precise' }, async (db, project) => {
    assert.equal((await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' })).reason, 'router: small and precise; no scorecard: by the rule');
  });
});

test('routeStats and statsLines group finished jobs by model and effort', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const project = makeProject(db, 'stats-proj');
      insertJob(db, { project: project.slug, status: 'done', model: 'sonnet', effort: 'medium', important: 2 });
      insertJob(db, { project: project.slug, status: 'done', model: 'sonnet', effort: 'medium', important: null });
      insertJob(db, { project: project.slug, status: 'failed', model: 'sonnet', effort: 'medium', important: null });
      insertJob(db, { project: project.slug, status: 'done', model: 'opus', effort: 'high', important: 1 });
      insertJob(db, { project: project.slug, status: 'running', model: 'opus', effort: 'high' }); // not finished — excluded

      const rows = routeStats(db, { project: project.slug });
      assert.deepEqual(
        rows.map((r) => ({ model: r.model, effort: r.effort, jobs: r.jobs, done: r.done, failed: r.failed, reviewed: r.reviewed })),
        [
          { model: 'opus', effort: 'high', jobs: 1, done: 1, failed: 0, reviewed: 1 },
          { model: 'sonnet', effort: 'medium', jobs: 3, done: 2, failed: 1, reviewed: 1 },
        ],
      );

      const lines = statsLines(db, { project: project.slug });
      assert.deepEqual(lines, [
        'worker · opus/high: 1 job, 1 done, 0 failed, 1 reviewed, avg 1.0 important',
        'worker · sonnet/medium: 3 jobs, 2 done, 1 failed, 1 reviewed, avg 2.0 important',
      ]);

      // What a route costs is what a job on it took, not what a token on it costs: where the ledger has a job's requests, the
      // line says what a job took on average — requests, time, money — and each role has its own line, since a scout's job is not a worker's.
      const run = db.prepare(`INSERT INTO model_runs (ts, kind, model, input_tokens, output_tokens, cost_usd, ok, note, job_id) VALUES (?, 'scout', ?, 100, 10, ?, 1, 'turn', ?)`);
      const scout = (model, effort, requests, cost, seconds) => {
        const id = Number(db.prepare(`INSERT INTO jobs (project, title, agent, status, created_at, updated_at, model, effort) VALUES (?, 'look', 'scout', 'done', ?, ?, ?, ?)`).run(project.slug, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', model, effort).lastInsertRowid);
        for (let i = 0; i < requests; i++) run.run(new Date(Date.parse('2026-10-01T00:00:00.000Z') + (i * seconds * 1000) / (requests - 1)).toISOString(), model, cost / requests, id);
      };
      scout('haiku', 'none', 60, 0.3, 200);
      scout('haiku', 'none', 40, 0.2, 100);
      scout('sonnet', 'low', 6, 0.07, 39);
      assert.deepEqual(statsLines(db, { project: project.slug }), [
        'scout · haiku/none: 2 jobs, 2 done, 0 failed, 0 reviewed, avg - important — a job: 50 requests, 2m 30s, $0.25',
        'scout · sonnet/low: 1 job, 1 done, 0 failed, 0 reviewed, avg - important — a job: 6 requests, 39s, $0.07',
        'worker · opus/high: 1 job, 1 done, 0 failed, 1 reviewed, avg 1.0 important',
        'worker · sonnet/medium: 3 jobs, 2 done, 1 failed, 1 reviewed, avg 2.0 important',
      ]);
      assert.equal(routeStats(db, { project: project.slug }).length, 4, 'the router\'s history is still by route alone');

      assert.deepEqual(statsLines(db, { project: 'no-such-project' }), ['no finished jobs yet']);
    } finally {
      db.close();
    }
  });
});

test('the router is shown only evidence against a route: a clean record never, a failure or Important findings always', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sumo-agents-route-'));
  const answerFile = join(dir, 'answer.json');
  const capture = join(dir, 'shown.json');
  writeAnswer(answerFile, { model: 'sonnet', effort: 'medium', reason: 'routine' });
  await withHome(freshHome(), { SUMO_AGENTS_MODEL_CMD: STAND_IN, STUB_ANSWER: answerFile, STUB_CAPTURE: capture }, async () => {
    const db = openDb();
    try {
      const project = makeProject(db, 'evidence');
      const shown = async () => {
        await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' });
        return JSON.parse(readFileSync(capture, 'utf8')).prompt;
      };

      // Five clean jobs on the dearest route say nothing about what a cheaper one would have done.
      for (let i = 0; i < 5; i++) insertJob(db, { project: project.slug, status: 'done', model: 'opus', effort: 'xhigh', important: i === 0 ? 0 : null });
      insertJob(db, { project: project.slug, status: 'done', model: 'haiku', effort: 'none', important: null });
      const clean = await shown();
      assert.doesNotMatch(clean, /opus\/xhigh|haiku\/none/);
      assert.match(clean, /^history:\nno history yet$/m);

      insertJob(db, { project: project.slug, status: 'failed', model: 'sonnet', effort: 'medium' });
      insertJob(db, { project: project.slug, status: 'done', model: 'sonnet', effort: 'medium', important: 2 });
      const against = await shown();
      assert.match(against, /^history:\nsonnet\/medium: 2 jobs, 1 done, 1 failed, 1 reviewed, avg 2\.0 Important findings$/m);
      assert.doesNotMatch(against, /opus\/xhigh|haiku\/none/);
    } finally {
      db.close();
    }
  });
});

function writeAnswer(file, data) {
  writeFileSync(file, JSON.stringify({ is_error: false, result: '', structured_output: data, usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0 }));
}

test('a model that is off is outside the router\'s grammar and prompt; an answer naming it is refused; with none on there is nothing to ask', async () => {
  const capture = join(mkdtempSync(join(tmpdir(), 'sumo-agents-route-capture-')), 'saw.json');
  await withRouter({ model: 'sonnet', effort: 'low', reason: 'x' }, async (db, project) => {
    setModel(db, 'fable', false, NOW);
    setModel(db, 'haiku', false, NOW);
    process.env.STUB_CAPTURE = capture;
    try {
      await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' });
    } finally {
      delete process.env.STUB_CAPTURE;
    }
    const { schema, prompt } = JSON.parse(readFileSync(capture, 'utf8'));
    assert.deepEqual(schema.properties.model.enum, ['sonnet', 'opus'], 'no haiku, no fable');
    assert.match(prompt, /^models: sonnet, opus$/m, 'the router is told which models are on');
  });
  await withRouter({ model: 'fable', effort: 'high', reason: 'x' }, async (db, project) => {
    setModel(db, 'fable', false, NOW);
    await assert.rejects(chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' }), /the router failed: the router answered outside its schema/);
  });
  await withRouter({ model: 'sonnet', effort: 'low', reason: 'x' }, async (db, project) => {
    for (const model of MODELS) setModel(db, model, false, NOW);
    await assert.rejects(chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' }), (err) => err instanceof memory.UsageError && /^no model is on — turn one on under API models, on the settings page \(sumo config\)$/.test(err.message));
    await assert.rejects(chooseChatRoute(db, { project, text: 'hi' }), (err) => err instanceof memory.UsageError && /^no model is on/.test(err.message));
  });
});

test('the router is never told to pick a model that is off: its rule names, for each kind, the nearest model that is on — for jobs, scouts and chat turns', async () => {
  const capture = join(mkdtempSync(join(tmpdir(), 'sumo-agents-route-rule-')), 'saw.json');
  const seen = () => JSON.parse(readFileSync(capture, 'utf8')).system;
  await withRouter({ model: 'sonnet', effort: 'low', reason: 'x' }, async (db, project) => {
    process.env.STUB_CAPTURE = capture;
    try {
      await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' });
      assert.match(seen(), / Model follows kind: haiku for mechanical, sonnet for routine, opus for hard, fable for novel\. Effort follows surface/, 'all four on: the rule as it always read');
      setModel(db, 'fable', false, NOW);
      setModel(db, 'haiku', false, NOW);
      await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' });
      assert.match(seen(), / Model follows kind: sonnet for mechanical and routine, opus for hard and novel\. /);
      assert.doesNotMatch(seen(), /haiku|fable/, 'no model that is off is named');
      await chooseRoute(db, { agent: 'scout', project, title: 'x', task: 'y' });
      assert.match(seen(), /^You assign a reading job.* Model follows kind: sonnet for mechanical and routine, opus for hard and novel\. /);
      await chooseChatRoute(db, { project, text: 'hi' });
      assert.match(seen(), /^You assign one chat turn.* Model follows kind: sonnet for mechanical and routine, opus for hard and novel\. /);
      setModel(db, 'opus', false, NOW);
      await chooseRoute(db, { agent: 'worker', project, title: 'x', task: 'y' });
      assert.match(seen(), / Model follows kind: sonnet for mechanical and routine and hard and novel\. /, 'with one model on, every kind is it');
    } finally {
      delete process.env.STUB_CAPTURE;
    }
  });
});

test('a model that is off is never a job\'s route: the router is not offered it, and an answer naming it is refused', async () => {
  await withRouter({ model: 'haiku', effort: 'low', reason: 'a quick look' }, async (db, project) => {
    setModel(db, 'haiku', false, NOW);
    await assert.rejects(chooseRoute(db, { agent: 'scout', project, title: 'x', task: 'y' }), /the router failed: the router answered outside its schema/);
  });
});

test('sumo job stats prints a dash for what the ledger does not hold: a job whose requests carry no cost is not a crash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sumo-agents-stats-'));
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const { project } = addProject(db, dir, { slug: 'statsproj' });
      const id = Number(db.prepare(`INSERT INTO jobs (project, title, agent, status, created_at, updated_at, model, effort) VALUES (?, 'x', 'worker', 'done', 'now', 'now', 'sonnet', 'low')`).run(project.slug).lastInsertRowid);
      db.prepare(`INSERT INTO model_runs (ts, kind, model, input_tokens, output_tokens, cost_usd, ok, note, job_id) VALUES ('2026-10-01T00:00:00.000Z', 'worker', 'sonnet', NULL, NULL, NULL, 1, 'turn', ?)`).run(id);
      assert.deepEqual(statsLines(db, { project: project.slug }), ['worker · sonnet/low: 1 job, 1 done, 0 failed, 0 reviewed, avg - important — a job: 1 request, 0s, $-']);
    } finally {
      db.close();
    }
  });
});
