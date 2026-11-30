// A conversation on auto holds its route: up at once, down only when it has been lower for a while or a switch is cheap,
// and a few words that follow on from the last turn run where the conversation is. The model is told what it runs on.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MODEL_IDS, setModel } from '../src/catalog.mjs';
import { createChat, routeLine } from '../src/chat.mjs';
import { openDb } from '../src/db.mjs';
import { paths, REPO_ROOT } from '../src/paths.mjs';
import { chooseChatRoute, holdRoute, isFollowUp } from '../src/route.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const NOW = '2026-11-29T12:00:00.000Z';
const HEAVY = 80_000;
const opusHigh = { model: 'opus', effort: 'high' };
const haikuLow = { model: 'haiku', effort: 'low' };

test('a turn of a few words on one line is a follow-up; a sentence, or several lines, is a turn to size', () => {
  for (const text of ['corrct thm please', 'bruh haiku low?', 'hai', 'do it', '  yes  ', 'is it done yet?']) assert.equal(isFollowUp(text), true, text);
  for (const text of ['', '   ', 'fix the typo in the README', 'rename the helper in two files', 'a\nb']) assert.equal(isFollowUp(text), false, JSON.stringify(text));
});

test('the route in hand is left for a higher-scoring pick at once, kept on a level one, and left for a lower one only after three in a row — or at once when the cache is cold or the conversation small', () => {
  const lowerPick = { current: opusHigh, picked: haikuLow, gain: -0.8, contextTokens: HEAVY };
  assert.deepEqual(holdRoute({ current: null, picked: haikuLow, gain: 0 }), { kept: null, lower: 0 }, 'no route yet: the pick');
  assert.deepEqual(holdRoute({ current: haikuLow, picked: opusHigh, gain: 0.8, contextTokens: HEAVY, lower: 2 }), { kept: null, lower: 0 }, 'up is free, and the count of lower picks starts again');
  assert.deepEqual(holdRoute({ current: opusHigh, picked: { ...opusHigh }, gain: 0, contextTokens: HEAVY, lower: 2 }), { kept: null, lower: 0 }, 'the same route is no hold');
  assert.deepEqual(holdRoute({ current: opusHigh, picked: { model: 'sonnet', effort: 'max' }, gain: 0, contextTokens: HEAVY }), { kept: 'no gain', lower: 0 }, 'another route that scores the same is not worth a rewrite');
  assert.deepEqual(holdRoute(lowerPick), { kept: 'lower pick 1 of 3', lower: 1 });
  assert.deepEqual(holdRoute({ ...lowerPick, lower: 1 }), { kept: 'lower pick 2 of 3', lower: 2 });
  assert.deepEqual(holdRoute({ ...lowerPick, lower: 2 }), { kept: null, lower: 0 }, 'the third lower pick in a row moves it');
  assert.deepEqual(holdRoute({ ...lowerPick, idleMs: 5 * 60_000 + 1 }), { kept: null, lower: 0 }, 'past the five minutes the cache is kept, every model writes it again anyway');
  assert.deepEqual(holdRoute({ ...lowerPick, idleMs: 4 * 60_000 }), { kept: 'lower pick 1 of 3', lower: 1 }, 'inside them, the conversation is still read from the cache');
  assert.deepEqual(holdRoute({ ...lowerPick, contextTokens: 19_999 }), { kept: null, lower: 0 }, 'a small conversation costs next to nothing to move');
});

const answer = (file, data) => writeFileSync(file, JSON.stringify({ is_error: false, result: '', structured_output: data, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 }));
const says = (file, model, effort, reason = 'sized by its words') => answer(file, { kind: 'routine', surface: 'one spot', risky: false, model, effort, reason });

