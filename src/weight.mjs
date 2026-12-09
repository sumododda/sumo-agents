import { EFFORTS, effortsOf, modelLadder, modelName } from './catalog.mjs';
import { activeScorecard, routeScore } from './scorecard.mjs';

/**
 * How much of the standing instructions a model is given: `full`, or `lean` — without the few lines that are there to
 * hold a weaker model's hand, which slow a strong one and steer it by rules it does not need. Every line about safety,
 * about what the tools refuse, the report contract and the DONE checklist is in both.
 */

/** From this place on the scorecard's ruler (0–1, the mean of a model's places) a model is given the lean prompt: the upper third. */
const LEAN_PLACE = 2 / 3;
/** With no scorecard to read, from this far up the price ladder (0 the cheapest priced model, 1 the dearest): the upper third again. */
const LEAN_RUNG = 2 / 3;

/**
 * The weight for where a model stands: its `place` on the scorecard when it has one; else its `rung` on the price ladder;
 * else — a model nothing places — `full`, the weight that leaves nothing out. Pure: the same standing, the same weight,
 * so a route's prompt is the same on every request and its cache holds.
 */
export function promptWeight({ place = null, rung = null } = {}) {
  if (place !== null) return place >= LEAN_PLACE ? 'lean' : 'full';
  if (rung !== null) return rung >= LEAN_RUNG ? 'lean' : 'full';
  return 'full';
}

/**
 * The weight a model's prompt has, by what routing already knows of it — never by its name: the best place any of its
 * efforts has on the scorecard, else how far up the price ladder it stands among the models that have a price. By the
 * model alone, not the effort: an effort changes mid-conversation without the cache being written again, and a prompt
 * that changed with it would write it again. `SUMO_AGENTS_PROMPT_WEIGHT=full|lean` sets it for every model, for
 * measuring one weight against the other on the same route (probes/coding-eval.mjs).
 */
export function weightOf(db, model, env = process.env) {
  if (env.SUMO_AGENTS_PROMPT_WEIGHT === 'full' || env.SUMO_AGENTS_PROMPT_WEIGHT === 'lean') return env.SUMO_AGENTS_PROMPT_WEIGHT;
  const name = modelName(model);
  const card = activeScorecard(db);
  const places = card ? (effortsOf(name) ?? EFFORTS.slice(0, 1)).map((effort) => routeScore(card, name, effort, EFFORTS)?.score ?? null).filter((score) => score !== null) : [];
  const ladder = modelLadder(db);
  const at = ladder.indexOf(name);
  return promptWeight({ place: places.length > 0 ? Math.max(...places) : null, rung: at === -1 || ladder.length < 2 ? null : at / (ladder.length - 1) });
}

/**
 * What the lean weight leaves out, each with where it stands and why a strong model loses nothing without it. A text is
 * matched exactly, once, in its home (test/weight.test.mjs holds that: a line reworded there must be reworded here, or
 * the test fails rather than the line coming back unnoticed). Kept small on purpose — no eval has measured the cut yet:
 *   SUMO_AGENTS_PROMPT_WEIGHT=full node probes/coding-eval.mjs --route opus/high --runs 3   (and again with `lean`)
 * and one line at a time, on a model that gets the full weight:
 *   node probes/coding-eval.mjs --route sonnet/medium --runs 3 --drop AGENTS.md:<line>
 */
export const LEAN_DROPS = [
  {
    from: 'prompts/agent.md',
    text: ' Grep first, then view a line range, then callers; whole files only when small.',
    why: 'a way of reading code, not a rule about what may be done: what a wide read costs is held by code either way — a view is capped in lines, every output in characters, and the line before it still says to narrow a command',
  },
  {
    from: 'AGENTS.md',
    text: '- One-sentence change → just make it. Multi-file or unfamiliar → plan first.\n',
    why: 'when to plan is a judgement a strong model makes by itself; nothing checks it and nothing depends on it — the checks, the report and the DONE checklist judge the result whichever way it was reached',
  },
  {
    from: 'AGENTS.md',
    text: '- Two failed attempts at one fix → stop, rethink from evidence. No third variation.\n',
    why: 'the loop holds this in code for every model: the same error back four times is said with "find its cause rather than trying another variation", the same call or round of calls is stopped at five, and a file edited over and over is said',
  },
  {
    from: 'worker rules',
    text: '- A task of several steps: `note` the plan first, as a checklist — one `- [ ] <step>` a line — and at each milestone note the list again, whole, with what is done ticked `- [x]`; the latest list is put back in front of you as you work.\n',
    why: 'a checklist put back in front of the model is there to keep a weaker one on its plan; the milestone notes a job is picked up again from are asked for by the line before it, which stays, and a checklist noted anyway is still shown again',
  },
];

/** A standing text as a weight has it: whole, or — lean — without the lines of `from` that the lean weight leaves out. */
export function weighed(text, from, weight) {
  if (weight !== 'lean') return text;
  return LEAN_DROPS.filter((drop) => drop.from === from).reduce((kept, drop) => kept.replace(drop.text, () => ''), text);
}
