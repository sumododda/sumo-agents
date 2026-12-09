// Properties of the pick, held over seeded random scorecards: what the routing rules promise of every card, not of one.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { allModels, effortOn, effortsOf, ladderRank, modelId, setModel, usableJobModels, usableModels } from '../src/catalog.mjs';
import { openDb, setMeta } from '../src/db.mjs';
import { paths, REPO_ROOT } from '../src/paths.mjs';
import { addProject } from '../src/projects.mjs';
import { chooseRoute, EFFORTS, jobModels, pickRoute, routePrices } from '../src/route.mjs';
import { activeScorecard, routeScore } from '../src/scorecard.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

/** Models of every shape beside the six: no xhigh, nothing above high, nothing above medium, no effort at all. */
const LISTED = {
  claude: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high', 'max'] }],
  cursor: [
    { id: 'gpt-5.5', label: 'GPT-5.5', base: [], efforts: ['low', 'medium', 'high'], at: {} },
    { id: 'tiny', label: 'Tiny', base: [], efforts: ['low', 'medium'], at: {} },
    { id: 'plain', label: 'Plain', base: [] },
  ],
};
const LIST_PRICES = { 'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.1 }, 'cursor/gpt-5.5': { input: 1.25, output: 10, cacheRead: 0.1 }, 'cursor/tiny': { input: 0.2, output: 0.8, cacheRead: 1 }, 'cursor/plain': { input: 1, output: 4, cacheRead: 1 } };
const KINDS = ['mechanical', 'routine', 'hard', 'novel'];
const SURFACES = ['one spot', 'a few files', 'many interacting parts'];

test('over seeded random scorecards a pick is always a model that is on at an effort it takes, never depends on the order it was given the models in, and larger or risky work never gets a lower-scoring route', async () => {
  await withHome(freshHome(), { CURSOR_API_KEY: 'stand-in' }, async () => {
    const db = openDb();
    try {
      setMeta(db, 'models.listed', JSON.stringify(LISTED));
      setMeta(db, 'models.prices', JSON.stringify(LIST_PRICES));
      const all = allModels(db);
      let seed = 20261129;
      const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
      let picks = 0;
      for (let round = 0; round < 60; round += 1) {
        for (const m of all) setModel(db, m, random() < 0.7);
        // Every source scores every model at each effort it takes, or the model alone, and a score never falls with effort.
        const sources = {};
        for (let s = 0; s < 1 + Math.floor(random() * 3); s += 1) {
          const perModel = random() < 0.3;
          const entries = [];
          for (const m of all) {
            let score = Math.round(random() * 80);
            for (const effort of perModel || !effortsOf(m) ? ['*'] : effortsOf(m)) {
              score += Math.round(random() * 6);
              entries.push({ model: m, id: modelId(m), effort, score, cost: random() < 0.8 ? Math.round(random() * 500) / 100 : null });
            }
          }
          sources[`s${s}`] = { name: `s${s}`, url: 'https://example.com', entries };
        }
        writeFileSync(paths().scorecard, JSON.stringify({ at: '2026-11-18T10:00:00.000Z', by: 'fable/max', sources }));
        const card = activeScorecard(db);
        const usable = usableJobModels(db);
        const scoreOf = (r) => routeScore(card, r.model, r.effort, EFFORTS).score;
        for (const highest of [null, 'high']) {
          for (const kind of KINDS) {
            const got = {};
            for (const risky of [false, true]) {
              for (const [at, surface] of SURFACES.entries()) {
                const pick = pickRoute({ card, usable, kind, surface, risky, highest });
                const said = `round ${round}: ${kind}, ${surface}${risky ? ', risky' : ''}, highest ${highest}, on ${usable.join(' ')}`;
                if (usable.length === 0) {
                  assert.equal(pick, null, said);
                  continue;
                }
                assert.ok(pick, `no route though every model on is scored — ${said}`);
                picks += 1;
                assert.ok(usable.includes(pick.model), `${pick.model} is not on — ${said}`);
                const takes = effortsOf(pick.model);
                assert.ok(!takes || takes.includes(pick.effort), `${pick.model} takes no ${pick.effort} — ${said}`);
                assert.ok(!highest || !takes || EFFORTS.indexOf(pick.effort) <= EFFORTS.indexOf(highest), `${pick.effort} is above ${highest} — ${said}`);
                assert.doesNotMatch(pick.why, /NaN|undefined|null/, said);
                const turned = pickRoute({ card, usable: [...usable].reverse(), kind, surface, risky, highest });
                assert.equal(`${turned.model}/${turned.effort}`, `${pick.model}/${pick.effort}`, `the order of the models moved the pick — ${said}`);
                got[`${risky}/${at}`] = pick;
              }
            }
            const harder = [];
            for (const risky of [false, true]) for (const at of [1, 2]) harder.push([got[`${risky}/${at - 1}`], got[`${risky}/${at}`]]);
            for (const at of [0, 1, 2]) harder.push([got[`false/${at}`], got[`true/${at}`]]);
            for (const [smaller, larger] of harder) {
              if (!smaller || !larger) continue;
              assert.ok(scoreOf(larger) >= scoreOf(smaller) - 1e-12, `round ${round}, ${kind}, highest ${highest}: ${smaller.model}/${smaller.effort} scores ${scoreOf(smaller).toFixed(2)}, and the harder ask got ${larger.model}/${larger.effort} at ${scoreOf(larger).toFixed(2)} — ${larger.why}`);
            }
          }
        }
      }
      assert.ok(picks > 2000, `${picks} picks`);
    } finally {
      db.close();
    }
  });
});

/** A route as the run it is: a model that takes no effort is one run, and an effort a model lacks is the nearest it takes below. */
const runOf = (model, effort) => (effortsOf(model) ? `${model}/${effortOn(model, effort)}` : `${model}/*`);
const FLOOR = { 'one spot': 0, 'a few files': 1, 'many interacting parts': 2 };
/** The runs a job sorted so may take: each model at the efforts it takes from the floor up, or at its top where it stops short. */
const runsFrom = (usable, floor) => usable.flatMap((m) => {
  const takes = effortsOf(m);
  if (!takes) return [{ model: m, effort: EFFORTS[floor] }];
  const from = takes.filter((e) => EFFORTS.indexOf(e) >= floor);
  return (from.length > 0 ? from : takes.slice(-1)).map((effort) => ({ model: m, effort }));
});

test('over seeded random scorecards a retry of a failed job never runs on the run that failed while another may take the work, never scores below it while another scores as much, and never depends on the order the sources were written in', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-route-properties-'));
  const answer = join(root, 'router-answer.json');
  await withHome(freshHome(), { CURSOR_API_KEY: 'stand-in', SUMO_AGENTS_MODEL_CMD: join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs'), STUB_ROUTER_ANSWER: answer }, async () => {
    const db = openDb();
    try {
      setMeta(db, 'models.listed', JSON.stringify(LISTED));
      setMeta(db, 'models.prices', JSON.stringify(LIST_PRICES));
      const all = allModels(db);
      const { project } = addProject(db, root, { slug: 'properties', now: '2026-11-18T12:00:00.000Z' });
      let seed = 1129;
      const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
      const oneOf = (list) => list[Math.floor(random() * list.length)];
      let retries = 0;
      for (let round = 0; round < 8; round += 1) {
        for (const m of all) setModel(db, m, random() < 0.6);
        const usable = usableJobModels(db);
        if (usable.length === 0) continue;
        const sources = {};
        for (let s = 0; s < 1 + Math.floor(random() * 3); s += 1) {
          const entries = [];
          for (const m of all) {
            // Coarse scores, so that ties between models are common.
            let score = 10 * Math.round(random() * 8);
            for (const effort of effortsOf(m) ?? ['*']) {
              score += 5 * Math.round(random() * 2);
              entries.push({ model: m, id: modelId(m), effort, score, cost: random() < 0.8 ? Math.round(random() * 500) / 100 : null });
            }
          }
          sources[`s${s}`] = { name: `s${s}`, url: 'https://example.com', entries };
        }
        const write = (order) => writeFileSync(paths().scorecard, JSON.stringify({ at: '2026-11-18T10:00:00.000Z', by: 'fable/max', sources: Object.fromEntries(order.map((id) => [id, sources[id]])) }));
        const ask = { kind: oneOf(KINDS), surface: oneOf(SURFACES), risky: random() < 0.3 };
        const failed = oneOf(runsFrom(usable, 0));
        const id = Number(db.prepare(`INSERT INTO jobs (project, title, agent, status, created_at, updated_at, model, effort) VALUES ('properties', 'x', 'worker', 'failed', 'now', 'now', ?, ?)`).run(failed.model, failed.effort).lastInsertRowid);
        writeFileSync(answer, JSON.stringify({ is_error: false, result: '', structured_output: { ...ask, reason: 'seeded' }, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 }));
        write(Object.keys(sources));
        const route = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: id });
        retries += 1;
        const card = activeScorecard(db);
        const scoreOf = (r) => routeScore(card, r.model, r.effort, EFFORTS).score;
        const said = `round ${round}: ${ask.kind}, ${ask.surface}${ask.risky ? ', risky' : ''}; ${failed.model}/${failed.effort} (${scoreOf(failed).toFixed(2)}) failed; on ${usable.join(' ')} → ${route.model}/${route.effort} (${scoreOf(route).toFixed(2)}) — ${route.reason}`;
        const others = runsFrom(usable, FLOOR[ask.surface] + (ask.risky ? 1 : 0)).filter((r) => runOf(r.model, r.effort) !== runOf(failed.model, failed.effort));
        if (others.length > 0) assert.notEqual(runOf(route.model, route.effort), runOf(failed.model, failed.effort), `the run that failed, again — ${said}`);
        if (others.some((r) => scoreOf(r) >= scoreOf(failed) - 1e-9)) assert.ok(scoreOf(route) >= scoreOf(failed) - 1e-9, `a lower-scoring route — ${said}`);
        assert.doesNotMatch(route.reason, /the router said|undefined|NaN/, said);
        write(Object.keys(sources).reverse());
        const turned = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: id });
        assert.equal(`${turned.model}/${turned.effort}`, `${route.model}/${route.effort}`, `the order of the sources moved the route — ${said}`);
        const first = pickRoute({ card, usable, ...ask, highest: 'high' });
        const firstTurned = pickRoute({ card: activeScorecard(db), usable, ...ask, highest: 'high' });
        assert.equal(firstTurned.why, first.why, `the order of the sources moved a first attempt — round ${round}`);
      }
      assert.ok(retries >= 5, `${retries} retries`);
    } finally {
      db.close();
    }
  });
});

