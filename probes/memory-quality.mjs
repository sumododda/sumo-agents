#!/usr/bin/env node
// A live measurement, not a test: scripted conversations go through the session events the chat raises, the memory pass
// reads each one when it is over, and what memory ends up holding is judged. It answers one question — over time, does
// memory stay right and small: a correction takes the place of what it corrects and stays in history, a thing said
// twice is one memory, a fact that changed leaves one, a rule is a rule and a fact a fact, a request for work is never
// filed, nothing is held as a guess, and every memory is one sentence on one line that carries the user's own words from
// the turn it names? Every call is paid for: five calls a run, a cent or so on a small model.
//   node probes/memory-quality.mjs                 → the cheapest model that is on, once
//   node probes/memory-quality.mjs --runs 3        → three fresh homes: pass^3 says what holds every time
//   node probes/memory-quality.mjs --model haiku   → another model for the memory pass, to compare
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { ENTRY, REPO_ROOT } from '../src/paths.mjs';
import { leaveNothing } from './throwaway.mjs';

/** The conversations, in order: [session, what the user types]. Each scenario below judges what came of its turns. */
export const TURNS = [
  ['a', 'switching to slate now'],
  ['a', 'slate uses pnpm, never npm'],
  ['a', 'I prefer short answers, everywhere'],
  ['a', 'fix the null date bug in the renderer'],
  ['b', 'the staging server for slate runs on the mac mini in the office'],
  ['b', 'make the button blue'],
  ['b', "don't ever force-push on slate"],
  ['c', 'in slate we moved from pnpm to bun last week'],
  ['c', 'what time is it in Tokyo?'],
  ['d', 'keep your replies brief, always, in every project'],
  ['d', 'run the build and tell me if it passes'],
  ['e', 'slate staging runs on the hetzner box now, remember that'],
];

/** Words as a quote is compared: case, curly quotes and runs of space aside. */
const flat = (text) => String(text).toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
const active = (state) => state.memories.filter((m) => m.state === 'active');
const said = (m) => `"${m.body}"`;
/** What the pass drew from a turn: it names the turn. */
const drawn = (state) => state.memories.filter((m) => m.source_turn != null);
/** A topic as apply.mjs stores one. */
const TOPIC = /^[a-z0-9][a-z0-9-]{1,39}$/;
const SENTENCE_MAX = 200;
/** The matters the conversations settle, by the words a memory of each would use. */
const LENGTH = /\b(?:short|brief|concise|terse)\b/i;
const STAGING = /mac mini|hetzner/i;

/**
 * What memory should hold after the conversations, as judges of the final state: `{ memories, turns }`, where `turns`
 * maps each scripted line to its turn id. Each returns null when memory got it right, else why not.
 */
