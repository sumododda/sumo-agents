import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelStates } from '../src/catalog.mjs';
import { openDb } from '../src/db.mjs';
import { listEndpoints } from '../src/endpoints.mjs';
import { settingsPage } from '../src/settings.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const shown = (page) => page.lines({ columns: 110, rows: 60, plain: true }).map((line) => line.map(([t]) => t).join('')).join('\n');
const press = (page, ...keys) => keys.forEach((k) => page.key(k));
function onRow(page, label) {
  press(page, ...Array(80).fill('up'));
  for (let i = 0; i < 80; i++) {
    if (shown(page).split('\n').some((line) => line.startsWith(`> ${label} `))) return;
    page.key('down');
  }
  assert.fail(`no row ${label} on page:\n${shown(page)}`);
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const caps = { tools: true, schema: true, stream: true, usage: true, vision: false, efforts: [] };
function saved() {
  const db = openDb();
  try {
    return { endpoints: listEndpoints(db), switches: modelStates(db), runs: db.prepare('SELECT model,input_tokens,output_tokens FROM model_runs').all().map((row) => ({ ...row })) };
  } finally {
    db.close();
  }
}
function addEndpoint(page, slug, url, keyEnv = '') {
  onRow(page, '+ add endpoint');
  page.key('enter');
  page.paste(slug);
  page.key('down');
  page.paste(url);
  page.key('down');
  if (keyEnv) page.paste(keyEnv);
  onRow(page, 'Save endpoint');
  page.key('enter');
}

test('settings can add and discover a custom endpoint, keeping its credentials in the environment', async () => {
  await withHome(freshHome(), { LOCAL_API_KEY: 'never-stored-secret' }, async () => {
    const looked = [];
    const page = settingsPage({
      listEndpoint: async (endpoint) => { looked.push(['list', endpoint.baseUrl, endpoint.keyEnv]); return ['model-a']; },
      probeEndpoint: async (endpoint, id) => { looked.push(['probe', endpoint.slug, id]); return { ok: true, capabilities: caps }; },
    });
    addEndpoint(page, 'local', 'http://localhost:11434/v1', 'LOCAL_API_KEY');
    onRow(page, 'Discover models');
    page.key('enter');
    await settle();
    assert.deepEqual(looked, [['list', 'http://localhost:11434/v1', 'LOCAL_API_KEY'], ['probe', 'local', 'model-a']]);
    assert.match(shown(page), /model-a/);
    assert.doesNotMatch(shown(page), /never-stored-secret/);
    page.key('escape');
    assert.match(shown(page), /openai\/local\/model-a/);
    assert.match(shown(page), /local\s+1 model/);
    page.key('escape');
    assert.equal(saved().endpoints[0].keyEnv, 'LOCAL_API_KEY');
    assert.ok(!JSON.stringify(saved()).includes('never-stored-secret'));
  });
});

test('a manual model works when listing is unavailable; prices, endpoint changes and removal are persisted', async () => {
  await withHome(freshHome(), { ANTHROPIC_API_KEY: 'fake' }, async () => {
    let probes = 0;
    const page = settingsPage({
      listEndpoint: async () => { throw new Error('404 no model list'); },
      probeEndpoint: async () => { probes++; return { ok: true, capabilities: caps, usage: { input_tokens: 5, output_tokens: 2 } }; },
    });
    addEndpoint(page, 'local', 'http://localhost:8000/v1');
    onRow(page, 'Discover models');
    page.key('enter');
    await settle();
    assert.match(shown(page), /404 no model list.*add a model by id/);
    onRow(page, '+ add model');
    page.key('enter');
    page.paste('vendor/model');
    onRow(page, 'Input $/million');
    page.paste('0');
    onRow(page, 'Output $/million');
    page.paste('0');
    onRow(page, 'Add and test model');
    page.key('enter');
    await settle();
    assert.equal(probes, 1);
    assert.equal(saved().switches['openai/local/vendor/model'].on, true);
    assert.deepEqual(saved().endpoints[0].models[0].price, { input: 0, output: 0, cacheRead: 1 });
    assert.deepEqual(saved().runs, [{ model: 'openai/local/vendor/model', input_tokens: 5, output_tokens: 2 }]);
    onRow(page, 'vendor/model');
    page.key('enter');
    assert.match(shown(page), /Tools: yes · JSON schema: yes · Streaming: yes/);
    onRow(page, 'Input $/million');
    page.paste('2');
    onRow(page, 'Output $/million');
    page.paste('4');
    onRow(page, 'Cached $/million');
    page.paste('0.5');
    onRow(page, 'Save price');
    page.key('enter');
    assert.equal(probes, 1, 'editing prices does not make another model request');
    assert.deepEqual(saved().endpoints[0].models[0].price, { input: 2, output: 4, cacheRead: 0.25 });
    onRow(page, 'Base URL');
    page.paste('http://localhost:9000/v1');
    onRow(page, 'Save endpoint');
    page.key('enter');
    assert.equal(saved().endpoints[0].baseUrl, 'http://localhost:9000/v1');
    assert.equal(saved().switches['openai/local/vendor/model'].on, false, 'a changed endpoint must be tested again');
    page.key('escape');
    addEndpoint(page, 'other', 'https://example.test/v1');
    assert.equal(saved().endpoints.length, 2);
    onRow(page, 'Remove endpoint');
    page.key('enter');
    page.key('n');
    assert.equal(saved().endpoints.length, 2);
    onRow(page, 'Remove endpoint');
    page.key('enter');
    page.key('y');
    assert.deepEqual(saved().endpoints.map((e) => e.slug), ['local']);
    page.key('escape');
    assert.ok(page.summary().some((text) => text === 'other removed'));
  });
});