/**
 * A home with the listing, a project and the router's stand-in, for properties read through the real `chooseRoute`: `fn` is
 * given the database and what a round needs — a seeded `random`, `card(falls)` to write a scorecard of every model (scores
 * that may fall with effort where `falls`), `sorted(ask)` to set what the router answers, and `job(...)` to put a job down.
 */
async function world(seedFrom, fn, more = []) {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-route-properties-'));
  const answer = join(root, 'router-answer.json');
  await withHome(freshHome(), { CURSOR_API_KEY: 'stand-in', SUMO_AGENTS_MODEL_CMD: join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs'), STUB_ROUTER_ANSWER: answer }, async () => {
    const db = openDb();
    try {
      setMeta(db, 'models.listed', JSON.stringify({ ...LISTED, cursor: [...LISTED.cursor, ...more] }));
      setMeta(db, 'models.prices', JSON.stringify({ ...LIST_PRICES, ...Object.fromEntries(more.map((m) => [`cursor/${m.id}`, { input: 4, output: 20, cacheRead: 0.1 }])) }));
      const all = allModels(db);
      const { project } = addProject(db, root, { slug: 'properties', now: '2026-11-18T12:00:00.000Z' });
      let seed = seedFrom;
      const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
      const oneOf = (list) => list[Math.floor(random() * list.length)];
      const card = (falls) => {
        const entries = [];
        for (const m of all) {
          let score = 10 * Math.round(random() * 8);
          for (const effort of effortsOf(m) ?? ['*']) {
            score += 5 * Math.round(random() * 2) * (falls && random() < 0.5 ? -1 : 1);
            entries.push({ model: m, id: modelId(m), effort, score, cost: random() < 0.8 ? Math.round(random() * 500) / 100 : null });
          }
        }
        writeFileSync(paths().scorecard, JSON.stringify({ at: '2026-11-18T10:00:00.000Z', by: 'fable/max', sources: { bench: { name: 'bench', url: 'https://example.com', entries } } }));
      };
      const sorted = (ask) => writeFileSync(answer, JSON.stringify({ is_error: false, result: '', structured_output: { ...ask, reason: 'seeded' }, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 }));
      const job = (agent, status, { model, effort }, retryOf = null) => Number(db.prepare(`INSERT INTO jobs (project, title, agent, status, created_at, updated_at, model, effort, retry_of) VALUES ('properties', 'x', ?, ?, 'now', 'now', ?, ?, ?)`).run(agent, status, model, effort, retryOf).lastInsertRowid);
      await fn(db, { all, project, random, oneOf, card, sorted, job, ask: () => ({ kind: oneOf(KINDS), surface: oneOf(SURFACES), risky: random() < 0.3 }) });
    } finally {
      db.close();
    }
  });
}

