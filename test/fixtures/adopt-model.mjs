#!/usr/bin/env node
// Stands in for the model `sumo memory adopt` asks, and holds each request to what the API would take: a system
// prompt, one prompt, a schema, a model and a max_tokens it will not answer past. It sorts the memories it is shown
// by rules a test can read — one that says "must" is a rule, two that say the same words are merged when it is shown
// both — and bills as the API does: an answer longer than max_tokens stops there (`stop_reason: max_tokens`) and is
// still paid for.
//   FAKE_ANSWERS       a file of answers a test wrote: `{ byId: { "<id>": entry | null }, extra: [entries] }` — a memory
//                      shown is answered from it (null: left out of the answer), and `extra` rides with the first
//                      memory of `byId`; one not in it is sorted as above
//   FAKE_TOKENS_EACH   what its answer costs per memory (220 unless said)
//   FAKE_AT_CAP        every answer is billed at max_tokens, though whole
//   FAKE_PRICE_IN/OUT  dollars per million tokens, as the catalog lists the model
//   FAKE_LOG           each request is kept there, a line each
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const asked = JSON.parse(readFileSync(0, 'utf8'));
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(asked)}\n`);
const say = (envelope) => process.stdout.write(JSON.stringify(envelope));
const refuse = (why) => say({ is_error: true, result: `invalid_request_error: ${why}`, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 });

const problem =
  typeof asked.system !== 'string' || !asked.system.trim() ? 'system: a prompt is required'
  : typeof asked.prompt !== 'string' || !asked.prompt.trim() ? 'messages: at least one message is required'
  : asked.schema?.type !== 'object' ? 'output_config.format.schema: an object schema is required'
  : typeof asked.model !== 'string' || !asked.model ? 'model: required'
  : !Number.isInteger(asked.max_tokens) || asked.max_tokens < 1 ? 'max_tokens: a positive integer is required'
  : asked.max_tokens > 8192 ? `max_tokens: ${asked.max_tokens} > 8192, the most this model answers in`
  : asked.effort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(asked.effort) ? `output_config.effort: ${JSON.stringify(asked.effort)} is not an effort`
  : null;
if (problem) {
  refuse(problem);
  process.exit(0);
}

const shown = [...asked.prompt.matchAll(/^\[m(\d+)\] \((theirs|derived) · (rule|fact) · [^)]*\) (.*)$/gm)].map(([, id, whose, type, body]) => ({ id: Number(id), whose, type, body }));
const wordsOf = (text) => [...new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? [])].sort().join(' ');
const table = process.env.FAKE_ANSWERS && existsSync(process.env.FAKE_ANSWERS) ? JSON.parse(readFileSync(process.env.FAKE_ANSWERS, 'utf8')) : { byId: {}, extra: [] };
const first = new Map();
const sorted = shown.filter((m) => !(String(m.id) in table.byId)).map((m) => {
  const kind = /\bmust\b/i.test(m.body) ? 'rule' : m.type;
  const twin = first.get(`${m.type} ${wordsOf(m.body)}`);
  if (twin !== undefined) return { id: m.id, action: 'merge', sentence: '', topic: '', into: twin, reason: 'says the same' };
  first.set(`${m.type} ${wordsOf(m.body)}`, m.id);
  return { id: m.id, action: kind, sentence: m.body.slice(0, 200), topic: `matter-${m.id}`, into: null, reason: '' };
});
const told = shown.filter((m) => String(m.id) in table.byId);
const memories = [...sorted, ...told.map((m) => table.byId[m.id]).filter(Boolean), ...(told.some((m) => String(m.id) === Object.keys(table.byId)[0]) ? table.extra : [])];

const each = Number(process.env.FAKE_TOKENS_EACH ?? 220);
const wanted = shown.length * each;
const cut = wanted > asked.max_tokens;
const usage = { input_tokens: Math.ceil((asked.system.length + asked.prompt.length) / 3), output_tokens: cut || process.env.FAKE_AT_CAP ? asked.max_tokens : wanted };
const cost = (usage.input_tokens * Number(process.env.FAKE_PRICE_IN ?? 0) + usage.output_tokens * Number(process.env.FAKE_PRICE_OUT ?? 0)) / 1_000_000;
say(cut ? { is_error: false, stop_reason: 'max_tokens', result: '{"memories": [{"id": ', structured_output: null, usage, total_cost_usd: cost } : { is_error: false, stop_reason: 'end_turn', result: '', structured_output: { memories }, usage, total_cost_usd: cost });
