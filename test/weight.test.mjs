// The standing instructions come in two weights — full, and lean for a model that stands high — chosen by where routing
// already places the model, never by its name; and lean leaves out only the few lines listed with their reason.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chatSystem, createChat } from '../src/chat.mjs';
import { openDb } from '../src/db.mjs';
import { brief, newJob } from '../src/jobs.mjs';
import { codingRules, systemPrompt } from '../src/loop.mjs';
import { paths, REPO_ROOT } from '../src/paths.mjs';
import { LEAN_DROPS, promptWeight, weightOf } from '../src/weight.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';
import { inHome, NOW, says, TASK } from './fixtures/job-chat.mjs';

test('the weight is a function of where a model stands and nothing else: its place on the scorecard when it has one, else its rung on the price ladder, else full', () => {
  const table = [
    [{}, 'full', 'a model nothing places gets every line'],
    [{ place: null, rung: null }, 'full'],
    [{ place: 0 }, 'full'],
    [{ place: 0.5 }, 'full'],
    [{ place: 0.66 }, 'full'],
    [{ place: 2 / 3 }, 'lean', 'the upper third of the ruler'],
    [{ place: 1 }, 'lean'],
    [{ rung: 0 }, 'full'],
    [{ rung: 0.6 }, 'full'],
    [{ rung: 0.8 }, 'lean'],
    [{ rung: 1 }, 'lean'],
    [{ place: 0.2, rung: 1 }, 'full', 'the scorecard is read before the ladder: a dear model that scores low is held by the hand'],
    [{ place: 0.9, rung: 0 }, 'lean', 'and a cheap one that scores high is not'],
  ];
  for (const [standing, weight, why] of table) assert.equal(promptWeight(standing), weight, why ?? JSON.stringify(standing));
});

test('what lean leaves out is a short list, each line found once in its home and each with why a strong model loses nothing without it', async () => {
  assert.ok(LEAN_DROPS.length <= 4, 'the cut stays small until an eval has measured it');
  const homes = {
    'prompts/agent.md': readFileSync(join(REPO_ROOT, 'prompts', 'agent.md'), 'utf8'),
    'AGENTS.md': readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8'),
  };
  await inHome(async ({ db, project }) => {
    project('simba');
    // A worker on a model that gets every line: the rules as the brief has them, whole.
    const { job } = await newJob(db, { project: 'simba', title: 'return 2', task: TASK, route: { model: 'haiku', effort: 'low', reason: 'named' }, now: NOW });
    homes['worker rules'] = brief(db, job.id);
  });
  for (const drop of LEAN_DROPS) {
    assert.ok(homes[drop.from], `${drop.from} is a home this test reads`);
    assert.equal(homes[drop.from].split(drop.text).length - 1, 1, `found once in ${drop.from}, as written there: ${drop.text.trim()}`);
    assert.ok(drop.why.length > 40, `says why: ${drop.text.trim()}`);
  }
});

test('lean is full without exactly those lines: every line on safety, on what the tools refuse, the report and DONE is in both, for a job and for the chat', () => {
  const lines = (text) => text.split('\n').filter((line) => line.trim());
  const gone = (full, lean) => lines(full).filter((line) => !lines(lean).includes(line));
  // A job's system prompt: one sentence out of a paragraph of prompts/agent.md, two rules out of the user's.
  const full = systemPrompt('full');
  const lean = systemPrompt('lean');
  assert.equal(systemPrompt(), full, 'full is what is said when nothing is');
  assert.equal(lean, full.replace(LEAN_DROPS[0].text, '').replace(LEAN_DROPS[1].text, '').replace(LEAN_DROPS[2].text, ''));
  assert.equal(gone(full, lean).length, 3);
  assert.ok(lean.length < full.length);
  for (const kept of [
    'do what it asks, no more',
    'Output is capped: narrow the command, do not page.',
    'use a secret a check needs, never print it',
    'Printing secrets or the environment is refused',
    'A no is final',
    'each backed by a tool result from this run',
    'close the job with `finish` and stop',
    'Reproduce first (failing test or command), fix, show the same check passing. No passing check → not done.',
    'Never silence an error or weaken what judges the change.',
    'Never fake it',
    'Never undo changes you did not make',
    'No new dependency',
  ]) {
    assert.ok(full.includes(kept), `full: ${kept}`);
    assert.ok(lean.includes(kept), `lean keeps: ${kept}`);
  }
  assert.equal(gone(codingRules(), lean).length, 2, 'of the user\'s coding rules, two');
  // The chat's: AGENTS.md whole, less the same two rules.
  assert.deepEqual(gone(chatSystem('full'), chatSystem('lean')), ['- One-sentence change → just make it. Multi-file or unfamiliar → plan first.', '- Two failed attempts at one fix → stop, rethink from evidence. No third variation.']);
  assert.equal(chatSystem(), chatSystem('full'));
});

