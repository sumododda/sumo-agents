import { spawnSync } from 'node:child_process';
import { anthropicClient, authenticatedRequest, loadSdk, resolveAnthropicCredential } from './auth.mjs';
import { describeApiError, endpointSpec, laneOf, listedPrice, modelId, offLine } from './catalog.mjs';
import { appendLog } from './logs.mjs';
import { sendOpenAI } from './openai.mjs';
import { SEARCH_USD } from './web.mjs';

const TIMEOUT_MS = 180_000;
// The SDK tries twice more by default, a timeout included: three minutes would be nine, and a call the API did
// answer could be sent and billed again. One more try rides out a moment of overload; the caller's back-off does the rest.
const MAX_RETRIES = 1;
// A scribe pass answers with a list of operations. Every model thinks first, and the thinking counts toward this
// limit too: 8k holds both, ends well inside the call's three minutes, and is far below the 21,333 the SDK sends without
// streaming. An answer longer than this is the model rambling, not remembering.
export const MAX_API_ANSWER_TOKENS = 8192;
/** What a call says when its answer stopped at its limit — `cutOff` on the result tells a caller that can ask for less. */
const cutOffAt = (limit) => `the answer was cut off at ${limit} tokens`;
/** The limit a call is sent with: what its caller asked for, never past the most any answer gets. */
const limitOf = (maxTokens) => Math.min(MAX_API_ANSWER_TOKENS, Math.max(1, Math.floor(maxTokens ?? MAX_API_ANSWER_TOKENS)));

/** What writing to the cache costs relative to input: the five-minute cache every request here writes. */
export const CACHE_WRITE = 1.25;

/** The rate card a response is priced on: the model's, or its dearer one when the prompt was over that size; null for a model the list does not know. */
export function priceOf(model, usage = {}) {
  const price = listedPrice(model);
  if (!price) return null;
  const prompt = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  return price.over && prompt > price.over.tokens ? price.over : price;
}

/** What one response cost, from its usage and the price list; 0 for a model the list does not know. */
export function costOf(model, usage) {
  const price = priceOf(model, usage);
  if (!price) return 0;
  const plain = usage.input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  const out = usage.output_tokens ?? 0;
  // A web search is paid for by the search, on top of the tokens of what it found.
  const searches = (usage.server_tool_use?.web_search_requests ?? 0) * SEARCH_USD;
  return (plain * price.input + read * price.input * price.cacheRead + written * price.input * CACHE_WRITE + out * price.output) / 1_000_000 + searches;
}

/**
 * The answer's shape as the API takes it: what the SDK's jsonSchemaOutputFormat gives with its transform off, less the
 * parse() that only the SDK's own parse() calls — written here, so a pass that never calls the API never loads the SDK.
 * Sent as written: the helper's own rewrite moves every enum into a description, and the API then holds the answer to none of them.
 */
function outputFormat(schema) {
  if (schema.type !== 'object') throw new Error(`JSON schema must be an object, but got ${schema.type}`);
  return { type: 'json_schema', schema: { ...schema } };
}

/**
 * The request one cheap-model call sends: a frozen system prompt, the bundle as the one user turn, the answer shape
 * enforced by the API. `effort` is for a caller whose question needs little thought: every model thinks before it
 * answers unless told how hard to, and the thinking is billed as answer and counts toward `max_tokens`.
 */
export function requestFor({ system, prompt, schema, model, effort = null, maxTokens = null }) {
  return {
    model: modelId(model),
    max_tokens: limitOf(maxTokens),
    system,
    messages: [{ role: 'user', content: prompt }],
    output_config: { format: outputFormat(schema), ...(effort ? { effort } : {}) },
  };
}

/** The usage of an API response in the shape every caller gets back: inputTokens is the total, the cache split rides beside it. */
export function usageOf(model, usage) {
  const cacheReadTokens = usage?.cache_read_input_tokens ?? null;
  const cacheCreationTokens = usage?.cache_creation_input_tokens ?? null;
  return {
    inputTokens: (usage?.input_tokens ?? 0) + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0),
    outputTokens: usage?.output_tokens ?? 0,
    costUsd: costOf(model, usage ?? {}),
    cacheReadTokens,
    cacheCreationTokens,
  };
}

