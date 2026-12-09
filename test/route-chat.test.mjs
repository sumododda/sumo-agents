// The chat's route on auto: the router reads the turn and names a model and effort, like it does a job.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setModel } from '../src/catalog.mjs';
import { openDb, setMeta } from '../src/db.mjs';
import { paths, REPO_ROOT } from '../src/paths.mjs';
import { addProject } from '../src/projects.mjs';
import { chooseChatRoute, chooseRoute, SORT, sortingModel } from '../src/route.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const answer = (file, data) => writeFileSync(file, JSON.stringify({ is_error: false, result: '', structured_output: data, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 }));

test('the chat router is shown the project and the turn and answers a route; an answer outside its schema is an error, and one that never came routes the turn unsorted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-route-chat-'));
  const routerAnswer = join(root, 'router-answer.json');
  const routerSaw = join(root, 'router-saw.json');
  const env = { SUMO_AGENTS_MODEL_CMD: join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs'), STUB_ROUTER_ANSWER: routerAnswer, STUB_CAPTURE: routerSaw };
  await withHome(freshHome(), env, async () => {
    const db = openDb();
    try {
      const { project } = addProject(db, root, { slug: 'simba', now: '2026-09-30T12:00:00.000Z' });

      answer(routerAnswer, { kind: 'routine', surface: 'a few files', risky: false, model: 'sonnet', effort: 'medium', reason: 'an ordinary fix  with a clear spec' });
      assert.deepEqual(await chooseChatRoute(db, { project, text: 'fix the date parser in the importer' }), { model: 'sonnet', effort: 'medium', reason: 'an ordinary fix with a clear spec; no scorecard: by the rule' });
      const saw = JSON.parse(readFileSync(routerSaw, 'utf8'));
      assert.deepEqual([saw.model, saw.kind], ['haiku', 'route'], 'the model that sorts: the cheapest that is on, until one is picked');
      assert.deepEqual(db.prepare('SELECT kind, model, ok FROM model_runs').all().map((r) => ({ ...r })), [{ kind: 'route', model: 'haiku', ok: 1 }], 'a paid call, in the ledger under its own kind');
      assert.match(saw.system, /chat turn/);
      assert.match(saw.prompt, /project: simba/);
      assert.match(saw.prompt, /fix the date parser in the importer/);

      // No project: the turn alone.
      assert.deepEqual(await chooseChatRoute(db, { project: null, text: 'what does this repo do?' }), { model: 'sonnet', effort: 'medium', reason: 'an ordinary fix with a clear spec; no scorecard: by the rule' });
      assert.match(JSON.parse(readFileSync(routerSaw, 'utf8')).prompt, /project: none/);

      answer(routerAnswer, { kind: 'mechanical', surface: 'one spot', risky: false, model: 'haiku', effort: 'low', reason: 'a typo' });
      assert.deepEqual(await chooseChatRoute(db, { project, text: 'typo in the readme' }), { model: 'haiku', effort: 'low', reason: 'a typo; no scorecard: by the rule' });

      answer(routerAnswer, { model: 'haiku', effort: 'none', reason: 'off the grammar' });
      await assert.rejects(chooseChatRoute(db, { project, text: 'x' }), /the router failed: the router answered outside its schema/);

      rmSync(routerAnswer, { force: true });
      const unsorted = await chooseChatRoute(db, { project, text: 'x' });
      assert.deepEqual([unsorted.model, unsorted.effort], ['sonnet', 'medium']);
      assert.match(unsorted.reason, /^not sorted — .*no router answer recorded/s);
    } finally {
      db.close();
    }
  });
});

