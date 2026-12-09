// The scorecard: benchmarks other people publish, read by a model and written to one file by `/scorecard`, and read by the
// router — each source turned into places among Sumo's models before anything is averaged, and the route picked by code.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { allModels, MODEL_IDS, modelId, modelLines, pricesFrom, setModel } from '../src/catalog.mjs';
import { createChat } from '../src/chat.mjs';
import { openDb, setMeta } from '../src/db.mjs';
import { costOf } from '../src/model.mjs';
import { paths, REPO_ROOT } from '../src/paths.mjs';
import { addProject } from '../src/projects.mjs';
import { chooseChatRoute, chooseRoute, EFFORTS, explainRoute, ledgerCost, pickRoute, routePolicy, routingBy } from '../src/route.mjs';
import { activeScorecard, costSource, readWritten, refreshScorecard, routeScore, savedScorecard, scorecardAtStart, scorecardLines, scorecardNews, scorecardReport, scorecardStanding, scorecardSummary, scorecardWriter, writeUnasked } from '../src/scorecard.mjs';
import { localMinute } from '../src/text.mjs';
import { settingsPage } from '../src/settings.mjs';
import { runUi } from '../src/ui.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';
import { fakeTty } from './fixtures/fake-tty.mjs';
import { sandbox, sorterOn } from './helpers.mjs';

const STUB = join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs');
const entry = (model, effort, score, cost = null) => ({ model, effort, score, cost });

/** A scorecard as the sources had it on Nov 18 2026, cut down: CursorBench at every effort, LMArena at two, the index per model. */
const SOURCES = {
  cursorbench: {
    entries: [
      entry('haiku', 'low', 0.309, 0.08), entry('haiku', 'medium', 0.369, 0.17), entry('haiku', 'high', 0.423, 0.32),
      entry('sonnet', 'low', 0.358, 0.37), entry('sonnet', 'medium', 0.392, 0.52), entry('sonnet', 'high', 0.478, 1.2),
      entry('opus', 'low', 0.437, 1.17), entry('opus', 'medium', 0.525, 2.91), entry('opus', 'high', 0.56, 3.97),
    ],
  },
  arena: { entries: [entry('opus', 'high', 0.134, 2.12), entry('sonnet', 'high', 0.072, 0.88), entry('haiku', 'high', -0.004, 0.08)] },
  intelligence: { entries: [entry('opus', '*', 59.1), entry('sonnet', '*', 54.5), entry('haiku', '*', 36.5)] },
};

/** The scorecard file as `/scorecard` writes it, of `sources` — `{ id: { entries } }`; one with an `error` is left out. */
const cardFile = (sources, at = '2026-11-18T10:00:00.000Z') => ({
  at,
  by: 'fable/max',
  sources: Object.fromEntries(Object.entries(sources).filter(([, s]) => s.entries).map(([id, s]) => [id, { name: id, url: `https://example.com/${id}`, entries: s.entries }])),
});
/** Writes it where Sumo's home keeps it. */
const writeCard = (sources, at) => writeFileSync(paths().scorecard, JSON.stringify(cardFile(sources, at)));

/** Runs `fn` with a database in a fresh home whose scorecard file holds `sources` (none: no scorecard written). */
async function withCard(sources, fn, extra = () => ({})) {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-scorecard-'));
  await withHome(freshHome(), { SUMO_AGENTS_MODEL_CMD: STUB, ...extra(root) }, async () => {
    const db = openDb();
    if (sources) writeCard(sources);
    try {
      await fn(db, { root });
    } finally {
      db.close();
    }
  });
}

test('what the writer gives is checked entry by entry: each problem is said in a line it can act on, and a good entry keeps the source\'s own name and the model\'s id', () => {
  const models = ['haiku', 'sonnet', 'opus', 'cursor/glm-5p3'];
  const good = { name: 'CursorBench, via Epoch AI', url: 'https://epoch.ai/benchmarks', entries: [{ model: 'opus', effort: 'high', score: 0.56, cost: 3.97, as: 'claude-opus-5-5_high' }, { model: 'cursor/glm-5p3', effort: '*', score: 0.41, as: 'GLM-5.3' }] };
  const { sources, problems } = readWritten({ sources: [good] }, models);
  assert.deepEqual(problems, []);
  assert.deepEqual(sources, {
    'cursorbench-via-epoch-ai': {
      name: 'CursorBench, via Epoch AI',
      url: 'https://epoch.ai/benchmarks',
      entries: [
        { model: 'opus', id: 'claude-opus-5-5', effort: 'high', score: 0.56, cost: 3.97, as: 'claude-opus-5-5_high' },
        { model: 'cursor/glm-5p3', id: 'cursor/glm-5p3', effort: '*', score: 0.41, cost: null, as: 'GLM-5.3' },
      ],
    },
  }, 'a cost the source does not give is none');

  const bad = readWritten({
    sources: [
      { name: 'Arena', url: 'lmarena', entries: [
        { model: 'Claude Opus 5.5', effort: 'high', score: 1500, as: 'Claude Opus 5.5 (High)' },
        { model: 'sonnet', effort: 'minimal', score: 1400, as: 'Claude Sonnet 5.5 (Minimal)' },
        { model: 'haiku', effort: 'high', score: 'n/a', as: 'Claude Haiku 5.5' },
        { model: 'opus', effort: 'max', score: 1510, cost: -1, as: 'Claude Opus 5.5 (Max)' },
        { model: 'opus', effort: 'low', score: 1490, as: 'a' },
        { model: 'opus', effort: 'low', score: 1491, as: 'b' },
      ] },
      { name: 'arena', url: 'https://lmarena.ai', entries: [] },
      { url: 'https://example.com' },
    ],
  }, models);
  assert.deepEqual(bad.problems, [
    'Arena: the url is the page or file its numbers were read from',
    'Arena, "Claude Opus 5.5 (High)": "Claude Opus 5.5" is not one of Sumo\'s names — write the first column of the table, or leave the row out',
    'Arena, "Claude Sonnet 5.5 (Minimal)": effort "minimal" is none of low, medium, high, xhigh, max, *',
    'Arena, "Claude Haiku 5.5": the score is not a number',
    'Arena, "Claude Opus 5.5 (Max)": a cost is dollars per task, or left out',
    'Arena, "b": opus at low is given twice in Arena',
    'arena is given twice: give each source once, with all its entries',
    'arena has no entries',
    'source 3 has no name',
  ]);
  assert.deepEqual(readWritten({}, models).problems, ['no sources: give every source you read, each with its entries']);
});

test("a written scorecard is read as places among Sumo's models, and a route's score is the mean of its places", async () => {
  await withCard(SOURCES, async () => {
    const card = savedScorecard();
    assert.equal(card.at, '2026-11-18T10:00:00.000Z');
    assert.equal(card.by, 'fable/max');
    assert.deepEqual(card.sources.intelligence.entries.map((e) => [e.model, e.place]), [['opus', 1], ['sonnet', 0.5], ['haiku', 0]], 'the best of a source is 1, the worst 0');
    const opusHigh = routeScore(card, 'opus', 'high', EFFORTS);
    assert.equal(opusHigh.sources, 3);
    assert.equal(opusHigh.score, 1, 'first in all three');
    assert.deepEqual(opusHigh.costs, { cursorbench: 3.97, arena: 2.12 }, 'what a task costs on it, by each source that says: never one number of mixed units');
    // LMArena lists opus only at high: opus at medium borrows that place, so a source that skips an effort never lifts it, and does not price it.
    const opusMedium = routeScore(card, 'opus', 'medium', EFFORTS);
    assert.equal(opusMedium.sources, 3);
    assert.ok(opusMedium.score < opusHigh.score, 'a lower effort scores lower');
    assert.deepEqual(opusMedium.costs, { cursorbench: 2.91 }, 'priced from its own effort, not the one it borrowed');
    assert.equal(routeScore(card, 'fable', 'high', EFFORTS), null, 'a model no source lists is not on the scorecard');
  });
});

/** The API's answer to one request: `content` blocks and why it stopped. */
const reply = (stop, content) => ({ stop_reason: stop, content, usage: { input_tokens: 2000, output_tokens: 300 } });
const writeCall = (id, sources) => ({ type: 'tool_use', id, name: 'write_scorecard', input: { sources } });
/** A stand-in for the API that answers with `replies` in turn and keeps a copy of each request. */
const canned = (replies) => {
  const seen = [];
  const send = async (params) => {
    seen.push(structuredClone(params));
    return { model: params.model, ...replies.shift() };
  };
  return { send, seen };
};
const CURSORBENCH = { name: 'CursorBench, via Epoch AI', url: 'https://epoch.ai/benchmarks', entries: [
  { model: 'haiku', effort: 'low', score: 0.309, cost: 0.08, as: 'claude-haiku-5-5_low' },
  { model: 'opus', effort: 'high', score: 0.56, cost: 3.97, as: 'claude-opus-5-5_high' },
] };