test('for every jobs.floor, fable too, a first attempt of any agent runs at or above it while a model the routing may pick is there — with a scorecard and by the rule', async () => {
  await world(7, async (db, { all, project, random, oneOf, card, sorted, ask }) => {
    const ladder = usableJobModels(db);
    let checked = 0;
    for (const [n, floor] of ['fable', 'opus', 'sonnet', 'haiku', 'cursor/gpt-5.5', 'claude-sonnet-4-6', 'fable', 'grok'].entries()) {
      for (const m of all) setModel(db, m, m === 'fable' || m === 'opus' || random() < 0.7);
      setMeta(db, 'config.jobs.floor', floor);
      const scored = n % 2 === 0;
      if (scored) card(true);
      else rmSync(paths().scorecard, { force: true });
      // By the rule the router names one of Claude's that are on; with a scorecard it only sorts.
      const may = scored ? usableJobModels(db) : usableModels(db);
      sorted(scored ? ask() : { ...ask(), model: oneOf(jobModels(db, { claude: true })), effort: oneOf(EFFORTS) });
      const agent = ['worker', 'scout', 'reviewer'][n % 3];
      const route = await chooseRoute(db, { agent, project, task: 'x', title: 't' });
      if (!may.some((m) => ladderRank(m) >= ladderRank(floor))) continue;
      checked += 1;
      assert.ok(ladderRank(route.model) >= ladderRank(floor), `jobs.floor ${floor}, a ${agent}, ${scored ? 'scorecard' : 'rule'}, on ${may.join(' ')}: ${route.model}/${route.effort} — ${route.reason}`);
      assert.ok(EFFORTS.indexOf(route.effort) <= EFFORTS.indexOf('high'), `a first attempt above high — ${route.reason}`);
    }
    assert.ok(checked >= 6 && ladder.length > 0, `${checked} floors checked`);
  });
});

