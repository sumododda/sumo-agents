import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { openDb, setMeta } from '../src/db.mjs';
import { saveEndpoint, removeEndpoint } from '../src/endpoints.mjs';
import { endpointSpec, recordEndpointDiscovery } from '../src/catalog.mjs';
import { callModel } from '../src/model.mjs';
import { chooseChatRoute } from '../src/route.mjs';
import { createChat } from '../src/chat.mjs';
import { abandon, newJob, settle } from '../src/jobs.mjs';
import { converse, paramsFor, runJob } from '../src/loop.mjs';
import { stateFile } from '../src/sessions.mjs';
import Anthropic from '@anthropic-ai/sdk';
import { addProject } from '../src/projects.mjs';
import { childEnv, runBash } from '../src/tools.mjs';
import { redact } from '../src/redact.mjs';
import { addServer, closeMcp, expand, gateMcp, mcpReady } from '../src/mcp.mjs';
import { ENTRY, REPO_ROOT } from '../src/paths.mjs';
import { join } from 'node:path';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const model = 'openai/local/org/model';
const key = 'local-endpoint-test-credential';
const usage = { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 30 } };
const response = (message, finish_reason = 'stop') => ({ choices: [{ message, finish_reason }], usage });
const env = {
  ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', CURSOR_API_KEY: '',
  SUMO_AGENTS_MODEL_CMD: '', LOCAL_ENDPOINT_KEY: key,
};