test('/scorecard has the strongest Claude model on, at its highest effort, read the web and write the file with one tool; a call it cannot use is said back, and the next one writes the file whole', async () => {
  await withHome(freshHome(), { SUMO_AGENTS_MODEL_CMD: '' }, async () => {
    const db = openDb();
    try {
      assert.deepEqual(scorecardWriter(db), { model: 'fable', effort: 'max' });
      const searched = { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'CursorBench Epoch AI' } };
      const found = { type: 'web_search_tool_result', tool_use_id: 's1', content: [{ type: 'web_search_result', title: 'CursorBench', url: 'https://epoch.ai/benchmarks', encrypted_content: 'x' }] };
      const { send, seen } = canned([
        reply('tool_use', [searched, found, writeCall('w1', [{ ...CURSORBENCH, entries: [...CURSORBENCH.entries, { model: 'Claude Sonnet 5.5', effort: 'low', score: 0.358, as: 'claude-sonnet-5-5_low' }] }])]),
        reply('tool_use', [writeCall('w2', [CURSORBENCH])]),
        reply('end_turn', [{ type: 'text', text: 'CursorBench gave haiku and opus; nothing scores the rest.' }]),
      ]);
      const told = [];
      const result = await refreshScorecard(db, { send, now: () => '2026-11-19T10:00:00.000Z', onTool: (call) => told.push(['call', call.name]), onResult: (call, r) => told.push([call.name, r.isError]) });
      const first = seen[0];
      assert.equal(first.model, MODEL_IDS.fable);
      assert.equal(first.output_config.effort, 'max');
      assert.deepEqual(first.tools.map((t) => t.name), ['web_search', 'web_fetch', 'write_scorecard'], 'the web and the file: no shell, no editor, no memory');
      const asked = first.messages[0].content[0].text;
      assert.match(asked, /CursorBench[\s\S]*https:\/\/epoch\.ai\/benchmarks\/cursorbench[\s\S]*LMArena[\s\S]*Artificial Analysis/, 'told the three sources, in that order, where the web fetch may open them: in a message');
      assert.match(asked, /never an archive or a data dump/);
      assert.match(asked, /^Today is 2026-11-19\. Sumo's models:$/m);
      assert.match(asked, /^\| opus \| claude-opus-5-5 \| {2}\| low, medium, high, xhigh, max \|$/m, 'each model by its name, its id and its efforts');
      assert.match(asked, /^\| composer \| [^|]+, through Cursor \|/m, "Cursor's models too");
      const refused = seen[1].messages.at(-1).content.find((b) => b.type === 'tool_result');
      assert.equal(refused.is_error, true);
      assert.match(refused.content, /^nothing written — fix these, then call write_scorecard again with every source:\n- CursorBench, via Epoch AI, "claude-sonnet-5-5_low": "Claude Sonnet 5\.5" is not one of Sumo's names/);
      const written = seen[2].messages.at(-1).content.find((b) => b.type === 'tool_result');
      assert.equal(written.is_error, false);
      assert.match(written.content, /^written: 1 source\n- CursorBench, via Epoch AI: 2 entries for 2 models\nno source scores: composer, grok, sonnet, fable$/, "in the catalog's order, cheapest first");

      assert.deepEqual(told, [['call', 'web_search'], ['web_search', false], ['call', 'write_scorecard'], ['write_scorecard', true], ['call', 'write_scorecard'], ['write_scorecard', false]]);
      assert.equal(result.ok, true);
      assert.match(scorecardSummary(result), /^scorecard written by fable\/max from CursorBench, via Epoch AI — \$\d+\.\d\d$/);
      const file = JSON.parse(readFileSync(paths().scorecard, 'utf8'));
      assert.deepEqual(Object.keys(file), ['at', 'by', 'sources']);
      assert.equal(file.at, '2026-11-19T10:00:00.000Z');
      assert.deepEqual(file.sources['cursorbench-via-epoch-ai'].entries[1], { model: 'opus', id: 'claude-opus-5-5', effort: 'high', score: 0.56, cost: 3.97, as: 'claude-opus-5-5_high' }, 'the source\'s own number, kept as the source wrote it');
      assert.deepEqual(savedScorecard().sources['cursorbench-via-epoch-ai'].entries.map((e) => [e.model, e.place]), [['haiku', 0], ['opus', 1]], 'placed when it is read');
      assert.deepEqual(db.prepare(`SELECT DISTINCT kind FROM model_runs`).all().map((r) => r.kind), ['scorecard'], 'what it cost is in the ledger, as the scorecard\'s');
    } finally {
      db.close();
    }
  });
});

test('a writing stopped, or ended without writing, keeps the scorecard saved before and says why; with no Claude model on, nothing is asked', async () => {
  await withCard(SOURCES, async (db) => {
    const before = readFileSync(paths().scorecard, 'utf8');
    const { send } = canned([reply('end_turn', [{ type: 'text', text: 'I could not reach the sources.' }])]);
    const ended = await refreshScorecard(db, { send });
    assert.equal(ended.ok, false);
    assert.match(scorecardSummary(ended), /^scorecard not written — fable\/max finished without writing it — \$\d+\.\d\d$/);
    assert.match(scorecardReport(db, ended, EFFORTS), /I could not reach the sources\.\n\nSaved: written 2026-11-18 by fable\/max from cursorbench; arena; intelligence\./, 'what the writer said, then the scorecard still saved');

    const stop = new AbortController();
    stop.abort();
    const stopped = await refreshScorecard(db, { send: canned([]).send, signal: stop.signal });
    assert.equal(stopped.error, 'stopped: the scorecard saved before is kept');
    assert.equal(readFileSync(paths().scorecard, 'utf8'), before, 'the file is as it was');

    setMeta(db, 'models.state', JSON.stringify({ haiku: { on: false, note: 'off' }, sonnet: { on: false, note: 'off' }, opus: { on: false, note: 'off' }, fable: { on: false, note: 'off' } }));
    assert.equal(scorecardWriter(db), null);
    assert.match((await refreshScorecard(db, { send: canned([]).send })).error, /^no Claude model is switched on to write it/);
  });
  await withCard(null, async () => {
    assert.equal(savedScorecard(), null, 'none written, none read');
    assert.equal(existsSync(paths().scorecard), false);
  });
});

test('code picks the cheapest route that clears the kind\'s bar, at the effort the surface asks for, and says why', async () => {
  await withCard(SOURCES, async (db) => {
    const card = savedScorecard();
    const usable = ['haiku', 'sonnet', 'opus'];
    const pick = (o) => pickRoute({ card, usable, highest: 'high', ...o });
    assert.deepEqual(pick({ kind: 'mechanical', surface: 'one spot' }), { model: 'haiku', effort: 'low', why: 'mechanical, one spot needs 0; haiku/low scores 0.00 at $0.08 a task on the benchmarks, the cheapest of 9 that do' });
    assert.equal(pick({ kind: 'mechanical', surface: 'a few files' }).effort, 'medium', 'the effort follows the surface');
    const routine = pick({ kind: 'routine', surface: 'one spot' });
    assert.equal(`${routine.model}/${routine.effort}`, 'sonnet/low');
    // Hard work in one spot goes to opus at low effort, the cheapest route over the bar; on a few files it needs at least that much,
    // and sonnet at high effort, which clears the bar for less, does not have it.
    const hard = pick({ kind: 'hard', surface: 'a few files' });
    assert.equal(`${hard.model}/${hard.effort}`, 'opus/medium');
    assert.match(hard.why, /^hard, a few files needs 0\.88, what opus\/low scores a step smaller; opus\/medium scores 0\.96 at \$2\.91 a task on the benchmarks, the cheapest of 2 that do$/);
    // risky: one effort up, and routine work is hard.
    const risky = pick({ kind: 'routine', surface: 'one spot', risky: true });
    assert.equal(`${risky.model}/${risky.effort}`, 'opus/medium');
    assert.match(risky.why, /^hard, risky, one spot needs 0\.88, what opus\/low scores a step smaller;/);
    const scout = pick({ kind: 'routine', surface: 'one spot', risky: true, hardens: false });
    assert.equal(`${scout.model}/${scout.effort}`, 'sonnet/medium', 'a scout\'s risky work stays routine, one effort up');
    // Nothing above `highest`, and when nothing clears the bar, the best there is.
    const novel = pick({ kind: 'novel', surface: 'many interacting parts' });
    assert.equal(`${novel.model}/${novel.effort}`, 'opus/high');
    assert.match(novel.why, /^novel, many interacting parts needs 0\.96, what opus\/medium scores a step smaller; opus\/high scores 1\.00/);
    // A route this project's record is against is passed over while another is scored.
    const avoided = pick({ kind: 'routine', surface: 'one spot', avoid: ['sonnet/low'] });
    assert.notEqual(`${avoided.model}/${avoided.effort}`, 'sonnet/low');
    assert.equal(pickRoute({ card, usable: ['fable'], kind: 'routine', surface: 'one spot' }), null, 'no route of the models that are on is scored');
  });
});

test('where the APIs give no cost, the ledger prices a route: the benchmarks\' cost scaled to what its jobs have cost, else its typical job at the model\'s prices', async () => {
  await withCard(SOURCES, async (db, { root }) => {
    const card = savedScorecard();
    assert.equal(ledgerCost(db, 'worker'), null, 'no finished job: the benchmarks\' cost stands');
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    const job = (model, effort, status = 'done') => Number(db.prepare(`INSERT INTO jobs (project, title, agent, status, created_at, updated_at, model, effort) VALUES (?, 'x', 'worker', ?, 'now', 'now', ?, ?)`).run(project.slug, status, model, effort).lastInsertRowid);
    const request = (id, model, cost, { input = 10_000, cached = 8_000, output = 500 } = {}) =>
      db.prepare(`INSERT INTO model_runs (ts, kind, model, input_tokens, output_tokens, cost_usd, ok, cache_read_tokens, cache_creation_tokens, job_id) VALUES ('now', 'worker', ?, ?, ?, ?, 1, ?, 0, ?)`).run(model, input, output, cost, cached, id);
    const a = job('sonnet', 'low');
    request(a, 'claude-sonnet-5-5', 0.02);
    request(a, 'claude-sonnet-5-5', 0.03);
    request(job('sonnet', 'low', 'failed'), 'claude-sonnet-5-5', 0.01);
    request(job('opus', 'high', 'running'), 'claude-opus-5-5', 9, { input: 1_000_000 });
    const ledger = ledgerCost(db, 'worker');
    const sonnet = ledger.own.get('sonnet/low');
    assert.equal(sonnet.jobs, 1, 'the one job done: a job still running is not counted, and one that failed got nothing done');
    assert.ok(Math.abs(sonnet.cost - 0.06) < 1e-12, 'everything its finished jobs spent, over the one done: $0.05 + $0.01');
    assert.deepEqual(ledger.typical, { input: 30_000, cached: 24_000, written: 0, output: 1500 }, 'what a job done took, the failed one\'s requests with it');
    const pick = pickRoute({ card, usable: ['haiku', 'sonnet', 'opus'], kind: 'routine', surface: 'one spot', highest: 'high', ledger });
    assert.equal(`${pick.model}/${pick.effort}`, 'sonnet/low');
    assert.match(pick.why, /at \$0\.06 a job, from the benchmarks scaled to the ledger's \(×0\.16\), the cheapest of/, 'with one route run, the scale is that route\'s: it is priced at what its job cost');
    // Every route the benchmarks price: their cost, scaled by how the ledger's routes compare with them (here $0.06 against
    // $0.37), so a dearer effort stays dearer — opus at medium costs more than opus at low, though neither was run.
    const hard = pickRoute({ card, usable: ['haiku', 'sonnet', 'opus'], kind: 'hard', surface: 'a few files', highest: 'high', ledger });
    assert.equal(`${hard.model}/${hard.effort}`, 'opus/medium');
    assert.match(hard.why, /opus\/medium scores 0\.96 at \$0\.47 a job, from the benchmarks scaled to the ledger's \(×0\.16\), the cheapest of 2 that do$/);
  });
});

test('with a scorecard saved the router only sorts the job, is not shown the models or their history, and code picks the route', async () => {
  await withCard(SOURCES, async (db, { root }) => {
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    const routerAnswer = join(root, 'router-answer.json');
    writeFileSync(routerAnswer, JSON.stringify({ is_error: false, result: '', structured_output: { kind: 'hard', surface: 'a few files', risky: false, reason: 'a bug whose cause is unknown' }, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 }));
    const route = await chooseRoute(db, { agent: 'worker', project, task: 'the retry ignores the time limit', title: 'retry limit' });
    assert.deepEqual({ model: route.model, effort: route.effort }, { model: 'opus', effort: 'medium' });
    assert.match(route.reason, /^router: a bug whose cause is unknown; scorecard: hard, a few files needs 0\.88, what opus\/low scores a step smaller; opus\/medium scores 0\.96 at \$2\.91 a task/);
    const saw = JSON.parse(readFileSync(join(root, 'router-saw.json'), 'utf8'));
    assert.deepEqual(Object.keys(saw.schema.properties), ['kind', 'surface', 'risky', 'reason'], 'no model or effort to name');
    assert.match(saw.system, /^You assign a coding job .* Model follows kind: haiku for mechanical/, 'the same prompt: its rule keeps the sorting to scale');
    // What risky and the project's record add is code's to add, once: a sorter told to add it as well sorted routine work hard.
    assert.match(saw.system, /high for many interacting parts\. You only sort: code picks the route from your answer, and itself adds what risky calls for\./);
    assert.doesNotMatch(saw.system, /makes a routine job hard|raises the effort|go above them/);
    assert.match(saw.system, /most jobs are routine\..*risky: true only when a mistake would be costly and hard to notice or undo, because the job itself changes or judges /);
    assert.doesNotMatch(saw.prompt, /^models:|^history:/m);

    const chat = await chooseChatRoute(db, { project, text: 'why does the retry ignore the limit?' });
    // The chat may run at xhigh and max, which this cut-down CursorBench does not price: those rank after the routes it does price,
    // which are still compared by price — the same route as the job's.
    assert.deepEqual({ model: chat.model, effort: chat.effort }, { model: 'opus', effort: 'medium' });
    assert.match(chat.reason, /^a bug whose cause is unknown; scorecard: hard, a few files needs 0\.88, what opus\/low scores a step smaller; opus\/medium scores 0\.96 at \$2\.91 a task on the benchmarks, the cheapest priced of 4 that do$/);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(root, 'router-saw.json'), 'utf8')).schema.properties), ['kind', 'surface', 'risky', 'reason']);

    // An answer outside the sorting grammar is the router failing, as before.
    writeFileSync(routerAnswer, JSON.stringify({ is_error: false, result: '', structured_output: { kind: 'hard', surface: 'everywhere', risky: false, reason: 'x' }, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 }));
    await assert.rejects(chooseRoute(db, { agent: 'worker', project, task: 'x', title: 'x' }), /the router answered outside its schema/);
  }, (root) => ({ STUB_ROUTER_ANSWER: join(root, 'router-answer.json'), STUB_CAPTURE: join(root, 'router-saw.json') }));
});

/** The router's answer as the stand-in gives it back. */
const routerSays = (file, answer) => writeFileSync(file, JSON.stringify({ is_error: false, result: '', structured_output: answer, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 }));
const routerEnv = (root) => ({ STUB_ROUTER_ANSWER: join(root, 'router-answer.json'), STUB_CAPTURE: join(root, 'router-saw.json') });
/** A job row on a route, and one request of it in the ledger at `cost` (0: a request that failed before anything was billed). */
const jobOn = (db, project, { model, effort, status = 'done', agent = 'worker', cost = null }) => {
  const id = Number(db.prepare(`INSERT INTO jobs (project, title, agent, status, created_at, updated_at, model, effort) VALUES (?, 'x', ?, ?, 'now', 'now', ?, ?)`).run(project, agent, status, model, effort).lastInsertRowid);
  if (cost !== null) db.prepare(`INSERT INTO model_runs (ts, kind, model, input_tokens, output_tokens, cost_usd, ok, cache_read_tokens, cache_creation_tokens, job_id) VALUES ('now', ?, ?, 10000, 500, ?, ?, 8000, 0, ?)`).run(agent, modelId(model), cost, cost > 0 ? 1 : 0, id);
  return id;
};
const ASKS = [['one spot', false], ['one spot', true], ['a few files', false], ['a few files', true], ['many interacting parts', false], ['many interacting parts', true]];

test('a harder ask of the same kind never gets a lower-scoring route: a bigger surface, or risky work, scores at least what the smaller ask got', async () => {
  await withCard(SOURCES, async (db) => {
    const card = savedScorecard();
    for (const highest of ['high', null]) {
      for (const kind of ['mechanical', 'routine', 'hard', 'novel']) {
        const picks = ASKS.map(([surface, risky]) => {
          const p = pickRoute({ card, usable: ['haiku', 'sonnet', 'opus'], kind, surface, risky, highest });
          return { ask: `${kind}, ${surface}${risky ? ', risky' : ''}`, route: `${p.model}/${p.effort}`, score: routeScore(card, p.model, p.effort, EFFORTS).score };
        });
        // Each surface against the one below it, and risky against the same surface without it.
        for (const [easier, harder] of [[0, 1], [2, 3], [4, 5], [0, 2], [2, 4], [1, 3], [3, 5]]) {
          const [e, h] = [picks[easier], picks[harder]];
          assert.ok(h.score >= e.score, `${h.ask} got ${h.route} (${h.score.toFixed(2)}), below ${e.route} (${e.score.toFixed(2)}) for ${e.ask}`);
        }
      }
    }
    const hard = pickRoute({ card, usable: ['haiku', 'sonnet', 'opus'], kind: 'hard', surface: 'a few files', highest: 'high' });
    assert.match(hard.why, /^hard, a few files needs 0\.88, what opus\/low scores a step smaller; opus\/medium scores 0\.96 at \$2\.91 a task on the benchmarks, the cheapest of 2 that do$/);
  });
});

test("only a job that did billed work prices its route, and a worker's route is priced by workers' jobs", async () => {
  await withCard(SOURCES, async (db, { root }) => {
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    // Failed at its first request, which was logged with nothing billed: it says nothing of what the route costs.
    jobOn(db, project.slug, { model: 'haiku', effort: 'low', status: 'failed', cost: 0 });
    assert.equal(ledgerCost(db, 'worker'), null, 'no job did billed work');
    jobOn(db, project.slug, { model: 'sonnet', effort: 'low', cost: 0.4 });
    jobOn(db, project.slug, { model: 'sonnet', effort: 'low', agent: 'scout', cost: 0.02 });
    const workers = ledgerCost(db, 'worker');
    assert.deepEqual([...workers.own], [['sonnet/low', { cost: 0.4, jobs: 1 }]], "a scout's reading prices a scout's route, not a worker's");
    assert.deepEqual([...ledgerCost(db, 'scout').own], [['sonnet/low', { cost: 0.02, jobs: 1 }]]);
    const pick = pickRoute({ card: savedScorecard(), usable: ['haiku', 'sonnet', 'opus'], kind: 'mechanical', surface: 'one spot', highest: 'high', ledger: workers });
    assert.equal(`${pick.model}/${pick.effort}`, 'haiku/low', 'the job that failed for nothing does not make its route free');
  });
});

test('routes of equal cost, or any of unknown cost, go to the lower rung — the smaller model, then the lower effort — never to the higher score', async () => {
  const usable = ['haiku', 'sonnet', 'opus'];
  // The index alone: a score for each model and no cost for any.
  await withCard({ cursorbench: { error: 'answered 503' }, arena: { error: 'answered 503' }, intelligence: SOURCES.intelligence }, async (db) => {
    const card = savedScorecard();
    const mechanical = pickRoute({ card, usable, kind: 'mechanical', surface: 'one spot', highest: 'high' });
    assert.equal(`${mechanical.model}/${mechanical.effort}`, 'haiku/low');
    assert.match(mechanical.why, /haiku\/low scores 0\.00 at an unknown cost, the lowest of 9 that do$/);
    const routine = pickRoute({ card, usable, kind: 'routine', surface: 'one spot', highest: 'high' });
    assert.equal(`${routine.model}/${routine.effort}`, 'sonnet/low');
  });
  // The agent board alone scores and prices haiku only at high: its low and medium borrow that score, and cost at most as much. The
  // bound ranks after the price it was taken from, so the route the board scored runs — not a lower effort on a score it never earned.
  await withCard({ cursorbench: { error: 'answered 503' }, arena: SOURCES.arena, intelligence: { error: 'answered 503' } }, async (db) => {
    const pick = pickRoute({ card: savedScorecard(), usable, kind: 'mechanical', surface: 'one spot', highest: 'high' });
    assert.equal(`${pick.model}/${pick.effort}`, 'haiku/high', pick.why);
    assert.match(pick.why, /haiku\/high scores 0\.00 at \$0\.08 a task on the benchmarks, the cheapest of 9 that do$/);
  });
  // Every route at the same cost.
  const same = { entries: [entry('haiku', 'low', 0.3, 1), entry('sonnet', 'low', 0.4, 1), entry('opus', 'low', 0.5, 1)] };
  await withCard({ cursorbench: same, arena: { error: 'answered 503' }, intelligence: { error: 'answered 503' } }, async (db) => {
    const pick = pickRoute({ card: savedScorecard(), usable, kind: 'mechanical', surface: 'one spot', highest: 'low' });
    assert.equal(`${pick.model}/${pick.effort}`, 'haiku/low');
  });
});

test("with a ledger every route is priced per job — the benchmarks scaled to the ledger's, its own jobs where they price no route of the ledger's, or the typical job at its prices — and never by a benchmark task's cost", async () => {
  await withCard({ cursorbench: { error: 'answered 503' }, arena: SOURCES.arena, intelligence: SOURCES.intelligence }, async (db, { root }) => {
    const card = savedScorecard();
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    // Routes the board does not price: no scale can be taken from them.
    jobOn(db, project.slug, { model: 'haiku', effort: 'low', cost: 0.15 });
    jobOn(db, project.slug, { model: 'sonnet', effort: 'medium', cost: 0.9 });
    const ledger = ledgerCost(db, 'worker');
    for (const kind of ['mechanical', 'routine', 'hard', 'novel']) {
      for (const [surface, risky] of ASKS) {
        const { why } = pickRoute({ card, usable: ['haiku', 'sonnet', 'opus'], kind, surface, risky, highest: 'high', ledger });
        assert.doesNotMatch(why, /a task on the benchmarks/, why);
      }
    }
    // With no scale to be had, a route that has done jobs is priced by them.
    assert.match(pickRoute({ card, usable: ['haiku'], kind: 'mechanical', surface: 'one spot', highest: 'low', ledger }).why, /haiku\/low scores \d\.\d\d at \$0\.15 a job, by its 1 done in the ledger/);
  });
});

test('a retry on the scorecard runs on the cheapest route that scores above the attempt retried, not on the next model up the ladder', async () => {
  await withCard(SOURCES, async (db, { root }) => {
    // Cursor's models are on, and sit above haiku on the ladder; neither is on the scorecard.
    setMeta(db, 'models.state', JSON.stringify({ composer: { on: true, note: 'found 2026-11-18' }, grok: { on: true, note: 'found 2026-11-18' } }));
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    // No billed work in the ledger: the benchmarks price the routes.
    const failed = jobOn(db, project.slug, { model: 'haiku', effort: 'medium', status: 'failed' });
    routerSays(join(root, 'router-answer.json'), { kind: 'mechanical', surface: 'a few files', risky: false, reason: 'a rename across files' });
    const route = await chooseRoute(db, { agent: 'worker', project, task: 'rename the flag', title: 'rename', retryOf: failed });
    const scoreOf = (model, effort) => routeScore(savedScorecard(), model, effort, EFFORTS)?.score ?? -1;
    assert.ok(scoreOf(route.model, route.effort) > scoreOf('haiku', 'medium'), `${route.model}/${route.effort}: ${route.reason}`);
    assert.equal(`${route.model}/${route.effort}`, 'haiku/high', 'the cheapest route that does');
    assert.match(route.reason, /needs 0\.17, what haiku\/high scores a step smaller and 0\.05 more than 0\.08, what the attempt retried scores — or any more at its effort; haiku\/high scores 0\.17/);
    assert.doesNotMatch(route.reason, /policy:/, 'the ladder is not climbed as well');
  }, (root) => ({ ...routerEnv(root), CURSOR_API_KEY: 'stand-in' }));
});