test('a scout\'s job is put to the router as reading, a worker\'s and a reviewer\'s as changing code: the same grammar, the kinds told for the work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-route-scout-'));
  const routerAnswer = join(root, 'router-answer.json');
  const routerSaw = join(root, 'router-saw.json');
  const env = { SUMO_AGENTS_MODEL_CMD: join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs'), STUB_ROUTER_ANSWER: routerAnswer, STUB_CAPTURE: routerSaw };
  await withHome(freshHome(), env, async () => {
    const db = openDb();
    try {
      const { project } = addProject(db, root, { slug: 'simba', now: '2026-09-30T12:00:00.000Z' });
      answer(routerAnswer, { kind: 'routine', surface: 'a few files', risky: false, model: 'sonnet', effort: 'medium', reason: 'a summary of what is there' });
      const saw = async (agent) => {
        assert.deepEqual(await chooseRoute(db, { agent, project, title: 'Describe what simba does', task: 'Say what it does.' }), { model: 'sonnet', effort: 'medium', reason: 'router: a summary of what is there; no scorecard: by the rule', risky: false });
        return JSON.parse(readFileSync(routerSaw, 'utf8'));
      };
      const scout = await saw('scout');
      assert.match(scout.system, /^You assign a reading job/);
      // Read as changing code, an audit is "novel" and so is a summary of an unfamiliar project: for a scout neither is said to be.
      assert.match(scout.system, /routine \(finding, tracing, listing, describing or summarizing code/);
      assert.match(scout.system, /hard \(it must judge: an audit/);
      assert.doesNotMatch(scout.system, /deep security review/);
      // With no scorecard the router chooses, and is the one that adds what risky and the record ask for; a scout's work is never made hard.
      assert.match(scout.system, /risky: true only when a mistake would be costly and hard to notice or undo, because what it must judge is /);
      assert.match(scout.system, /judged together\. risky raises the effort one step \(low, medium, high, xhigh, max\)\. History lists only .* go above them\.$/);
      assert.match(scout.prompt, /^role: scout\nproject: simba/);
      for (const agent of ['worker', 'reviewer']) {
        const other = await saw(agent);
        assert.match(other.system, /^You assign a coding job/, agent);
        assert.match(other.system, /risky raises the effort one step \(low, medium, high, xhigh, max\) and makes a routine job hard\. History lists only .* go above them\.$/, agent);
        assert.doesNotMatch(other.system, /You only sort/, agent);
        assert.equal(other.schema === undefined || JSON.stringify(other.schema) === JSON.stringify(scout.schema), true, 'the grammar is the same for every role');
      }
    } finally {
      db.close();
    }
  });
});

test('the model picked to sort is the one asked, for a job and for a turn; switched off since, the cheapest that is on sorts; a sorting that fails is in the ledger as failed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-route-sorter-'));
  const routerAnswer = join(root, 'router-answer.json');
  const routerSaw = join(root, 'router-saw.json');
  const env = { SUMO_AGENTS_MODEL_CMD: join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs'), STUB_ROUTER_ANSWER: routerAnswer, STUB_CAPTURE: routerSaw };
  await withHome(freshHome(), env, async () => {
    const db = openDb();
    try {
      const { project } = addProject(db, root, { slug: 'simba', now: '2026-09-30T12:00:00.000Z' });
      const asked = () => JSON.parse(readFileSync(routerSaw, 'utf8')).model;
      answer(routerAnswer, { kind: 'routine', surface: 'a few files', risky: false, model: 'sonnet', effort: 'medium', reason: 'an ordinary fix' });

      assert.equal(sortingModel(db), 'haiku', 'none picked: the cheapest that is on');
      setMeta(db, 'config.route.model', 'opus');
      await chooseRoute(db, { agent: 'worker', project, title: 'Fix the importer', task: 'the date parser drops the zone' });
      assert.equal(asked(), 'opus');
      await chooseChatRoute(db, { project, text: 'fix the date parser in the importer' });
      assert.equal(asked(), 'opus');

      setModel(db, 'opus', false);
      setModel(db, 'haiku', false);
      await chooseChatRoute(db, { project, text: 'fix the date parser in the importer' });
      assert.equal(asked(), 'sonnet', 'the pick is off: the cheapest of those on');
      // What an older Sumo's router was, and a model of Cursor's, sort nothing either.
      for (const stored of ['local', 'composer']) {
        setMeta(db, 'config.route.model', stored);
        assert.equal(sortingModel(db), 'sonnet', stored);
      }

      rmSync(routerAnswer, { force: true });
      assert.match((await chooseRoute(db, { agent: 'worker', project, title: 't', task: 'x' })).reason, /^router: not sorted — .*no router answer recorded/s);
      assert.deepEqual(db.prepare('SELECT kind, model, ok FROM model_runs ORDER BY id').all().map((r) => `${r.kind} ${r.model} ${r.ok}`), ['route opus 1', 'route opus 1', 'route sonnet 1', 'route sonnet 0']);

      for (const m of ['sonnet', 'fable']) setModel(db, m, false);
      assert.equal(sortingModel(db), null, 'no model can sort');
    } finally {
      db.close();
    }
  });
});

