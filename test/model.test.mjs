import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDb } from '../src/db.mjs';
import { saveEndpoint } from '../src/endpoints.mjs';
import { callModel, logRun, requestFor } from '../src/model.mjs';
import { paths, REPO_ROOT } from '../src/paths.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

test('a cheap-model call through the stand-in returns its JSON, and the stand-in is shown the request with who is asking', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-model-standin-'));
  const answerFile = join(root, 'answer.json');
  const captureFile = join(root, 'saw.json');
  writeFileSync(
    answerFile,
    JSON.stringify({
      is_error: false,
      result: '',
      structured_output: { pick: 'one' },
      usage: { input_tokens: 50, output_tokens: 12 },
      total_cost_usd: 0.001,
    }),
  );

  await withHome(
    freshHome(),
    {
      SUMO_AGENTS_MODEL_CMD: join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs'),
      STUB_ANSWER: answerFile,
      STUB_CAPTURE: captureFile,
    },
    async () => {
      const db = openDb();
      try {
        const result = await callModel(db, { system: 'sys prompt', prompt: 'hi', schema: { type: 'object' }, model: 'sonnet', kind: 'route' });
        assert.equal(result.ok, true, result.error ?? '');
        assert.deepEqual(result.data, { pick: 'one' });
        assert.deepEqual([result.usage.inputTokens, result.usage.outputTokens, result.usage.costUsd], [50, 12, 0.001]);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM model_runs').get().n, 0, 'the ledger row is its caller\'s to write, under its own kind');

        // The stand-in got exactly what the API would have been sent, and which of Sumo's callers is asking.
        const shown = JSON.parse(readFileSync(captureFile, 'utf8'));
        assert.deepEqual([shown.model, shown.kind, shown.system, shown.prompt], ['sonnet', 'route', 'sys prompt', 'hi']);
      } finally {
        db.close();
      }
    },
  );
});

test('a cheap-model call leaves room for the thinking every model but haiku now does, and stays a request the SDK sends without streaming', () => {
  const request = requestFor({ system: 'You label text.', prompt: 'p', schema: { type: 'object' }, model: 'sonnet' });
  assert.ok(request.max_tokens >= 8192, `thinking counts toward the limit: ${request.max_tokens} leaves too little for it and the answer`);
  // The SDK refuses a request that does not stream once its limit implies more than ten minutes at its own pace: 128,000 tokens an hour.
  assert.ok(request.max_tokens <= Math.floor(128_000 / 6), `${request.max_tokens} would have to stream`);
});