test('over seeded scorecards whose scores may fall with effort, a reviewer never scores below the job it judges while a route at medium effort or above reaches it, and is never under medium on a model that takes it', async () => {
  await world(16, async (db, { all, project, random, oneOf, card, sorted, job, ask }) => {
    let held = 0;
    for (let round = 0; round < 5; round += 1) {
      // Few models on, the job judged at medium and the review sorted large: where scores fall with effort, the route that
      // reaches the judged score is under the effort the surface asks for. One model on, so that no other's high reaches it.
      const one = oneOf(['haiku', 'sonnet', 'opus', 'fable']);
      for (const m of all) setModel(db, m, round < 4 ? m === one : m === 'haiku' || random() < 0.4);
      const usable = usableJobModels(db);
      card(true);
      const judged = round < 4 ? { model: oneOf(usable.filter((m) => effortsOf(m)?.includes('medium'))), effort: 'medium' } : oneOf(runsFrom(usable, 0));
      sorted(round < 4 ? { ...ask(), surface: 'many interacting parts' } : ask());
      const route = await chooseRoute(db, { agent: 'reviewer', project, task: 'x', title: 'review', reviews: job('worker', 'done', judged) });
      const scores = activeScorecard(db);
      const scoreOf = (r) => routeScore(scores, r.model, r.effort, EFFORTS).score;
      const said = `round ${round}: judging ${judged.model}/${judged.effort} (${scoreOf(judged).toFixed(2)}), on ${usable.join(' ')} → ${route.model}/${route.effort} (${scoreOf(route).toFixed(2)}) — ${route.reason}`;
      // What a reviewer's first attempt may run on: medium to high, or a model's top where it stops under medium.
      const may = runsFrom(usable, 1).filter((r) => !effortsOf(r.model) || EFFORTS.indexOf(r.effort) <= EFFORTS.indexOf('high'));
      assert.ok(!effortsOf(route.model)?.includes('medium') || EFFORTS.indexOf(route.effort) >= 1, `under medium — ${said}`);
      assert.doesNotMatch(route.reason, /policy: .*medium effort at least/, `moved after the pick — ${said}`);
      if (!may.some((r) => scoreOf(r) >= scoreOf(judged) - 1e-9)) continue;
      held += 1;
      assert.ok(scoreOf(route) >= scoreOf(judged) - 1e-9, `below the job it judges — ${said}`);
    }
    assert.ok(held >= 3, `${held} rounds where a route reached the judged score`);
  });
});

