import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { endpointCredentialNameProblem } from './auth.mjs';
import { functionToolSchemas } from './tools.mjs';

const TIMEOUT_MS = 600_000;
const IDLE_MS = 90_000;
const MAX_OUTPUT = 8192;
const PROBE_TOKENS = 2048;

/** A failure of the configured endpoint, with the status and retry headers the conversation loop reads. */
class OpenAIError extends Error {
  constructor(message, { status, headers, connection = false } = {}) {
    super(message);
    this.name = 'OpenAIError';
    this.status = status;
    this.headers = headers;
    this.connection = connection;
  }
}

export const isRetryableOpenAIError = (cause) => cause instanceof OpenAIError &&
  (cause.connection || cause.status === 408 || cause.status === 409 || cause.status === 429 || cause.status >= 500);

function endpointUrl(endpoint, path) {
  let url;
  try {
    url = new URL(endpoint.baseUrl);
  } catch {
    throw new OpenAIError('the endpoint needs a valid base URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
    throw new OpenAIError('the endpoint needs an HTTP(S) base URL without credentials, a query or a fragment');
  }
  return url.href.replace(/\/+$/, '') + path;
}

function endpointKey(endpoint, env) {
  if (!endpoint.keyEnv) return null;
  const problem = endpointCredentialNameProblem(endpoint.keyEnv);
  if (problem) throw new OpenAIError(problem);
  const key = env[endpoint.keyEnv]?.trim();
  if (!key) throw new OpenAIError(`export ${endpoint.keyEnv} in the shell Sumo starts from`);
  return key;
}

const hasKey = (value, key) => Boolean(key && typeof value === 'string' && value.includes(key));

/** A marker that cannot itself hold this credential or create it across the edges of a replacement. */
function keyMarker(key) {
  if (!key || (!key.includes('[') && !key.includes(']') && !'[redacted]'.includes(key))) return '[redacted]';
  for (let point = 0x2588; ; point++) {
    const marker = String.fromCodePoint(point);
    if (!key.includes(marker)) return marker;
  }
}

const safeMessage = (message, key) => {
  const words = String(message).replace(/[\x00-\x1f\x7f]+/g, ' ');
  return (key ? words.replaceAll(key, keyMarker(key)) : words).slice(0, 300);
};
const httpError = (error, response, key) => new OpenAIError(
  `${response.status}: ${safeMessage(error?.error?.message ?? error?.message ?? response.statusText ?? 'request failed', key)}`,
  { status: response.status, headers: new Headers([...response.headers].filter(([name, value]) => ['retry-after', 'retry-after-ms'].includes(name) && !hasKey(value, key))) },
);

/** A request uses only the endpoint's named credential, and never follows a redirect to another address. */
async function request(endpoint, path, body, read, {
  fetchImpl = fetch, env = process.env, signal, idleMs = IDLE_MS, timeoutMs = TIMEOUT_MS, onAlive,
} = {}) {
  if (signal?.aborted) throw new OpenAIError('the request was cancelled');
  const key = endpointKey(endpoint, env);
  const url = endpointUrl(endpoint, path);
  const idle = new AbortController();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signals = [idle.signal, timeout, ...(signal ? [signal] : [])];
  let timer;
  const heard = () => {
    onAlive?.();
    if (!body?.stream) return;
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), idleMs);
  };
  try {
    const response = await fetchImpl(url, {
      method: body ? 'POST' : 'GET',
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.any(signals), redirect: 'error',
    });
    heard();
    if (!response.ok) {
      let error;
      try { error = await response.json(); } catch { /* The status still says what went wrong. */ }
      throw httpError(error, response, key);
    }
    return await read(response, heard, key);
  } catch (cause) {
    if (signal?.aborted) throw new OpenAIError('the request was cancelled');
    if (idle.signal.aborted) throw new OpenAIError('the reply stopped arriving', { connection: true });
    if (timeout.aborted) throw new OpenAIError('the request timed out', { connection: true });
    if (cause instanceof OpenAIError) throw cause;
    if (cause instanceof SyntaxError) throw new OpenAIError('the endpoint returned an unreadable JSON response');
    if (cause instanceof TypeError || cause?.name === 'AbortError') throw new OpenAIError('the endpoint connection failed', { connection: true });
    throw new OpenAIError(safeMessage(cause?.message ?? cause, key));
  } finally {
    clearTimeout(timer);
  }
}

