// A reply that begins and then goes silent: the request is dropped after a bound and handed to the loop's own retry, where it
// is counted like any other — while a stream that only pings, one that is slow but alive, and a long wait before the first
// byte are all left alone.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { openDb } from '../src/db.mjs';
import { converse, paramsFor, RETRY, retryable, sendToApi, STREAM_IDLE_MS, wentSilent } from '../src/loop.mjs';
import { REPO_ROOT } from '../src/paths.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const event = (name, data) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
const START = event('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-haiku-5-5', stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } } });
const OPEN = event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
const word = (text) => event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
const END = [event('content_block_stop', { index: 0 }), event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }), event('message_stop', {})].join('');
const PING = 'event: ping\ndata: {"type": "ping"}\n\n';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** An API that answers each request as `script(res)` writes it; what it left open is closed with the test. */
async function withApi(script, run) {
  const open = new Set();
  const server = createServer((req, res) => {
    open.add(res);
    res.on('close', () => open.delete(res));
    req.resume();
    req.on('end', () => script(res));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await withHome(freshHome(), { ANTHROPIC_API_KEY: 'sk-ant-api03-test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}` }, run);
  } finally {
    for (const res of open) res.destroy();
    server.close();
  }
}
const streamed = (res) => res.writeHead(200, { 'content-type': 'text/event-stream' });
const request = () => paramsFor({ model: 'haiku', effort: 'none', tools: [], text: 'hello', system: 'test' });

test('a reply that begins and then sends nothing is dropped after the bound, and fails as a connection does: the loop may send it again', async () => {
  let requests = 0;
  await withApi(
    (res) => {
      requests++;
      streamed(res);
      res.write(START + OPEN + word('half a'));
    },
    async () => {
      const said = [];
      const began = Date.now();
      const failure = await sendToApi(request(), { idleMs: 150, onText: (t) => said.push(t) }).then(() => null, (cause) => cause);
      assert.ok(failure, 'the request ended');
      assert.ok(Date.now() - began < 5000, 'long before any request timeout');
      assert.deepEqual(said, ['half a'], 'what came before the silence was streamed');
      assert.equal(retryable(failure), true, 'the loop retries it');
      assert.match(failure.message, /the reply stopped arriving/);
      assert.equal(requests, 1, 'the transport itself sent nothing again');
    },
  );
});

test('a stream that only pings is alive: the keep-alives the SDK never shows count, and the reply arrives whole', async () => {
  await withApi(
    async (res) => {
      streamed(res);
      res.write(START);
      // Four times the bound, a ping every fifth of it: a model thinking, or the API running a search on its side.
      for (let i = 0; i < 20; i++) {
        await wait(30);
        res.write(PING);
      }
      res.end(OPEN + word('done') + END);
    },
    async () => {
      let alive = 0;
      const message = await sendToApi(request(), { idleMs: 150, onAlive: () => alive++ });
      assert.equal(message.content[0].text, 'done');
      assert.ok(alive >= 20, `every piece that arrived was heard (${alive})`);
    },
  );
});

test('a reply that is slow but alive is not cut: words further apart than a ping, each inside the bound', async () => {
  await withApi(
    async (res) => {
      streamed(res);
      res.write(START + OPEN);
      for (const part of ['slow ', 'but ', 'here']) {
        await wait(80);
        res.write(word(part));
      }
      res.end(END);
    },
    async () => {
      const message = await sendToApi(request(), { idleMs: 250 });
      assert.equal(message.content[0].text, 'slow but here');
    },
  );
});

test('the wait before the first byte is not the silence: a long prompt being read sends nothing, and is left to the request timeout', async () => {
  await withApi(
    async (res) => {
      // Three times the bound before the reply begins at all.
      await wait(300);
      streamed(res);
      res.end(START + OPEN + word('read it all') + END);
    },
    async () => {
      const message = await sendToApi(request(), { idleMs: 100 });
      assert.equal(message.content[0].text, 'read it all');
    },
  );
});

test("the user's stop wins over a silence: a turn they ended is interrupted, not retried", async () => {
  await withApi(
    (res) => {
      streamed(res);
      res.write(START);
    },
    async () => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 50);
      const failure = await sendToApi(request(), { idleMs: 5000, signal: stop.signal }).then(() => null, (cause) => cause);
      assert.equal(retryable(failure), false);
    },
  );
});

test('a silent stream is counted like any retry: said to whoever watches with its reason, the request sent again, and the reply that then comes kept', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    const retries = [];
    let sent = 0;
    const send = async () => {
      if (++sent === 1) throw wentSilent(STREAM_IDLE_MS);
      return { model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'here now' }], usage: { input_tokens: 1, output_tokens: 1 } };
    };
    const outcome = await converse(db, request(), { send, ledger: { kind: 'chat' }, ctx: {}, retry: { ...RETRY, baseMs: 1, capMs: 2 }, onRetry: (r) => retries.push(r) });
    assert.equal(outcome.stop, 'end_turn');
    assert.equal(outcome.text, 'here now');
    assert.equal(retries.length, 1);
    assert.equal(retries[0].attempt, 1);
    assert.match(retries[0].reason, /the reply stopped arriving: nothing came for 90 s/);
    db.close();
  });
});

test('a request cut for silence leaves no timer behind: the process that made it exits by itself', () => {
  const script = `
    import { createServer } from 'node:http';
    const { sendToApi, paramsFor } = await import(${JSON.stringify(`${REPO_ROOT}/src/loop.mjs`)});
    const server = createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(${JSON.stringify(START)}); }); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:' + server.address().port;
    const failed = await sendToApi(paramsFor({ model: 'haiku', effort: 'none', tools: [], text: 'hi', system: 's' }), { idleMs: 100 }).then(() => 'answered', (c) => c.message);
    console.log(failed);
    server.closeAllConnections();
    server.close();
  `;
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, SUMO_AGENTS_HOME: freshHome(), ANTHROPIC_API_KEY: 'sk-ant-api03-test' } });
  assert.equal(run.signal, null, `the process hung: ${run.stderr}`);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /the reply stopped arriving/);
});