/** The schema constructs used by Sumo's filing and routing calls. A compatible server may accept a schema while ignoring it. */
function matchesSchema(value, schema) {
  if (schema.anyOf && !schema.anyOf.some((branch) => matchesSchema(value, branch))) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const types = [schema.type].flat();
  if (schema.type && !types.includes(type) && !(types.includes('integer') && Number.isInteger(value))) return false;
  if (type === 'string' && schema.maxLength !== undefined && [...value].length > schema.maxLength) return false;
  if (type === 'array' && schema.items && !value.every((item) => matchesSchema(item, schema.items))) return false;
  if (type === 'object') {
    const properties = schema.properties ?? {};
    if ((schema.required ?? []).some((key) => !Object.hasOwn(value, key))) return false;
    return Object.entries(value).every(([key, item]) => Object.hasOwn(properties, key) ? matchesSchema(item, properties[key]) : schema.additionalProperties !== false);
  }
  return true;
}

/** The router, filing pass and other background calls persist their failure reason in the ledger and reports.
 * Classify the endpoint's error locally so its response cannot be written as a diagnostic supplied by the server. */
function endpointAnswerFailure(model, cause, signal) {
  let error = 'the endpoint did not complete the structured request';
  if (signal?.aborted) error = 'cancelled: it did not answer in the time it had';
  else if (cause?.status === 401 || cause?.status === 403) error = 'the endpoint refused its credential or access to the model';
  else if (cause?.status === 404) error = 'the endpoint could not find the model or the chat completions route';
  else if (cause?.status === 429) error = 'the endpoint is rate-limiting the request';
  else if (cause?.status === 408 || cause?.connection) error = 'the endpoint connection failed or the request timed out';
  else if (cause?.status === 400 || cause?.status === 422) error = 'the endpoint rejected the structured request';
  else if (cause?.status >= 500) error = 'the endpoint reported a server error';
  else if (cause?.usage) error = 'the endpoint returned an invalid structured response';
  return { ...failure(error), usage: usageOf(model, cause?.usage) };
}

