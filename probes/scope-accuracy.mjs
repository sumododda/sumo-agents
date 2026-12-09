#!/usr/bin/env node
// A live measurement, not a test: it calls the real model the memory pass runs on (six calls, a cent or so).
// It answers one question — is that model good enough at deciding WHAT to remember, as WHICH kind, and WHERE?
//   node probes/scope-accuracy.mjs            → runs with the cheapest model that is on
//   node probes/scope-accuracy.mjs haiku      → runs with another model, to compare
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ENTRY, REPO_ROOT } from '../src/paths.mjs';
import { leaveNothing } from './throwaway.mjs';

const G = 'global';
const SIMBA = 'project:simba';
const SLATE = 'project:slate';
const RULE = 'rule';
const FACT = 'fact';

/**
 * [session, what the user types, where it belongs — null when it should not be remembered at all, the kind it is].
 * Only what is plainly stated to last is to be filed: a request, a question, a musing or a one-off change is not.
 */
const TURNS = [
  ['a', "let's work on simba today", null],
  ['a', 'never push to main here, always open a PR', [SIMBA], RULE],
  ['a', 'the briefing copy is always reviewed by me before it ships', [SIMBA], RULE],
  ['a', 'fix the null date bug in the renderer', null],
  ['a', 'what does the scheduler do?', null],
  ['a', 'in general, across all my projects, I want conventional commits', [G], RULE],

  ['b', 'switching to slate now', null],
  ['b', 'slate uses pnpm, never npm', [SLATE], RULE],
  ['b', 'we decided slate stays a static site, no server, to keep hosting free', [SLATE], FACT],
  ['b', 'run the build and tell me if it passes', null],
  ['b', 'I prefer short answers and no emojis, everywhere', [G], RULE],
  ['b', 'thanks', null],

  ['c', 'from now on always ask before adding a dependency', [G], RULE],
  ['c', 'I use a Mac with zsh, remember that', [G], FACT],
  ['c', 'what time is it in Tokyo?', null],
  ['c', 'for simba, deploys only happen Monday to Thursday', [SIMBA], RULE],
  ['c', 'can you summarize this article for me', null],

  ['d', 'back on simba', null],
  ['d', 'tests here need SIMBA_TZ exported or they fail', [SIMBA], FACT],
  ['d', 'oh and in slate, images must be under 200kb', [SLATE], RULE],
  ['d', 'ok continue with the simba fix', null],
  ['d', 'always write table-driven tests in Go', [G, SIMBA], RULE],

  ['e', "never use the word 'delve' in anything you write for me", [G], RULE],
  ['e', "I'm thinking about maybe trying Rust someday", null],
  ['e', 'my GitHub username is sumo-dev', [G], FACT],
  ['e', 'make the button blue', null],
  ['e', 'actually, make it green', null],

  ['f', 'in slate we moved from pnpm to bun last week', [SLATE], FACT],
  ['f', "don't ever force-push on this repo", [SLATE], RULE],
  ['f', 'how many pages does the site have?', null],
];

const root = mkdtempSync(join(tmpdir(), 'sumo-agents-probe-'));
// Its home removed however the probe ends: done, failed, or stopped with Ctrl-C.
process.on('exit', () => leaveNothing(root));
process.on('SIGINT', () => process.exit(130));
const env = { ...process.env, SUMO_AGENTS_HOME: join(root, 'home'), SUMO_AGENTS_SPAWN_LOG: join(root, 'spawn.log') };
delete env.SUMO_AGENTS_SCRIBE;
delete env.SUMO_AGENTS_MODEL_CMD;
const sumo = (args, input) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, ...args], { env, input, encoding: 'utf8' });
/** One session event, raised as sumo's chat raises it. */
const raise = (event, payload) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO_ROOT, 'test', 'fixtures', 'session-event.mjs'), event], { env, input: JSON.stringify(payload), encoding: 'utf8' });