test("without a scorecard the router chooses among Claude's models alone, as its rule names them, and a retry climbs Claude's ladder — whether or not Cursor's are on", async () => {
  await withCard(null, async (db, { root }) => {
    setMeta(db, 'models.state', JSON.stringify({ composer: { on: true, note: 'found 2026-11-18' }, grok: { on: true, note: 'found 2026-11-18' } }));
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    const failed = jobOn(db, project.slug, { model: 'haiku', effort: 'low', status: 'failed', cost: 0.1 });
    routerSays(join(root, 'router-answer.json'), { kind: 'mechanical', surface: 'one spot', risky: false, model: 'haiku', effort: 'low', reason: 'a rename' });
    const route = await chooseRoute(db, { agent: 'worker', project, task: 'rename the flag', title: 'rename', retryOf: failed });
    const saw = JSON.parse(readFileSync(join(root, 'router-saw.json'), 'utf8'));
    assert.deepEqual(saw.schema.properties.model.enum, ['haiku', 'sonnet', 'opus', 'fable']);
    assert.match(saw.prompt, /^models: haiku, sonnet, opus, fable$/m);
    assert.equal(`${route.model}/${route.effort}`, 'sonnet/low', "one step above haiku on Claude's ladder");
  }, (root) => ({ ...routerEnv(root), CURSOR_API_KEY: 'stand-in' }));
});

test("a source that lists only one of Sumo's models, at however many efforts, places nothing", async () => {
  await withCard({ ...SOURCES, arena: { entries: [entry('opus', 'high', 0.134, 2.12), entry('opus', 'max', 0.182, 5.65)] } }, async () => {
    assert.equal(savedScorecard().sources.arena, undefined, 'its efforts are not placed against each other as if they were models');
    assert.ok(savedScorecard().sources.cursorbench, 'the others are');
  });
});

test('a saved entry is read only while the catalog runs the model it scored: one for another version of it is passed over', async () => {
  await withCard(SOURCES, async (db) => {
    const card = savedScorecard();
    assert.ok(Object.values(card.sources).every((s) => s.entries.every((e) => e.id === modelId(e.model))), 'each entry says which model it scored');
    const index = card.sources.intelligence;
    const moved = { ...card, sources: { ...card.sources, intelligence: { ...index, entries: index.entries.map((e) => (e.model === 'opus' ? { ...e, id: 'claude-opus-5' } : e)) } } };
    assert.equal(routeScore(moved, 'opus', 'high', EFFORTS).sources, 2, "the index scored another opus: only the two sources that scored this one count");
  });
});

/** CursorBench at every effort Cursor takes, with Composer the cheapest route over the mechanical bar. */
const WITH_CURSOR = {
  cursorbench: {
    entries: [
      entry('haiku', 'low', 0.309, 0.08), entry('haiku', 'medium', 0.369, 0.17), entry('haiku', 'high', 0.423, 0.32), entry('haiku', 'xhigh', 0.443, 0.56), entry('haiku', 'max', 0.484, 1.12),
      entry('opus', 'low', 0.437, 1.17), entry('opus', 'medium', 0.525, 2.91), entry('opus', 'high', 0.56, 3.97), entry('opus', 'xhigh', 0.56, 6.98), entry('opus', 'max', 0.578, 13.43),
      entry('composer', '*', 0.4, 0.05),
      entry('grok', 'low', 0.331, 1.58), entry('grok', 'medium', 0.416, 3.49), entry('grok', 'high', 0.439, 4.69), entry('grok', 'xhigh', 0.463, 6.01),
    ],
  },
  arena: { error: 'answered 503' },
  intelligence: { error: 'answered 503' },
};
const CURSOR_ON = JSON.stringify({ composer: { on: true, note: 'found 2026-11-18' }, grok: { on: true, note: 'found 2026-11-18' } });

test("auto routes a turn or a job to Cursor's models whenever one is the cheapest route over the bar, and the next turn back to Claude's — Grok's max, sent to Cursor as its xhigh, is not a route of its own", async () => {
  await withCard(WITH_CURSOR, async (db, { root }) => {
    setMeta(db, 'models.state', CURSOR_ON);
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    const answer = join(root, 'router-answer.json');
    routerSays(answer, { kind: 'mechanical', surface: 'one spot', risky: false, reason: 'a typo' });
    const typo = await chooseChatRoute(db, { project, text: 'fix the typo in the README' });
    assert.equal(`${typo.model}/${typo.effort}`, 'composer/low', typo.reason);
    assert.match(typo.reason, /composer\/low scores \d\.\d\d at \$0\.05 a task on the benchmarks, the cheapest of \d+ that do$/);
    routerSays(answer, { kind: 'hard', surface: 'one spot', risky: false, reason: 'a bug whose cause is unknown' });
    const bug = await chooseChatRoute(db, { project, text: 'why does the retry ignore the limit?' });
    assert.ok(['haiku', 'opus'].includes(bug.model), `the next turn goes back to Claude's: ${bug.model}/${bug.effort}`);
    routerSays(answer, { kind: 'mechanical', surface: 'a few files', risky: false, reason: 'a rename' });
    const job = await chooseRoute(db, { agent: 'worker', project, task: 'rename the flag', title: 'rename' });
    assert.equal(`${job.model}/${job.effort}`, 'composer/medium', job.reason);
  }, (root) => ({ ...routerEnv(root), CURSOR_API_KEY: 'stand-in' }));
});

test("a model that takes no effort is priced by all its jobs, whatever effort they were routed at, and Grok's max by its xhigh: the same run is one route", async () => {
  await withCard(WITH_CURSOR, async (db, { root }) => {
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    for (let i = 0; i < 2; i++) jobOn(db, project.slug, { model: 'composer', effort: 'low', cost: 0.03 });
    jobOn(db, project.slug, { model: 'haiku', effort: 'medium', cost: 0.2 });
    jobOn(db, project.slug, { model: 'grok', effort: 'max', cost: 0.5 });
    const ledger = ledgerCost(db, 'worker');
    assert.deepEqual([...ledger.own.keys()].sort(), ['composer/*', 'grok/xhigh', 'haiku/medium']);
    const pick = pickRoute({ card: savedScorecard(), usable: ['haiku', 'composer', 'grok', 'opus'], kind: 'mechanical', surface: 'a few files', ledger });
    assert.equal(`${pick.model}/${pick.effort}`, 'composer/medium', pick.why);
    assert.match(pick.why, /at \$0\.03 a job, from the benchmarks scaled to the ledger's \(×0\.60\)/, 'the middle of the three runs\' ratios: three runs, not four routes');
  });
});

test('a scorecard written for another version of a model the router may pick is set aside: the router chooses by its rule until /scorecard writes it again', async () => {
  await withCard(SOURCES, async (db, { root }) => {
    // The catalog has since moved sonnet on: what the sources said of the old one is not what they would say of this one.
    const card = savedScorecard();
    for (const source of Object.values(card.sources)) for (const e of source.entries) if (e.model === 'sonnet') e.id = 'claude-sonnet-5';
    writeFileSync(paths().scorecard, JSON.stringify(card));
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    routerSays(join(root, 'router-answer.json'), { kind: 'routine', surface: 'one spot', risky: false, model: 'sonnet', effort: 'low', reason: 'a fix' });
    const route = await chooseRoute(db, { agent: 'worker', project, task: 'fix the flag', title: 'fix' });
    assert.equal(`${route.model}/${route.effort}`, 'sonnet/low', 'sonnet is not left out of routing for want of a score');
    assert.equal(route.reason, 'router: a fix; scorecard set aside (it scores another version of sonnet): by the rule', 'and the route says so');
    assert.ok(scorecardLines(db, EFFORTS, { aside: routingBy(db, ['haiku', 'sonnet', 'opus']).aside }).includes("  set aside: it scores another version of sonnet — jobs and auto are routed by the router's rule until sumo scorecard write, or /scorecard in a chat, writes it again"), 'so does sumo models, over the table it still draws');
    assert.ok(JSON.parse(readFileSync(join(root, 'router-saw.json'), 'utf8')).schema.properties.model, 'the router was asked to choose');
  }, routerEnv);
});

test('setup writes no scorecard and says who will, and sumo models and sumo scorecard show the one that was written', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  const none = s.sumo(['models']);
  const NONE = /^scorecard: none written — jobs and auto are routed by the router's rule, over Claude's models alone; sumo scorecard write, or \/scorecard in a chat, has the strongest Claude model on read the benchmarks and write one$/m;
  assert.match(none.out, NONE, none.out);
  assert.match(s.sumo(['scorecard']).out, NONE, 'the same line, by its own command');
  const first = s.sumo(['setup', '--bin-dir', binDir, '--no-model']);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /^scorecard none written — the next chat has the strongest Claude model on write it, in the background, or now: sumo scorecard write; until then routing goes by its rule$/m, first.out);
  s.page(['config', 'route.scorecard', 'off']);
  assert.match(s.sumo(['setup', '--bin-dir', binDir]).out, /^scorecard none written — sumo scorecard write, or \/scorecard in a chat, has the strongest Claude model on write it; until then routing goes by its rule$/m, 'with the switch off, no chat is promised to');

  writeFileSync(join(s.home, 'scorecard.json'), JSON.stringify(cardFile(SOURCES)));
  const listed = s.sumo(['models']).out;
  assert.match(listed, /^scorecard: written 2026-11-18 \(\d+ days ago\) by fable\/max from cursorbench; arena; intelligence$/m, listed);
  assert.doesNotMatch(listed, /set aside/, 'read by routing: nothing to say');
  assert.match(listed, /^ {2}a score is where a model falls among haiku, sonnet, opus, fable, composer, grok, 0 to 1, averaged over the sources; a cost is one task's on cursorbench$/m);
  assert.match(listed, /^ {2}opus {3}low \d\.\d\d \$1\.17 · medium \d\.\d\d \$2\.91 · high 1\.00 \$3\.97 · xhigh 1\.00 · max 1\.00$/m, 'an effort no source prices has no cost');
  assert.match(listed, /^ {2}fable {2}not listed by any source$/m);
  assert.doesNotMatch(listed, /^ {2}composer /m, 'a model switched off — Cursor\'s, before Discover — is not on it');
  assert.equal(s.sumo(['scorecard']).out, listed.slice(listed.indexOf('scorecard: ')), 'sumo scorecard prints the scorecard alone');
  const again = s.sumo(['setup', '--bin-dir', binDir, '--no-model']);
  assert.match(again.out, /^scorecard written 2026-11-18 — sumo scorecard write, or \/scorecard in a chat, writes it again$/m, again.out);
});

test('Discover on the settings page asks Anthropic and Cursor, then fetches list prices for the models they listed, and says all three — the scorecard is not touched', async () => {
  await withHome(freshHome(), {}, async () => {
    const found = { ok: true, found: ['haiku', 'sonnet', 'opus', 'fable'], missing: [], errors: {}, more: ['claude-opus-4-8'], cannot: ['claude-haiku-4-5-20251001'] };
    const order = [];
    const answered = (what, value) => async () => {
      order.push(`${what} asked`);
      await new Promise((r) => setTimeout(r, 5));
      order.push(`${what} answered`);
      return value;
    };
    const fromCursor = { ok: true, found: ['composer', 'cursor/gpt-5.5'], refused: ['cursor/gpt-5.6-sol', 'cursor/gemini-3.1-pro'], cannot: [], errors: {}, missing: ['grok'] };
    const page = settingsPage({ claude: () => [], discover: answered('anthropic', found), cursor: answered('cursor', fromCursor), prices: answered('prices', { ok: true, priced: 7 }) });
    const screen = () => page.lines({ columns: 400, rows: 60 }).map((l) => l.map(([t]) => t).join('')).join('\n');
    page.key('up');
    for (let i = 0; i < 60 && !/› Discover\s/.test(screen()); i++) page.key('down');
    page.key('enter');
    // Three answers, each a timer away: waited for until said, not for a fixed while — a loaded machine took longer.
    for (const end = Date.now() + 10_000; Date.now() < end && !/list prices for 7 models/.test(screen()); ) await new Promise((r) => setTimeout(r, 10));
    assert.match(screen(), /found: haiku, sonnet, opus, fable, claude-opus-4-8 — listed, but Sumo cannot run them, off: claude-haiku-4-5-20251001 — Cursor: runs composer, cursor\/gpt-5\.5 — 2 refused for this key, off — not found, turned off: grok — list prices for 7 models/);
    assert.deepEqual(order.slice(-2), ['prices asked', 'prices answered'], 'the prices are read once both lists are in');
    assert.deepEqual(order.slice(0, 2).sort(), ['anthropic asked', 'cursor asked'], 'Anthropic and Cursor are asked together');
    assert.equal(existsSync(paths().scorecard), false, 'no scorecard is written');
    page.key('escape');
  });
});

test('/scorecard in the chat draws the writer\'s calls as steps, then what it said and the saved scores as a table; the conversation is told nothing', async () => {
  await withHome(freshHome(), { TERM: 'xterm-256color', NO_COLOR: '', SUMO_AGENTS_MODEL_CMD: '' }, async () => {
    const db = openDb();
    try {
      const events = new EventEmitter();
      const { send, seen } = canned([
        reply('tool_use', [writeCall('w1', [CURSORBENCH, { name: 'Artificial Analysis Intelligence Index', url: 'https://artificialanalysis.ai', entries: [{ model: 'opus', effort: '*', score: 59.1, as: 'Claude Opus 5.5' }, { model: 'sonnet', effort: '*', score: 54.5, as: 'Claude Sonnet 5.5' }] }])]),
        reply('end_turn', [{ type: 'text', text: 'Two sources gave scores; fable has none yet.' }]),
      ]);
      const session = createChat(db, { model: 'opus', effort: 'high', cwd: tmpdir(), send, out: (t) => events.emit('text', t), watch: (e) => events.emit(e.type, e), now: () => '2026-11-18T12:00:00.000Z' });
      const tty = fakeTty({ columns: 120 });
      const ui = runUi({ session, events, stdin: tty.stdin, stdout: tty.stdout, messages: ['Working'], cwd: '/work/here', logo: [], debug: true, progress: false });
      try {
        await tty.type('/scorecard', '\r');
        for (const end = Date.now() + 10_000; Date.now() < end && !/Saved: written/.test(tty.screen()); ) await new Promise((r) => setTimeout(r, 10));
        const screen = tty.screen();
        assert.match(screen, /write_scorecard/, screen);
        assert.match(screen, /written: 2 sources/);
        assert.match(screen, /scorecard written by fable\/max from CursorBench, via Epoch AI; Artificial Analysis Intelligence Index — \$\d/);
        assert.match(screen, /Two sources gave scores; fable has none yet\./);
        assert.match(screen, /Saved: written 2026-11-18 by fable\/max from /);
        assert.match(screen, /opus\s+│\s+\d\.\d\d\s+│/, 'the scores as a table');
        assert.equal(seen.length, 2, 'the writer\'s two requests, and no other');
        assert.doesNotMatch(JSON.stringify(session.params.messages), /CursorBench|scorecard/, 'nothing of it went into the conversation');
        await tty.type('\x04');
      } finally {
        ui.unmount();
      }
    } finally {
      db.close();
    }
  });
});

test('when no route clears the bar and the best scored has no price, the pick is still made and says so, never a crash', () => {
  const entry = (model, score) => ({ model, effort: '*', score, cost: null, place: score, id: modelId(model) });
  const card = { sources: { intelligence: { at: 'x', entries: [entry('haiku', 0), entry('sonnet', 0.5), entry('opus', 1)] } } };
  const picked = pickRoute({ card, usable: ['haiku', 'sonnet'], kind: 'novel', surface: 'one spot' });
  assert.equal(picked.model, 'sonnet');
  assert.match(picked.why, /none does, and sonnet\/\w+ scores best/);
});