async function withEndpoint(handler, fn) {
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      requests.push({ path: req.url, auth: req.headers.authorization, body });
      const reply = handler(body, requests.length);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    } catch (cause) {
      res.writeHead(500).end(JSON.stringify({ error: { message: cause.message } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await withHome(freshHome(), env, async () => {
      const db = openDb();
      try {
        saveEndpoint(db, { slug: 'local', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, keyEnv: 'LOCAL_ENDPOINT_KEY', models: [
          { id: 'org/model', capabilities: { tools: true, schema: true, usage: true, stream: false, efforts: ['low'] }, price: { input: 2, output: 4, cacheRead: 0.5 } },
        ] });
        setMeta(db, 'config.chat.model', model);
        setMeta(db, 'config.memory.model', 'off');
        setMeta(db, 'config.route.scorecard', 'off');
        await fn(db, requests);
      } finally {
        await closeMcp();
        db.close();
      }
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('a standalone endpoint chat runs Sumo tools, charges its own price and protects its credential', async () => {
  await withEndpoint((body, n) => n === 1 ? response({ content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"echo endpoint-tool-result"}' } }] }, 'tool_calls') : response({ content: 'Done.' }), async (db, requests) => {
    assert.equal(childEnv().LOCAL_ENDPOINT_KEY, undefined);
    assert.doesNotMatch(redact(key).text, /local-endpoint-test-credential/);
    assert.throws(() => expand('${LOCAL_ENDPOINT_KEY}'), /own credential/);
    const chat = createChat(db, { model });
    try {
      chat.start();
      const outcome = await chat.say('Run the shell tool.');
      assert.equal(outcome.stop, 'end_turn', outcome.error);
      assert.equal(outcome.text, 'Done.');
      assert.equal(requests.length, 2);
      assert.equal(requests[0].path, '/v1/chat/completions');
      assert.ok(requests.every((r) => r.auth === `Bearer ${key}` && r.body.model === 'org/model'));
      assert.ok(requests[1].body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_1' && m.content.includes('endpoint-tool-result')));
      assert.deepEqual(db.prepare("SELECT model, input_tokens, output_tokens, cache_read_tokens, cost_usd FROM model_runs WHERE kind='chat' ORDER BY id").all().map((r) => ({ ...r })), [
        { model, input_tokens: 100, output_tokens: 20, cache_read_tokens: 30, cost_usd: 0.00025 },
        { model, input_tokens: 100, output_tokens: 20, cache_read_tokens: 30, cost_usd: 0.00025 },
      ]);
      const before = endpointSpec(model, db);
      saveEndpoint(db, { slug: 'local', baseUrl: `${before.baseUrl}/changed`, keyEnv: before.keyEnv });
      recordEndpointDiscovery(db, 'local', [{ id: before.modelId, ok: true, capabilities: before.capabilities }]);
      const changed = await chat.say('Another turn');
      assert.equal(changed.stop, 'error');
      assert.match(changed.error, /changed during this conversation/);
      assert.equal(requests.length, 2, 'existing history never moves to a different URL under the same name');
      removeEndpoint(db, 'local');
      const removed = await chat.say('Another turn');
      assert.equal(removed.stop, 'error');
      assert.equal(requests.length, 2, 'removing an endpoint stops subsequent requests');
    } finally { chat.end(); }
  });
});

test('a newly configured credential is removed from previously captured tool environments and reconnected MCP servers', async () => {
  await withHome(freshHome(), { NEW_ENDPOINT_KEY: 'shh' }, async () => {
    const db = openDb();
    try {
      const prior = childEnv();
      assert.equal(prior.NEW_ENDPOINT_KEY, 'shh');
      addServer('test', { command: process.execPath, args: [join(REPO_ROOT, 'test', 'fixtures', 'fake-mcp-server.mjs')], allow: 'all' });
      const previous = await mcpReady();
      saveEndpoint(db, { slug: 'local', baseUrl: 'http://localhost:12345/v1', keyEnv: 'NEW_ENDPOINT_KEY' });
      assert.doesNotMatch(redact('the key is shh').text, /shh/);
      const checked = await runBash({ command: 'test -z "$NEW_ENDPOINT_KEY" && echo protected' }, { cwd: REPO_ROOT, roots: [REPO_ROOT], env: prior, sandbox: false });
      assert.match(checked.content, /protected/);
      assert.equal((await gateMcp({ name: 'mcp__test__env' })).isError, true, 'the old server is unavailable after a credential was registered');
      const registry = await mcpReady();
      assert.notEqual(registry, previous);
      const result = await registry.call('mcp__test__env', { names: ['NEW_ENDPOINT_KEY'] });
      assert.match(result.content, /"NEW_ENDPOINT_KEY":null/);
    } finally {
      await closeMcp();
      db.close();
    }
  });
});

test('structured calls and automatic routing work with an endpoint alone and reject schema violations', async () => {
  await withEndpoint((body, n) => response({ content: n === 1 ? '{"answer":"yes"}' : n === 2 ? '{"answer":42}' : JSON.stringify({ kind: 'routine', surface: 'one spot', risky: false, model, effort: 'low', reason: 'simple' }) }), async (db, requests) => {
    const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };
    const args = { system: 'Answer as JSON.', prompt: 'say yes', schema, model, kind: 'test' };
    assert.deepEqual((await callModel(db, args)).data, { answer: 'yes' });
    const invalid = await callModel(db, args);
    assert.equal(invalid.ok, false);
    assert.match(invalid.error, /schema/);
    const route = await chooseChatRoute(db, { text: 'Add a comment' });
    assert.equal(route.model, model);
    assert.equal(requests.length, 3);
    assert.ok(requests.every(({ body }) => body.response_format.type === 'json_schema'));
    assert.equal(requests[2].body.reasoning_effort, 'low');
  });
});

test('the normal CLI chat entry point works without an Anthropic credential', async () => {
  await withEndpoint(() => response({ content: 'Connected through the endpoint.' }), async (db, requests) => {
    const chat = async (args, text) => {
      const child = spawn(process.execPath, [ENTRY, 'chat', ...args], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '';
      child.stdout.on('data', (data) => out += data);
      child.stderr.on('data', (data) => err += data);
      child.stdin.end(`${text}\n/exit\n`);
      const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      assert.equal(code, 0, err);
      assert.match(out, /Connected through the endpoint/);
    };
    await chat(['--model', model], 'hello');
    setMeta(db, 'config.chat.model', 'opus');
    await chat(['--resume'], 'continue');
    assert.equal(requests.length, 2);
    assert.ok(requests[1].body.messages.some((message) => message.role === 'assistant' && message.content === 'Connected through the endpoint.'));
  });
});

test('saved endpoint bindings prevent a resumed conversation from being redirected to a changed address', async () => {
  await withEndpoint(() => response({ content: 'Done.' }), async (db, requests) => {
    const first = createChat(db, { model });
    first.start();
    await first.say('private conversation context');
    const id = first.sessionId;
    first.end();
    const saved = JSON.parse(readFileSync(stateFile(id), 'utf8'));
    assert.match(saved.endpointBindings.local, /^[a-f0-9]{64}$/);
    const before = endpointSpec(model, db);
    saveEndpoint(db, { slug: 'local', baseUrl: `${before.baseUrl}/changed`, keyEnv: before.keyEnv });
    recordEndpointDiscovery(db, 'local', [{ id: before.modelId, ok: true, capabilities: before.capabilities }]);
    const resumed = createChat(db, { resume: 'last' });
    assert.throws(() => resumed.resume('last'), /changed during this conversation/);
    assert.equal(requests.length, 1);

    // An automatic route cannot select that endpoint after a resume which explicitly switches back to auto.
    const auto = createChat(db, { model: 'auto', route: async () => ({ model, effort: 'low', reason: 'test' }) });
    auto.resume('last');
    try {
      const turn = await auto.say('continue');
      assert.equal(turn.stop, 'error');
      assert.match(turn.error, /changed during this conversation/);
      assert.equal(requests.length, 1);
    } finally { auto.end(); }
  });
});

test('legacy custom sessions cannot silently reuse an endpoint whose identity was not recorded', async () => {
  await withEndpoint(() => response({ content: 'Done.' }), async (db, requests) => {
    const first = createChat(db, { model });
    first.start();
    await first.say('private context');
    const id = first.sessionId;
    first.end();
    const saved = JSON.parse(readFileSync(stateFile(id), 'utf8'));
    delete saved.endpointBindings;
    writeFileSync(stateFile(id), JSON.stringify(saved), { mode: 0o600 });
    const resumed = createChat(db, { resume: 'last' });
    assert.throws(() => resumed.resume('last'), /saved conversation did not record the address or key/);
    assert.equal(requests.length, 1);
  });
});

test('an endpoint binding survives switching to another endpoint and returning to a different model on the first', async () => {
  await withEndpoint(() => response({ content: 'Done.' }), async (db, requests) => {
    const before = endpointSpec(model, db);
    saveEndpoint(db, { slug: 'other', baseUrl: before.baseUrl, models: [{ id: 'test', capabilities: before.capabilities }] });
    const chat = createChat(db, { model });
    try {
      chat.start();
      await chat.say('private context');
      chat.route('openai/other/test');
      await chat.say('next endpoint');
      saveEndpoint(db, { slug: 'local', baseUrl: `${before.baseUrl}/changed`, keyEnv: before.keyEnv });
      recordEndpointDiscovery(db, 'local', [{ id: 'new-model', ok: true, capabilities: before.capabilities }]);
      chat.route('openai/local/new-model');
      const changed = await chat.say('continue');
      assert.equal(changed.stop, 'error');
      assert.match(changed.error, /changed during this conversation/);
      assert.equal(requests.length, 2);
    } finally { chat.end(); }
  });
});

test('a named text-only endpoint is rejected before a job is created', async () => {
  await withEndpoint(() => response({ content: 'Done.' }), async (db, requests) => {
    const before = endpointSpec(model, db);
    recordEndpointDiscovery(db, 'local', [{ id: 'text-only', ok: true, capabilities: { ...before.capabilities, tools: false } }]);
    const root = mkdtempSync(join(tmpdir(), 'sumo-text-only-job-'));
    try {
      addProject(db, root, { slug: 'endpoint-text-job' });
      await assert.rejects(newJob(db, { project: 'endpoint-text-job', title: 'Scout', task: 'Look at the project.', guide: 'none', agent: 'scout', route: { model: 'openai/local/text-only', effort: 'low', reason: 'named', risky: false } }), /does not support tool calls/);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
      assert.equal(requests.length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

test('several attempts preserve an explicitly named endpoint route', async () => {
  await withEndpoint(() => response({ content: 'Done.' }), async (db, requests) => {
    const root = mkdtempSync(join(tmpdir(), 'sumo-endpoint-attempts-'));
    try {
      const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
      git('init', '-q');
      writeFileSync(join(root, 'README.md'), 'test\n');
      git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial');
      addProject(db, root, { slug: 'endpoint-attempts' });
      // No configured price would make this endpoint ineligible for auto, but the user named it.
      recordEndpointDiscovery(db, 'local', [{ id: 'org/model', ok: true, capabilities: endpointSpec(model, db).capabilities, price: null }]);
      const made = await newJob(db, { project: 'endpoint-attempts', title: 'Change', task: 'Change the readme.', guide: 'none', agent: 'worker', attempts: 2, route: { model, effort: 'low', reason: 'named', risky: false } });
      assert.deepEqual(made.jobs.map((job) => job.model), [model, model]);
      assert.equal(requests.length, 0);
      for (const { id } of made.jobs) abandon(db, id);
      await settle(db, made.job.id);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

test('a failed metered endpoint request counts its usage once, and the budget stops a retry', async () => {
  await withEndpoint(() => response({ content: 'Done.' }), async (db) => {
    let attempts = 0;
    const send = async () => {
      attempts++;
      const cause = new Anthropic.APIConnectionError({ message: 'retryable failure after metered response' });
      cause.usage = { input_tokens: 70, cache_read_input_tokens: 30, output_tokens: 20 };
      throw cause;
    };
    const params = paramsFor({ model, effort: 'low', tools: [], text: 'hello', system: 'rules' });
    const result = await converse(db, params, { send, ctx: null, ledger: { kind: 'chat' }, retry: { limit: 3, baseMs: 0, capMs: 0 }, budget: { usd: 0.0005, spent: 0, warned: false } });
    assert.equal(result.stop, 'budget');
    assert.equal(attempts, 2);
    assert.equal(result.totals.inputTokens, 200);
    assert.equal(result.totals.outputTokens, 40);
    assert.equal(result.totals.costUsd, 0.0005);
    assert.deepEqual(db.prepare('SELECT ok,input_tokens,output_tokens,cost_usd FROM model_runs').all().map((r) => ({ ...r })), [
      { ok: 0, input_tokens: 100, output_tokens: 20, cost_usd: 0.00025 },
      { ok: 0, input_tokens: 100, output_tokens: 20, cost_usd: 0.00025 },
    ]);
  });
});

test('a scout job closes through the ordinary job tool on an endpoint model', async () => {
  const report = '## Summary\nlooked at the project\n## Files changed\nnone\n## Check\nnone\n## Learned\nnone\n';
  await withEndpoint(() => response({ content: null, tool_calls: [{ id: '../provider-call', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'DONE', report }) } }] }, 'tool_calls'), async (db, requests) => {
    const root = mkdtempSync(join(tmpdir(), 'sumo-endpoint-job-'));
    try {
      addProject(db, root, { slug: 'endpoint-job' });
      const { job } = await newJob(db, { project: 'endpoint-job', title: 'Scout', task: 'Look at the project.', guide: 'none', agent: 'scout', route: { model, effort: 'low', reason: 'test', risky: false } });
      const outcome = await runJob(db, job.id);
      assert.equal(outcome.stop, 'closed');
      assert.equal(outcome.job.status, 'done');
      assert.equal(requests.length, 1);
      assert.ok(requests[0].body.tools.some((tool) => tool.function.name === 'finish'));
      const ledger = db.prepare('SELECT model, cost_usd FROM model_runs WHERE job_id = ?').all(job.id);
      assert.deepEqual(ledger.map((row) => ({ ...row })), [{ model, cost_usd: 0.00025 }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

test('a job cannot silently send its saved brief to a changed endpoint', async () => {
  await withEndpoint(() => response({ content: 'unexpected request' }), async (db, requests) => {
    const root = mkdtempSync(join(tmpdir(), 'sumo-pinned-endpoint-job-'));
    try {
      addProject(db, root, { slug: 'pinned-job' });
      const { job } = await newJob(db, { project: 'pinned-job', title: 'Scout', task: 'Private task.', guide: 'none', agent: 'scout', route: { model, effort: 'low', reason: 'test', risky: false } });
      const before = endpointSpec(model, db);
      saveEndpoint(db, { slug: 'local', baseUrl: `${before.baseUrl}/changed`, keyEnv: before.keyEnv });
      recordEndpointDiscovery(db, 'local', [{ id: before.modelId, ok: true, capabilities: before.capabilities }]);
      await assert.rejects(runJob(db, job.id), /endpoint.*changed|address or key.*changed/);
      assert.equal(requests.length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