test('work that could not be sorted is routed all the same: taken as routine in a few files, a job marked risky so that it is reviewed, the reason saying it was not sorted and why — and a conversation with a route stays on it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-route-unsorted-'));
  const routerAnswer = join(root, 'router-answer.json');
  const env = { SUMO_AGENTS_MODEL_CMD: join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs'), STUB_ROUTER_ANSWER: routerAnswer, STUB_CAPTURE: join(root, 'router-saw.json') };
  await withHome(freshHome(), env, async () => {
    const db = openDb();
    try {
      const { project } = addProject(db, root, { slug: 'simba', now: '2026-09-30T12:00:00.000Z' });
      // The sorter does not answer: overloaded, limited, too slow — here, the stand-in has no answer to give.
      const job = await chooseRoute(db, { agent: 'worker', project, title: 'Fix the importer', task: 'the date parser drops the zone' });
      assert.deepEqual({ model: job.model, effort: job.effort, risky: job.risky }, { model: 'sonnet', effort: 'medium', risky: true });
      assert.match(job.reason, /^router: not sorted — .*no router answer recorded.*: taken as routine, in a few files, and marked risky so that it is reviewed; no scorecard: by the rule$/s);
      // A turn with no route in hand is routed the same way; one with a route keeps it, and the status row says why.
      const turn = await chooseChatRoute(db, { project, text: 'fix the date parser in the importer, the one that drops the zone' });
      assert.deepEqual({ model: turn.model, effort: turn.effort }, { model: 'sonnet', effort: 'medium' });
      assert.match(turn.reason, /^not sorted — .*: taken as routine, in a few files; no scorecard: by the rule$/s);
      const held = await chooseChatRoute(db, { project, text: 'now rewrite the whole token refresh across the services, carefully', current: { model: 'opus', effort: 'high' } });
      assert.deepEqual({ model: held.model, effort: held.effort, kept: held.kept }, { model: 'opus', effort: 'high', kept: 'not sorted' });
      assert.match(held.reason, /^not sorted — .*; kept on opus\/high$/s);

      // With no model on that can sort — the one that is on holds an answer to no schema — nobody is asked, and nothing is refused.
      answer(routerAnswer, { kind: 'hard', surface: 'many interacting parts', risky: false, reason: 'never asked' });
      setMeta(db, 'models.listed', JSON.stringify({ claude: [{ id: 'claude-old-1', label: 'Old', efforts: ['low', 'medium', 'high'], schema: false }], cursor: [] }));
      setMeta(db, 'models.prices', JSON.stringify({ 'claude-old-1': { input: 1, output: 5, cacheRead: 0.1 } }));
      setModel(db, 'claude-old-1', true);
      setMeta(db, 'config.route.model', 'claude-old-1');
      assert.equal(sortingModel(db), 'haiku', 'a model not known to take a schema is not asked to sort, though it was picked');
      for (const m of ['haiku', 'sonnet', 'opus', 'fable']) setModel(db, m, false);
      assert.equal(sortingModel(db), null);
      writeFileSync(paths().scorecard, JSON.stringify({ at: '2026-11-18T10:00:00.000Z', by: 'fable/max', sources: { bench: { name: 'bench', url: 'https://example.com', entries: [{ model: 'claude-old-1', effort: 'low', score: 1, cost: 1 }, { model: 'claude-old-1', effort: 'medium', score: 2, cost: 2 }, { model: 'haiku', effort: 'low', score: 0 }, { model: 'opus', effort: 'low', score: 3 }] } } }));
      const before = db.prepare('SELECT COUNT(*) AS n FROM model_runs').get().n;
      const none = await chooseRoute(db, { agent: 'worker', project, title: 't', task: 'x' });
      assert.deepEqual({ model: none.model, effort: none.effort, risky: none.risky }, { model: 'claude-old-1', effort: 'medium', risky: true });
      assert.match(none.reason, /^router: not sorted — no Claude model is on[^:]*: taken as routine, in a few files, and marked risky so that it is reviewed; scorecard: routine, a few files needs /);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM model_runs').get().n, before, 'nobody was asked, and no row says anybody was');
    } finally {
      db.close();
    }
  });
});

test('a sorter that hangs costs a turn its own short wait and one request: no second try, no three minutes before a turn starts — and the conversation stays on its route', { timeout: 20_000 }, async () => {
  const sockets = new Set();
  let requests = 0;
  const server = createServer(() => { requests += 1; });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const was = SORT.ms;
  SORT.ms = 300;
  try {
    await withHome(freshHome(), { SUMO_AGENTS_MODEL_CMD: '', ANTHROPIC_API_KEY: 'sk-ant-test', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}` }, async () => {
      const db = openDb();
      try {
        const began = Date.now();
        const held = await chooseChatRoute(db, { project: null, text: 'now rewrite the whole token refresh across the services, carefully', current: { model: 'opus', effort: 'high' }, sessionId: 's1' });
        assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
        assert.deepEqual({ model: held.model, effort: held.effort, kept: held.kept }, { model: 'opus', effort: 'high', kept: 'not sorted' });
        assert.equal(requests, 1, 'asked once');
        assert.deepEqual(db.prepare(`SELECT kind, ok, session_id FROM model_runs`).all().map((r) => ({ ...r })), [{ kind: 'route', ok: 0, session_id: 's1' }], 'the try is in the ledger, as the conversation\'s');
      } finally {
        db.close();
      }
    });
  } finally {
    SORT.ms = was;
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});