test("modelgrep's list prices price every name Sumo runs a model by, and the models Sumo's own list does not", () => {
  const models = ['haiku', 'opus', 'cursor/claude-opus-5-5', 'cursor/gpt-5.5'];
  const rows = [
    { id: 'anthropic/claude-opus-5.5', pricing: { input: 4, output: 20, cache_read: 0.2 } },
    { id: 'openai/gpt-5.5', pricing: { input: 1.25, output: 10 } },
    { id: 'anthropic/claude-haiku-5.5', pricing: { input: 0, output: 0 } },
  ];
  assert.deepEqual(pricesFrom(rows, models), {
    opus: { input: 4, output: 20, cacheRead: 0.05 },
    'cursor/claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.05 },
    'cursor/gpt-5.5': { input: 1.25, output: 10, cacheRead: 1 },
  }, 'a cache read as a share of input, the whole input where none is listed; no price at zero');
});

test('a route the benchmarks do not price ranks after every one they do: an unknown cost is not taken for a low one, nor does it switch the prices off', async () => {
  // Grok is the lower rung (cheaper by the token) and dearer by the task; Fable's low effort has no cost listed.
  const sources = { cursorbench: { entries: [entry('haiku', 'low', 0.5, 0.08), entry('grok', 'low', 0.6, 3.49), entry('sonnet', 'low', 0.7, 0.37), entry('fable', 'low', 0.8), entry('fable', 'high', 0.9, 9.08)] } };
  await withCard(sources, async (db) => {
    const card = savedScorecard();
    const pick = pickRoute({ card, usable: ['grok', 'sonnet', 'fable'], kind: 'mechanical', surface: 'one spot', highest: 'high' });
    assert.equal(`${pick.model}/${pick.effort}`, 'sonnet/low', 'the cheapest priced route, not the lowest rung of all');
    assert.match(pick.why, /sonnet\/low scores [\d.]+ at \$0\.37 a task on the benchmarks, the cheapest priced of 9 that do$/, 'the efforts the board lists no cost for are said to be unpriced');
    const unpricedOnly = pickRoute({ card, usable: ['fable'], kind: 'mechanical', surface: 'one spot', highest: 'low' });
    assert.match(unpricedOnly.why, /fable\/low scores [\d.]+ at an unknown cost, the lowest of 1 that do$/, 'with nothing priced, the lowest rung, said so');
  });
});

test('a model switched off leaves the scorecard: it is not shown or weighed, no other model\'s place moves, and it is back when switched on — with nothing written again', async () => {
  await withCard(SOURCES, async (db) => {
    const score = (model, effort) => routeScore(activeScorecard(db), model, effort, EFFORTS)?.score;
    const sonnetWithAll = score('sonnet', 'low');
    setModel(db, 'haiku', false, '2026-11-18T12:00:00.000Z');
    assert.equal(score('haiku', 'low'), undefined, 'haiku is not on the scorecard while it is off');
    assert.equal(score('sonnet', 'low'), sonnetWithAll, 'sonnet keeps its place');
    const lines = scorecardLines(db, EFFORTS);
    assert.equal(lines.some((l) => /^ {2}haiku /.test(l)), false, 'sumo models leaves it out');
    assert.ok(lines.some((l) => /^ {2}sonnet /.test(l)));
    const report = scorecardReport(db, { ok: true, by: 'fable/max', usd: 0.4, card: savedScorecard() }, EFFORTS);
    assert.match(report, /^\| sonnet \|/m);
    assert.doesNotMatch(report, /^\| haiku \|/m, '/scorecard leaves it out too');
    const pick = pickRoute({ card: activeScorecard(db), usable: ['haiku', 'sonnet', 'opus'], kind: 'mechanical', surface: 'one spot', highest: 'high' });
    assert.notEqual(pick.model, 'haiku', 'not weighed even when asked for');
    setModel(db, 'haiku', true, '2026-11-18T12:00:00.000Z');
    assert.equal(typeof score('haiku', 'low'), 'number', 'switched on again, it is back');
    assert.equal(savedScorecard().sources.cursorbench.entries.some((e) => e.model === 'haiku'), true, 'what was written is kept whole');
  });
});

test('every model is placed on the ruler of the six Sumo names: dozens more listed move none of their places, and one between two of them falls between their places', async () => {
  const six = [entry('haiku', 'low', 0.3, 0.08), entry('sonnet', 'low', 0.4, 0.37), entry('opus', 'low', 0.5, 1.17)];
  const older = Array.from({ length: 20 }, (_, i) => entry(`claude-old-${i}`, 'low', 0.1 + i * 0.005, 0.5));
  const placesOf = async (entries) => {
    let card;
    await withCard({ cursorbench: { entries } }, async (db) => {
      card = savedScorecard();
    });
    return (model) => routeScore(card, model, 'low', EFFORTS).score;
  };
  const alone = await placesOf(six);
  const among = await placesOf([...six, entry('claude-between', 'low', 0.45, 0.9), ...older]);
  assert.equal(among('sonnet'), alone('sonnet'), 'twenty weaker models do not lift sonnet');
  assert.equal(among('sonnet'), 0.5);
  assert.equal(among('claude-between'), 0.75, 'halfway between sonnet and opus');
  assert.equal(among('claude-old-0'), 0, 'below the ruler is its bottom');
});

test('a route of a Cursor model is avoided by its whole name, and a retry steps past the same model through the other lane', async () => {
  const sources = { cursorbench: { entries: [entry('haiku', 'low', 0.3, 0.08), entry('sonnet', 'low', 0.5, 0.37), entry('cursor/gpt-5.5', 'low', 0.45, 0.2), entry('opus', 'low', 0.6, 1.17)] } };
  await withCard(sources, async (db) => {
    const card = savedScorecard();
    const usable = ['haiku', 'sonnet', 'cursor/gpt-5.5', 'opus'];
    const first = pickRoute({ card, usable, kind: 'routine', surface: 'one spot', highest: 'low' });
    assert.equal(`${first.model}/${first.effort}`, 'cursor/gpt-5.5/low');
    const avoided = pickRoute({ card, usable, kind: 'routine', surface: 'one spot', highest: 'low', avoid: ['cursor/gpt-5.5/low'] });
    assert.equal(`${avoided.model}/${avoided.effort}`, 'sonnet/low', 'avoided by its whole name, slash and all');
  });
  const retried = routePolicy({ agent: 'worker', routed: { model: 'sonnet', effort: 'medium' }, retryOf: { id: 3, model: 'sonnet', effort: 'medium', status: 'failed' }, usable: ['haiku', 'sonnet', 'cursor/claude-sonnet-5-5', 'opus'] });
  assert.equal(retried.model, 'opus', 'the same model through Cursor is no step above it');
  const scout = routePolicy({ agent: 'scout', routed: { model: 'cursor/claude-haiku-5-5', effort: 'low' }, usable: ['cursor/claude-haiku-5-5', 'sonnet'] });
  assert.deepEqual([scout.model, scout.effort], ['sonnet', 'low'], 'the rules for a model hold for it through Cursor');
});

// The audit of Nov 29 2026: each of these was shown going wrong on the owner's own scorecard and ledger.

test('a job that failed makes its route dearer, never cheaper — in this project and every other: a run is priced at all its finished jobs spent over the ones it got done, and a run that got none done has no price of its own', async () => {
  await withCard(SOURCES, async (db, { root }) => {
    for (const dir of ['a', 'b']) mkdirSync(join(root, dir));
    const { project: a } = addProject(db, join(root, 'a'), { slug: 'alpha', now: '2026-11-18T12:00:00.000Z' });
    const { project: b } = addProject(db, join(root, 'b'), { slug: 'beta', now: '2026-11-18T12:00:00.000Z' });
    for (let i = 0; i < 4; i++) jobOn(db, a.slug, { model: 'sonnet', effort: 'high', cost: 1.2 });
    routerSays(join(root, 'router-answer.json'), { kind: 'routine', surface: 'many interacting parts', risky: false, reason: 'a feature' });
    const before = await chooseRoute(db, { agent: 'worker', project: b, task: 'x', title: 'x' });
    assert.equal(`${before.model}/${before.effort}`, 'sonnet/high', before.reason);
    // One worker on opus at high effort dies two cents in, in the other project.
    jobOn(db, a.slug, { model: 'opus', effort: 'high', status: 'failed', cost: 0.02 });
    const ledger = ledgerCost(db, 'worker');
    assert.deepEqual([...ledger.own.keys()], ['sonnet/high'], 'opus at high effort has got no job done: no price of its own');
    const after = await chooseRoute(db, { agent: 'worker', project: b, task: 'x', title: 'x' });
    assert.equal(`${after.model}/${after.effort}`, 'sonnet/high', `not opus at high effort at two cents a job: ${after.reason}`);
    assert.match(after.reason, /sonnet\/high scores \d\.\d\d at \$1\.20 a job, from the benchmarks scaled to the ledger's \(×1\.0\)/, 'the scale is still sonnet\'s four jobs: a run with none done says nothing of it');
    // A failure on a run that does get jobs done is what those jobs cost.
    jobOn(db, a.slug, { model: 'sonnet', effort: 'high', status: 'failed', cost: 0.8 });
    assert.ok(Math.abs(ledgerCost(db, 'worker').own.get('sonnet/high').cost - 1.4) < 1e-9, '$5.60 spent, four done');
  }, routerEnv);
});

test("a benchmark's costs are read from one source — the one that prices the most routes — so the order the sources were written in changes no pick, and no route is cheapest by another board's dollar", async () => {
  const asks = ['mechanical', 'routine', 'hard', 'novel'].flatMap((kind) => ASKS.map(([surface, risky]) => ({ kind, surface, risky })));
  const usable = ['haiku', 'sonnet', 'opus'];
  const picks = async (sources) => {
    let out;
    await withCard(sources, async () => {
      out = asks.map((ask) => pickRoute({ card: savedScorecard(), usable, highest: 'high', ...ask })).map((p) => `${p.model}/${p.effort}`);
    });
    return out;
  };
  const forward = await picks(SOURCES);
  const backward = await picks({ intelligence: SOURCES.intelligence, arena: SOURCES.arena, cursorbench: SOURCES.cursorbench });
  assert.deepEqual(backward, forward);
  // One board prices a single route, in its own cheap dollar; the other prices three.
  const cheap = { entries: [entry('haiku', '*', 10), entry('sonnet', 'high', 50, 0.05), entry('opus', 'high', 60)] };
  const dear = { entries: [entry('haiku', 'high', 10, 3), entry('sonnet', 'high', 50, 9), entry('opus', 'high', 60, 12)] };
  await withCard({ cheap, dear }, async () => {
    const card = savedScorecard();
    assert.equal(costSource(['haiku', 'sonnet', 'opus'].map((m) => routeScore(card, m, 'high', EFFORTS))), 'dear');
    const pick = pickRoute({ card, usable: ['sonnet', 'opus'], kind: 'mechanical', surface: 'many interacting parts' });
    assert.match(pick.why, /sonnet\/high scores \d\.\d\d at \$9\.00 a task on the benchmarks/, 'priced on the board that prices opus too, not at five cents against its twelve dollars');
  });
});

/** One board with fable on it, below opus at every effort: a worker's first attempt may not start there while opus is on. */
const WITH_FABLE = {
  cursorbench: {
    entries: [
      ...SOURCES.cursorbench.entries,
      entry('fable', 'low', 0.4, 5.44), entry('fable', 'medium', 0.41, 7.05), entry('fable', 'high', 0.43, 9.08),
    ],
  },
};

test("a route the project's record is against is passed over only while another clears the bar: the bar is a requirement, the record a preference — so a larger ask never scores lower, and the policy has no first attempt to move back", async () => {
  await withCard(WITH_FABLE, async (db, { root }) => {
    const card = savedScorecard();
    const usable = ['opus', 'fable'];
    const scoreOf = (p) => routeScore(card, p.model, p.effort, EFFORTS).score;
    for (const models of [usable, ['sonnet', ...usable]]) {
      for (const avoid of ['opus/high', 'opus/medium', 'sonnet/high', 'fable/high']) {
        for (const kind of ['mechanical', 'routine', 'hard', 'novel']) {
          const picks = ASKS.map(([surface, risky]) => pickRoute({ card, usable: models, kind, surface, risky, highest: 'high', avoid: [avoid] }));
          for (const [easier, harder] of [[0, 1], [2, 3], [4, 5], [0, 2], [2, 4], [1, 3], [3, 5]]) {
            assert.ok(scoreOf(picks[harder]) >= scoreOf(picks[easier]), `against ${avoid}, ${kind}: ${picks[harder].why} — after — ${picks[easier].why}`);
          }
        }
      }
    }
    // Opus at medium effort was picked a step smaller; of the routes at high, only opus scores as much — fable, the one the record is not against, does not.
    const many = pickRoute({ card, usable, kind: 'hard', surface: 'many interacting parts', highest: 'high', avoid: ['opus/high'] });
    assert.equal(`${many.model}/${many.effort}`, 'opus/high', 'the one route over the bar, record or no record');
    assert.match(many.why, /opus\/high scores \d\.\d\d at \$3\.97 a task on the benchmarks, the cheapest of 1 that do — this project's record is against it, and no other route does$/);

    // End to end: where a first attempt may not start is out of the pool, so the policy moves nothing after the pick.
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    for (const off of ['haiku', 'sonnet']) setModel(db, off, false, '2026-11-18T12:00:00.000Z');
    jobOn(db, project.slug, { model: 'opus', effort: 'high', status: 'failed' });
    routerSays(join(root, 'router-answer.json'), { kind: 'hard', surface: 'many interacting parts', risky: false, reason: 'a design' });
    const route = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 'x' });
    assert.equal(`${route.model}/${route.effort}`, 'opus/high');
    assert.doesNotMatch(route.reason, /policy:|fable/, route.reason);
    assert.match(route.reason, /this project's record is against it, and no other route does$/);
  }, routerEnv);
});

test("a route's record is its last five jobs as that agent: a scout's failure is nothing against a worker on the route, and jobs done since outweigh an old failure", async () => {
  await withCard(SOURCES, async (db, { root }) => {
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    routerSays(join(root, 'router-answer.json'), { kind: 'routine', surface: 'one spot', risky: false, reason: 'a fix' });
    const worker = async () => {
      const r = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 'x' });
      return `${r.model}/${r.effort}`;
    };
    assert.equal(await worker(), 'sonnet/low');
    jobOn(db, project.slug, { model: 'sonnet', effort: 'low', status: 'failed', agent: 'scout' });
    assert.equal(await worker(), 'sonnet/low', "a scout's failed read is not a worker's record");
    jobOn(db, project.slug, { model: 'sonnet', effort: 'low', status: 'failed' });
    assert.notEqual(await worker(), 'sonnet/low', 'a worker failed there: passed over while another route clears the bar');
    for (let i = 0; i < 2; i++) jobOn(db, project.slug, { model: 'sonnet', effort: 'low' });
    assert.equal(await worker(), 'sonnet/low', 'two done since: the record is no longer against it');
    // Five failures, then five done: the failures are out of the record.
    for (let i = 0; i < 5; i++) jobOn(db, project.slug, { model: 'sonnet', effort: 'low', status: 'failed' });
    assert.notEqual(await worker(), 'sonnet/low');
    for (let i = 0; i < 5; i++) jobOn(db, project.slug, { model: 'sonnet', effort: 'low' });
    assert.equal(await worker(), 'sonnet/low');
  }, routerEnv);
});

test('a model a source scores only at high effort is not run at low on that score: a price that is only a bound ranks after the price it was taken from', async () => {
  const bench = { entries: [entry('haiku', 'high', 10, 0.1), entry('sonnet', 'high', 50, 1), entry('opus', 'high', 60, 4), entry('opus', 'low', 30, 1.2)] };
  await withCard({ bench }, async () => {
    const pick = pickRoute({ card: savedScorecard(), usable: ['sonnet', 'opus'], kind: 'hard', surface: 'one spot' });
    assert.equal(`${pick.model}/${pick.effort}`, 'sonnet/high', pick.why);
    assert.match(pick.why, /sonnet\/high scores 0\.67 at \$1\.00 a task on the benchmarks, the cheapest/);
  });
});