test('an endpoint structured-call failure records local diagnostics and any reported usage', async () => {
  let status = 429;
  let answer = { error: { message: 'remote payload disguised as a log entry' } };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await withHome(freshHome(), { SUMO_AGENTS_MODEL_CMD: '' }, async () => {
      const db = openDb();
      try {
        saveEndpoint(db, { slug: 'local', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: 'model', price: { input: 2, output: 4 }, capabilities: { schema: true, usage: true } }] });
        const args = { system: 's', prompt: 'p', schema: { type: 'object' }, model: 'openai/local/model', kind: 'route', retries: 0 };
        const throttled = await callModel(db, args);
        assert.equal(throttled.error, 'the endpoint is rate-limiting the request');
        logRun(db, { ...args, result: throttled, note: throttled.error, now: new Date().toISOString() });
        assert.doesNotMatch(readFileSync(join(paths().logs, 'scribe.log'), 'utf8'), /remote payload/);
        status = 200;
        answer = { choices: [{ message: { content: '{}' }, finish_reason: 'invalid' }], usage: { prompt_tokens: 100, completion_tokens: 20 } };
        const malformed = await callModel(db, args);
        assert.equal(malformed.ok, false);
        assert.deepEqual([malformed.usage.inputTokens, malformed.usage.outputTokens, malformed.usage.costUsd], [100, 20, 0.00028]);
      } finally { db.close(); }
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a cheap-model answer cut off or refused is said as such, and what it spent still comes back', async () => {
  let answer;
  let seen;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen = { url: req.url, beta: req.headers['anthropic-beta'] ?? '', body: JSON.parse(body) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', stop_details: null, ...answer }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const standIn = process.env.SUMO_AGENTS_MODEL_CMD;
  delete process.env.SUMO_AGENTS_MODEL_CMD;
  try {
    await withHome(freshHome(), { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'sk-ant-test' }, async () => {
      const db = openDb();
      try {
        const ask = () => callModel(db, { system: 's', prompt: 'p', schema: { type: 'object', properties: { ops: { type: 'array' } } }, model: 'haiku' });

        answer = { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"ops": [{"op": "add", "text": "half a' }], usage: { input_tokens: 1000, output_tokens: 8192 } };
        const cut = await ask();
        assert.equal(cut.ok, false);
        assert.match(cut.error, /cut off at 8192 tokens/);
        assert.equal(cut.usage.outputTokens, 8192, 'the tokens a cut-off answer spent are still counted');
        assert.ok(cut.usage.costUsd > 0);

        answer = { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: null }, content: [{ type: 'text', text: 'I can' }], usage: { input_tokens: 1000, output_tokens: 3 } };
        const refused = await ask();
        assert.equal(refused.ok, false);
        assert.match(refused.error, /declined to answer \(cyber\)/);
        assert.equal(refused.usage.inputTokens, 1000);

        answer = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }], usage: { input_tokens: 1000, output_tokens: 5 } };
        const garbled = await ask();
        assert.equal(garbled.ok, false);
        assert.equal(garbled.error, 'the answer was not the JSON that was asked for');
        assert.equal(garbled.usage.outputTokens, 5);

        answer = { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"ops": []}' }], usage: { input_tokens: 1000, output_tokens: 5 } };
        const fine = await ask();
        assert.equal(fine.ok, true, fine.error ?? '');
        assert.deepEqual(fine.data, { ops: [] });
        assert.equal(seen.body.output_config.format.type, 'json_schema');

        // A Claude Code token goes through the beta API: the same path, with the betas as a header.
        process.env.ANTHROPIC_API_KEY = 'sk-ant-oat-test';
        answer = { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"ops": [' }], usage: { input_tokens: 10, output_tokens: 8192 } };
        assert.match((await ask()).error, /cut off/);
        assert.equal(seen.url, '/v1/messages');
        assert.doesNotMatch(seen.beta, /structured-outputs/, 'structured output is GA: no beta for it on any path');
        assert.match(seen.beta, /oauth-2025-04-20/);
      } finally {
        db.close();
      }
    });
  } finally {
    if (standIn !== undefined) process.env.SUMO_AGENTS_MODEL_CMD = standIn;
    server.close();
  }
});

test('a cheap-model call is tried at most twice, and with no credential it names the variables to set', async () => {
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(529, { 'content-type': 'application/json', 'retry-after-ms': '10' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const standIn = process.env.SUMO_AGENTS_MODEL_CMD;
  delete process.env.SUMO_AGENTS_MODEL_CMD;
  try {
    const schema = { type: 'object' };
    await withHome(freshHome(), { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'sk-ant-test' }, async () => {
      const db = openDb();
      try {
        const busy = await callModel(db, { system: 's', prompt: 'p', schema, model: 'haiku' });
        assert.equal(busy.ok, false);
        assert.equal(hits, 2, 'one try and one retry, not the SDK default of three');
      } finally {
        db.close();
      }
    });
    await withHome(freshHome(), { ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_AUTH_TOKEN: '' }, async () => {
      const db = openDb();
      try {
        const none = await callModel(db, { system: 's', prompt: 'p', schema, model: 'haiku' });
        assert.equal(none.ok, false);
        assert.match(none.error, /no Anthropic credential — export ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN/);
      } finally {
        db.close();
      }
    });
  } finally {
    if (standIn !== undefined) process.env.SUMO_AGENTS_MODEL_CMD = standIn;
    server.close();
  }
});