test('over seeded scorecards a chain of three retries never runs again on a run that already failed the job while a run not yet tried may take the work', async () => {
  await world(13, async (db, { all, project, random, card, sorted, job, ask }) => {
    let retries = 0;
    for (let round = 0; round < 3; round += 1) {
      for (const m of all) setModel(db, m, random() < 0.4);
      const usable = usableJobModels(db);
      if (usable.length === 0) continue;
      card(round === 1);
      const sort = ask();
      sorted(sort);
      const may = runsFrom(usable, FLOOR[sort.surface] + (sort.risky ? 1 : 0)).map((r) => runOf(r.model, r.effort));
      const chain = [await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't' })];
      let last = job('worker', 'failed', chain[0]);
      for (let i = 0; i < 3; i += 1) {
        const route = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: last });
        const tried = new Set(chain.map((r) => runOf(r.model, r.effort)));
        const said = `round ${round}: ${chain.map((r) => `${r.model}/${r.effort}`).join(' → ')} → ${route.model}/${route.effort}, of ${may.join(' ')} — ${route.reason}`;
        if (may.some((run) => !tried.has(run))) assert.ok(!tried.has(runOf(route.model, route.effort)), `a run that already failed — ${said}`);
        else assert.match(route.reason, /has failed it|the only route|nothing is above/, `every run tried, and the reason does not say so — ${said}`);
        retries += 1;
        chain.push(route);
        last = job('worker', 'failed', route, last);
      }
    }
    assert.ok(retries >= 6, `${retries} retries`);
  });
});

