import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { isRetryableOpenAIError, listOpenAIModels, probeOpenAIModel, sendOpenAI } from '../src/openai.mjs';
import { BASH_TOOL, EDITOR_TOOL } from '../src/tools.mjs';

const name = 'openai/local/org/model';
const specFor = (baseUrl, capabilities = {}) => ({
  slug: 'local', baseUrl, keyEnv: 'LOCAL_KEY', name, modelId: 'org/model',
  capabilities: { stream: true, usage: true, streamUsage: true, tools: true, schema: true, vision: true, efforts: [], ...capabilities },
});
const env = { LOCAL_KEY: 'test-secret-123456789' };
const prompt = (over = {}) => ({
  model: name, max_tokens: 256,
  system: [{ type: 'text', text: 'rules', cache_control: { type: 'ephemeral' } }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
  ...over,
});
const usage = { prompt_tokens: 12, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } };
const normalized = { input_tokens: 8, output_tokens: 5, cache_read_input_tokens: 4 };
const json = (message, finish_reason = 'stop', spent = usage) => ({ choices: [{ message, finish_reason }], usage: spent });

async function withServer(handler, fn) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => handler(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks)) : null));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}/v1/`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const sendJson = (res, value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
const delta = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const sse = (...events) => events.map((event) => 'data: ' + (event === '[DONE]' ? event : JSON.stringify(event)) + '\r\n\r\n').join('');

test('discovers ids on the configured path and streams complete tool calls, usage and results', async () => {
  const seen = [];
  await withServer((req, res, body) => {
    assert.equal(req.headers.authorization, `Bearer ${env.LOCAL_KEY}`);
    if (req.url === '/v1/models') return sendJson(res, { data: [{ id: 'org/model' }, { id: 'other' }, { id: 'org/model' }] });
    assert.equal(req.url, '/v1/chat/completions');
    seen.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (seen.length === 1) {
      const data = sse(
        delta({ content: 'Let me look. ' }),
        delta({ tool_calls: [{ index: 0, id: 'c0', type: 'function', function: { name: 'bash', arguments: '{"com' } }, { index: 1, id: 'c1', type: 'function', function: { name: 'str_replace_based_edit_tool', arguments: '{"command":"view",' } }] }),
        delta({ tool_calls: [{ index: 1, function: { arguments: '"path":"a.txt"}' } }, { index: 0, function: { arguments: 'mand":"ls"}' } }] }),
        delta({}, 'tool_calls'), { choices: [], usage }, '[DONE]',
      );
      const at = data.indexOf('com');
      res.write(data.slice(0, at));
      res.end(data.slice(at));
    } else res.end(sse(delta({ content: 'finished' }), delta({}, 'stop'), { choices: [], usage }, '[DONE]'));
  }, async (baseUrl) => {
    const spec = specFor(baseUrl);
    assert.deepEqual(await listOpenAIModels(spec, { env }), ['org/model', 'other']);
    const params = prompt({ tools: [BASH_TOOL, EDITOR_TOOL, { type: 'web_search_20260318', name: 'web_search' }] });
    const texts = [], blocks = [];
    const first = await sendOpenAI(params, spec, { env, onText: (t) => texts.push(t), onBlock: (b) => blocks.push(b) });
    assert.equal(first.model, name);
    assert.equal(first.stop_reason, 'tool_use');
    assert.deepEqual(first.usage, normalized);
    assert.deepEqual(first.content, [
      { type: 'text', text: 'Let me look. ' },
      { type: 'tool_use', id: 'c0', name: 'bash', input: { command: 'ls' } },
      { type: 'tool_use', id: 'c1', name: 'str_replace_based_edit_tool', input: { command: 'view', path: 'a.txt' } },
    ]);
    assert.deepEqual(blocks, first.content);
    assert.deepEqual(texts, ['Let me look. ']);
    const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'ab==' } };
    params.messages.push({ role: 'assistant', content: first.content }, { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'c0', content: 'shell answer' },
      { type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'editor answer' }, picture] },
      { type: 'text', text: 'a further instruction' },
    ] });
    const second = await sendOpenAI(params, spec, { env });
    assert.equal(second.stop_reason, 'end_turn');
    assert.equal(second.content[0].text, 'finished');
    assert.equal(seen[0].model, 'org/model');
    assert.deepEqual(seen[0].messages, [{ role: 'system', content: 'rules' }, { role: 'user', content: 'Hello' }]);
    assert.deepEqual(seen[0].tools.map((t) => t.function.name), ['bash', 'str_replace_based_edit_tool']);
    assert.equal(seen[0].tools[0].function.parameters.properties.command.type, 'string');
    assert.equal(seen[0].stream_options.include_usage, true);
    assert.equal('cache_control' in seen[0], false);
    assert.deepEqual(seen[1].messages.slice(2, 5).map((m) => [m.role, m.tool_call_id]), [['assistant', undefined], ['tool', 'c0'], ['tool', 'c1']]);
    assert.equal(seen[1].messages[2].tool_calls[1].function.arguments, '{"command":"view","path":"a.txt"}');
    assert.ok(seen[1].messages[5].content.some((part) => part.type === 'image_url' && part.image_url.url === 'data:image/png;base64,ab=='));
  });
});

test('non-streamed output supports schema, effort, and compaction, without provider-specific fields', async () => {
  const requests = [];
  const fetchImpl = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(json({ content: '{"answer":"yes"}' }));
  };
  const spec = specFor('https://example.com/v1', { stream: false, efforts: ['low'], tokenLimit: 'max_completion_tokens' });
  const schema = { type: 'object', properties: { answer: { type: 'string' } } };
  const result = await sendOpenAI(prompt({ output_config: { effort: 'low', format: { type: 'json_schema', schema } } }), spec, { fetchImpl, env });
  assert.equal(result.content[0].text, '{"answer":"yes"}');
  assert.equal(requests[0].max_completion_tokens, 256);
  assert.equal(requests[0].reasoning_effort, 'low');
  assert.deepEqual(requests[0].response_format.json_schema.schema, schema);
  assert.equal(requests[0].response_format.json_schema.strict, false, 'optional object properties need the ordinary schema mode');
  assert.equal(requests[0].stream, false);
  const compact = await sendOpenAI(prompt({ compaction: { type: 'summarize', instructions: 'Summarize all prior work.' }, tools: [BASH_TOOL] }), spec, { fetchImpl, env });
  assert.deepEqual(compact.content, [{ type: 'compaction', content: '{"answer":"yes"}', openai: true }]);
  assert.match(requests[1].messages.at(-1).content, /Summarize all prior work/);
  assert.equal('tools' in requests[1], false);
});

test('a truncated or malformed tool call is never handed to the loop for execution', async () => {
  const spec = specFor('https://example.com/v1');
  const feed = (value) => async () => new Response(value, { headers: { 'content-type': 'text/event-stream' } });
  const tool = delta({ tool_calls: [{ index: 0, id: 'c0', function: { name: 'bash', arguments: '{"command":' } }] });
  const params = prompt({ tools: [BASH_TOOL] });
  await assert.rejects(sendOpenAI(params, spec, { env, fetchImpl: feed(sse(tool)) }), /ended before/);
  await assert.rejects(sendOpenAI(params, spec, { env, fetchImpl: feed(sse(tool, delta({}, 'tool_calls'), { choices: [], usage }, '[DONE]')) }), /invalid tool arguments/);
  const truncated = await sendOpenAI(params, spec, { env, fetchImpl: feed(sse(tool, delta({}, 'length'), { choices: [], usage }, '[DONE]')) });
  assert.equal(truncated.stop_reason, 'max_tokens');
  assert.equal(truncated.content.some((b) => b.type === 'tool_use'), false);
});

test('validation errors retain the usage the endpoint already reported', async () => {
  const spec = specFor('https://example.com/v1', { stream: false });
  const malformed = json({ tool_calls: [{ id: 'bad', function: { name: 'bash', arguments: 'not JSON' } }] }, 'tool_calls');
  for (const response of [malformed, json({ content: 'ok' }, 'unexpected_reason')]) {
    await assert.rejects(sendOpenAI(prompt({ tools: [BASH_TOOL] }), spec, { env, fetchImpl: async () => Response.json(response) }), (cause) => {
      assert.deepEqual(cause.usage, normalized);
      return true;
    });
  }
  let attempts = 0;
  await assert.rejects(sendOpenAI(prompt(), spec, {
    env,
    retries: 2,
    fetchImpl: async () => {
      attempts++;
      return Response.json(json({ content: 'partial' }, null));
    },
  }), (cause) => {
    assert.deepEqual(cause.usage, normalized);
    assert.equal(isRetryableOpenAIError(cause), true);
    return true;
  });
  assert.equal(attempts, 1, 'the caller must account for the billed attempt before deciding to repeat it');
});

test('HTTP errors retain status and the retry-after header, but never the endpoint key', async () => {
  const spec = specFor('https://example.com/v1', { stream: false });
  const fetchImpl = async () => Response.json({ error: { message: 'rejected ' + env.LOCAL_KEY } }, { status: 429, headers: { 'retry-after': '1' } });
  await assert.rejects(sendOpenAI(prompt(), spec, { fetchImpl, env }), (cause) => {
    assert.equal(cause.status, 429);
    assert.equal(cause.headers.get('retry-after'), '1');
    assert.equal(isRetryableOpenAIError(cause), true);
    assert.ok(!String(cause).includes(env.LOCAL_KEY));
    return true;
  });
  await assert.rejects(sendOpenAI(prompt(), spec, { fetchImpl, env: {} }), /LOCAL_KEY/);
});

test('a stored endpoint with an invalid or runtime credential variable never makes a request', async () => {
  for (const keyEnv of ['PATH', 'SUMO_TOOL', 'NOT-A-VARIABLE']) {
    const spec = { ...specFor('https://example.com/v1'), keyEnv };
    let called = false;
    const fetchImpl = async () => {
      called = true;
      return Response.json(json({ content: 'ok' }));
    };
    await assert.rejects(sendOpenAI(prompt(), spec, { fetchImpl, env: { [keyEnv]: 'test-value' } }), /endpoint credential.*(?:reserved|environment variable)/);
    assert.equal(called, false);
  }
});

test('stored endpoint addresses with empty query or fragment delimiters are rejected', async () => {
  for (const baseUrl of ['https://example.com/v1?', 'https://example.com/v1#']) {
    let called = false;
    await assert.rejects(sendOpenAI(prompt(), specFor(baseUrl), {
      env,
      fetchImpl: async () => {
        called = true;
        return Response.json(json({ content: 'ok' }));
      },
    }), /without credentials, a query or a fragment/);
    assert.equal(called, false);
  }
});

test('long MCP names are reversible and reasoning is replayed only on the model that provided it', async () => {
  const toolName = 'mcp__server__' + 'long_tool_name_'.repeat(6);
  const spec = specFor('https://example.com/v1', { stream: false });
  const seen = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    const alias = body.tools[0].function.name;
    return Response.json(seen.length === 1
      ? json({ reasoning_content: 'thinking here', content: null, tool_calls: [{ id: 'mcp-call', type: 'function', function: { name: alias, arguments: '{}' } }] }, 'tool_calls')
      : json({ content: 'ok' }));
  };
  const params = prompt({ tools: [{ name: toolName, description: 'an MCP function', input_schema: { type: 'object' } }] });
  const first = await sendOpenAI(params, spec, { env, fetchImpl });
  assert.match(seen[0].tools[0].function.name, /^[a-zA-Z0-9_-]{1,64}$/);
  assert.equal(first.content[1].name, toolName);
  params.messages.push({ role: 'assistant', content: first.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'mcp-call', content: 'answer' }] });
  await sendOpenAI(params, spec, { env, fetchImpl });
  assert.equal(seen[1].messages[2].tool_calls[0].function.name, seen[0].tools[0].function.name);
  assert.equal(seen[1].messages[2].reasoning_content, 'thinking here');
  await sendOpenAI(params, { ...spec, name: 'openai/elsewhere/model' }, { env, fetchImpl });
  assert.equal('reasoning_content' in seen[2].messages[2], false);
});

test('a paid model that promised usage cannot run tools on an unmetered response', async () => {
  const spec = { ...specFor('https://example.com/v1', { streamUsage: false }), price: { input: 1, output: 2 } };
  const fetchImpl = async (_url, init) => {
    assert.equal(JSON.parse(init.body).stream, false, 'only the non-streamed response was discovered to report usage');
    return Response.json(json({ content: null, tool_calls: [{ id: 'c0', function: { name: 'bash', arguments: '{"command":"ls"}' } }] }, 'tool_calls', null));
  };
  await assert.rejects(sendOpenAI(prompt({ tools: [BASH_TOOL] }), spec, { fetchImpl, env }), /did not report token usage/);
});

test('a priced endpoint that reports usage in SSE without accepting stream_options keeps its metered stream', async () => {
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.stream_options || body.reasoning_effort) return Response.json({ error: { message: 'unsupported' } }, { status: 400 });
    if (!body.stream) return Response.json(json({ content: 'ok' }, 'stop', null));
    const result = body.messages.find((m) => m.role === 'tool');
    const reply = body.tools && !result
      ? delta({ tool_calls: [{ index: 0, id: 'test-call', function: { name: 'sumo_probe', arguments: '{"value":"ok"}' } }] }, 'tool_calls')
      : delta({ content: result?.content ?? (body.response_format ? '{"sumo":"ok"}' : 'ok') }, 'stop');
    return new Response(sse(reply, { choices: [], usage }, '[DONE]'), { headers: { 'content-type': 'text/event-stream' } });
  };
  const endpoint = { slug: 'local', baseUrl: 'https://example.com/v1' };
  const probed = await probeOpenAIModel(endpoint, 'org/model', { fetchImpl });
  assert.equal(probed.ok, true);
  assert.equal(probed.capabilities.stream, true);
  assert.equal(probed.capabilities.streamUsage, false);
  const spec = { ...specFor(endpoint.baseUrl, probed.capabilities), price: { input: 1, output: 2 } };
  const result = await sendOpenAI(prompt(), spec, { fetchImpl, env });
  assert.equal(result.streamed, true);
  assert.deepEqual(result.usage, normalized);
});

test('discovery tests the model capability round trip, with usage and a stream fallback', async () => {
  let calledTool = false, gotToolResult = false;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.stream || body.reasoning_effort || body.messages.some((m) => Array.isArray(m.content))) return Response.json({ error: { message: 'unsupported' } }, { status: 400 });
    if (body.response_format) return Response.json(json({ content: '{"sumo":"ok"}' }));
    if (body.tools && !body.messages.some((m) => m.role === 'tool')) {
      calledTool = true;
      const fn = body.tools[0].function.name;
      return Response.json(json({ content: null, tool_calls: [{ id: 'test-call', type: 'function', function: { name: fn, arguments: '{"value":"ok"}' } }] }, 'tool_calls'));
    }
    if (body.messages.some((m) => m.role === 'tool')) {
      gotToolResult = true;
      return Response.json(json({ content: body.messages.find((m) => m.role === 'tool').content }));
    }
    return Response.json(json({ content: 'ok' }));
  };
  const probed = await probeOpenAIModel({ slug: 'local', baseUrl: 'https://example.com/v1' }, 'org/model', { fetchImpl, env });
  assert.ok(probed.ok);
  assert.equal(probed.capabilities.tools, true);
  assert.equal(probed.capabilities.schema, true);
  assert.equal(probed.capabilities.stream, false);
  assert.equal(probed.capabilities.usage, true);
  assert.ok(calledTool && gotToolResult);
  assert.ok(probed.usage.output_tokens >= 5);
});

test('discovery keeps a smaller working output cap and the endpoint token limit parameter', async () => {
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if ('max_tokens' in body || body.max_completion_tokens > 2048) {
      return Response.json({ error: { message: 'unsupported token limit' } }, { status: 400 });
    }
    return Response.json(json({ content: 'ok' }));
  };
  const probed = await probeOpenAIModel({ slug: 'local', baseUrl: 'https://example.com/v1' }, 'small', { fetchImpl });
  assert.equal(probed.ok, true);
  assert.equal(probed.capabilities.tokenLimit, 'max_completion_tokens');
  assert.equal(probed.capabilities.maxOutputTokens, 2048);
});

test('discovery uses the lowest supported effort when probing reasoning models for streamed tools', async () => {
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if ((body.reasoning_effort && body.reasoning_effort !== 'low') || body.messages.some((m) => Array.isArray(m.content))) return Response.json({ error: { message: 'unsupported' } }, { status: 400 });
    if (!body.stream) return Response.json(json({ content: 'ok' }));
    const chunk = (...events) => new Response(sse(...events, { choices: [], usage }, '[DONE]'), { headers: { 'content-type': 'text/event-stream' } });
    if (body.tools) {
      if (body.reasoning_effort !== 'low' || body.max_tokens < 2048) return chunk(delta({}, 'length'));
      const answer = body.messages.find((m) => m.role === 'tool');
      if (answer) return chunk(delta({ content: answer.content }), delta({}, 'stop'));
      return chunk(delta({ tool_calls: [{ index: 0, id: 'test-call', function: { name: 'sumo_probe', arguments: '{"value":"ok"}' } }] }), delta({}, 'tool_calls'));
    }
    return chunk(delta({ content: body.response_format ? '{"sumo":"ok"}' : 'ok' }), delta({}, 'stop'));
  };
  const probed = await probeOpenAIModel({ slug: 'local', baseUrl: 'https://example.com/v1' }, 'reasoner', { fetchImpl });
  assert.equal(probed.ok, true);
  assert.deepEqual(probed.capabilities.efforts, ['low']);
  assert.equal(probed.capabilities.tools, true);
  assert.equal(probed.capabilities.stream, true);
  assert.equal(probed.capabilities.streamUsage, true);
});

test('an endpoint cannot echo its key back in model ids or successful text, including across chunks', async () => {
  const env = { LOCAL_KEY: 'xy' };
  const spec = specFor('https://example.com/v1');
  const listed = async () => Response.json({ data: [{ id: 'xy' }, { id: 'some-xy-model' }, { id: 'model' }] });
  assert.deepEqual(await listOpenAIModels(spec, { env, fetchImpl: listed }), ['model']);
  const fetchImpl = async () => new Response(sse(
    delta({ content: 'before x', reasoning_content: 'thought x' }),
    delta({ content: 'y after', reasoning_content: 'y more' }),
    delta({}, 'stop'), { choices: [], usage }, '[DONE]',
  ), { headers: { 'content-type': 'text/event-stream' } });
  const spoken = [], thought = [];
  const reply = await sendOpenAI(prompt(), spec, { env, fetchImpl, onText: (t) => spoken.push(t), onThinking: (_delta, snapshot) => thought.push(snapshot) });
  assert.equal(spoken.join(''), 'before [redacted] after');
  assert.equal(thought.at(-1), 'thought [redacted] more');
  assert.ok(reply.content.every((b) => !JSON.stringify(b).includes('xy')));
  const short = await sendOpenAI(prompt(), specFor('https://example.com/v1', { stream: false }), {
    env: { LOCAL_KEY: 'a' }, fetchImpl: async () => Response.json(json({ content: 'a here' })),
  });
  assert.equal(short.content[0].text.includes('a'), false, 'even a short key must not be duplicated in the redaction marker');
});

test('model discovery omits invalid names before showing them or handing them to the registry', async () => {
  const spec = specFor('https://example.com/v1');
  const ids = ['model', ' model ', 'another/model', 'bad\u001b[2J', 'bad\u202e', 'x'.repeat(1025), ' ', 'test-secret-123456789'];
  const fetchImpl = async () => Response.json({ data: ids.map((id) => ({ id })) });
  assert.deepEqual(await listOpenAIModels(spec, { fetchImpl, env }), ['model', 'another/model']);
});

test('credential echoes in direct or escaped tool arguments and structured answers are refused', async () => {
  const spec = specFor('https://example.com/v1', { stream: false });
  const env = { LOCAL_KEY: 'xy' };
  const tool = (arguments_, id = 'c1', name = 'bash') => async () => Response.json(json({ content: null, tool_calls: [{ id, function: { name, arguments: arguments_ } }] }, 'tool_calls'));
  for (const fetchImpl of [tool('{"command":"xy"}'), tool('{"command":"\\u0078y"}'), tool('{"xy":true}'), tool('{"command":"ls"}', 'xy')]) {
    await assert.rejects(sendOpenAI(prompt({ tools: [BASH_TOOL] }), spec, { fetchImpl, env }), /credential/);
  }
  const shaped = prompt({ output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } });
  await assert.rejects(sendOpenAI(shaped, spec, { env, fetchImpl: async () => Response.json(json({ content: '{"value":"\\u0078y"}' })) }), /credential/);
});