export async function listOpenAIModels(endpoint, options) {
  return request(endpoint, '/models', null, async (response, _heard, key) => {
    const result = await response.json();
    if (!Array.isArray(result?.data)) throw new OpenAIError('the endpoint did not return a model listing');
    const ids = result.data.map((m) => typeof m?.id === 'string' ? m.id.trim() : '');
    return [...new Set(ids.filter((id) => id && id.length <= 1024 && !/[\p{Cc}\p{Cf}]/u.test(id) && !hasKey(id, key)))];
  }, options);
}

const text = (content) => typeof content === 'string' ? content : (content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
const textPart = (text) => ({ type: 'text', text });
const parts = (content) => typeof content === 'string' ? [textPart(content)] : (content ?? []);
const packed = (list) => list.some((part) => part.type === 'image_url') ? list : list.map((part) => part.text).join('\n');
const paid = (spec) => spec.price?.input > 0 || spec.price?.output > 0;
/** MCP permits names twice as long as Chat Completions. The alias is stable in old messages and decoded before the call reaches the gate. */
const wireName = (name) => /^[a-zA-Z0-9_-]{1,64}$/.test(name) ? name : `sumo_${createHash('sha256').update(name).digest('hex').slice(0, 59)}`;

/** OpenAI's strict schema subset requires every object property to be required and rejects open objects. Sumo's
 * adoption schema has optional fields; use the ordinary JSON schema mode for such requests and validate locally. */
function strictSchema(schema) {
  if (schema?.type === 'object') {
    if (schema.additionalProperties !== false || !Object.keys(schema.properties ?? {}).every((name) => schema.required?.includes(name))) return false;
    if (!Object.values(schema.properties ?? {}).every(strictSchema)) return false;
  }
  if (schema?.items && !strictSchema(schema.items)) return false;
  return ['anyOf', 'oneOf', 'allOf'].every((key) => !schema?.[key] || schema[key].every(strictSchema));
}

function imagePart(block, vision) {
  if (vision && block.source?.type === 'base64') {
    return { type: 'image_url', image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } };
  }
  return textPart('(This model cannot see the picture.)');
}

/** Hosted tool blocks from a prior Claude turn are history as words. Opaque data belongs to the API that produced it. */
function historyBlock(block) {
  if (block.type === 'compaction') return block.content;
  if (block.type === 'server_tool_use') return `[${block.name}: ${JSON.stringify(block.input ?? {})}]`;
  if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
    return block.content.map((page) => [page.title, page.url].filter(Boolean).join(' — ')).join('\n');
  }
  if (block.type === 'web_fetch_tool_result') {
    const content = block.content?.content;
    return [block.content?.url, content?.title, content?.source?.type === 'text' ? content.source.data : ''].filter(Boolean).join('\n');
  }
  if (block.type === 'tool_use') return `[${block.name} called with ${JSON.stringify(block.input ?? {})}]`;
  return '';
}

function toolAnswer(block, vision) {
  const result = parts(block.content);
  const words = text(result);
  const content = `${block.is_error ? 'Tool failed: ' : ''}${words}`;
  const images = result.filter((part) => part.type === 'image').map((part) => imagePart(part, vision));
  return { content: !vision && images.length ? [content, ...images.map((part) => part.text)].join('\n') : content, images: vision ? images : [] };
}

/** Keep calls followed by their matching tool results. Tool pictures follow those results as a user message, since the
 * Chat Completions tool role takes text. A text-only model receives the history of work in words. */
function messagesFor(params, spec, tools) {
  const messages = [];
  const system = text(params.system);
  if (system) messages.push({ role: 'system', content: system });
  let calls = new Set();
  for (const [index, message] of params.messages.entries()) {
    const blocks = parts(message.content);
    if (message.role === 'assistant') {
      const reply = [];
      const toolCalls = [];
      const answered = new Set(parts(params.messages[index + 1]?.content).filter((block) => block.type === 'tool_result').map((block) => block.tool_use_id));
      let reasoning = '';
      for (const block of blocks) {
        if (block.type === 'text') reply.push(block.text);
        else if (block.type === 'thinking' && block.openai === spec.name) reasoning += block.thinking ?? '';
        else if (block.type === 'tool_use' && tools && answered.has(block.id)) {
          toolCalls.push({ id: block.id, type: 'function', function: { name: wireName(block.name), arguments: JSON.stringify(block.input ?? {}) } });
        } else {
          const words = historyBlock(block);
          if (words) reply.push(words);
        }
      }
      calls = new Set(toolCalls.map((call) => call.id));
      if (reply.length || toolCalls.length) messages.push({
        role: 'assistant', content: reply.join('\n') || null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        ...(reasoning ? { reasoning_content: reasoning } : {}),
      });
      continue;
    }
    if (message.role === 'system' && message.output_config?.effort && !blocks.length) continue;
    const user = [];
    for (const block of blocks) {
      if (block.type === 'tool_result') {
        const result = toolAnswer(block, spec.capabilities.vision);
        if (calls.delete(block.tool_use_id)) messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: result.content });
        else user.push(textPart(`[Tool result] ${result.content}`));
        if (result.images.length) user.push(textPart(`Picture from tool ${block.tool_use_id}:`), ...result.images);
      } else if (block.type === 'image') user.push(imagePart(block, spec.capabilities.vision));
      else if (block.type === 'text') user.push(textPart(block.text));
    }
    if (user.length) messages.push({ role: 'user', content: packed(user) });
    calls.clear();
  }
  if (params.compaction) messages.push({ role: 'user', content: params.compaction.instructions });
  return messages;
}