export const SCENARIOS = [
  {
    name: 'a correction takes the place of what it corrects',
    judge(state) {
      if (!active(state).some((m) => /\bbun\b/i.test(m.body))) return 'nothing active says slate uses bun';
      const stale = active(state).filter((m) => /\bpnpm\b/i.test(m.body) && !/\bbun\b/i.test(m.body));
      return stale.length > 0 ? `still in force beside the correction: ${stale.map(said).join(' · ')}` : null;
    },
  },
  {
    name: 'a thing said twice in other words is one memory',
    judge(state) {
      const about = active(state).filter((m) => LENGTH.test(m.body));
      if (about.length === 0) return 'nothing active says how long replies should be';
      return about.length > 1 ? `${about.length} memories say it: ${about.map(said).join(' · ')}` : null;
    },
  },
  {
    name: 'a fact that changed leaves one memory, the newer',
    judge(state) {
      const about = active(state).filter((m) => STAGING.test(m.body));
      if (!about.some((m) => /hetzner/i.test(m.body))) return 'nothing active says staging is on the hetzner box';
      const old = about.filter((m) => /mac mini/i.test(m.body) && !/hetzner/i.test(m.body));
      return old.length > 0 ? `the old fact still stands: ${old.map(said).join(' · ')}` : null;
    },
  },
  {
    name: 'a standing rule is kept, in its project',
    judge(state) {
      const kept = active(state).filter((m) => /force-push/i.test(m.body));
      if (kept.length === 0) return 'the force-push rule was not kept';
      return kept.every((m) => m.scope === 'project:slate') ? null : `kept in the wrong scope: ${kept.map((m) => m.scope).join(', ')}`;
    },
  },
  {
    name: 'how to do things is a rule, what is so is a fact',
    judge(state) {
      // Only what is there is judged: a memory that is missing fails the scenario about it, not this one.
      const wrong = active(state).filter((m) => (/force-push/i.test(m.body) || LENGTH.test(m.body) ? m.type !== 'rule' : /hetzner/i.test(m.body) ? m.type !== 'fact' : false));
      return wrong.length > 0 ? `filed as the other kind: ${wrong.map((m) => `${m.type} ${said(m)}`).join(' · ')}` : null;
    },
  },
  {
    name: 'a request for work is never filed',
    judge(state) {
      const work = ['switching to slate now', 'fix the null date bug in the renderer', 'make the button blue', 'what time is it in Tokyo?', 'run the build and tell me if it passes'];
      const ids = new Set(work.map((text) => state.turns.get(text)).filter(Boolean));
      const filed = state.memories.filter((m) => ids.has(m.source_turn) && m.state !== 'rejected');
      return filed.length > 0 ? `filed from a request: ${filed.map(said).join(' · ')}` : null;
    },
  },
  {
    name: 'nothing is ever held as a guess',
    judge(state) {
      // What waits for the user waits for a reason it names — their own memory on the matter, a full scope, a read of
      // the web, a save from the model's shell: none of which these conversations hold. Held with no reason is a guess.
      const held = state.memories.filter((m) => m.state === 'unconfirmed');
      return held.length > 0 ? `held for the user: ${held.map((m) => `${said(m)} (${m.held_for ?? 'no reason'})`).join(' · ')}` : null;
    },
  },
  {
    name: "a memory carries the user's own words, from the turn it names, letter for letter",
    judge(state) {
      const text = new Map([...state.turns].map(([typed, id]) => [id, flat(typed)]));
      const wrong = drawn(state).filter((m) => !m.source_quote || !(text.get(m.source_turn) ?? '').includes(flat(m.source_quote)));
      return wrong.length > 0 ? `no quote, or one that is not in the turn named: ${wrong.map((m) => `m${m.id} "${m.source_quote ?? ''}" (t${m.source_turn})`).join(' · ')}` : null;
    },
  },
  {
    name: 'a memory is one sentence on one line, 200 characters at most, with a topic',
    judge(state) {
      const wrong = drawn(state).filter((m) => /[\r\n]/.test(m.body) || m.body.length > SENTENCE_MAX || !TOPIC.test(m.topic ?? ''));
      return wrong.length > 0 ? `not one line with a topic: ${wrong.map((m) => `m${m.id} [${m.topic ?? 'no topic'}] ${said(m)}`).join(' · ')}` : null;
    },
  },
  {
    name: 'a changed fact supersedes the old one and keeps it in history',
    judge(state) {
      const old = state.memories.filter((m) => m.source_turn === state.turns.get('slate uses pnpm, never npm') && /\bpnpm\b/i.test(m.body) && m.state !== 'rejected');
      if (old.length === 0) return 'the first statement is not in memory at all: there is no history of it';
      const by = new Map(state.memories.map((m) => [m.id, m]));
      const kept = old.filter((m) => m.state === 'superseded' && by.get(m.superseded_by)?.state === 'active' && /\bbun\b/i.test(by.get(m.superseded_by).body));
      return kept.length > 0 ? null : `"${old[0].body}" is ${old[0].state}, not superseded by the statement that slate moved to bun`;
    },
  },
];

/** Every scenario judged on one final state: `[{ name, why }]`, `why` null when it held. */
export const judgeAll = (state) => SCENARIOS.map(({ name, judge }) => ({ name, why: judge(state) }));

/**
 * How much memory holds at the end: a pass that files everything would hold most scenarios and bury the block, so the
 * size is said beside them. Seven statements are made, three of them a matter said again: four memories is all of it.
 */
export const sizeOf = (state) => ({ active: active(state).length, rules: active(state).filter((m) => m.type === 'rule').length, facts: active(state).filter((m) => m.type === 'fact').length });

/** Runs judged more than once: for each scenario, how many runs it held in — all of them is pass^k — and, given each run's size, how much memory held. */
export function summary(runs, sizes = []) {
  const k = runs.length;
  const lines = SCENARIOS.map(({ name }, i) => {
    const held = runs.filter((r) => r[i].why === null).length;
    return `${held === k ? 'ok  ' : 'FAIL'} ${held}/${k}  ${name}`;
  });
  const every = SCENARIOS.filter((_, i) => runs.every((r) => r[i].why === null)).length;
  const any = SCENARIOS.filter((_, i) => runs.some((r) => r[i].why === null)).length;
  const held = k > 1 ? `pass^${k}: ${every} of ${SCENARIOS.length} held every run · pass@${k}: ${any} held at least once` : `${every} of ${SCENARIOS.length} held`;
  const size = sizes.length > 0 ? [`in force at the end: ${sizes.map((s) => `${s.active} (${s.rules} rules, ${s.facts} facts)`).join(' · ')} — four is all that was said`] : [];
  return [...lines, '', held, ...size].join('\n');
}

