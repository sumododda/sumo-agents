#!/usr/bin/env node
// Stands in for the cheap model: records what it was shown, replays a recorded answer.
// The router (kind `route`) gets its own answer when STUB_ROUTER_ANSWER is set, so a job can be routed
// while the scribe replays something else; a router answer that is not there is a failed call.
// Every call names its kind; STUB_FAILS makes every call of the kinds it lists fail (`all` for every one).
// Asked which models the API has (kind `models`), it answers from STUB_MODELS; none recorded is a failed call.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const request = readFileSync(0, 'utf8');
if (process.env.STUB_CAPTURE) writeFileSync(process.env.STUB_CAPTURE, request);
const asked = JSON.parse(request);
if (asked.kind === 'models') {
  if (!process.env.STUB_MODELS || !existsSync(process.env.STUB_MODELS)) {
    process.stderr.write('no models answer recorded');
    process.exit(1);
  }
  process.stdout.write(readFileSync(process.env.STUB_MODELS, 'utf8'));
  process.exit(0);
}
// Asked which models Cursor has (kind `cursor-models`), it answers from STUB_CURSOR_MODELS: `{ ids: [...] }`.
if (asked.kind === 'cursor-models') {
  if (!process.env.STUB_CURSOR_MODELS || !existsSync(process.env.STUB_CURSOR_MODELS)) {
    process.stderr.write('no Cursor models recorded');
    process.exit(1);
  }
  process.stdout.write(readFileSync(process.env.STUB_CURSOR_MODELS, 'utf8'));
  process.exit(0);
}
const failing = (process.env.STUB_FAILS ?? '').split(',').filter(Boolean);
if (failing.includes('all') || failing.includes(asked.kind)) {
  process.stderr.write('model unavailable');
  process.exit(1);
}
const router = process.env.STUB_ROUTER_ANSWER && asked.kind === 'route';
if (router && !existsSync(process.env.STUB_ROUTER_ANSWER)) {
  process.stderr.write('no router answer recorded');
  process.exit(1);
}
// A pass that makes several calls of different kinds gets an answer of each kind's own when one is recorded
// beside the usual one (`model-answer.json.<kind>`), and every request is kept in order (`model-saw.json.all`).
if (process.env.STUB_CAPTURE) appendFileSync(`${process.env.STUB_CAPTURE}.all`, `${request.replace(/\n/g, ' ')}\n`);
const own = !router && asked.kind && process.env.STUB_ANSWER ? `${process.env.STUB_ANSWER}.${asked.kind}` : null;
// And one that asks several times under one kind an answer for each call, when one is recorded for it
// (`model-answer.json.<kind>.<n>`, n counting that kind's calls from 1) — counted in the kept requests.
const nth = own && process.env.STUB_CAPTURE ? `${own}.${readFileSync(`${process.env.STUB_CAPTURE}.all`, 'utf8').split('\n').filter((l) => l && JSON.parse(l).kind === asked.kind).length}` : null;
process.stdout.write(readFileSync(router ? process.env.STUB_ROUTER_ANSWER : nth && existsSync(nth) ? nth : own && existsSync(own) ? own : process.env.STUB_ANSWER, 'utf8'));