test('a model is weighed by what routing knows of it, not by its name, and the same at every effort: by the price ladder with no scorecard, by its place with one, and by the override a measurement sets', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      // No scorecard: the upper third of the priced models.
      assert.deepEqual(['haiku', 'sonnet', 'opus', 'fable'].map((m) => weightOf(db, m)), ['full', 'full', 'lean', 'lean']);
      assert.equal(weightOf(db, 'claude-opus-5-5'), weightOf(db, 'opus'), 'by the id a request carries as by the name');
      assert.equal(weightOf(db, 'a-model-nobody-lists'), 'full');
      // A scorecard that places them the other way round decides, whatever they cost.
      const entry = (model, effort, score) => ({ model, effort, score, cost: null });
      writeFileSync(paths().scorecard, JSON.stringify({ at: '2026-11-18T10:00:00.000Z', by: 'fable/max', sources: { bench: { name: 'bench', url: 'https://example.com/bench', entries: [entry('haiku', 'high', 0.9), entry('haiku', 'low', 0.2), entry('sonnet', 'high', 0.15), entry('opus', 'high', 0.1)] } } }));
      assert.deepEqual(['haiku', 'sonnet', 'opus'].map((m) => weightOf(db, m)), ['lean', 'full', 'full'], 'the best place any of its efforts has');
      assert.equal(weightOf(db, 'fable'), 'lean', 'one the scorecard does not list is still read off the ladder');
      // For measuring one weight against the other on the same route.
      assert.equal(weightOf(db, 'haiku', { SUMO_AGENTS_PROMPT_WEIGHT: 'full' }), 'full');
      assert.equal(weightOf(db, 'opus', { SUMO_AGENTS_PROMPT_WEIGHT: 'lean' }), 'lean');
      assert.equal(weightOf(db, 'opus', { SUMO_AGENTS_PROMPT_WEIGHT: 'heavy' }), 'full', 'a word that is no weight sets nothing');
    } finally {
      db.close();
    }
  });
});

test('a route\'s prompt is the same on every request, so its cache holds: a worker\'s brief and a job\'s system prompt at the weight of its model, the chat\'s at the weight of the model in force — and back again when the chat comes back to a model', async () => {
  await inHome(async ({ db, project }) => {
    project('simba');
    const plan = LEAN_DROPS.find((drop) => drop.from === 'worker rules').text;
    const strong = (await newJob(db, { project: 'simba', title: 'return 2', task: TASK, route: { model: 'opus', effort: 'high', reason: 'named' }, now: NOW })).job;
    assert.ok(!brief(db, strong.id).includes(plan), 'a worker on a model that stands high is not told to keep a checklist');
    assert.match(brief(db, strong.id), /At each major milestone \(a phase of the task done\) `note` one line/, 'the notes a job is picked up again from are asked of every worker');
    assert.match(brief(db, strong.id), /Tests that are already here judge your change/);

    const asked = [];
    const send = async (params) => {
      asked.push({ model: params.model, system: params.system[0].text });
      return says('ok');
    };
    const session = createChat(db, { model: 'haiku', effort: 'low', cwd: '/', send, now: () => NOW });
    session.start('startup');
    await session.say('one');
    await session.say('two');
    session.route('opus high');
    await session.say('three');
    session.route('haiku low');
    await session.say('four');
    const [one, two, three, four] = asked.map((request) => request.system);
    const rule = '- Two failed attempts at one fix → stop, rethink from evidence. No third variation.';
    assert.ok(one.includes(rule), 'haiku is given every line');
    assert.equal(two, one, 'the same on the next request');
    assert.ok(!three.includes(rule), 'opus the lean weight');
    assert.equal(four, one, 'and haiku, come back to, exactly what it had: its cache still fits');
    await session.settle();
  });
});