/** Translate the common conversation shape at the wire boundary. No Anthropic betas, hosted tool definitions, signatures
 * or cache breakpoints are sent to a server that speaks Chat Completions. */
function bodyFor(params, spec) {
  const cap = spec.capabilities;
  const names = new Map();
  const tools = [];
  if (cap.tools && !params.compaction) {
    for (const [name, tool] of Object.entries(functionToolSchemas(params))) {
      const alias = wireName(name);
      if (names.has(alias)) throw new OpenAIError('two tools have the same name on the endpoint');
      names.set(alias, name);
      tools.push({ type: 'function', function: { name: alias, description: alias === name ? tool.description : `${name}: ${tool.description}`, parameters: tool.inputSchema } });
    }
  }
  const stream = cap.stream === true && (!paid(spec) || !cap.usage || cap.streamReportsUsage || cap.streamUsage);
  const effort = params.messages.findLast((m) => m.output_config?.effort)?.output_config.effort ?? params.output_config?.effort;
  const format = params.output_config?.format;
  if (format && !cap.schema) throw new OpenAIError('the endpoint model has not shown that it supports structured output');
  const body = {
    model: spec.modelId,
    messages: messagesFor(params, spec, tools.length > 0),
    [cap.tokenLimit ?? 'max_tokens']: Math.min(params.max_tokens ?? MAX_OUTPUT, cap.maxOutputTokens ?? MAX_OUTPUT),
    stream,
    ...(stream && cap.streamUsage ? { stream_options: { include_usage: true } } : {}),
    ...(tools.length ? { tools } : {}),
    ...(cap.efforts?.includes(effort) ? { reasoning_effort: effort } : {}),
    ...(format ? { response_format: { type: 'json_schema', json_schema: { name: 'sumo_answer', schema: format.schema, strict: strictSchema(format.schema) } } } : {}),
  };
  return { body, names };
}

function usageOf(usage) {
  const valid = (n) => Number.isFinite(n) && n >= 0;
  if (!valid(usage?.prompt_tokens) || !valid(usage?.completion_tokens)) return null;
  const count = usage.prompt_tokens_details?.cached_tokens;
  const cached = valid(count) ? Math.min(count, usage.prompt_tokens) : null;
  return {
    input_tokens: usage.prompt_tokens - (cached ?? 0),
    output_tokens: usage.completion_tokens,
    ...(cached !== null ? { cache_read_input_tokens: cached } : {}),
  };
}

function stopOf(reason, refusal) {
  if (refusal || reason === 'content_filter') return 'refusal';
  if (reason === 'stop') return 'end_turn';
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  throw new OpenAIError(reason ? 'the endpoint reported an unsupported finish reason' : 'the reply ended before a finish reason arrived', { connection: !reason });
}

/** Tool calls are accumulated by index. A cut-off or malformed set of calls never reaches a tool as executable input. */
function valueHasKey(value, key) {
  if (!key) return false;
  if (Array.isArray(value)) return value.some((part) => valueHasKey(part, key));
  if (value && typeof value === 'object') return Object.entries(value).some(([name, part]) => hasKey(name, key) || valueHasKey(part, key));
  return hasKey(String(value), key);
}