/** Runs `fn` in a fresh home with the router stood in for: `{ db, routerAnswer, routerSaw }`. */
async function withRouter(fn) {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-route-hold-'));
  const routerAnswer = join(root, 'router-answer.json');
  const routerSaw = join(root, 'router-saw.json');
  const env = { SUMO_AGENTS_MODEL_CMD: join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs'), STUB_ROUTER_ANSWER: routerAnswer, STUB_CAPTURE: routerSaw, SUMO_AGENTS_SPAWN_LOG: join(root, 'spawned.log') };
  await withHome(freshHome(), env, async () => {
    const db = openDb();
    try {
      await fn({ db, routerAnswer, routerSaw });
    } finally {
      db.close();
    }
  });
}

test('on auto a follow-up never moves the conversation down, though a few words that ask for more move it up; a lower pick in a heavy conversation is held twice and taken the third time; a higher one is taken at once', async () => {
  await withRouter(async ({ db, routerAnswer, routerSaw }) => {
    says(routerAnswer, 'haiku', 'low', 'the user is asking for a haiku');
    const heavy = { project: null, contextTokens: HEAVY, sessionId: 'no-such-session', now: NOW };

    const followUp = await chooseChatRoute(db, { ...heavy, text: 'bruh haiku low?', current: { ...opusHigh, reason: 'a design' } });
    assert.deepEqual(followUp, { model: 'opus', effort: 'high', reason: 'a follow-up: too few words to step down on; kept on opus/high', kept: 'follow-up' });
    // On a light route the same few words can ask for heavy work: the router is asked, and its higher pick is taken at once.
    says(routerAnswer, 'opus', 'high', 'a rewrite of a module');
    const bigger = await chooseChatRoute(db, { ...heavy, text: 'rewrite the auth module', current: { model: 'haiku', effort: 'low', reason: 'a lookup' } });
    assert.deepEqual([bigger.model, bigger.effort, bigger.kept], ['opus', 'high', undefined]);
    assert.equal(existsSync(routerSaw), true, 'asked: three words can still be a big task');
    says(routerAnswer, 'haiku', 'low', 'the user is asking for a haiku');

    const question = 'what is the status of the worker you started on the yaml file?';
    const first = await chooseChatRoute(db, { ...heavy, text: question, current: opusHigh });
    assert.deepEqual(first, { model: 'opus', effort: 'high', reason: "the user is asking for a haiku; the router's pick was haiku/low — lower pick 1 of 3; kept on opus/high", kept: 'lower pick 1 of 3', lower: 1 });
    // A follow-up between them neither counts nor starts the count again.
    const between = await chooseChatRoute(db, { ...heavy, text: 'ok go on', current: first });
    assert.equal(between.lower, 1);
    const second = await chooseChatRoute(db, { ...heavy, text: question, current: between });
    assert.equal(second.kept, 'lower pick 2 of 3');
    const third = await chooseChatRoute(db, { ...heavy, text: question, current: second });
    assert.deepEqual(third, { model: 'haiku', effort: 'low', reason: 'the user is asking for a haiku; no scorecard: by the rule' }, 'three in a row: the conversation has moved to lighter work');

    says(routerAnswer, 'opus', 'high', 'a design across the codebase');
    const up = await chooseChatRoute(db, { ...heavy, text: 'now design the migration of the whole store to the new schema', current: third });
    assert.deepEqual({ model: up.model, effort: up.effort, kept: up.kept }, { model: 'opus', effort: 'high', kept: undefined }, 'up at once');

    // A pick that is higher in between starts the count again.
    says(routerAnswer, 'haiku', 'low');
    const one = await chooseChatRoute(db, { ...heavy, text: question, current: up });
    says(routerAnswer, 'opus', 'high');
    const same = await chooseChatRoute(db, { ...heavy, text: question, current: one });
    assert.equal(same.lower, undefined);
  });
});

test('a lower pick is taken at once when the conversation is small, when its cache has gone cold, or when the model in hand was switched off', async () => {
  await withRouter(async ({ db, routerAnswer }) => {
    says(routerAnswer, 'haiku', 'low');
    const text = 'what does the importer do with a date it cannot parse?';
    const small = await chooseChatRoute(db, { project: null, text, current: opusHigh, contextTokens: 4000, sessionId: 's1', now: NOW });
    assert.deepEqual({ model: small.model, kept: small.kept }, { model: 'haiku', kept: undefined });

    // The session's last request, as the ledger has it: four minutes ago the cache is warm, six minutes ago every model writes it again.
    const request = (session, ts) => db.prepare(`INSERT INTO model_runs (ts, kind, model, input_tokens, output_tokens, cost_usd, ok, session_id) VALUES (?, 'chat', ?, 100, 10, 0.01, 1, ?)`).run(ts, MODEL_IDS.opus, session);
    request('warm', '2026-11-29T11:56:00.000Z');
    request('cold', '2026-11-29T11:54:00.000Z');
    const warm = await chooseChatRoute(db, { project: null, text, current: opusHigh, contextTokens: HEAVY, sessionId: 'warm', now: NOW });
    assert.equal(warm.kept, 'lower pick 1 of 3');
    const cold = await chooseChatRoute(db, { project: null, text, current: opusHigh, contextTokens: HEAVY, sessionId: 'cold', now: NOW });
    assert.deepEqual({ model: cold.model, kept: cold.kept }, { model: 'haiku', kept: undefined });

    setModel(db, 'opus', false, NOW);
    const off = await chooseChatRoute(db, { project: null, text: 'ok go on', current: opusHigh, contextTokens: HEAVY, sessionId: 'warm', now: NOW });
    assert.deepEqual({ model: off.model, kept: off.kept }, { model: 'haiku', kept: undefined }, 'auto reads the switches each turn: nothing is held on a model that is off');
  });
});

test('with a scorecard the hold compares scores: a pick that scores less is held, one that scores more is taken', async () => {
  await withRouter(async ({ db, routerAnswer }) => {
    const entry = (model, effort, score, cost) => ({ model, effort, score, cost });
    const entries = [entry('haiku', 'low', 0.3, 0.08), entry('sonnet', 'low', 0.4, 0.37), entry('sonnet', 'medium', 0.45, 0.52), entry('opus', 'low', 0.5, 1.17), entry('opus', 'medium', 0.6, 2.91)];
    writeFileSync(paths().scorecard, JSON.stringify({ at: '2026-11-18T10:00:00.000Z', by: 'fable/max', sources: { bench: { name: 'bench', url: 'https://example.com/bench', entries } } }));
    const text = 'what does the importer do with a date it cannot parse?';
    answer(routerAnswer, { kind: 'mechanical', surface: 'one spot', risky: false, reason: 'a lookup' });
    const held = await chooseChatRoute(db, { project: null, text, current: { model: 'opus', effort: 'medium' }, contextTokens: HEAVY, now: NOW });
    assert.deepEqual({ model: held.model, effort: held.effort, kept: held.kept }, { model: 'opus', effort: 'medium', kept: 'lower pick 1 of 3' });
    assert.match(held.reason, /^a lookup; the router's pick was haiku\/low — lower pick 1 of 3; kept on opus\/medium$/);
    answer(routerAnswer, { kind: 'novel', surface: 'a few files', risky: false, reason: 'a new algorithm' });
    const up = await chooseChatRoute(db, { project: null, text, current: { model: 'sonnet', effort: 'low' }, contextTokens: HEAVY, now: NOW });
    assert.deepEqual({ model: up.model, effort: up.effort, kept: up.kept }, { model: 'opus', effort: 'medium', kept: undefined });
  });
});

test("the router is never shown a model's name in a turn: one typed there was taken for its answer, or for the task", async () => {
  await withRouter(async ({ db, routerAnswer, routerSaw }) => {
    says(routerAnswer, 'sonnet', 'low');
    await chooseChatRoute(db, { project: null, text: 'bruh Haiku low? use opus for this, not fable-max or composer; the opusculum stays' });
    const saw = JSON.parse(readFileSync(routerSaw, 'utf8'));
    assert.match(saw.prompt, /\nturn:\nbruh a model low\? use a model for this, not a model-max or a model; the opusculum stays$/, 'whole words only, whatever their case');
    // A turn that names none reads as it always has.
    await chooseChatRoute(db, { project: null, text: 'fix the date parser in the importer' });
    assert.match(JSON.parse(readFileSync(routerSaw, 'utf8')).prompt, /^project: none\nmodels: haiku, sonnet, opus, fable\nturn:\nfix the date parser in the importer$/);
    rmSync(routerSaw);
  });
});

const reply = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 10 }, model: MODEL_IDS.sonnet });
/** Everything the operator said in a request, as text, whichever way it was sent. */
const operatorText = (params) => params.messages.flatMap((m) => (m.role === 'system' ? [m.content] : Array.isArray(m.content) ? m.content.map((b) => b.text ?? '') : [])).filter((t) => typeof t === 'string').join('\n');