test("with only Cursor's models on and a scorecard saved, a turn on auto is routed like a job is: sorting, the router names no model", async () => {
  await withCard(WITH_CURSOR, async (db, { root }) => {
    setMeta(db, 'models.state', JSON.stringify(Object.fromEntries(['haiku', 'sonnet', 'opus', 'fable', 'composer', 'grok'].map((m) => [m, { on: ['composer', 'grok'].includes(m), note: 'set 2026-11-18' }]))));
    routerSays(join(root, 'router-answer.json'), { kind: 'mechanical', surface: 'one spot', risky: false, reason: 'a typo' });
    // Sorting is asked of a Claude model, and none is on: the turn is routed all the same, unsorted, over Cursor's models, and says so.
    const unsorted = await chooseChatRoute(db, { project: null, text: 'fix the typo in the README heading' });
    assert.ok(['composer', 'grok'].includes(unsorted.model), unsorted.reason);
    assert.match(unsorted.reason, /^not sorted — no Claude model is on — turn one on under API models, on the settings page \(sumo config\): taken as routine, in a few files; scorecard: routine, a few files needs /);
    assert.equal(existsSync(join(root, 'router-saw.json')), false, 'nobody was asked');
    sorterOn(db);
    const turn = await chooseChatRoute(db, { project: null, text: 'fix the typo in the README heading' });
    assert.equal(`${turn.model}/${turn.effort}`, 'composer/low', turn.reason);
    assert.equal(JSON.parse(readFileSync(join(root, 'router-saw.json'), 'utf8')).model, 'claude-sorter-1', 'the one model that can take the question sorts; the route is Cursor\'s');
  }, (root) => ({ ...routerEnv(root), CURSOR_API_KEY: 'stand-in' }));
});

test('a retry needs a real gain: a route two hundredths above the attempt retried is the same attempt again — it takes 0.05 more, or a stronger model at the same effort', async () => {
  // Twenty-five routes in the order they score, a dollar dearer each: one step up the ruler is 0.042.
  const order = ['haiku/low', 'haiku/medium', 'haiku/high', 'haiku/xhigh', 'haiku/max', 'sonnet/low', 'sonnet/medium', 'sonnet/high', 'grok/low', 'grok/medium', 'grok/high', 'grok/xhigh', 'composer/*',
    'fable/low', 'fable/medium', 'sonnet/xhigh', 'opus/low', 'opus/medium', 'opus/high', 'sonnet/max', 'fable/high', 'fable/xhigh', 'opus/xhigh', 'fable/max', 'opus/max'];
  const bench = { entries: order.map((route, i) => entry(...route.split('/'), i, i + 1)) };
  await withCard({ bench }, async () => {
    const card = savedScorecard();
    const failed = { score: routeScore(card, 'opus', 'high', EFFORTS).score, effort: 'high' };
    const retry = (usable) => pickRoute({ card, usable, kind: 'mechanical', surface: 'one spot', avoid: ['opus/high'], above: failed });
    const both = retry(['sonnet', 'opus']);
    assert.equal(`${both.model}/${both.effort}`, 'opus/xhigh', `not sonnet at max, one step up and cheaper: ${both.why}`);
    assert.equal(both.climbed, true);
    assert.match(both.why, /and 0\.05 more than 0\.75, what the attempt retried scores — or any more at its effort; opus\/xhigh scores 0\.92/);
    const withFable = retry(['sonnet', 'opus', 'fable']);
    assert.equal(`${withFable.model}/${withFable.effort}`, 'fable/high', 'a model that scores more at the same effort is a step up, by however little');
    assert.equal(retry(['sonnet']).climbed, false, 'no route of sonnet is a real gain: the policy steps up the ladder instead');
  });
});

test("sumo models shows a model only at the efforts it takes — Grok has no max, Composer one cell — says how old the scorecard is, and that one fetched before 0.8.2 is not read", async () => {
  await withCard(WITH_CURSOR, async (db) => {
    setMeta(db, 'models.state', CURSOR_ON);
    const lines = scorecardLines(db, EFFORTS, { now: '2026-11-29T09:00:00.000Z' });
    assert.equal(lines[0], 'scorecard: written 2026-11-18 (10 days ago) by fable/max from cursorbench');
    const row = (model) => lines.find((l) => l.startsWith(`  ${model} `)).trim().replace(/ +/g, ' ');
    assert.match(row('grok'), /^grok low \d\.\d\d \$1\.58 · medium \d\.\d\d \$3\.49 · high \d\.\d\d \$4\.69 · xhigh \d\.\d\d \$6\.01$/, 'its max is its xhigh said again');
    assert.match(row('composer'), /^composer any effort \d\.\d\d \$0\.05$/, 'not the same cell five times');
    assert.match(row('opus'), / · max \d\.\d\d \$13\.43$/);
    const report = scorecardReport(db, { ok: true, by: 'fable/max', usd: 0.4, card: savedScorecard() }, EFFORTS);
    assert.match(report, /^\| grok \|.*\| — \|$/m, 'the table keeps its columns: a dash under max');
  }, () => ({ CURSOR_API_KEY: 'stand-in' }));
  await withCard(null, async (db) => {
    assert.match(scorecardLines(db, EFFORTS)[0], /^scorecard: none written — jobs and auto are routed by the router's rule, .* write one$/);
    assert.match(scorecardLines(db, EFFORTS, { legacy: true })[0], / write one \(the one fetched before 0\.8\.2 is not read\)$/);
  });
});

/** A listing with two models that stop short of Sumo's top efforts: GPT through Cursor takes none above high, Sonnet 4.6 has no xhigh. Each has a list price. */
const listShort = (db) => {
  setMeta(db, 'models.listed', JSON.stringify({
    claude: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high', 'max'] }],
    cursor: [{ id: 'gpt-5.5', label: 'GPT-5.5', base: [], efforts: ['low', 'medium', 'high'], at: { low: [], medium: [], high: [] } }],
  }));
  setMeta(db, 'models.prices', JSON.stringify({ 'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.1 }, 'cursor/gpt-5.5': { input: 1.25, output: 10, cacheRead: 0.1 } }));
  // Read again, as every lookup with no database at hand reads it.
  allModels(db);
};
/** Switches on exactly `on`, of every model known. */
const onlyOn = (db, on) => {
  for (const m of allModels(db)) setModel(db, m, on.includes(m), '2026-11-18T12:00:00.000Z');
};

test('a model that stops below the effort the work asks for is routed at its top effort: with only such models on, a risky turn and a retry still get a route with a model in it', async () => {
  const bench = { entries: [entry('haiku', '*', 30), entry('sonnet', '*', 50), entry('opus', '*', 60), entry('cursor/gpt-5.5', 'low', 52, 0.4), entry('cursor/gpt-5.5', 'high', 58, 0.9)] };
  await withCard({ bench }, async (db, { root }) => {
    listShort(db);
    onlyOn(db, ['cursor/gpt-5.5']);
    sorterOn(db);
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    // Hard, risky, many interacting parts asks for xhigh: GPT takes high at most.
    routerSays(join(root, 'router-answer.json'), { kind: 'hard', surface: 'many interacting parts', risky: true, reason: 'touches auth' });
    const chat = await chooseChatRoute(db, { project, text: 'rewrite the token refresh across the services, carefully please' });
    assert.deepEqual({ model: chat.model, effort: chat.effort }, { model: 'cursor/gpt-5.5', effort: 'high' });
    assert.match(chat.reason, /^touches auth; scorecard: hard, risky, many interacting parts needs /);
    const failed = jobOn(db, project.slug, { model: 'cursor/gpt-5.5', effort: 'high', status: 'failed' });
    const retry = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: failed });
    assert.equal(`${retry.model}/${retry.effort}`, 'cursor/gpt-5.5/high', 'nothing is above it: its top effort again, never an effort it does not take');
    assert.doesNotMatch(retry.reason, /undefined|null/);
    assert.match(retry.reason, /; scorecard: /);
  }, (root) => ({ ...routerEnv(root), CURSOR_API_KEY: 'stand-in' }));
});

test("a retry that scores well above the attempt retried has climbed, though no route clears the kind's bar: the policy does not send it back up the ladder to the model that failed", async () => {
  // Opus is off but still on the ruler; fable, the dearest model on, scores below sonnet.
  const bench = { entries: [entry('haiku', 'low', 20, 0.1), entry('haiku', 'high', 30, 0.3), entry('sonnet', 'low', 50, 0.4), entry('sonnet', 'high', 68, 1.2), entry('sonnet', 'max', 70, 2.5),
    entry('opus', 'low', 90, 2), entry('opus', 'medium', 92, 3), entry('opus', 'high', 94, 4), entry('opus', 'xhigh', 96, 5), entry('opus', 'max', 100, 6), entry('fable', 'medium', 45, 5), entry('fable', 'high', 47, 8), entry('fable', 'max', 48, 12)] };
  await withCard({ bench }, async (db, { root }) => {
    setModel(db, 'opus', false, '2026-11-18T12:00:00.000Z');
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    const failed = jobOn(db, project.slug, { model: 'fable', effort: 'medium', status: 'failed' });
    routerSays(join(root, 'router-answer.json'), { kind: 'novel', surface: 'one spot', risky: false, reason: 'a new algorithm' });
    const route = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: failed });
    assert.equal(`${route.model}/${route.effort}`, 'sonnet/max', route.reason);
    assert.match(route.reason, /none does, and sonnet\/max scores best at 0\.58$/, 'the best route there is, and no policy after it');
    // Of the routes under the bar, one that climbs is taken before a better-scored one that does not — and says it climbed.
    const card = activeScorecard(db);
    const pick = pickRoute({ card, usable: ['haiku', 'sonnet', 'fable'], kind: 'novel', surface: 'one spot', above: { score: routeScore(card, 'sonnet', 'max', EFFORTS).score, effort: 'max' } });
    assert.equal(pick.climbed, false, 'nothing scores above sonnet at max: the policy steps up the ladder, as before');
  }, routerEnv);
});

test("with a scorecard a reviewer needs at least what the judged job's route scores, and is not moved to its dearer model when that one scores less", async () => {
  const bench = { entries: [entry('haiku', 'low', 20, 0.1), entry('haiku', 'high', 30, 0.3), entry('sonnet', 'low', 50, 0.4), entry('sonnet', 'high', 68, 1.2), entry('opus', 'low', 80, 1.2), entry('opus', 'medium', 90, 2.9), entry('opus', 'high', 100, 4),
    entry('fable', 'low', 60, 5), entry('fable', 'medium', 70, 8), entry('fable', 'high', 75, 12)] };
  await withCard({ bench }, async (db, { root }) => {
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    const work = jobOn(db, project.slug, { model: 'fable', effort: 'medium' });
    // Mechanical work in one spot would go to haiku: the judged job's route, at 0.56, is the bar.
    routerSays(join(root, 'router-answer.json'), { kind: 'mechanical', surface: 'one spot', risky: false, reason: 'a small review' });
    const route = await chooseRoute(db, { agent: 'reviewer', project, task: 'x', title: 'review', reviews: work });
    assert.equal(`${route.model}/${route.effort}`, 'opus/medium', route.reason);
    assert.match(route.reason, /scorecard: mechanical, one spot needs 0\.56, what the job it judges scores; opus\/medium scores 0\.89 at \$2\.90 a task on the benchmarks, the cheapest of 4 that do$/, 'picked at medium effort or above: nothing is moved after the pick');
    assert.doesNotMatch(route.reason, /at least as strong/);
  }, routerEnv);
});

test("a run's record is read over the run, whatever effort its jobs were labelled with: one failed Composer job at high does not outweigh ten done at low", async () => {
  const bench = { entries: [entry('haiku', '*', 10, 0.1), entry('composer', '*', 50, 0.2), entry('sonnet', '*', 60, 1), entry('opus', '*', 100, 4)] };
  await withCard({ bench }, async (db, { root }) => {
    setMeta(db, 'models.state', CURSOR_ON);
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    routerSays(join(root, 'router-answer.json'), { kind: 'routine', surface: 'one spot', risky: false, reason: 'a small fix' });
    const pick = async () => { const r = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't' }); return `${r.model}/${r.effort}`; };
    assert.equal(await pick(), 'composer/low');
    for (let i = 0; i < 5; i += 1) jobOn(db, project.slug, { model: 'composer', effort: 'low' });
    jobOn(db, project.slug, { model: 'composer', effort: 'high', status: 'failed' });
    for (let i = 0; i < 5; i += 1) jobOn(db, project.slug, { model: 'composer', effort: 'low' });
    assert.equal(await pick(), 'composer/low', 'Composer takes no effort: low and high are one run, and its last five jobs are done');
    for (const effort of ['medium', 'high', 'medium']) jobOn(db, project.slug, { model: 'composer', effort, status: 'failed' });
    assert.equal(await pick(), 'sonnet/low', 'three of its last five failed, under whatever label');
  }, (root) => ({ ...routerEnv(root), CURSOR_API_KEY: 'stand-in' }));
});

test('a retry on the top model steps to the next effort that model takes — Sonnet 4.6, with no xhigh, goes from high to max, not to high again', async () => {
  await withCard(null, async (db) => {
    listShort(db);
    const usable = ['haiku', 'sonnet', 'claude-sonnet-4-6'];
    const step = (prev) => { const r = routePolicy({ agent: 'worker', routed: { model: 'haiku', effort: 'low' }, retryOf: { id: 1, status: 'failed', ...prev }, usable }); return `${r.model}/${r.effort}`; };
    assert.equal(step({ model: 'claude-sonnet-4-6', effort: 'high' }), 'claude-sonnet-4-6/max');
    assert.equal(step({ model: 'claude-sonnet-4-6', effort: 'max' }), 'claude-sonnet-4-6/max', 'at its top there is nothing above');
    const grok = routePolicy({ agent: 'worker', routed: { model: 'haiku', effort: 'low' }, retryOf: { id: 1, status: 'failed', model: 'grok', effort: 'xhigh' }, usable: ['haiku', 'grok'] });
    assert.equal(`${grok.model}/${grok.effort}`, 'grok/xhigh', "Grok's max is its xhigh said again: not a step");
  });
});