test('every route chooseRoute returns — a first attempt, a retry, a reviewer; with models on, off or unscored, a floor set, a scorecard or the rule — keeps an effort its model takes: the route stored is the route asked', async () => {
  // A dear model that takes only the two top efforts: wherever a policy moves a job onto it, a kept "medium" is not what it is asked at.
  await world(17, async (db, { all, project, random, oneOf, card, sorted, job, ask }) => {
    let routes = 0;
    for (let round = 0; round < 6; round += 1) {
      // The job judged ran on a model switched off since; the model of two efforts is on, dearer than it. Then that model
      // alone — every effort it takes is above a first attempt's cap — and last, nothing on at all.
      const was = oneOf(['sonnet', 'opus', 'grok']);
      for (const m of all) setModel(db, m, round === 5 ? false : round === 4 ? m === 'cursor/big' : m !== was && (m === 'haiku' || m === 'cursor/big' || random() < 0.3));
      const scored = round !== 2;
      if (scored) card(true);
      else rmSync(paths().scorecard, { force: true });
      // Jobs of earlier rounds ran on models that may be off now, and on ones the rule never routes to.
      const judged = job('worker', 'done', { model: was, effort: oneOf(EFFORTS) });
      const failed = job('worker', 'failed', { model: oneOf(usableJobModels(db)) ?? 'haiku', effort: oneOf(EFFORTS) });
      // A floor may name a model no longer listed.
      setMeta(db, 'config.jobs.floor', round === 4 ? 'cursor/gone' : oneOf(['haiku', 'cursor/big', 'sonnet', 'cursor/gone']));
      const say = () => sorted(scored ? ask() : { ...ask(), model: oneOf(jobModels(db, { claude: true })) ?? 'haiku', effort: oneOf(EFFORTS) });
      for (const [what, args] of [['a first attempt', { agent: oneOf(['worker', 'scout']) }], ['a retry', { agent: 'worker', retryOf: failed }], ['a reviewer', { agent: 'reviewer', reviews: judged }]]) {
        say();
        const where = `round ${round}, ${what}, on ${usableJobModels(db).join(' ') || 'nothing'}, ${scored ? 'scorecard' : 'rule'}`;
        // Nothing is thrown but the refusal that no model can run here, and only when none can.
        const route = await chooseRoute(db, { project, task: 'x', title: 't', ...args }).catch((cause) => cause);
        if (usableJobModels(db).length === 0) {
          assert.match(String(route?.message), /^no model is on — turn one on under API models/, where);
          continue;
        }
        assert.ok(!(route instanceof Error), `${where}: threw ${route?.stack}`);
        routes += 1;
        assert.ok(typeof route.model === 'string' && typeof route.effort === 'string', `${where}: ${route.model}/${route.effort} — ${route.reason}`);
        assert.doesNotMatch(route.reason, /\bnull\b|undefined|NaN/, where);
        assert.ok(!effortsOf(route.model) || effortsOf(route.model).includes(route.effort), `round ${round}, ${what}: ${route.model} takes ${effortsOf(route.model)?.join(', ')}, not ${route.effort} — ${route.reason}`);
        assert.equal(effortsOf(route.model) ? effortOn(route.model, route.effort) : route.effort, route.effort);
      }
    }
    assert.equal(routes, 15);
  }, [{ id: 'big', label: 'Big', base: [], efforts: ['xhigh', 'max'], at: {} }]);
});

