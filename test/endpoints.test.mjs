import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { listEndpoints, saveEndpoint, removeEndpoint, setEndpointModel, endpointCredentialNames, endpointModelName } from '../src/endpoints.mjs';
import { allModels, askableModels, endpointSpec, effortsOf, laneOf, listedPrice, modelId, modelStates, offLine, onModels, pickedModel, pricesFrom, recordEndpointDiscovery, sameModel, setModel, usableJobModels } from '../src/catalog.mjs';
import { registerDbCredentials } from '../src/db.mjs';
import { childEnv } from '../src/tools.mjs';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  return db;
}

test('an endpoint keeps only its validated address, credential variable, and model metadata', () => {
  const db = database();
  assert.deepEqual(listEndpoints(db), []);
  const endpoint = saveEndpoint(db, { slug: 'local', baseUrl: 'http://127.0.0.1:11434/v1/', keyEnv: '', apiKey: 'never stored' });
  assert.equal(endpoint.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.deepEqual(endpoint.models, []);
  saveEndpoint(db, { slug: 'gateway', baseUrl: 'https://example.com/compat/v1', keyEnv: 'GATEWAY_API_KEY' });
  assert.deepEqual(endpointCredentialNames(db), ['GATEWAY_API_KEY']);
  assert.doesNotMatch(db.prepare('SELECT value FROM meta').get().value, /never stored/);
  for (const baseUrl of ['file:///tmp/key', 'https://user:token@example.com/v1', 'https://example.com/v1?key=secret', 'https://example.com/v1#secret', 'https://example.com/v1?', 'https://example.com/v1#']) {
    assert.throws(() => saveEndpoint(db, { slug: 'bad', baseUrl }), /URL/);
  }
  assert.throws(() => saveEndpoint(db, { slug: '../bad', baseUrl: 'https://example.com/v1' }), /name/i);
  assert.throws(() => saveEndpoint(db, { slug: 'bad', baseUrl: 'https://example.com/v1', keyEnv: 'literal-token' }), /variable/i);
  assert.equal(listEndpoints(db).length, 2);
  db.close();
});

test('a model or URL containing even a short configured credential is refused without storing the credential', () => {
  const db = database();
  const keyEnv = 'TEST_ENDPOINT_ECHO';
  const before = process.env[keyEnv];
  process.env[keyEnv] = 't0k!';
  try {
    assert.throws(() => saveEndpoint(db, { slug: 'bad', baseUrl: 'https://example.com/t0k!', keyEnv }), /contains its credential/);
    assert.throws(() => saveEndpoint(db, { slug: 'bad', baseUrl: 'https://example.com/t0k%21', keyEnv }), /contains its credential/);
    saveEndpoint(db, { slug: 'safe', baseUrl: 'https://example.com/v1', keyEnv });
    assert.throws(() => setEndpointModel(db, 'safe', { id: 'model-t0k!' }), /contains the endpoint credential/);
    setEndpointModel(db, 'safe', { id: 'model', label: 't0k!', note: 'echoes t0k!' });
    const saved = listEndpoints(db)[0].models[0];
    assert.equal(saved.label, 'model');
    assert.equal(saved.note, undefined);
    assert.doesNotMatch(db.prepare('SELECT value FROM meta').get().value, /t0k!/);
  } finally {
    if (before === undefined) delete process.env[keyEnv];
    else process.env[keyEnv] = before;
    db.close();
  }
});

test('endpoint credentials cannot hide the runtime markers that protect model shell commands', () => {
  const db = database();
  const runtime = { SUMO_TOOL: '1', SUMO_JOB: 'job', SUMO_SESSION: 'session', CLAUDECODE: '1', SUMO_AGENTS_HOME: '/runtime/home', PATH: '/usr/bin', HOME: '/home/test' };
  try {
    // A legacy or malformed registry must also leave the trusted markers intact when loaded.
    db.prepare('INSERT INTO meta VALUES (?, ?)').run('models.endpoints', JSON.stringify(Object.keys(runtime).map((keyEnv, index) => ({ slug: `legacy-${index}`, keyEnv }))));
    registerDbCredentials(db);
    assert.deepEqual(childEnv(runtime), runtime);
    db.prepare('DELETE FROM meta').run();
    for (const keyEnv of Object.keys(runtime)) {
      assert.throws(() => saveEndpoint(db, { slug: 'local', baseUrl: 'https://example.com/v1', keyEnv }), /reserved.*runtime|runtime.*reserved/i);
    }
    assert.deepEqual(listEndpoints(db), []);
  } finally {
    db.close();
  }
});

test('creating or editing an endpoint checks the saved address inside the registry transaction', () => {
  const db = database();
  try {
    const initial = saveEndpoint(db, { slug: 'local', baseUrl: 'http://localhost:8000/v1' }, { expected: null });
    assert.throws(() => saveEndpoint(db, { slug: 'local', baseUrl: 'http://localhost:9000/v1' }, { expected: null }), /already in use/);
    saveEndpoint(db, { slug: 'local', baseUrl: 'http://localhost:9000/v1' }, { expected: initial });
    assert.throws(() => saveEndpoint(db, { ...initial, keyEnv: 'NEW_KEY' }, { expected: initial }), /changed.*edited/);
    const [saved] = listEndpoints(db);
    assert.equal(saved.baseUrl, 'http://localhost:9000/v1');
    assert.equal(saved.keyEnv, null);
  } finally {
    db.close();
  }
});

test('custom model identity, prices, capabilities, and keys are scoped to each endpoint', () => {
  const db = database();
  const local = endpointModelName('local', 'org/model');
  const remote = endpointModelName('remote', 'org/model');
  const capabilities = { tools: true, stream: true, usage: true, schema: true, vision: false, efforts: ['low', 'high'], tokenLimit: 'max_completion_tokens' };
  saveEndpoint(db, { slug: 'local', baseUrl: 'http://localhost:8000/v1', models: [{ id: 'org/model', capabilities, price: { input: 0, output: 0 } }, { id: 'text', capabilities: {} }] });
  saveEndpoint(db, { slug: 'remote', baseUrl: 'https://example.com/v1', keyEnv: 'REMOTE_TEST_KEY', models: [{ id: 'org/model', capabilities }] });
  const names = allModels(db);
  assert.equal(names[0], local, 'explicitly free is a real price');
  assert.ok(names.includes(remote));
  assert.equal(laneOf(local), 'openai');
  assert.equal(modelId(local), local, 'ledger name keeps endpoint identity');
  assert.equal(sameModel(local, remote), false);
  assert.equal(endpointSpec(local).modelId, 'org/model');
  assert.equal(endpointSpec(local).capabilities.tokenLimit, 'max_completion_tokens');
  assert.deepEqual(effortsOf(local), ['low', 'high']);
  assert.deepEqual(listedPrice(local), { input: 0, output: 0, cacheRead: 1 });
  assert.equal(listedPrice(remote), null);
  assert.deepEqual(pricesFrom([{ id: 'org/model', pricing: { input: 2, output: 4 } }], [local, remote]), {});
  assert.ok(onModels(db, {}).includes(local));
  assert.ok(!onModels(db, {}).includes(remote));
  assert.match(offLine(db, remote, undefined, {}), /REMOTE_TEST_KEY/);
  assert.ok(onModels(db, { REMOTE_TEST_KEY: 'present' }).includes(remote));
  assert.ok(usableJobModels(db, {}).includes(local));
  assert.ok(!usableJobModels(db, { REMOTE_TEST_KEY: 'present' }).includes(remote));
  assert.ok(askableModels(db).includes(local));
  assert.ok(!askableModels(db).includes(endpointModelName('local', 'text')));
  db.close();
});

test('rediscovery preserves the user switch, manually entered models, and configured prices', () => {
  const db = database();
  const name = endpointModelName('local', 'foo');
  saveEndpoint(db, { slug: 'local', baseUrl: 'http://localhost:8000/v1' });
  setEndpointModel(db, 'local', { id: 'foo', capabilities: { tools: true, usage: true }, price: { input: 1, output: 2 } });
  setEndpointModel(db, 'local', { id: 'manual', capabilities: {} });
  assert.equal(modelStates(db)[name].on, true);
  setModel(db, name, false);
  recordEndpointDiscovery(db, 'local', [{ id: 'foo', ok: true, capabilities: { tools: true, schema: true, usage: true } }, { id: 'new', ok: false, note: 'refused', capabilities: {} }]);
  assert.equal(modelStates(db)[name].on, false);
  assert.equal(modelStates(db)[endpointModelName('local', 'new')].on, false);
  assert.equal(modelStates(db)[endpointModelName('local', 'manual')].on, true);
  assert.deepEqual(listedPrice(name), { input: 1, output: 2, cacheRead: 1 });
  setModel(db, name, true);
  saveEndpoint(db, { slug: 'local', baseUrl: 'http://localhost:9000/v1' });
  assert.equal(modelStates(db)[name].on, false, 'models must be checked against the changed endpoint');
  assert.equal(listedPrice(name).output, 2);
  assert.equal(endpointSpec(name).capabilities.tools, false);
  recordEndpointDiscovery(db, 'local', [{ id: 'foo', ok: true, capabilities: { tools: true, usage: true } }]);
  assert.equal(modelStates(db)[name].on, true);
  setEndpointModel(db, 'local', { id: 'foo', price: null });
  allModels(db);
  assert.equal(listedPrice(name), null, 'clearing the configured price does not substitute a price from other providers');
  assert.throws(() => recordEndpointDiscovery(db, 'local', [{ id: 'foo' }], { expected: { baseUrl: 'http://localhost:8000/v1', keyEnv: null } }), /changed during the model check/);
  removeEndpoint(db, 'local');
  assert.ok(!allModels(db).includes(name));
  assert.equal(endpointSpec(name), null);
  assert.equal(laneOf(name), 'openai', 'a removed endpoint is never an Anthropic model');
  db.close();
});

test('routing budgets require a price and usage data; manually selected schema models can have an unknown price', () => {
  const db = database();
  for (const name of ['haiku', 'sonnet', 'opus', 'fable']) setModel(db, name, false);
  const toolsAndSchema = { tools: true, schema: true };
  saveEndpoint(db, { slug: 'local', baseUrl: 'http://localhost:8000/v1', models: [
    { id: 'unmetered', capabilities: toolsAndSchema, price: { input: 1, output: 2 } },
    { id: 'unpriced', capabilities: { ...toolsAndSchema, usage: true } },
    { id: 'free', capabilities: toolsAndSchema, price: { input: 0, output: 0 } },
    { id: 'text', capabilities: { usage: true }, price: { input: 1, output: 2 } },
  ] });
  const free = endpointModelName('local', 'free');
  const unpriced = endpointModelName('local', 'unpriced');
  assert.deepEqual(usableJobModels(db), [free]);
  assert.equal(pickedModel(db, 'route.model'), free);
  setModel(db, free, false);
  assert.equal(pickedModel(db, 'route.model'), null);
  db.prepare('INSERT INTO meta VALUES (?, ?)').run('config.route.model', unpriced);
  assert.equal(pickedModel(db, 'route.model'), unpriced);
  db.close();
});