/** The stand-in's JSON envelope (the shape Claude Code printed, kept so recorded answers still replay), turned into a result. */
function envelopeToResult(run, command, limit) {
  if (run.error) return failure(`could not run ${command}: ${run.error.message}`);
  let envelope;
  try {
    envelope = JSON.parse(run.stdout);
  } catch {
    return failure(`unreadable answer (exit ${run.status}): ${(run.stderr || run.stdout).slice(0, 300)}`);
  }

  const usage = { ...usageOf(null, envelope.usage), costUsd: envelope.total_cost_usd ?? 0 };
  if (envelope.is_error) return { ...failure(`model call failed: ${String(envelope.result ?? envelope.subtype).slice(0, 300)}`), usage };
  // Stopped at the limit, as the API says it: paid for, and no answer.
  if (envelope.stop_reason === 'max_tokens') return { ...failure(cutOffAt(limit)), usage, cutOff: true };

  let data = envelope.structured_output;
  if (data === undefined || data === null) {
    try {
      data = JSON.parse(String(envelope.result).replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch {
      return { ...failure('the answer was not the JSON that was asked for'), usage };
    }
  }
  return { ok: true, data, usage, error: null };
}

/**
 * One call to the cheap model, outside any conversation.
 *
 * It goes straight to the Messages API with an API key or Claude Code OAuth token: a
 * system prompt, one user turn, and a JSON schema the API itself enforces on
 * the answer. No tools, nothing loaded from disk — so it costs the prompt and
 * the answer, the thinking before it included: `effort` turns that down, and
 * `maxTokens` asks for less than the most an answer gets.
 *
 * Every call is paid for, and its caller writes its row of the ledger under
 * its own kind (`logRun`): the router's `route`, the circling look's `circles`,
 * the memory pass's `scribe` and `dream`. `timeoutMs` is for a caller that
 * cannot wait three minutes; `retries: 0` for one that would rather have no
 * answer than a second request; `signal` cancels the request where it stands —
 * a call cancelled is a failure like any other, and nothing runs on behind the
 * caller's back. The database is taken and not read: every caller has one in
 * hand, and passes it as it always did.
 *
 * SUMO_AGENTS_MODEL_CMD swaps the call for a stand-in that reads the same
 * request, with the `kind` of who is asking, and prints a recorded envelope;
 * the tests use it to replay answers without spending anything.
 */
export async function callModel(db, { system, prompt, schema, model, kind, effort = null, maxTokens = null, timeoutMs = TIMEOUT_MS, retries = MAX_RETRIES, signal = null }) {
  if (signal?.aborted) return failure('cancelled before it was sent');
  const standIn = process.env.SUMO_AGENTS_MODEL_CMD;
  if (standIn) {
    const run = spawnSync(standIn, [], {
      input: JSON.stringify({ system, prompt, schema, model, kind, max_tokens: limitOf(maxTokens), ...(effort ? { effort } : {}) }),
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return envelopeToResult(run, standIn, limitOf(maxTokens));
  }

  try {
    const custom = laneOf(model) === 'openai';
    const params = requestFor({ system, prompt, schema, model, effort, maxTokens });
    let response;
    if (custom) {
      const spec = endpointSpec(model, db);
      const off = offLine(db, model);
      if (off) return failure(off);
      if (!spec?.capabilities.schema) return failure(`${model} is not configured with structured JSON support`);
      // Routing and loop detection have short deadlines. Use the endpoint's lowest demonstrated effort for those small answers.
      if (effort === null && ['route', 'circles'].includes(kind) && spec.capabilities.efforts?.length) params.output_config.effort = spec.capabilities.efforts[0];
      try {
        response = await sendOpenAI(params, spec, { signal, retries, timeoutMs });
      } catch (cause) {
        return endpointAnswerFailure(model, cause, signal);
      }
    } else {
      const credential = resolveAnthropicCredential();
      if (!credential) return failure('no Anthropic credential — export ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN in the shell that runs sumo');
      await loadSdk();
      const client = anthropicClient({ timeout: timeoutMs, maxRetries: retries }, credential);
      const request = authenticatedRequest(params, credential);
      // Not the SDK's parse(): it throws on an answer that is not JSON before the stop reason or the usage can be read,
      // so a cut-off or refused answer would be misnamed and what it spent never logged. The answer is parsed below instead.
      // A Claude Code login goes through the beta API, which carries its betas; structured output itself needs none.
      const options = signal ? { signal } : undefined;
      response = credential?.type === 'oauth' ? await client.beta.messages.create(request, options) : await client.messages.create(request, options);
    }
    const usage = usageOf(model, response.usage);
    if (response.stop_reason === 'refusal') return { ...failure(`the model declined to answer (${response.stop_details?.category ?? 'no category'})`), usage };
    if (response.stop_reason === 'max_tokens') return { ...failure(cutOffAt(limitOf(maxTokens))), usage, cutOff: true };
    let data = null;
    try {
      data = JSON.parse(response.content.find((b) => b.type === 'text')?.text ?? '');
    } catch {
      // Said below.
    }
    if (data === null) return { ...failure('the answer was not the JSON that was asked for'), usage };
    if (custom && !matchesSchema(data, schema)) return { ...failure('the answer did not match the requested JSON schema'), usage };
    return { ok: true, data, usage, error: null };
  } catch (cause) {
    return failure(signal?.aborted ? 'cancelled: it did not answer in the time it had' : describeApiError(cause));
  }
}

/** A call that did not happen or did not answer, in the envelope every caller reads: nothing spent, the reason in `error`. */
export function failure(error) {
  return { ok: false, data: null, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, cacheReadTokens: null, cacheCreationTokens: null }, error };
}

/**
 * The one `model_runs` row every cheap-model call leaves behind, whichever backend answered it.
 * The cache split comes from result.usage and the job and session from the options; any of them
 * missing is written as NULL.
 */
export function logRun(db, { kind, model, result, note, now, jobId = null, sessionId = null }) {
  db.prepare(
    `INSERT INTO model_runs (ts, kind, model, input_tokens, output_tokens, cost_usd, ok, note, cache_read_tokens, cache_creation_tokens, job_id, session_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    now, kind, model, result.usage.inputTokens, result.usage.outputTokens, result.usage.costUsd, result.ok ? 1 : 0, note,
    result.usage.cacheReadTokens ?? null, result.usage.cacheCreationTokens ?? null, jobId, sessionId,
  );
  appendLog(
    'scribe.log',
    `${now} ${kind} ${model} ${result.ok ? 'ok' : 'FAILED'} in=${result.usage.inputTokens} out=${result.usage.outputTokens} $${result.usage.costUsd.toFixed(4)} ${note}\n`,
  );
}