test('a route is priced in one unit, and more thought never costs less: with a ledger, an effort the benchmarks do not price is never priced by its own jobs under a lower effort they do price — from either side', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const entry = (model, effort, score, cost = null) => ({ model, id: modelId(model), effort, score, cost });
      const write = (entries) => {
        writeFileSync(paths().scorecard, JSON.stringify({ at: '2026-11-18T10:00:00.000Z', by: 'fable/max', sources: { bench: { name: 'bench', url: 'https://example.com', entries } } }));
        return activeScorecard(db);
      };
      const own = (rows) => ({ own: new Map(rows.map(([route, cost]) => [route, { cost, jobs: 3 }])), typical: { input: 30_000, cached: 24_000, written: 0, output: 1500 }, requests: 3 });
      const priceOf = (prices, route) => prices.find((p) => `${p.model}/${p.effort}` === route).price.cost;

      // The board prices sonnet at high only; the ledger has sonnet's own jobs at low and at high.
      const above = write([entry('haiku', 'low', 10, 0.1), entry('sonnet', 'low', 40), entry('sonnet', 'medium', 45), entry('sonnet', 'high', 50, 1), entry('opus', 'high', 90, 3)]);
      const ledger = own([['sonnet/low', 0.3], ['sonnet/high', 0.6], ['haiku/low', 0.02], ['opus/high', 0.6]]);
      const pick = pickRoute({ card: above, usable: ['sonnet'], kind: 'mechanical', surface: 'one spot', ledger });
      assert.equal(`${pick.model}/${pick.effort}`, 'sonnet/low', `the least thought that will do, as before the benchmarks came first: ${pick.why}`);
      const prices = routePrices({ card: above, usable: ['sonnet'], ledger });
      assert.ok(priceOf(prices, 'sonnet/low') <= priceOf(prices, 'sonnet/medium') && priceOf(prices, 'sonnet/medium') <= priceOf(prices, 'sonnet/high'), JSON.stringify(prices));
      assert.match(pick.why, /sonnet\/low scores \d\.\d\d at \$0\.20 a job, from the benchmarks scaled to the ledger's \(×0\.20\) at most \(what high costs\)/, 'priced in the benchmarks\' unit, as a bound');

      // From the other side: the board prices sonnet at low and medium; its own jobs at high came cheap.
      const below = write([entry('haiku', 'low', 10, 0.1), entry('sonnet', 'low', 40, 0.4), entry('sonnet', 'medium', 45, 0.6), entry('sonnet', 'high', 50), entry('opus', 'high', 90, 3)]);
      const cheapTop = own([['sonnet/high', 0.01], ['haiku/low', 0.02], ['opus/high', 0.6]]);
      const up = routePrices({ card: below, usable: ['sonnet'], ledger: cheapTop });
      assert.ok(priceOf(up, 'sonnet/high') >= priceOf(up, 'sonnet/medium'), `sonnet at high is not cheaper than at medium for two small jobs: ${JSON.stringify(up)}`);
      const large = pickRoute({ card: below, usable: ['sonnet'], kind: 'mechanical', surface: 'one spot', ledger: cheapTop });
      assert.equal(`${large.model}/${large.effort}`, 'sonnet/low', large.why);
    } finally {
      db.close();
    }
  });
});