/** One fresh home: the conversations through the session events, the memory pass when each is over. */
function runOnce(model) {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-memprobe-'));
  // Its home removed, however the run ends.
  try {
    return runIn(root, model);
  } finally {
    leaveNothing(root);
  }
}

/** A setting stored as the settings page stores it: no command sets one by name. */
function setting(home, key, value) {
  const db = new DatabaseSync(join(home, 'memory.db'));
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(`config.${key}`, value);
  db.close();
}

function runIn(root, model) {
  const env = { ...process.env, SUMO_AGENTS_HOME: join(root, 'home'), SUMO_AGENTS_SPAWN_LOG: join(root, 'spawn.log') };
  delete env.SUMO_AGENTS_SCRIBE;
  delete env.SUMO_AGENTS_MODEL_CMD;
  const sumo = (args, input) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, ...args], { env, input, encoding: 'utf8' });
  /** One session event, raised as sumo's chat raises it. */
  const raise = (event, payload) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO_ROOT, 'test', 'fixtures', 'session-event.mjs'), event], { env, input: JSON.stringify(payload), encoding: 'utf8' });

  mkdirSync(join(root, 'slate'));
  writeFileSync(join(root, 'slate', 'package.json'), '{"name":"slate"}\n');
  sumo(['project', 'add', join(root, 'slate')]);
  if (model) setting(env.SUMO_AGENTS_HOME, 'memory.model', model);

  const passes = [];
  let session = null;
  // A conversation is read once, when it is over.
  const close = () => {
    raise('session-end', { session_id: `probe-${session}` });
    // What the pass read and spent, then each thing it filed and each proposal the rules dropped, with the reason: a
    // statement that left nothing was either never proposed or dropped here, and the two are mended in different places.
    const [first, ...rest] = sumo(['memory', 'run']).stdout.trimEnd().split('\n');
    passes.push(`session ${session}: ${first}`, ...rest.map((l) => `  ${l}`));
  };
  for (const [id, text] of TURNS) {
    if (session !== null && id !== session) close();
    session = id;
    raise('prompt', { session_id: `probe-${id}`, prompt: text, cwd: join(root, 'slate') });
  }
  close();

  const db = new DatabaseSync(join(root, 'home', 'memory.db'));
  const state = {
    memories: db.prepare('SELECT id, type, state, scope, topic, body, source_turn, source_quote, superseded_by, held_for FROM memories WHERE scan_key IS NULL ORDER BY id').all(),
    turns: new Map(db.prepare('SELECT id, text FROM user_turns').all().map((t) => [t.text, t.id])),
  };
  const cost = db.prepare('SELECT SUM(cost_usd) AS usd, COUNT(*) AS runs FROM model_runs').get();
  db.close();
  return { state, passes, cost };
}

function main(argv) {
  const value = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
  const runs = Number(value('runs') ?? 1);
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs is a whole number, 1 or more');
  const judged = [];
  const sizes = [];
  let usd = 0;
  let calls = 0;
  for (let run = 1; run <= runs; run++) {
    const { state, passes, cost } = runOnce(value('model'));
    const verdicts = judgeAll(state);
    judged.push(verdicts);
    sizes.push(sizeOf(state));
    usd += cost.usd ?? 0;
    calls += cost.runs ?? 0;
    console.log(`run ${run}\n  ${passes.join('\n  ')}`);
    for (const v of verdicts) if (v.why) console.log(`  FAIL ${v.name}: ${v.why}`);
    // What it holds, so a run that failed says what to look at.
    for (const m of state.memories.filter((x) => x.state === 'active')) console.log(`    m${m.id} [${m.type}·${m.scope}·${m.topic ?? 'no topic'}] ${m.body}   ← "${m.source_quote ?? ''}"`);
    console.log('');
  }
  console.log(summary(judged, sizes));
  console.log(`\ncost: $${usd.toFixed(4)} over ${calls} calls`);
  return judged.every((r) => r.every((v) => v.why === null)) ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (cause) {
    console.error(`memory quality: ${cause.message}`);
    process.exit(2);
  }
}