test('in the chat, a follow-up stays on the route and the status row says why; the model is told the route it runs on with its first turn and again only when it changes', async () => {
  await withRouter(async ({ db, routerAnswer }) => {
    const seen = [];
    const send = async (params) => {
      seen.push(structuredClone(params));
      return reply('done');
    };
    const session = createChat(db, { model: 'auto', cwd: tmpdir(), send, now: () => NOW });
    session.start('startup');

    says(routerAnswer, 'sonnet', 'medium');
    await session.say('add a retry with a limit to the importer and test it');
    assert.equal(routeLine(session), 'auto → sonnet · medium');
    assert.equal(seen[0].model, MODEL_IDS.sonnet);
    const told = (params) => operatorText(params).match(/<route>[^<]*<\/route>/g) ?? [];
    assert.deepEqual(told(seen[0]), [`<route>You are running on sonnet (${MODEL_IDS.sonnet}) at medium effort, picked by the router for this turn: it may change from turn to turn. Asked which model or effort you are, this is the answer.</route>`]);
    assert.equal(seen[0].system.some((b) => /<route>/.test(b.text)), false, 'never in the system prompt: that is the cached prefix');

    // The router would send three words to haiku: a follow-up never moves the conversation down.
    says(routerAnswer, 'haiku', 'low');
    await session.say('corrct thm please');
    assert.equal(seen[1].model, MODEL_IDS.sonnet);
    assert.equal(routeLine(session), 'auto → sonnet · medium · kept: follow-up');
    assert.equal(told(seen[1]).length, 1, 'the same route is not said twice');

    says(routerAnswer, 'opus', 'high');
    await session.say('now find why the importer loses rows when two runs overlap');
    assert.equal(seen[2].model, MODEL_IDS.opus);
    assert.equal(routeLine(session), 'auto → opus · high');
    assert.equal(told(seen[2]).length, 2, 'the switch is said, after the conversation so far');
    assert.match(told(seen[2])[1], /^<route>You are running on opus \(claude-opus-5-5\) at high effort, picked by the router/);
    // The cache breakpoint moves along with the conversation; the words before it stay as they were sent.
    const words = (messages) => JSON.parse(JSON.stringify(messages, (key, value) => (key === 'cache_control' ? undefined : value)));
    assert.deepEqual(words(seen[2].messages.slice(0, seen[1].messages.length)), words(seen[1].messages), 'nothing sent before is changed');

    // Taken off auto, the model is told once more, or the last route it heard would stand.
    session.route('sonnet low');
    await session.say('and say which model you are');
    assert.match(told(seen[3])[2], /^<route>You are running on sonnet \(claude-sonnet-5-5\) at low effort, set by the user\./);

    // A fresh session holds nothing: after /new three words are sized as a first turn is, not kept where the last chat was.
    session.route('auto');
    says(routerAnswer, 'opus', 'high');
    await session.say('now redesign the importer so that two runs can overlap safely');
    assert.equal(seen[4].model, MODEL_IDS.opus);
    session.end();
    session.start('new');
    says(routerAnswer, 'haiku', 'low');
    await session.say('corrct thm please');
    assert.equal(seen[5].model, MODEL_IDS.haiku);
    assert.equal(routeLine(session), 'auto → haiku · low');
    session.end();
  });
});
