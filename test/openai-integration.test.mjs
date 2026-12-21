import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { openDb, setMeta } from '../src/db.mjs';
import { saveEndpoint, removeEndpoint } from '../src/endpoints.mjs';
import { endpointSpec, recordEndpointDiscovery } from '../src/catalog.mjs';
import { callModel } from '../src/model.mjs';
import { chooseChatRoute } from '../src/route.mjs';
import { createChat } from '../src/chat.mjs';
import { newJob } from '../src/jobs.mjs';
import { runJob } from '../src/loop.mjs';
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
