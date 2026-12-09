#!/usr/bin/env node
// How quiet a live reply ever gets, measured: the longest gap between two pieces of a reply — the API's keep-alives
// included — against the bound past which sumo drops a request as dead (STREAM_IDLE_MS, src/loop.mjs), and how long
// the first piece takes, which that bound does not count. Four requests through sumo's own transport: a short answer;
// one the model thinks long over; a long prompt (about 150k tokens of filler) read before the first word; and one
// that searches the web on the API's side. Each prints its time to the first piece, its longest gap, how many pieces
// came, and whether the gap stayed under half the bound — the margin a real network wants.
//   set -a; source ~/.sumo-agents/eval.env; set +a; node probes/stream-idle.mjs            → on haiku; the long prompt is the cost (about $0.20)
//   node probes/stream-idle.mjs --model sonnet                                              → on another model
//   node probes/stream-idle.mjs --dry                                                       → the four requests named, none made
// Written Dec 9 2026 without a live run — the owner held paid probes that round: only --dry has been run.
import { paramsFor, sendToApi, STREAM_IDLE_MS } from '../src/loop.mjs';
import { WEB_TOOLS } from '../src/web.mjs';

const dry = process.argv.includes('--dry');
const named = process.argv.indexOf('--model');
const model = named === -1 ? 'haiku' : process.argv[named + 1];
const FILLER = Array.from({ length: 10_000 }, (_, i) => `Line ${i}: the quick brown fox jumps over the lazy dog.`).join('\n');
const REQUESTS = [
  { name: 'a short answer', effort: 'low', tools: [], text: 'Say hello in five words.' },
  { name: 'long thinking', effort: 'high', tools: [], text: 'How many primes are there below 3000 whose digits sum to a prime? Work it out carefully, then give the number.' },
  { name: 'a long prompt', effort: 'low', tools: [], text: `${FILLER}\n\nWhich line number came last? Answer with the number only.` },
  { name: 'a web search on the API\'s side', effort: 'low', tools: WEB_TOOLS, text: 'Search the web for the current stable Node.js version and say it in one line.' },
];

if (dry) {
  for (const request of REQUESTS) console.log(`${request.name}: ${model}/${request.effort}, ${request.text.length} characters, ${request.tools.length} tools`);
  console.log(`the bound: ${STREAM_IDLE_MS / 1000} s without one byte, once a reply has begun`);
  process.exit(0);
}

let worst = 0;
for (const request of REQUESTS) {
  const began = Date.now();
  const pieces = [];
  try {
    const reply = await sendToApi(paramsFor({ model, effort: request.effort, tools: request.tools, system: 'Answer briefly.', text: request.text }), { onAlive: () => pieces.push(Date.now()) });
    const gaps = pieces.slice(1).map((at, i) => at - pieces[i]);
    const longest = Math.max(0, ...gaps);
    worst = Math.max(worst, longest);
    console.log(`${request.name}: first piece after ${((pieces[0] - began) / 1000).toFixed(1)} s · longest gap ${(longest / 1000).toFixed(1)} s · ${pieces.length} pieces · ${((Date.now() - began) / 1000).toFixed(1)} s in all · stop ${reply.stop_reason} · ${longest < STREAM_IDLE_MS / 2 ? 'under half the bound' : 'OVER HALF THE BOUND'}`);
  } catch (cause) {
    console.log(`${request.name}: failed after ${((Date.now() - began) / 1000).toFixed(1)} s and ${pieces.length} pieces — ${cause.message}`);
    process.exitCode = 1;
  }
}
console.log(`the bound is ${STREAM_IDLE_MS / 1000} s; the longest gap seen was ${(worst / 1000).toFixed(1)} s`);
if (worst >= STREAM_IDLE_MS / 2) process.exitCode = 1;
