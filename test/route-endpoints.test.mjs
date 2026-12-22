import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { endpointModelName, saveEndpoint } from '../src/endpoints.mjs';
import { allModels, setModel } from '../src/catalog.mjs';
import { setMeta } from '../src/db.mjs';
import { explainRoute, jobModels, ledgerCost, pickRoute, routePrices } from '../src/route.mjs';

const caps = { tools: true, usage: true, efforts: ['low'] };
function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE jobs (id INTEGER PRIMARY KEY, model TEXT, effort TEXT, status TEXT, agent TEXT);
    CREATE TABLE model_runs (job_id INTEGER, model TEXT, cost_usd REAL, input_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER, output_tokens INTEGER);`);
  for (const name of ['haiku', 'sonnet', 'opus', 'fable']) setModel(db, name, false);
  return db;
}

function endpoint(db, slug, input, output) {
  saveEndpoint(db, { slug, baseUrl: 'http://localhost/v1', models: [{ id: 'org/model', capabilities: caps, price: { input, output } }] });
  return endpointModelName(slug, 'org/model');
}

test('the default job floor includes custom models cheaper than haiku; an explicitly set haiku floor cuts them', () => {
  const db = database();
  const free = endpoint(db, 'free', 0, 0);
  const paid = endpoint(db, 'paid', 1, 2);
  assert.deepEqual(jobModels(db), [free, paid]);
  assert.deepEqual(jobModels(db, { claude: true }), [free, paid]);
  setMeta(db, 'config.jobs.floor', 'haiku');
  assert.deepEqual(jobModels(db), [paid]);
  db.close();
});

test('scorecard costs on the original vendor do not price a configured endpoint; measured token rates do', () => {
  const db = database();
  const cheap = endpoint(db, 'cheap', 1, 1);
  const dear = endpoint(db, 'dear', 100, 100);
  allModels(db);
  const card = { sources: { bench: { entries: [
    { model: cheap, id: cheap, effort: 'low', place: 0.5, cost: 2 },
    { model: dear, id: dear, effort: 'low', place: 0.5, cost: 0.001 },
  ] } } };
  const usable = [cheap, dear];
  const ledger = { own: new Map(), typical: { input: 10_000, cached: 0, written: 0, output: 1000 }, requests: 1 };
  const prices = routePrices({ card, usable, ledger });
  assert.equal(prices.find((p) => p.model === cheap).price.cost, 0.011);
  assert.equal(prices.find((p) => p.model === dear).price.cost, 1.1);
  assert.ok(prices.every((p) => p.price.per.startsWith('a job')));
  assert.equal(pickRoute({ card, usable, ledger, kind: 'mechanical', surface: 'one spot' }).model, cheap);
  assert.ok(routePrices({ card, usable }).every((p) => p.price === null), 'no comparable task cost before measured tokens');
  db.close();
});

test('endpoint usage accumulated from free jobs can be repriced at current rates', () => {
  const db = database();
  const model = endpoint(db, 'local', 2, 4);
  allModels(db);
  db.prepare("INSERT INTO jobs VALUES (1, ?, 'low', 'done', 'worker')").run(model);
  db.prepare('INSERT INTO model_runs VALUES (1, ?, 0, 10000, 0, 0, 1000)').run(model);
  const ledger = ledgerCost(db, 'worker');
  const card = { sources: { bench: { entries: [{ model, id: model, effort: 'low', place: 0.5, cost: 100 }] } } };
  assert.ok(ledger, 'a free finished job with recorded tokens provides usable measures');
  assert.equal(routePrices({ card, usable: [model], ledger })[0].price.cost, 0.024);
  db.close();
});

test('the endpoint-only explanation says why a configured model cannot take routed work', () => {
  const db = database();
  saveEndpoint(db, { slug: 'local', baseUrl: 'http://localhost/v1', models: [{ id: 'unpriced', capabilities: caps }] });
  assert.match(explainRoute(db, { kind: 'routine', surface: 'one spot' }).join('\n'), /price/i);
  db.close();
});