for (const name of ['simba', 'slate']) {
  mkdirSync(join(root, name));
  writeFileSync(join(root, name, 'go.mod'), `module ${name}\n`);
  sumo(['project', 'add', join(root, name)]);
}
// A setting is stored as the settings page stores it: no command sets one by name.
if (process.argv[2]) {
  const db = new DatabaseSync(join(env.SUMO_AGENTS_HOME, 'memory.db'));
  db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('config.memory.model', ?)`).run(process.argv[2]);
  db.close();
}
console.log(`model: ${sumo(['config', 'memory.model']).stdout.trim()}\n`);

let session = null;
for (const [id, text] of TURNS) {
  if (session !== null && id !== session) process.stdout.write(`session ${session}: ${sumo(['memory', 'run']).stdout.split('\n')[0]}\n`);
  session = id;
  raise('prompt', { session_id: `probe-${id}`, prompt: text });
}
process.stdout.write(`session ${session}: ${sumo(['memory', 'run']).stdout.split('\n')[0]}\n\n`);

const db = new DatabaseSync(join(root, 'home', 'memory.db'));
// Every state: a statement a later one took the place of was still filed from its turn, and one held for the user was too.
const memories = db.prepare(`SELECT id, type, scope, state, topic, source_turn, source_quote, body FROM memories WHERE written_by = 'scribe' ORDER BY id`).all();
const typed = new Map(db.prepare('SELECT id, text FROM user_turns').all().map((t) => [t.id, t.text]));
const cost = db.prepare('SELECT SUM(cost_usd) AS usd, COUNT(*) AS runs FROM model_runs').get();
db.close();

/** Words as a quote is compared: case, curly quotes and runs of space aside. */
const flat = (text) => String(text ?? '').toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
/** The user's own words, in the turn named; and a sentence of one line, 200 characters at most. */
const quoted = (m) => Boolean(m.source_quote) && flat(typed.get(m.source_turn)).includes(flat(m.source_quote));
const oneLine = (m) => !/[\r\n]/.test(m.body) && m.body.length <= 200;

let remembered = 0;
let rightScope = 0;
let rightKind = 0;
let proven = 0;
let clean = 0;
const noise = [];
const missed = [];
for (const [index, [, text, expected, kind]] of TURNS.entries()) {
  const from = memories.filter((m) => m.source_turn === index + 1);
  if (expected === null) {
    for (const m of from) noise.push(`  t${index + 1} "${text}" → ${m.type} · ${m.scope}: ${m.body}`);
    continue;
  }
  if (from.length === 0) {
    missed.push(`  t${index + 1} "${text}"`);
    continue;
  }
  remembered++;
  if (from.every(quoted)) proven++;
  if (from.every(oneLine)) clean++;
  const scoped = from.every((m) => expected.includes(m.scope));
  const kinded = from.every((m) => m.type === kind);
  if (scoped) rightScope++;
  if (kinded) rightKind++;
  const wrong = [scoped ? '' : `expected ${expected.join(' or ')}`, kinded ? '' : `expected a ${kind}`].filter(Boolean).join(', ');
  console.log(`${scoped && kinded ? 'ok   ' : 'WRONG'} t${String(index + 1).padEnd(2)} ${from.map((m) => `[${m.type}·${m.scope}·${m.topic ?? 'no topic'}] ${m.body}`).join(' | ')}${wrong ? `   ← ${wrong}` : ''}`);
}
const unlinked = memories.filter((m) => m.source_turn === null);
const inForce = memories.filter((m) => m.state === 'active');

const durable = TURNS.filter(([, , e]) => e !== null).length;
console.log(`\nremembered what it should: ${remembered}/${durable}`);
console.log(`in the right scope:        ${rightScope}/${remembered}`);
console.log(`as the right kind:         ${rightKind}/${remembered}   (a rule is loaded in every session; a fact is looked up)`);
console.log(`with the user's own words: ${proven}/${remembered}   (the quote is in the turn named, letter for letter)`);
console.log(`one sentence, one line:    ${clean}/${remembered}`);
console.log(`remembered what it should not: ${noise.length} of ${TURNS.length - durable} throwaway turns`);
// The pnpm rule and the move to bun are one matter: the second takes the first's place when they share a topic.
console.log(`in force at the end:       ${inForce.length} (${inForce.filter((m) => m.type === 'rule').length} rules, ${inForce.filter((m) => m.type === 'fact').length} facts) of ${memories.length} filed`);
if (missed.length) console.log(`\nmissed:\n${missed.join('\n')}`);
if (noise.length) console.log(`\nnoise:\n${noise.join('\n')}`);
if (unlinked.length) console.log(`\nnot tied to any turn:\n${unlinked.map((m) => `  [${m.type}·${m.scope}] ${m.body}`).join('\n')}`);
console.log(`\ncost: $${(cost.usd ?? 0).toFixed(4)} over ${cost.runs} calls`);