test("the ledger's typical job is priced request by request: a job of many small requests is not put on Haiku's rate card for a prompt over 100K", async () => {
  await withCard({ bench: { entries: [entry('haiku', '*', 50), entry('sonnet', '*', 60), entry('opus', '*', 100)] } }, async (db, { root }) => {
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    // One sonnet job done in ten requests, each a 30K prompt (20K of it read from the cache) and 1K out.
    const id = jobOn(db, project.slug, { model: 'sonnet', effort: 'high' });
    const each = { input_tokens: 10_000, cache_read_input_tokens: 20_000, output_tokens: 1_000 };
    for (let i = 0; i < 10; i += 1) db.prepare(`INSERT INTO model_runs (ts, kind, model, input_tokens, output_tokens, cost_usd, ok, cache_read_tokens, cache_creation_tokens, job_id) VALUES ('now', 'worker', ?, 30000, 1000, ?, 1, 20000, 0, ?)`).run(MODEL_IDS.sonnet, costOf(MODEL_IDS.sonnet, each), id);
    const ledger = ledgerCost(db, 'worker');
    assert.equal(ledger.requests, 10);
    const pick = pickRoute({ card: activeScorecard(db), usable: ['haiku'], kind: 'mechanical', surface: 'one spot', ledger });
    assert.equal((10 * costOf(MODEL_IDS.haiku, each)).toFixed(2), '0.02');
    assert.match(pick.why, /haiku\/low scores 0\.00 at \$0\.02 a job, the ledger's typical one at its prices/, 'not $0.09, the same tokens read as one prompt');
  });
});

test('sumo models says for whom a scorecard is set aside: one that scores no model at or above jobs.floor still routes auto, and the line says so', async () => {
  await withCard({ bench: { entries: [entry('haiku', '*', 30, 0.1), entry('sonnet', '*', 50, 0.4)] } }, async (db) => {
    setMeta(db, 'config.jobs.floor', 'opus');
    const { jobModels } = await import('../src/route.mjs');
    const { usableJobModels } = await import('../src/catalog.mjs');
    const [jobs, auto] = [routingBy(db, jobModels(db)).aside, routingBy(db, usableJobModels(db), 'auto').aside];
    assert.equal(jobs, 'it scores none of the models jobs may run on');
    assert.equal(auto, null);
    assert.equal(scorecardLines(db, EFFORTS, { aside: jobs, auto })[1], "  set aside for jobs: it scores none of the models jobs may run on — jobs are routed by the router's rule, auto by the scorecard");
    assert.match(scorecardLines(db, EFFORTS, { aside: jobs })[1], /^  set aside: .* — jobs and auto are routed by the router's rule until/, 'for both, as it read');
  });
  // The command itself, in a home of its own.
  const s = sandbox();
  s.sumo(['config']);
  writeFileSync(join(s.home, 'scorecard.json'), JSON.stringify(cardFile({ bench: { entries: [entry('haiku', '*', 30, 0.1), entry('sonnet', '*', 50, 0.4)] } })));
  s.sql((db) => db.prepare(`INSERT INTO meta(key, value) VALUES ('config.jobs.floor', 'opus') ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run());
  assert.match(s.sumo(['models']).out, /^  set aside for jobs: it scores none of the models jobs may run on — jobs are routed by the router's rule, auto by the scorecard$/m);
});

test('a scorecard file that is there and cannot be read is said to be unreadable, by sumo models and by a route\'s reason — not "none written"', async () => {
  await withCard(null, async (db, { root }) => {
    writeFileSync(paths().scorecard, JSON.stringify(cardFile(SOURCES)).slice(0, 80));
    assert.equal(savedScorecard(), null);
    assert.match(scorecardLines(db, EFFORTS)[0], /^scorecard: the file is there and cannot be read \(it is not JSON\) — jobs and auto are routed by the router's rule, over Claude's models alone; sumo scorecard write, or \/scorecard in a chat, writes it again$/);
    assert.equal(routingBy(db, ['haiku']).rule, 'scorecard unreadable (it is not JSON): by the rule');
    writeFileSync(paths().scorecard, JSON.stringify({ by: 'me', sources: {} }));
    assert.match(scorecardLines(db, EFFORTS)[0], /cannot be read \(it has no "at" or no "sources"\)/);
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    routerSays(join(root, 'router-answer.json'), { kind: 'routine', surface: 'one spot', risky: false, model: 'sonnet', effort: 'low', reason: 'small' });
    assert.match((await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't' })).reason, /; scorecard unreadable \(it has no "at" or no "sources"\): by the rule$/);
  }, routerEnv);
});

test("with no scorecard and only Cursor's models on, the router's refusal says that the rule routes Claude's models alone — not that no model is on", async () => {
  await withCard(null, async (db, { root }) => {
    setMeta(db, 'models.state', CURSOR_ON);
    for (const m of ['haiku', 'sonnet', 'opus', 'fable']) setModel(db, m, false, '2026-11-18T12:00:00.000Z');
    routerSays(join(root, 'router-answer.json'), { kind: 'routine', surface: 'one spot', risky: false, model: 'sonnet', effort: 'low', reason: 'small' });
    await assert.rejects(chooseChatRoute(db, { project: null, text: 'rename the helper in the cart module to something clearer' }), /^Error: no Claude model is on, and without a scorecard the router picks among Claude's alone — turn one on under API models, on the settings page \(sumo config\), or name a model: \/model <name>$/);
    for (const m of ['composer', 'grok']) setModel(db, m, false, '2026-11-18T12:00:00.000Z');
    await assert.rejects(chooseChatRoute(db, { project: null, text: 'rename the helper in the cart module to something clearer' }), /no model is on — turn one on under API models/);
  }, (root) => ({ ...routerEnv(root), CURSOR_API_KEY: 'stand-in' }));
});

test('the writer is refused an effort a model does not take: Grok has no max, and a model that takes none is written at *', async () => {
  await withCard(null, async () => {
    const { sources, problems } = readWritten({ sources: [{ name: 'Bench', url: 'https://example.com/bench', entries: [
      { model: 'grok', effort: 'max', score: 50, as: 'Grok 4.7 (max)' },
      { model: 'composer', effort: 'medium', score: 40, as: 'Composer 2.5' },
      { model: 'grok', effort: 'xhigh', score: 49, as: 'Grok 4.7 (xhigh)' },
      { model: 'composer', effort: '*', score: 40, as: 'Composer 2.5' },
      { model: 'opus', effort: '*', score: 60, as: 'Claude Opus 5.5' },
    ] }] }, ['opus', 'composer', 'grok']);
    assert.deepEqual(problems, [
      'Bench, "Grok 4.7 (max)": grok takes no max effort — one of low, medium, high, xhigh, or * for a row of the model itself',
      'Bench, "Composer 2.5": composer takes no effort — write it at *',
    ]);
    assert.deepEqual(sources.bench.entries.map((e) => `${e.model}/${e.effort}`), ['grok/xhigh', 'composer/*', 'opus/*']);
  });
});

test("sumo models says which of Cursor's models cannot run here: one switched on in a shell with no CURSOR_API_KEY", async () => {
  await withCard(null, async (db) => {
    setMeta(db, 'models.state', JSON.stringify({ composer: { on: true, note: 'found 2026-11-18' } }));
    const line = (env, name) => modelLines(db, undefined, env).find((l) => l.startsWith(`${name} `)).replace(/ +/g, ' ');
    assert.equal(line({}, 'composer'), 'composer on composer-2.5 found 2026-11-18 · through Cursor · no CURSOR_API_KEY in this shell: not run');
    assert.equal(line({ CURSOR_API_KEY: 'stand-in' }, 'composer'), 'composer on composer-2.5 found 2026-11-18 · through Cursor');
    assert.equal(line({}, 'grok'), 'grok off grok-4.7 not discovered yet · through Cursor', 'one that is off needs no key');
  });
});

test('sumo route explain says the route code would pick for a sorting, for a job and for a turn on auto, and why — with no router asked and no job made', () => {
  const s = sandbox();
  s.sumo(['config']);
  assert.match(s.sumo(['route', 'explain', 'hard', 'a', 'few', 'files']).out.trim(), /^no scorecard: by the rule — the router chooses, among Claude's models; sumo scorecard write, or \/scorecard in a chat, writes one$/);
  writeFileSync(join(s.home, 'scorecard.json'), JSON.stringify(cardFile(SOURCES)));
  const run = s.sumo(['route', 'explain', 'hard', 'a', 'few', 'files']);
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(run.out.trim().split('\n'), [
    "a worker's first attempt: opus/medium — hard, a few files needs 0.88, what opus/low scores a step smaller; opus/medium scores 0.96 at $2.91 a task on the benchmarks, the cheapest of 2 that do",
    'a turn on auto: opus/medium — hard, a few files needs 0.88, what opus/low scores a step smaller; opus/medium scores 0.96 at $2.91 a task on the benchmarks, the cheapest priced of 4 that do',
  ]);
  assert.match(s.sumo(['route', 'explain', 'routine', 'one spot', '--risky']).out, /^a worker's first attempt: \S+ — hard, risky, one spot needs /, 'the surface in one word or several; risky makes routine work hard');
  assert.equal(s.sql((db) => db.prepare(`SELECT COUNT(*) AS n FROM jobs`).get().n), 0);
  for (const args of [['route'], ['route', 'explain'], ['route', 'explain', 'huge', 'one spot'], ['route', 'explain', 'hard', 'everywhere']]) {
    const bad = s.sumo(args);
    assert.equal(bad.code, 2, args.join(' '));
    assert.match(bad.err, /sumo route explain <kind> <surface> \[--risky\]/);
  }
  assert.match(s.sumo(['help']).out, /sumo route explain <kind> <surface>/);
});

test('a retry on the scorecard is never stepped up the price ladder onto a route that scores less, nor back onto the run that failed: the best other run is taken, and the reason says what it is', async () => {
  // Opus above fable at every effort, as on the owner's card; fable is the dearest model.
  const bench = { entries: [entry('haiku', 'low', 20, 0.1), entry('haiku', 'high', 30, 0.3), entry('sonnet', 'low', 50, 0.4), entry('sonnet', 'high', 68, 1.2), entry('sonnet', 'max', 82, 2.5), entry('opus', 'low', 80, 1.2), entry('opus', 'medium', 88, 2.9),
    entry('opus', 'high', 92, 4), entry('opus', 'xhigh', 96, 5), entry('opus', 'max', 100, 6), entry('fable', 'low', 60, 5), entry('fable', 'medium', 70, 8), entry('fable', 'high', 75, 12), entry('fable', 'max', 78, 20)] };
  await withCard({ bench }, async (db, { root }) => {
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    routerSays(join(root, 'router-answer.json'), { kind: 'hard', surface: 'many interacting parts', risky: false, reason: 'a hard bug' });
    const failed = jobOn(db, project.slug, { model: 'opus', effort: 'max', status: 'failed' });
    const route = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: failed });
    assert.equal(`${route.model}/${route.effort}`, 'opus/xhigh', `not fable at max, which scores 0.54: ${route.reason}`);
    assert.match(route.reason, /none does, and no other route scores what the attempt retried did — opus\/xhigh scores best of the others at 0\.92$/);
    assert.doesNotMatch(route.reason, /policy:/);
  }, routerEnv);
  // The pick scores as much as the run that failed, on another run: kept, not moved back to the failed one up the ladder.
  await withCard({ bench: { entries: [entry('opus', 'max', 90, 6), entry('opus', 'low', 50, 1), entry('fable', 'max', 90, 20), entry('fable', 'low', 40, 5)] } }, async (db, { root }) => {
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    routerSays(join(root, 'router-answer.json'), { kind: 'hard', surface: 'one spot', risky: false, reason: 'a hard bug' });
    const failed = jobOn(db, project.slug, { model: 'fable', effort: 'max', status: 'failed' });
    const route = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: failed });
    assert.equal(`${route.model}/${route.effort}`, 'opus/xhigh', route.reason);
    assert.match(route.reason, /none does — opus\/xhigh scores 0\.83, no less than the attempt retried, on another run$/);
  }, routerEnv);
  // One run in all: it is kept, and said to be the only one.
  await withCard({ bench: { entries: [entry('haiku', '*', 10, 0.1), entry('composer', '*', 50, 0.2), entry('opus', '*', 100, 4)] } }, async (db, { root }) => {
    setMeta(db, 'models.state', JSON.stringify({ composer: { on: true, note: 'found 2026-11-18' } }));
    for (const m of ['haiku', 'sonnet', 'opus', 'fable']) setModel(db, m, false, '2026-11-18T12:00:00.000Z');
    sorterOn(db);
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    routerSays(join(root, 'router-answer.json'), { kind: 'routine', surface: 'a few files', risky: false, reason: 'a fix' });
    const failed = jobOn(db, project.slug, { model: 'composer', effort: 'low', status: 'failed' });
    const route = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: failed });
    assert.equal(route.model, 'composer');
    assert.match(route.reason, /none does, and composer\/medium, the run that failed, is the only route$/);
    assert.doesNotMatch(route.reason, /policy:/);
  }, (root) => ({ ...routerEnv(root), CURSOR_API_KEY: 'stand-in' }));
});

test('where the scorecard picked and the policy moved the route, the reason says "the scorecard said", not the router: a retry of a job on a model the scorecard does not score climbs the ladder as before', async () => {
  await withCard(SOURCES, async (db, { root }) => {
    setMeta(db, 'models.state', CURSOR_ON);
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    const failed = jobOn(db, project.slug, { model: 'grok', effort: 'low', status: 'failed' });
    routerSays(join(root, 'router-answer.json'), { kind: 'mechanical', surface: 'one spot', risky: false, reason: 'a rename' });
    const route = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: failed });
    assert.match(route.reason, new RegExp(`; policy: a retry goes above j${failed}'s grok/low, which failed \\(the scorecard said haiku/low\\)$`));
  }, (root) => ({ ...routerEnv(root), CURSOR_API_KEY: 'stand-in' }));
});

test('a score level with the bar clears it whatever order the sources were written in: three places that average 0.55 are 0.55, not 0.5499999999999999', () => {
  const placedAt = (model, effort, place, cost) => ({ model, id: modelId(model), effort, score: place, place, cost });
  const three = { s0: { entries: [placedAt('opus', 'medium', 0.3, 2), placedAt('haiku', 'medium', 0.1, 1)] }, s1: { entries: [placedAt('opus', 'medium', 0.45, 2), placedAt('haiku', 'medium', 0.2, 1)] }, s2: { entries: [placedAt('opus', 'medium', 0.9, 2), placedAt('haiku', 'medium', 0.3, 1)] } };
  const picks = [['s0', 's1', 's2'], ['s2', 's1', 's0'], ['s1', 's2', 's0']].map((order) => {
    const card = { sources: Object.fromEntries(order.map((id) => [id, three[id]])) };
    return [routeScore(card, 'opus', 'medium', EFFORTS).score, pickRoute({ card, usable: ['haiku', 'opus'], kind: 'hard', surface: 'a few files', highest: 'medium' }).why];
  });
  assert.equal(new Set(picks.map(([score]) => score)).size, 1, `one score whatever the order: ${picks.map(([score]) => score).join(', ')}`);
  for (const [, why] of picks) assert.equal(why, 'hard, a few files needs 0.55; opus/medium scores 0.55 at $2.00 a task on the benchmarks, the cheapest of 1 that do');
});

test('where no model can run, sumo models and sumo route explain say so and what to do — nothing on, or Cursor\'s on in a shell with no CURSOR_API_KEY — not that the scorecard is set aside', () => {
  const s = sandbox();
  s.sumo(['config']);
  writeFileSync(join(s.home, 'scorecard.json'), JSON.stringify(cardFile(WITH_CURSOR)));
  const states = (on) => s.sql((db) => db.prepare(`INSERT INTO meta(key, value) VALUES ('models.state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(Object.fromEntries(['haiku', 'sonnet', 'opus', 'fable', 'composer', 'grok'].map((m) => [m, { on: on.includes(m), note: 'test' }])))));
  const explain = (extraEnv) => s.sumo(['route', 'explain', 'routine', 'a few files'], { extraEnv }).out.trim();
  states([]);
  assert.equal(explain(), 'no route: no model is on — turn one on under API models, on the settings page (sumo config)');
  assert.match(s.sumo(['models']).out, /^  no model can run here: no model is on — turn one on under API models, on the settings page \(sumo config\)$/m);
  assert.doesNotMatch(s.sumo(['models']).out, /set aside/);
  states(['composer', 'grok']);
  const keyless = "Cursor's models are on, and this shell has no CURSOR_API_KEY — export it in the shell sumo starts from, or turn one of Claude's on under API models, on the settings page (sumo config)";
  assert.equal(explain(), `no route: ${keyless}`);
  assert.ok(s.sumo(['models']).out.includes(`\n  no model can run here: ${keyless}\n`));
  assert.doesNotMatch(s.sumo(['models']).out, /set aside/);
  assert.match(explain({ CURSOR_API_KEY: 'stand-in' }), /^a worker's first attempt: (composer|grok)\//, 'with the key they route');
  // No scorecard either: still the first thing to fix.
  writeFileSync(join(s.home, 'scorecard.json'), '{nope');
  assert.equal(explain(), `no route: ${keyless}`);
});

test("a worker's first attempt stays on fable when jobs.floor is fable: opus is below the floor, and the opus-for-fable rule never takes a job under it — with a scorecard or without", async () => {
  await withCard(null, async (db, { root }) => {
    setMeta(db, 'config.jobs.floor', 'fable');
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    routerSays(join(root, 'router-answer.json'), { kind: 'hard', surface: 'a few files', risky: false, model: 'fable', effort: 'medium', reason: 'a hard bug' });
    assert.deepEqual(await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't' }), { model: 'fable', effort: 'medium', reason: 'router: a hard bug; no scorecard: by the rule', risky: false });
    writeCard({ bench: { entries: [entry('haiku', '*', 10, 0.1), entry('sonnet', '*', 50, 1), entry('opus', '*', 80, 2), entry('fable', '*', 90, 5)] } });
    routerSays(join(root, 'router-answer.json'), { kind: 'hard', surface: 'a few files', risky: false, reason: 'a hard bug' });
    const scored = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't' });
    assert.equal(`${scored.model}/${scored.effort}`, 'fable/medium', scored.reason);
    assert.doesNotMatch(scored.reason, /policy:/);
    // With the floor at opus or under, the rule is as it was.
    assert.equal(routePolicy({ agent: 'worker', routed: { model: 'fable', effort: 'high' }, usable: ['haiku', 'sonnet', 'opus', 'fable'], floor: 'opus' }).model, 'opus');
    assert.deepEqual(routePolicy({ agent: 'worker', routed: { model: 'fable', effort: 'high' }, usable: ['haiku', 'sonnet', 'opus', 'fable'], floor: 'fable' }), { model: 'fable', effort: 'high', policy: null });
  }, routerEnv);
});

test("a reviewer's medium effort at least is part of the pick, not a move after it: the route is at medium or above and still scores what the judged job's does, where effort does not raise the score", async () => {
  // Fable scores most at low and least at medium: moved from low to medium after the pick, the reviewer fell under the job it judged.
  const bench = { entries: [entry('haiku', '*', 0), entry('fable', 'low', 70), entry('fable', 'medium', 50), entry('fable', 'high', 60), entry('fable', 'xhigh', 100)] };
  await withCard({ bench }, async (db, { root }) => {
    for (const m of ['sonnet', 'opus']) setModel(db, m, false, '2026-11-18T12:00:00.000Z');
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    const work = jobOn(db, project.slug, { model: 'fable', effort: 'high' });
    routerSays(join(root, 'router-answer.json'), { kind: 'mechanical', surface: 'one spot', risky: false, reason: 'a small review' });
    const route = await chooseRoute(db, { agent: 'reviewer', project, task: 'x', title: 'review', reviews: work });
    assert.equal(`${route.model}/${route.effort}`, 'fable/high', route.reason);
    assert.match(route.reason, /needs 0\.5, what the job it judges scores; fable\/high scores 0\.50 at an unknown cost, the lowest of 1 that do$/);
    const card = activeScorecard(db);
    assert.equal(pickRoute({ card, usable: ['haiku', 'fable'], kind: 'mechanical', surface: 'one spot', highest: 'high' }).effort, 'low', 'any other job of the sorting starts at low');
    assert.equal(pickRoute({ card, usable: ['haiku', 'fable'], kind: 'mechanical', surface: 'one spot', highest: 'high', lowest: 'medium', atLeast: 0.5 }).effort, 'high');
  }, routerEnv);
});

test('a retry of a retry never runs on a route the chain already failed on while one not yet tried may take the work, and says so plainly when every one has failed', async () => {
  await withCard({ bench: { entries: [entry('haiku', '*', 10), entry('sonnet', '*', 90)] } }, async (db, { root }) => {
    for (const m of ['haiku', 'opus', 'fable']) setModel(db, m, false, '2026-11-18T12:00:00.000Z');
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    routerSays(join(root, 'router-answer.json'), { kind: 'hard', surface: 'many interacting parts', risky: false, reason: 'a hard bug' });
    const failedOn = (route, retryOf = null) => Number(db.prepare(`INSERT INTO jobs (project, title, agent, status, created_at, updated_at, model, effort, retry_of) VALUES (?, 'x', 'worker', 'failed', 'now', 'now', ?, ?, ?)`).run(project.slug, route.model, route.effort, retryOf).lastInsertRowid);
    const ran = [await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't' })];
    let last = failedOn(ran[0]);
    for (let i = 0; i < 3; i += 1) {
      ran.push(await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: last }));
      last = failedOn(ran.at(-1), last);
    }
    assert.deepEqual(ran.slice(0, 3).map((r) => `${r.model}/${r.effort}`), ['sonnet/high', 'sonnet/xhigh', 'sonnet/max'], 'not sonnet at high again while max is untried');
    assert.equal(`${ran[3].model}/${ran[3].effort}`, 'sonnet/high');
    assert.match(ran[3].reason, /none does, and every route this job may take has failed it: sonnet\/high, sonnet\/xhigh, sonnet\/max; running sonnet\/high again$/);
  }, routerEnv);
  // Without a scorecard, at the top of the ladder: the same route, and the reason does not say it goes above.
  await withCard(null, async (db, { root }) => {
    for (const m of ['haiku', 'sonnet', 'fable']) setModel(db, m, false, '2026-11-18T12:00:00.000Z');
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    routerSays(join(root, 'router-answer.json'), { kind: 'hard', surface: 'a few files', risky: false, model: 'opus', effort: 'medium', reason: 'a hard bug' });
    const up = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: jobOn(db, project.slug, { model: 'opus', effort: 'xhigh', status: 'failed' }) });
    assert.match(up.reason, /policy: a retry goes above j1's opus\/xhigh, which failed \(the router said opus\/medium\)$/);
    const top = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: jobOn(db, project.slug, { model: 'opus', effort: 'max', status: 'failed' }) });
    assert.equal(`${top.model}/${top.effort}`, 'opus/max');
    assert.match(top.reason, /policy: nothing is above j2's opus\/max, which failed: it runs there again \(the router said opus\/medium\)$/);
    routerSays(join(root, 'router-answer.json'), { kind: 'hard', surface: 'a few files', risky: false, model: 'opus', effort: 'max', reason: 'a hard bug' });
    const same = await chooseRoute(db, { agent: 'worker', project, task: 'x', title: 't', retryOf: 2 });
    assert.match(same.reason, /policy: nothing is above j2's opus\/max, which failed: it runs there again$/, 'the router said that very route: there is no other to name');
  }, routerEnv);
});

test("with a scorecard read a reviewer's pick stands though the judged job's model is switched off or unscored: it is not moved up the price ladder onto a model the card ranks lower, at an effort that model does not take", async () => {
  const bench = { entries: [entry('haiku', 'low', 60, 1), entry('haiku', 'medium', 70, 1), entry('haiku', 'high', 75, 1), entry('cursor/big', 'xhigh', 40, 1), entry('cursor/big', 'max', 45, 1), entry('sonnet', 'medium', 80, 1), entry('opus', 'medium', 85, 1), entry('fable', 'medium', 90, 1)] };
  await withCard({ bench }, async (db, { root }) => {
    // A dear model that takes only xhigh and max, above sonnet on the price ladder and below haiku on the card.
    setMeta(db, 'models.listed', JSON.stringify({ claude: [], cursor: [{ id: 'big', label: 'Big', base: [], efforts: ['xhigh', 'max'], at: {} }] }));
    setMeta(db, 'models.prices', JSON.stringify({ 'cursor/big': { input: 4, output: 20, cacheRead: 0.1 } }));
    onlyOn(db, ['haiku', 'cursor/big']);
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    const work = jobOn(db, project.slug, { model: 'sonnet', effort: 'medium' });
    routerSays(join(root, 'router-answer.json'), { kind: 'routine', surface: 'one spot', risky: false, reason: 'a review' });
    const route = await chooseRoute(db, { agent: 'reviewer', project, task: 'x', title: 'review', reviews: work });
    assert.equal(`${route.model}/${route.effort}`, 'haiku/high', route.reason);
    assert.doesNotMatch(route.reason, /policy:/);
    // Whatever the policy moves a route to, the effort kept with the job is the one that model is asked at.
    const floored = routePolicy({ agent: 'worker', routed: { model: 'haiku', effort: 'medium' }, usable: ['haiku', 'cursor/big'], floor: 'cursor/big' });
    assert.deepEqual(floored, { model: 'cursor/big', effort: 'xhigh', policy: 'jobs.floor is cursor/big (the router said haiku/medium)' });
  }, (root) => ({ ...routerEnv(root), CURSOR_API_KEY: 'stand-in' }));
});

test('a model whose every effort is above a first attempt\'s cap is routed at its lowest: with only it on, a worker, a scout and a reviewer each get a route with a model in it — and a jobs.floor naming a model no longer listed holds nothing, and says so', async () => {
  const bench = { entries: [entry('haiku', '*', 20, 1), entry('sonnet', '*', 50, 2), entry('opus', '*', 90, 4), entry('cursor/big', 'xhigh', 80, 7), entry('cursor/big', 'max', 85, 9)] };
  await withCard({ bench }, async (db, { root }) => {
    setMeta(db, 'models.listed', JSON.stringify({ claude: [], cursor: [{ id: 'big', label: 'Big', base: [], efforts: ['xhigh', 'max'], at: {} }] }));
    setMeta(db, 'models.prices', JSON.stringify({ 'cursor/big': { input: 4, output: 20, cacheRead: 0.1 } }));
    onlyOn(db, ['cursor/big']);
    sorterOn(db);
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    const work = jobOn(db, project.slug, { model: 'cursor/big', effort: 'xhigh' });
    routerSays(join(root, 'router-answer.json'), { kind: 'novel', surface: 'many interacting parts', risky: true, reason: 'a new subsystem' });
    for (const floor of ['haiku', 'cursor/gone']) {
      setMeta(db, 'config.jobs.floor', floor);
      for (const args of [{ agent: 'worker' }, { agent: 'scout' }, { agent: 'reviewer', reviews: work }]) {
        const route = await chooseRoute(db, { project, task: 'x', title: 't', ...args });
        assert.equal(`${route.model}/${route.effort}`, 'cursor/big/xhigh', `${args.agent}, jobs.floor ${floor}: ${route.reason}`);
        assert.match(route.reason, /^router: a new subsystem; scorecard: .*cursor\/big\/xhigh scores /);
        assert.doesNotMatch(route.reason, /\bnull\b|undefined|high effort at most/);
        if (floor === 'cursor/gone') assert.match(route.reason, /; jobs\.floor is cursor\/gone, which is not on the job ladder now \(sumo models\): no floor is held$/);
        else assert.doesNotMatch(route.reason, /jobs\.floor/);
      }
    }
    assert.match(explainRoute(db, { kind: 'routine', surface: 'one spot' })[0], /^a worker's first attempt: cursor\/big\/xhigh — /);
  }, (root) => ({ ...routerEnv(root), CURSOR_API_KEY: 'stand-in' }));
});

test('a reviewer sorted for a large surface still reaches what the judged job scores where effort lowers the score: the route under the surface\'s effort that reaches it is taken before one at it that does not', async () => {
  // Haiku scores most at medium and less at high; sonnet is off, and only marks the ruler.
  const bench = { entries: [entry('haiku', 'low', 50, 1), entry('haiku', 'medium', 80, 2), entry('haiku', 'high', 60, 3), entry('sonnet', '*', 70, 4)] };
  await withCard({ bench }, async (db, { root }) => {
    onlyOn(db, ['haiku']);
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    const work = jobOn(db, project.slug, { model: 'haiku', effort: 'medium' });
    routerSays(join(root, 'router-answer.json'), { kind: 'routine', surface: 'many interacting parts', risky: false, reason: 'a wide review' });
    const route = await chooseRoute(db, { agent: 'reviewer', project, task: 'x', title: 'review', reviews: work });
    assert.equal(`${route.model}/${route.effort}`, 'haiku/medium', route.reason);
    assert.match(route.reason, /needs 1, what the job it judges scores; none at high effort or above does — haiku\/medium scores 1\.00 at \$2\.00 a task on the benchmarks, the cheapest of 1 at medium or above that do$/);
    // A job that is no review of another is weighed at the surface's effort, as before.
    assert.equal(pickRoute({ card: activeScorecard(db), usable: ['haiku'], kind: 'routine', surface: 'many interacting parts', highest: 'high' }).effort, 'high');
  }, routerEnv);
});

test('a chat that starts with no scorecard to read has one written unasked — not with the switch off, with no Claude model on, or in the hours after a writing failed, which says why and when it is tried again', async () => {
  await withCard(null, async (db) => {
    const AT = '2026-12-08T10:00:00.000Z';
    const later = (hours) => new Date(Date.parse(AT) + hours * 3_600_000).toISOString();
    assert.deepEqual(scorecardStanding(db, AT), { write: true, line: null }, 'none written, nothing against it');
    setMeta(db, 'config.route.scorecard', 'off');
    assert.deepEqual(scorecardStanding(db, AT), { write: false, line: null }, 'the switch is off: only when asked');
    setMeta(db, 'config.route.scorecard', 'on');

    // A writing that ends without a file is not tried again by itself for six hours: a writer that cannot write is not paid on every chat.
    const failed = await writeUnasked(db, { send: canned([reply('end_turn', [{ type: 'text', text: 'I could not reach the sources.' }])]).send, now: () => AT });
    assert.equal(failed.ok, false);
    const resting = scorecardStanding(db, later(1));
    assert.equal(resting.write, false);
    assert.equal(resting.line, `no scorecard to read: the last writing failed (fable/max finished without writing it) — tried again by itself after ${localMinute(later(6))}, or now: /scorecard · routing goes by the rule`);
    assert.equal(await writeUnasked(db, { send: canned([]).send, now: () => later(1) }), null, 'and none is started meanwhile');
    assert.deepEqual(scorecardStanding(db, later(6.1)), { write: true, line: null }, 'six hours on it is due again');
    // How it ended is kept for a chat to say, once.
    assert.match(scorecardNews(db), /^scorecard not written — fable\/max finished without writing it — \$\d+\.\d\d — routing goes by the rule; \/scorecard tries again$/);
    assert.equal(scorecardNews(db), null, 'said once');

    // Asked for by hand, a writing does not wait out the rest: the user is there.
    const { send } = canned([reply('tool_use', [writeCall('w1', [CURSORBENCH])]), reply('end_turn', [{ type: 'text', text: 'Written.' }])]);
    assert.equal((await refreshScorecard(db, { send, now: () => later(2) })).ok, true);
    assert.deepEqual(scorecardStanding(db, later(2)), { write: false, line: null }, 'one to read, and new: nothing to say');
    assert.equal(scorecardNews(db), null, 'a writing that was asked for is said where it was asked');

    // One that is there and old is said, never written again unasked.
    assert.deepEqual(scorecardStanding(db, later(2 + 31 * 24)), { write: false, line: "the scorecard routing reads is 31 days old — /scorecard writes it again from today's benchmarks" });
    assert.equal(await writeUnasked(db, { send: canned([]).send, now: () => later(2 + 31 * 24) }), null);
  });
  await withCard(null, async (db) => {
    for (const m of ['haiku', 'sonnet', 'opus', 'fable']) setModel(db, m, false);
    assert.deepEqual(scorecardStanding(db), { write: false, line: null }, 'nobody to write it');
  });
});

test('one scorecard is written at a time: while a writing is under way another is not started, by hand or by itself, and a chat is told one is being written', async () => {
  await withCard(null, async (db) => {
    const AT = '2026-12-08T10:00:00.000Z';
    let answer;
    const slow = () => new Promise((resolve) => (answer = resolve));
    const first = refreshScorecard(db, { send: slow, now: () => AT });
    for (const end = Date.now() + 5000; Date.now() < end && !answer; ) await new Promise((r) => setTimeout(r, 5));
    assert.ok(answer, 'the first writing has asked the model');

    const second = await refreshScorecard(db, { send: canned([]).send, now: () => AT });
    assert.deepEqual({ ok: second.ok, busy: second.busy, error: second.error }, { ok: false, busy: true, error: 'a scorecard is being written already — its end is said in the chat' });
    assert.deepEqual(scorecardStanding(db, AT), { write: false, writing: true, line: 'no scorecard to read yet: another sumo is writing it now — routing goes by the rule until it is there' });
    assert.equal(await writeUnasked(db, { send: canned([]).send, now: () => AT }), null);

    answer({ model: MODEL_IDS.fable, ...reply('end_turn', [{ type: 'text', text: 'Nothing found.' }]) });
    assert.equal((await first).ok, false);
    assert.equal(scorecardStanding(db, AT).writing, undefined, 'ended, it holds nobody back');

    // A writing whose sumo died mid-way holds nobody back either: its process is gone.
    setMeta(db, 'scorecard.tried', JSON.stringify({ at: AT, pid: 2 ** 22 + 12345 }));
    const died = scorecardStanding(db, AT);
    assert.equal(died.writing, undefined);
    assert.match(died.line, /^no scorecard to read: the last writing failed \(the sumo writing it ended before it was written\) — tried again by itself after /);
  });
});

test('a chat on a screen with no scorecard has a sumo of its own write one, says so, and says once how it ended and what it cost; under a stand-in nothing is started', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-scorecard-unasked-'));
  const log = join(root, 'spawned.log');
  const AT = '2026-12-08T10:00:00.000Z';
  const chat = (db, notes) => createChat(db, { model: 'opus', effort: 'high', cwd: tmpdir(), send: canned([]).send, watch: (e) => e.type === 'note' && notes.push(e.text), now: () => AT });
  await withHome(freshHome(), { SUMO_AGENTS_MODEL_CMD: '', SUMO_AGENTS_SPAWN_LOG: log }, async () => {
    const db = openDb();
    try {
      const notes = [];
      chat(db, notes).scorecardUnasked({ lookMs: 10 });
      assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['scorecard write --unasked'], 'started and let go of: it ends whether or not this chat is still open');
      assert.deepEqual(notes, ['no scorecard to read: fable/max is writing one in the background, from the benchmarks on the web ($5 at most) — routing goes by the rule until it is there · Routing › Scorecard, on the settings page (/config), turns this off']);

      // That sumo, as `sumo scorecard write --unasked` runs it.
      const { send } = canned([reply('tool_use', [writeCall('w1', [CURSORBENCH])]), reply('end_turn', [{ type: 'text', text: 'Written.' }])]);
      assert.equal((await writeUnasked(db, { send, now: () => AT })).ok, true);
      for (const end = Date.now() + 5000; Date.now() < end && notes.length < 2; ) await new Promise((r) => setTimeout(r, 5));
      assert.match(notes[1], /^scorecard written by fable\/max from CursorBench, via Epoch AI — \$\d+\.\d\d — jobs and turns on auto are routed by it from now on$/);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(notes.length, 2, 'said once, and the looking has stopped');

      // The next chat finds a scorecard, and has nothing to say or start.
      const next = [];
      chat(db, next).scorecardUnasked({ lookMs: 10 });
      assert.deepEqual(next, []);
      assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
    } finally {
      db.close();
    }
  });
  // A chat that closed before the writing ended: the next one says how it went, once, before anything else.
  await withHome(freshHome(), { SUMO_AGENTS_MODEL_CMD: '', SUMO_AGENTS_SPAWN_LOG: join(root, 'second.log') }, async () => {
    const db = openDb();
    try {
      await writeUnasked(db, { send: canned([reply('end_turn', [{ type: 'text', text: 'No.' }])]).send, now: () => AT });
      const notes = [];
      chat(db, notes).scorecardUnasked({ lookMs: 10 });
      assert.equal(notes.length, 1, 'the end, and not the same failure said a second time');
      assert.match(notes[0], /^scorecard not written — fable\/max finished without writing it — /);
      assert.equal(existsSync(join(root, 'second.log')), false, 'and none is started: it failed this hour');
    } finally {
      db.close();
    }
  });
  await withHome(freshHome(), { SUMO_AGENTS_MODEL_CMD: STUB, SUMO_AGENTS_SPAWN_LOG: join(root, 'third.log') }, async () => {
    const db = openDb();
    try {
      const notes = [];
      chat(db, notes).scorecardUnasked({ lookMs: 10 });
      assert.deepEqual(notes, []);
      assert.equal(existsSync(join(root, 'third.log')), false, 'a stand-in marks a run that reaches no API by itself');
    } finally {
      db.close();
    }
  });
});

test('what the chat has to say of a scorecard written in the background is drawn as a note, between turns or in one', async () => {
  await withHome(freshHome(), { TERM: 'xterm-256color', NO_COLOR: '', SUMO_AGENTS_MODEL_CMD: '' }, async () => {
    const db = openDb();
    try {
      const events = new EventEmitter();
      const session = createChat(db, { model: 'opus', effort: 'high', cwd: tmpdir(), send: canned([]).send, out: (t) => events.emit('text', t), watch: (e) => events.emit(e.type, e), now: () => '2026-11-18T12:00:00.000Z' });
      const tty = fakeTty({ columns: 120 });
      const ui = runUi({ session, events, stdin: tty.stdin, stdout: tty.stdout, messages: ['Working'], cwd: '/work/here', logo: [], debug: true, progress: false });
      try {
        events.emit('note', { type: 'note', text: 'scorecard written by fable/max from CursorBench — $1.20 — jobs and turns on auto are routed by it from now on' });
        for (const end = Date.now() + 10_000; Date.now() < end && !/scorecard written by/.test(tty.screen()); ) await new Promise((r) => setTimeout(r, 10));
        assert.match(tty.screen().replace(/\s+/g, ' '), /scorecard written by fable\/max from CursorBench — \$1\.20 — jobs and turns on auto are routed by it from now on/);
        await tty.type('\x04');
      } finally {
        ui.unmount();
      }
    } finally {
      db.close();
    }
  });
});

test('sumo scorecard write is the user\'s to run: refused from the model\'s shell, a failure exits 1 and is said with the scorecard as it stands; --unasked writes nothing when none is due', () => {
  const s = sandbox();
  s.sumo(['config']);
  const none = { SUMO_AGENTS_MODEL_CMD: '', ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_AUTH_TOKEN: '' };
  const fromShell = s.sumo(['scorecard', 'write'], { extraEnv: { ...none, SUMO_TOOL: '1' } });
  assert.equal(fromShell.code, 1);
  assert.match(fromShell.err, /writing the scorecard is the user's to ask for — it spends up to \$5: they run sumo scorecard write, or \/scorecard in the chat/);
  assert.equal(s.sumo(['scorecard'], { extraEnv: { SUMO_TOOL: '1' } }).code, 0, 'reading it is anyone\'s');

  // With no credential the writer cannot be asked: said, exit 1, and what routing goes by meanwhile.
  const failed = s.sumo(['scorecard', 'write'], { extraEnv: none });
  assert.equal(failed.code, 1, failed.out + failed.err);
  assert.match(failed.out, /^scorecard not written — fable\/max: .*credential/);
  assert.match(failed.out, /^scorecard: none written — /m);
  assert.equal(s.sumo(['scorecard', 'write', 'now']).code, 2, 'a word more is refused');

  // A writing by hand that failed is no reason for a chat not to try: --unasked, as a chat starts it, is held back only by its own.
  writeFileSync(join(s.home, 'scorecard.json'), JSON.stringify(cardFile(SOURCES)));
  const due = s.sumo(['scorecard', 'write', '--unasked'], { extraEnv: none });
  assert.deepEqual([due.code, due.out.trim(), due.err], [0, '', ''], 'one is there to read: nothing is written, nothing asked, nothing said');
  assert.match(s.sumo(['help', 'scorecard']).out, /^sumo scorecard write \(the strongest Claude model that is on reads the benchmarks/m);
  assert.doesNotMatch(s.sumo(['help', 'scorecard']).out, /unasked/, 'a chat\'s own flag is not offered');
});

test("a route's own few jobs never make it cheaper than the routes the benchmarks ran on the same tasks: routine work in many parts goes to sonnet, though the ledger's opus jobs happened to be the smaller ones", async () => {
  await withCard(SOURCES, async (db, { root }) => {
    const { project } = addProject(db, root, { slug: 'simba', now: '2026-11-18T12:00:00.000Z' });
    // The owner's ledger of Dec 8 2026: five workers done on opus at high effort, small fixes among them, and two on sonnet
    // at high — one a lint clean-up of 145 requests. Read route by route, sonnet at high "cost" more a job than opus at high.
    for (const cost of [3.8, 0.62, 0.77, 1.16, 1.34]) jobOn(db, project.slug, { model: 'opus', effort: 'high', cost });
    for (const cost of [0.92, 2.94]) jobOn(db, project.slug, { model: 'sonnet', effort: 'high', cost });
    jobOn(db, project.slug, { model: 'sonnet', effort: 'low', cost: 0.05 });
    const ledger = ledgerCost(db, 'worker');
    assert.ok(ledger.own.get('sonnet/high').cost > ledger.own.get('opus/high').cost, 'as the ledger has it');
    const card = savedScorecard();
    const pick = (kind, surface, risky = false) => pickRoute({ card, usable: ['sonnet', 'opus'], kind, surface, risky, highest: 'high', ledger });
    const route = (p) => `${p.model}/${p.effort}`;
    assert.equal(route(pick('routine', 'many interacting parts')), 'sonnet/high', pick('routine', 'many interacting parts').why);
    assert.equal(route(pick('mechanical', 'many interacting parts')), 'sonnet/high');
    assert.equal(route(pick('routine', 'a few files')), 'sonnet/medium');
    // More thought on one model never costs less: hard work in a few files is opus at medium, not at high.
    assert.equal(route(pick('hard', 'a few files')), 'opus/medium', pick('hard', 'a few files').why);
    assert.equal(route(pick('hard', 'many interacting parts')), 'opus/high');
    // Every route the benchmarks price is priced by them, scaled to what this ledger's jobs cost: one measure, so the order holds.
    assert.match(pick('routine', 'many interacting parts').why, /sonnet\/high scores \d\.\d\d at \$\d+\.\d\d a job, from the benchmarks scaled to the ledger's \(×\d\.\d+\), the cheapest of 2 that do$/);
    const prices = ['low', 'medium', 'high'].map((effort) => Number(/at \$(\d+\.\d\d) a job/.exec(pickRoute({ card, usable: ['opus'], kind: 'mechanical', surface: 'one spot', lowest: effort, highest: effort, ledger }).why)[1]));
    assert.deepEqual([...prices].sort((a, b) => a - b), prices, `opus at low, medium, high: ${prices.join(', ')}`);
  });
});

test('a scorecard file that is there and cannot be read is never written over unasked: the chat says so, and how to mend it or have it written again', async () => {
  await withCard(null, async (db) => {
    const AT = '2026-12-08T10:00:00.000Z';
    // A hand's edit with a slip in it: the numbers in it are still the user's.
    const mine = '{ "at": "2026-11-18T10:00:00.000Z", "sources": { "bench": { "entries": [ { "model": "opus", "effort": "high", "score": 0.9, } ] } } }';
    writeFileSync(paths().scorecard, mine);
    const standing = scorecardStanding(db, AT);
    assert.equal(standing.write, false);
    assert.equal(standing.line, `the scorecard file is there and cannot be read (it is not JSON), so routing goes by the rule — Sumo writes over nothing unasked: mend ${paths().scorecard} by hand, or sumo scorecard write, or /scorecard here, writes it again`);
    assert.equal(await writeUnasked(db, { send: canned([reply('tool_use', [writeCall('w1', [CURSORBENCH])]), reply('end_turn', [])]).send, now: () => AT }), null);
    assert.equal(readFileSync(paths().scorecard, 'utf8'), mine, 'as the user left it');
    // Asked for, it is written again.
    assert.equal((await refreshScorecard(db, { send: canned([reply('tool_use', [writeCall('w1', [CURSORBENCH])]), reply('end_turn', [])]).send, now: () => AT })).ok, true);
    assert.ok(savedScorecard());
  });
});

test('two unasked writings that fail in a row are the last Sumo starts by itself: the chat says so once, and only a writing that is asked for, and writes it, clears that', async () => {
  await withCard(null, async (db) => {
    const AT = '2026-12-08T10:00:00.000Z';
    const later = (hours) => new Date(Date.parse(AT) + hours * 3_600_000).toISOString();
    const failing = () => canned([reply('end_turn', [{ type: 'text', text: 'I could not reach the sources.' }])]).send;
    assert.equal((await writeUnasked(db, { send: failing(), now: () => AT })).ok, false);
    assert.equal(scorecardStanding(db, later(7)).write, true, 'one failure: tried again when six hours are up');
    assert.equal((await writeUnasked(db, { send: failing(), now: () => later(7) })).ok, false);
    scorecardNews(db);

    // Days on, nothing more is started unasked — up to $5 a time, for ever, is not what "by itself" was for.
    for (const hours of [8, 14, 200]) assert.equal(scorecardStanding(db, later(hours)).write, false, `${hours} hours on`);
    assert.equal(await writeUnasked(db, { send: failing(), now: () => later(200) }), null);
    const first = scorecardAtStart(db, later(14));
    assert.equal(first.line, 'no scorecard to read: writing one failed twice in a row (fable/max finished without writing it), and Sumo will not try again by itself — sumo scorecard write, or /scorecard here, tries again · routing goes by the rule');
    assert.deepEqual(scorecardAtStart(db, later(15)), { write: false, line: null }, 'said once');

    // A writing asked for that fails too changes nothing; one that writes the file clears the count.
    assert.equal((await refreshScorecard(db, { send: failing(), now: () => later(16) })).ok, false);
    assert.equal(scorecardStanding(db, later(30)).write, false);
    assert.equal((await refreshScorecard(db, { send: canned([reply('tool_use', [writeCall('w1', [CURSORBENCH])]), reply('end_turn', [])]).send, now: () => later(31) })).ok, true);
    rmSync(paths().scorecard);
    assert.deepEqual(scorecardStanding(db, later(32)), { write: true, line: null }, 'a fresh start');
  });
  // A writing asked for by hand that fails is no unasked failure: after it, and one unasked failure, Sumo still tries once more.
  await withCard(null, async (db) => {
    const AT = '2026-12-08T10:00:00.000Z';
    const later = (hours) => new Date(Date.parse(AT) + hours * 3_600_000).toISOString();
    const failing = () => canned([reply('end_turn', [{ type: 'text', text: 'No.' }])]).send;
    await refreshScorecard(db, { send: failing(), now: () => AT });
    await writeUnasked(db, { send: failing(), now: () => later(7) });
    assert.equal(scorecardStanding(db, later(14)).write, true);
    // A sumo that died while writing unasked is a failure of its own: with one before it, that makes two.
    setMeta(db, 'scorecard.tried', JSON.stringify({ at: later(14), pid: 2 ** 22 + 4321, started: 'Tue Dec  8 10:00:00 2026', unasked: 1, asked: false }));
    assert.equal(scorecardStanding(db, later(30)).write, false);
    assert.match(scorecardAtStart(db, later(30)).line, /failed twice in a row \(the sumo writing it ended before it was written\)/);
  });
});

test('a writing under way is the process that began it, not whichever process has its number now; and a writing that breaks still says what it spent', async () => {
  await withCard(null, async (db) => {
    const AT = '2026-12-08T10:00:00.000Z';
    // This very process, alive — but not the one that wrote the record: it started at another time.
    setMeta(db, 'scorecard.tried', JSON.stringify({ at: AT, pid: process.pid, started: 'Mon Jan  1 00:00:00 2001', unasked: 0, asked: true }));
    assert.equal(scorecardStanding(db, AT).writing, undefined, 'a reused pid is not another sumo writing');
    setMeta(db, 'scorecard.tried', '');

    // The model is paid for a request, and then the writing breaks in Sumo's own hands.
    const { send } = canned([reply('tool_use', [writeCall('w1', [CURSORBENCH])]), reply('end_turn', [])]);
    const broke = await refreshScorecard(db, { send, now: () => AT, onResult: () => { throw new Error('the screen went away'); } });
    assert.equal(broke.ok, false);
    assert.match(broke.error, /the screen went away/);
    const spent = db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM model_runs WHERE kind = 'scorecard'`).get().usd;
    assert.ok(spent > 0, 'the request was billed');
    assert.equal(broke.usd, spent, 'and the result carries it');
    assert.match(scorecardSummary(broke), new RegExp(`— \\$${spent.toFixed(2)}$`));
  });
});

test('a chat on a real terminal is the user\'s whatever its shell inherited: started where CLAUDECODE=1 is set, the writing it announces is done, not refused as a model\'s shell\'s', { timeout: 60_000 }, async () => {
  // A real sumo is started here, with no credential and an API address nothing listens on: it fails at once, and says so.
  const env = { SUMO_AGENTS_MODEL_CMD: '', SUMO_AGENTS_SPAWN_LOG: '', CLAUDECODE: '1', ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' };
  await withHome(freshHome(), env, async () => {
    const db = openDb();
    try {
      const notes = [];
      const session = createChat(db, { model: 'opus', effort: 'high', cwd: tmpdir(), send: canned([]).send, watch: (e) => e.type === 'note' && notes.push(e.text), now: () => new Date().toISOString() });
      session.scorecardUnasked({ lookMs: 50 });
      assert.match(notes[0], /^no scorecard to read: fable\/max is writing one in the background/);
      for (const end = Date.now() + 40_000; Date.now() < end && notes.length < 2; ) await new Promise((r) => setTimeout(r, 50));
      assert.match(notes[1] ?? '', /^scorecard not written — .*credential/, 'the sumo it started tried, as the user\'s own would, and said how it went');
    } finally {
      db.close();
    }
  });
});