test('over seeded random scorecards and random ledgers, within a model a higher effort is never priced below a lower one, every price is in one unit, and larger or risky work still never gets a lower-scoring route', async () => {
  await withHome(freshHome(), { CURSOR_API_KEY: 'stand-in' }, async () => {
    const db = openDb();
    try {
      setMeta(db, 'models.listed', JSON.stringify(LISTED));
      setMeta(db, 'models.prices', JSON.stringify(LIST_PRICES));
      const all = allModels(db);
      let seed = 20261209;
      const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
      let compared = 0;
      let picks = 0;
      for (let round = 0; round < 80; round += 1) {
        for (const m of all) setModel(db, m, random() < 0.7);
        // One or two sources; a cost on most rows, and no promise that it rises with effort.
        const sources = {};
        for (let s = 0; s < 1 + Math.floor(random() * 2); s += 1) {
          const entries = [];
          for (const m of all) {
            let score = Math.round(random() * 80);
            for (const effort of effortsOf(m) ?? ['*']) {
              score += Math.round(random() * 6);
              entries.push({ model: m, id: modelId(m), effort, score, cost: random() < 0.6 ? Math.round(random() * 500) / 100 + 0.01 : null });
            }
          }
          sources[`s${s}`] = { name: `s${s}`, url: 'https://example.com', entries };
        }
        writeFileSync(paths().scorecard, JSON.stringify({ at: '2026-11-18T10:00:00.000Z', by: 'fable/max', sources }));
        const card = activeScorecard(db);
        const usable = usableJobModels(db);
        // A ledger of some runs' own jobs, at any price: a handful of jobs says nothing of what a route costs.
        const runs = [...new Set(all.flatMap((m) => (effortsOf(m) ?? ['low']).map((e) => runOf(m, e))))].filter(() => random() < 0.4);
        const ledger = round % 8 === 7 ? null : { own: new Map(runs.map((run) => [run, { cost: Math.round(random() * 400) / 100 + 0.01, jobs: 1 + Math.floor(random() * 5) }])), typical: { input: 30_000, cached: 24_000, written: 0, output: 1500 }, requests: 3 };
        const scoreOf = (r) => routeScore(card, r.model, r.effort, EFFORTS).score;
        for (const highest of [null, 'high']) {
          const prices = routePrices({ card, usable, ledger, highest });
          const units = new Set(prices.filter((p) => p.price).map((p) => (/^a task/.test(p.price.per) ? 'task' : 'job')));
          assert.ok(units.size <= 1, `round ${round}: prices in two units — ${[...units].join(', ')}`);
          for (const model of usable) {
            const mine = prices.filter((p) => p.model === model).sort((a, b) => EFFORTS.indexOf(a.effort) - EFFORTS.indexOf(b.effort));
            for (let i = 1; i < mine.length; i += 1) {
              const [lower, higher] = [mine[i - 1], mine[i]];
              // Priced or not goes one way too: where the higher effort has a price, so has the lower.
              assert.ok(!higher.price || lower.price, `round ${round}, highest ${highest}: ${model}/${higher.effort} has a price and ${lower.effort} has none`);
              if (!lower.price || !higher.price) continue;
              compared += 1;
              assert.ok(higher.price.cost >= lower.price.cost - 1e-12, `round ${round}, highest ${highest}, ${ledger ? 'with a ledger' : 'no ledger'}: ${model}/${higher.effort} at $${higher.price.cost.toFixed(4)} (${higher.price.per}) is priced under ${lower.effort} at $${lower.price.cost.toFixed(4)} (${lower.price.per})`);
            }
          }
          for (const kind of KINDS) {
            const got = {};
            for (const risky of [false, true]) {
              for (const [at, surface] of SURFACES.entries()) {
                const pick = pickRoute({ card, usable, kind, surface, risky, highest, ledger });
                if (usable.length === 0) continue;
                assert.ok(pick, `round ${round}: no route`);
                picks += 1;
                assert.doesNotMatch(pick.why, /NaN|undefined|null/, pick.why);
                const turned = pickRoute({ card, usable: [...usable].reverse(), kind, surface, risky, highest, ledger });
                assert.equal(`${turned.model}/${turned.effort}`, `${pick.model}/${pick.effort}`, `round ${round}: the order of the models moved the pick`);
                got[`${risky}/${at}`] = pick;
              }
            }
            const harder = [];
            for (const risky of [false, true]) for (const at of [1, 2]) harder.push([got[`${risky}/${at - 1}`], got[`${risky}/${at}`]]);
            for (const at of [0, 1, 2]) harder.push([got[`false/${at}`], got[`true/${at}`]]);
            for (const [smaller, larger] of harder) {
              if (!smaller || !larger) continue;
              assert.ok(scoreOf(larger) >= scoreOf(smaller) - 1e-12, `round ${round}, ${kind}, highest ${highest}: the harder ask got ${larger.model}/${larger.effort} at ${scoreOf(larger).toFixed(2)}, under ${smaller.model}/${smaller.effort} at ${scoreOf(smaller).toFixed(2)} — ${larger.why}`);
            }
          }
        }
      }
      assert.ok(compared > 1500 && picks > 2000, `${compared} pairs of efforts compared, ${picks} picks`);
    } finally {
      db.close();
    }
  });
});