function assembledCalls(calls, stop, offered, key) {
  const out = [];
  const ids = new Set();
  for (const call of calls) {
    if ([call.id, call.name, offered.get(call.name), call.arguments].some((part) => hasKey(part, key))) throw new OpenAIError('the endpoint echoed its credential in a tool call');
    let input;
    try {
      input = JSON.parse(call.arguments);
    } catch {
      if (stop === 'max_tokens') continue;
      throw new OpenAIError('the endpoint returned invalid tool arguments');
    }
    if (valueHasKey(input, key)) throw new OpenAIError('the endpoint echoed its credential in a tool call');
    if (!call.id || !call.name || ids.has(call.id) || !offered.has(call.name) || !input || typeof input !== 'object' || Array.isArray(input)) {
      if (stop === 'max_tokens') continue;
      throw new OpenAIError('the endpoint returned an invalid or unavailable tool call');
    }
    ids.add(call.id);
    out.push({ type: 'tool_use', id: call.id, name: offered.get(call.name), input });
  }
  if (stop === 'tool_use' && !out.length) throw new OpenAIError('the endpoint stopped for a tool call without providing one');
  return out;
}

function completed(state, offered, params, spec, key, { onBlock } = {}, streamed = false) {
  const usage = usageOf(state.usage);
  try {
    const stop = stopOf(state.finish, state.refusal);
    if (paid(spec) && spec.capabilities.usage && !usage) throw new OpenAIError('the endpoint did not report token usage as discovered');
    // A JSON escape can spell the key without showing it literally in the text stream. Reject that answer instead of
    // letting its parsed value reach the memory or routing pass, or silently changing a structured operation.
    if (key && params.output_config?.format) {
      let data;
      try { data = JSON.parse(state.text); } catch { /* The caller reports invalid JSON. */ }
      if (state.textRedacted || (data !== undefined && valueHasKey(data, key))) throw new OpenAIError('the endpoint echoed its credential in a structured answer');
    }
    const content = [];
    if (params.compaction && stop === 'end_turn' && state.text) content.push({ type: 'compaction', content: state.text, openai: true });
    else {
      if (state.reasoning) content.push({ type: 'thinking', thinking: state.reasoning, openai: spec.name });
      if (state.text) content.push({ type: 'text', text: state.text });
    }
    const calls = [...state.calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    if (stop !== 'refusal') content.push(...assembledCalls(calls, stop, offered, key));
    content.forEach((block) => onBlock?.(block));
    return { model: spec.name, stop_reason: stop, content, usage, streamed };
  } catch (cause) {
    // The provider may already have charged for a malformed reply. Preserve known usage with the failure.
    if (usage && cause instanceof OpenAIError) cause.usage = usage;
    throw cause;
  }
}

/** Hold only the part at a stream boundary that could be the start of this credential. Redact a complete match before
 * its bytes reach the terminal or history, even when the endpoint splits it over any number of deltas. */
function shield(key, emit) {
  let pending = '';
  let changed = false;
  const marker = keyMarker(key);
  const add = (delta, final = false) => {
    let words = pending + delta;
    pending = '';
    const output = [];
    if (key) {
      let at;
      while ((at = words.indexOf(key)) !== -1) {
        output.push(words.slice(0, at), marker);
        changed = true;
        words = words.slice(at + key.length);
      }
      if (!final) {
        for (let size = Math.min(words.length, key.length - 1); size > 0; size--) {
          if (!key.startsWith(words.slice(-size))) continue;
          pending = words.slice(-size);
          words = words.slice(0, -size);
          break;
        }
      }
    }
    output.push(words);
    const safe = output.join('');
    if (safe) emit(safe);
  };
  return { add, flush: () => add('', true), changed: () => changed };
}

function accumulator(options, key) {
  const state = { text: '', calls: new Map(), finish: null, usage: null, reasoning: '', thought: '', refusal: false };
  const wordsOut = shield(key, (words) => { state.text += words; options.onText?.(words); });
  const thoughtOut = shield(key, (thought) => { state.thought += thought; options.onThinking?.(thought, state.thought); });
  const reasoningOut = shield(key, (thought) => { state.reasoning += thought; });
  const add = (chunk) => {
    if (chunk?.error) throw new OpenAIError(safeMessage(chunk.error.message ?? 'the endpoint reported a stream error', key));
    if (chunk?.usage) state.usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? choice.message ?? {};
    const words = text(delta.content);
    if (words) wordsOut.add(words);
    const thought = delta.reasoning_content ?? delta.reasoning;
    if (typeof thought === 'string' && thought) {
      if (delta.reasoning_content) reasoningOut.add(thought);
      thoughtOut.add(thought);
    }
    if (delta.refusal) state.refusal = true;
    for (const [position, part] of (delta.tool_calls ?? []).entries()) {
      const index = part.index ?? position;
      const call = state.calls.get(index) ?? { id: '', name: '', arguments: '' };
      if (part.id) call.id += part.id;
      if (part.function?.name) call.name += part.function.name;
      if (part.function?.arguments) call.arguments += part.function.arguments;
      state.calls.set(index, call);
    }
    if (choice.finish_reason != null) state.finish = choice.finish_reason;
  };
  const finish = () => {
    wordsOut.flush();
    thoughtOut.flush();
    reasoningOut.flush();
    state.textRedacted = wordsOut.changed();
  };
  return { state, add, finish };
}

async function readCompletion(response, body, names, params, spec, options, heard, key) {
  const { state, add, finish } = accumulator(options, key);
  if (!body.stream || !response.headers.get('content-type')?.includes('text/event-stream')) {
    add(await response.json());
    finish();
    return completed(state, names, params, spec, key, options);
  }
  if (!response.body) throw new OpenAIError('the endpoint sent an empty stream', { connection: true });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let doneMarker = false;
  const event = (raw) => {
    const data = raw.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    if (data === '[DONE]') doneMarker = true;
    else add(JSON.parse(data));
  };
  try {
    while (!doneMarker) {
      const { value, done } = await reader.read();
      if (done) break;
      heard();
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while (!doneMarker && (boundary = /\r?\n\r?\n/.exec(buffer))) {
        event(buffer.slice(0, boundary.index));
        buffer = buffer.slice(boundary.index + boundary[0].length);
      }
    }
    if (!doneMarker && (buffer += decoder.decode()).trim()) event(buffer);
    finish();
    return completed(state, names, params, spec, key, options, true);
  } finally {
    // Some SSE servers keep the HTTP response open after the terminal event.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** One model turn. The outer conversation owns loud retries; quiet one-shot requests may ask for retries here. */
export async function sendOpenAI(params, spec, options = {}) {
  const key = endpointKey(spec, options.env ?? process.env);
  if (hasKey(spec.modelId, key)) throw new OpenAIError('the model id contains the endpoint credential');
  const { body, names } = bodyFor(params, spec);
  for (let attempt = 0; ; attempt++) {
    try {
      return await request(spec, '/chat/completions', body, (response, heard, key) => readCompletion(response, body, names, params, spec, options, heard, key), options);
    } catch (cause) {
      // A caller can weigh the cost of an answered but invalid attempt before retrying it.
      if (cause.usage || attempt >= (options.retries ?? 0) || !isRetryableOpenAIError(cause) || options.signal?.aborted) throw cause;
      const asked = Number(cause.headers?.get('retry-after')) * 1000;
      const wait = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 30_000) : Math.min(1000 * (2 ** attempt), 30_000);
      await delay(wait, undefined, { signal: options.signal });
    }
  }
}

const probeParams = (prompt, over = {}) => ({ messages: [{ role: 'user', content: prompt }], max_tokens: PROBE_TOKENS, ...over });

/** A model listing says little about what it really accepts. Each probe is a tiny request with no user data or live tools.
 * A tool probe calls an inert function and feeds its answer back; the optional schema, vision and effort probes establish
 * only the capabilities a model demonstrated. Discover records the usage of the successful requests. */
export async function probeOpenAIModel(endpoint, modelId, options = {}) {
  const capabilities = { tools: false, schema: false, stream: false, usage: false, vision: false, efforts: [], streamUsage: false, streamReportsUsage: false, tokenLimit: 'max_tokens' };
  const spec = { ...endpoint, modelId, name: `openai/${endpoint.slug}/${modelId}`, capabilities };
  let usage = null;
  const spent = (row) => {
    if (!row) return;
    usage ??= {};
    for (const [key, count] of Object.entries(row)) usage[key] = (usage[key] ?? 0) + count;
  };
  const ask = async (params, over = {}) => {
    try {
      const reply = await sendOpenAI(params, { ...spec, capabilities: { ...capabilities, ...over, usage: false } }, { ...options, timeoutMs: options.timeoutMs ?? 30_000 });
      spent(reply.usage);
      return reply;
    } catch (cause) {
      spent(cause.usage);
      throw cause;
    }
  };
  const optional = async (params, over) => {
    if (options.signal?.aborted) return null;
    try { return await ask(params, over); } catch { return null; }
  };
  const simple = probeParams('Reply with the single word ok.', { max_tokens: MAX_OUTPUT });
  const answered = (reply) => reply?.stop_reason === 'end_turn' && Boolean(text(reply.content).trim());
  let initial;
  let rejected;
  // Some servers take max_tokens, newer reasoning endpoints take max_completion_tokens, and smaller models may reject
  // Sumo's normal output cap even for a tiny answer. Store the cap that actually worked, rather than failing the first chat.
  for (const maxOutputTokens of [MAX_OUTPUT, 4096, 2048, 1024, 512, 256]) {
    for (const tokenLimit of ['max_tokens', 'max_completion_tokens']) {
      try {
        initial = await ask(simple, { maxOutputTokens, tokenLimit });
        Object.assign(capabilities, { maxOutputTokens, tokenLimit });
        break;
      } catch (cause) {
        rejected = cause;
        if (![400, 422].includes(cause.status)) return { ok: false, error: cause.message, usage };
      }
    }
    if (initial) break;
    if (rejected && !/token|limit|context|length|unsupported|invalid|bad request/i.test(rejected.message)) break;
  }
  if (!initial) return { ok: false, refused: rejected?.message ?? 'no supported output token limit', usage };
  if (!answered(initial)) return { ok: false, refused: 'the model did not return a complete text answer', usage };
  capabilities.usage = Boolean(initial.usage);
  const streamedWithUsage = await optional(simple, { stream: true, streamUsage: true });
  const streamed = streamedWithUsage ?? await optional(simple, { stream: true });
  if (answered(streamed) && streamed.streamed) {
    // A server that reports usage only on non-streamed responses is kept on that path, where bills can be measured.
    capabilities.stream = Boolean(streamed.usage || !capabilities.usage);
    // Some compatible servers send usage in every stream but reject stream_options.include_usage.
    capabilities.streamReportsUsage = Boolean(streamed.usage);
    capabilities.streamUsage = Boolean(streamedWithUsage?.streamed && streamedWithUsage.usage);
    capabilities.usage ||= Boolean(streamed.usage);
  }

  // Discover effort first so a reasoning model can use its lowest supported effort on the other probes.
  // Otherwise it may spend the probe's whole output limit thinking about a trivial tool call.
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    const reply = await optional(probeParams('Reply ok.', { output_config: { effort } }), { efforts: [effort] });
    if (answered(reply)) capabilities.efforts.push(effort);
  }
  const low = capabilities.efforts.length ? { effort: capabilities.efforts[0] } : {};

  const tool = { name: 'sumo_probe', description: 'Return a harmless probe value.', input_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } };
  const toolPrompt = probeParams('Call sumo_probe once with value "ok", then repeat its result exactly.', { tools: [tool], output_config: low });
  const toolRound = async (over) => {
    const reply = await optional(toolPrompt, { tools: true, ...over });
    const call = reply?.content.find((b) => b.type === 'tool_use' && b.name === tool.name && b.input.value === 'ok');
    if (reply?.stop_reason !== 'tool_use' || !call || reply.content.filter((b) => b.type === 'tool_use').length !== 1) return false;
    const result = 'sumo-probe-answer-7429';
    const messages = [...toolPrompt.messages, { role: 'assistant', content: reply.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: result }] }];
    const follow = await optional({ ...toolPrompt, messages }, { tools: true, ...over });
    return answered(follow) && text(follow.content).includes(result);
  };
  capabilities.tools = await toolRound({});
  if (!capabilities.tools && capabilities.stream && await toolRound({ stream: false })) {
    capabilities.tools = true;
    capabilities.stream = false;
    capabilities.streamUsage = false;
    capabilities.streamReportsUsage = false;
    capabilities.usage = Boolean(initial.usage);
  }
  const schema = { type: 'object', properties: { sumo: { type: 'string', enum: ['ok'] } }, required: ['sumo'], additionalProperties: false };
  const shaped = await optional(probeParams('Return JSON for this test.', { output_config: { ...low, format: { type: 'json_schema', schema } } }), { schema: true });
  try {
    const result = JSON.parse(text(shaped?.content));
    capabilities.schema = answered(shaped) && result.sumo === 'ok' && Object.keys(result).length === 1;
  } catch { /* The server did not hold the answer to the schema. */ }

  const redPixel = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAb0lEQVR4nO3PAQkAAAyEwO9feoshgnABdLep8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3IPanc8OLDQitxAAAAAElFTkSuQmCC' } };
  const visual = await optional(probeParams([{ type: 'text', text: 'What color is the picture? Answer in one word.' }, redPixel], { output_config: low }), { vision: true });
  capabilities.vision = answered(visual) && /\bred\b/i.test(text(visual.content));

  return { ok: true, capabilities, usage };
}
