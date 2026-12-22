import { EFFORTS, effortOn, effortsOf, endpointSpec, ladderRank, laneOf, listedPrice, modelCredentialAvailable, modelId, modelLadder, modelStates, MODELS, NAMED, NONE_ASKABLE, pickedModel, sameModel, splitRoute, supportsTools, usableJobModels, usableModels } from './catalog.mjs';
import { getMeta } from './db.mjs';
import { activeScorecard, costSource, routeScore, savedScorecard, scorecardFault } from './scorecard.mjs';
import { CONFIG_DEFAULTS } from './setup.mjs';
import { callModel, costOf, failure, logRun } from './model.mjs';
import { UsageError } from './memory.mjs';
import { elapsed } from './text.mjs';

export { EFFORTS };
/** A failed job can always be retried; a done one only once review found enough wrong with it — and either retry goes up. */
export const RETRY_IMPORTANT_THRESHOLD = 3;
/** How much more than the attempt retried a retry's route must score to count as going up: opus at high effort (0.81) retried on sonnet at max (0.82) is the same attempt again. */
const RETRY_GAIN = 0.05;
/** How near two scores are the same score: a mean of places is a float, and 0.55 is 0.5499999999999999 as often as not. */
const TIE = 1e-9;
/** Two scores compared, a tie where they are within TIE: below zero when `a` is the lower. */
const byScore = (a, b) => (Math.abs(a - b) <= TIE ? 0 : a - b);

const KINDS = ['mechanical', 'routine', 'hard', 'novel'];
const SURFACES = ['one spot', 'a few files', 'many interacting parts'];

/**
 * The test for `risky`, told the same way to every job's sorter. "Touches security, credentials, money, migrations or
 * concurrency" was read as "is near": on the owner's last forty jobs (Dec 9 2026) 29 were called risky — a read-only tab, a
 * review of a one-function fix, fixes to one page's state among them — and with a scorecard risky alone takes a worker from
 * the routine route to the strongest. `does` is what the job does to such code; `near` is what is merely beside it.
 */
const RISKY = (does, near) =>
  `risky: true only when a mistake would be costly and hard to notice or undo, because ${does} authentication or access control, how ` +
  'credentials or secrets are handled, how real money is moved or recorded, a migration or deletion of stored data, or concurrent writers ' +
  `of shared data. Work that is only near such code is not risky: ${near}.`;

/**
 * Each router prompt: who is being routed, the kinds to sort the work into, and the rule from kind and surface to a route.
 * With a scorecard saved (src/scorecard.mjs) the same prompt is asked for the sorting alone, and code picks the route
 * (`pickRoute`); with none, the router still chooses by the rule, as it always has. The rule stays in the prompt either way:
 * measured on the router probe (Nov 18 2026, on the 4B model that sorted then), a prompt without it had a one-function change called
 * "many interacting parts" and risky, and the same prompt with it sorted the change as routine, in one spot.
 */
const JOB_KINDS =
  'Sort by the reasoning the work asks for, never by how much the product matters: most jobs are routine. ' +
  'kind: mechanical (no decisions: typos, renames, comments, constants, tests for a pure function), routine (the brief says what to build or ' +
  'fix and the way is known: a feature, a screen, a fix whose cause is known, a list of review findings — however many files), hard (the way ' +
  'must be found: design, a bug whose cause is unknown, or reviewing risky code), novel (rare: new algorithms, subtle concurrency, deep ' +
  'security review). A review is the kind of the change it judges. ' +
  'surface: what this job itself changes, never the size of the repository: one spot (a function, a file), a few files, many interacting ' +
  'parts (the change spans components that must agree). ' +
  RISKY('the job itself changes or judges', 'a screen, a read-only view, the state or polling of a page, a call to an API already signed in to, documents') +
  ' Examples: a new screen over an existing API, with its model, route and tests — routine, many interacting parts, not risky. A review of a ' +
  'one-function fix — routine, one spot, not risky. A new table with its migration and store methods — routine, a few files, risky.';
/** Each kind's model in the router's rule, Claude's four from the cheapest. */
const RULE = [['mechanical', 'haiku'], ['routine', 'sonnet'], ['hard', 'opus'], ['novel', 'fable']];

/**
 * The rule's model sentence for the models the router may answer: each kind's own model where it may, else the nearest one up
 * that may, else the nearest down — so the router is never told to pick a model that is switched off, or below the jobs'
 * smallest. With all four, the rule as it always read; with none of them, no sentence.
 */
function modelRule(models) {
  const may = MODELS.filter((m) => models.includes(m));
  if (may.length === 0) return models.length > 0 ? ` Choose among ${models.join(', ')}; they are listed cheapest first. Match the reasoning the work needs.` : '';
  const nearest = (m) => nearestOn(may, m);
  const kinds = new Map();
  for (const [kind, model] of RULE) kinds.set(nearest(model), [...(kinds.get(nearest(model)) ?? []), kind]);
  return ` Model follows kind: ${[...kinds].map(([model, of]) => `${model} for ${of.join(' and ')}`).join(', ')}.`;
}

/** A kind's own model in the rule where it is among `may`, else the nearest one up that is, else the nearest down. */
function nearestOn(may, model) {
  const at = MODELS.indexOf(model);
  return MODELS.slice(at).find((x) => may.includes(x)) ?? MODELS.slice(0, at).reverse().find((x) => may.includes(x));
}

/**
 * What follows the rule. Where the router chooses the route (no scorecard), it is the one that adds what risky and the
 * project's record ask for. Where it only sorts (`classify`), code adds both (`pickRoute`, `troubled`), and a sorter told
 * "risky makes a routine job hard" did it too: the work came back hard, risky, and was raised again from there — even a
 * scout's, which code never hardens — with a history it is not shown named in its reasons.
 */
const CHOOSES = (hardens) =>
  ` risky raises the effort one step (low, medium, high, xhigh, max)${hardens ? ` and makes a routine ${hardens} hard` : ''}. History lists ` +
  'only the routes that failed or drew Important review findings on this project: for work like that, go above them.';
const SORTS =
  ' You only sort: code picks the route from your answer, and itself adds what risky calls for. So give the kind and the surface the work ' +
  'has without its risk — routine work that is risky is still routine — and name no model or effort.';

const ROUTER_SYSTEM = (models, classify) =>
  'You assign a coding job to a model and an effort level. Answer with JSON only. First classify the job, then choose. ' +
  JOB_KINDS +
  modelRule(models) +
  ' Effort follows surface: low for one spot, medium for a few files, high for many interacting parts.' +
  (classify ? SORTS : CHOOSES('job'));

/**
 * The same grammar read for a scout, which reads and reports and changes nothing: the kinds above are told in terms of
 * changing code, and read that way an audit is "novel" and a summary of an unfamiliar project is too — the dearest model
 * for work that is reading. Here they are told in terms of what a reading job asks for.
 */
const SCOUT_KINDS =
  'kind: mechanical (one lookup: where one thing is defined, what one setting is), routine (finding, tracing, listing, describing or ' +
  'summarizing code: what a project does, how a feature works, which endpoints exist, which dependencies are behind — however large or ' +
  'unfamiliar the project), hard (it must judge: an audit of security or correctness, a review, a hunt for the cause of a bug), novel ' +
  '(almost never: only reasoning nobody has written down, such as proving a concurrent algorithm correct). surface: how much code must be ' +
  'read. ' +
  RISKY('what it must judge is', 'finding, describing or researching, whatever topics the reading passes');
const SCOUT = 'The job is done by a scout: it reads code and reports, and changes nothing.';
const SCOUT_ROUTER_SYSTEM = (models, classify) =>
  `You assign a reading job to a model and an effort level. ${SCOUT} Answer with JSON only. First classify the job, then choose. ` +
  SCOUT_KINDS +
  modelRule(models) +
  ' Effort follows surface: low for one spot, ' +
  'medium for a few files or a whole project read for a summary, high when many interacting parts must be judged together.' +
  (classify ? SORTS : CHOOSES(null));

/**
 * The answer shape: the models that are on and the efforts every one of them takes. The classification comes
 * first: a small model that names the route first just repeats a route it was shown, and one that has described
 * the job first chooses from the description.
 */
const answerShape = (models, efforts) => ({
  type: 'object',
  properties: {
    kind: { type: 'string', enum: KINDS },
    surface: { type: 'string', enum: SURFACES },
    risky: { type: 'boolean' },
    model: { type: 'string', enum: models },
    effort: { type: 'string', enum: efforts },
    reason: { type: 'string', maxLength: 200 },
  },
  required: ['kind', 'surface', 'risky', 'model', 'effort', 'reason'],
  additionalProperties: false,
});
/** The grammar over the models that are on. */
const routerSchema = (usable) => answerShape(usable, EFFORTS);
/** The grammar when the router only sorts: the classification and its reason, no route. */
const CLASSIFY_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: KINDS },
    surface: { type: 'string', enum: SURFACES },
    risky: { type: 'boolean' },
    reason: { type: 'string', maxLength: 200 },
  },
  required: ['kind', 'surface', 'risky', 'reason'],
  additionalProperties: false,
};

/**
 * What each kind asks of a route's score on the scorecard (0–1, a place among Sumo's models): starting values. The effort
 * still follows the surface, as the rule had it, and a larger or risky ask needs at least what the smaller one got (`pickRoute`).
 * On the scorecard of Nov 18 2026 a job gets haiku for mechanical work and sonnet for routine, as the rule had it; hard work,
 * risky work and novel work get opus, which scores above the catalog's Fable 5.1 (for hard work in one spot sonnet at high
 * effort clears the bar too, and costs more than opus at low). The chat, open to xhigh, gets sonnet at xhigh for hard work past
 * one spot: it scores as much as opus at low, for less than opus at medium.
 */
const BARS = { mechanical: 0, routine: 0.3, hard: 0.55, novel: 0.75 };
const SURFACE_EFFORT = { 'one spot': 'low', 'a few files': 'medium', 'many interacting parts': 'high' };

/**
 * A route as the run it is: a model that takes no effort (Composer) runs the same at every one, and one that does not take an
 * effort is asked at the nearest it takes below it (`effortOn`: Grok's xhigh for max). What the ledger knows of a run, and what
 * this project's record holds against it, is known of each route that is that run.
 */
function runOf(model, effort) {
  return effortsOf(model) ? `${model}/${effortOn(model, effort)}` : `${model}/*`;
}

/**
 * More thought never costs less: each route priced at most as the cheapest effort above it on the same model. One with no
 * price takes that bound, so a board that prices only a model's high effort never makes its low one look dearer; one priced
 * above it is brought down to it, so a board whose medium costs more than its high — or a ledger's handful of jobs — never
 * makes the higher effort the cheaper route. Nothing is made cheaper than a price above it says, and no route dearer.
 */
function boundedFromAbove(routes) {
  return routes.map((r) => {
    const above = routes
      .filter((o) => o.model === r.model && o.price && effortRank(o.effort) > effortRank(r.effort))
      .sort((a, b) => a.price.cost - b.price.cost || effortRank(a.effort) - effortRank(b.effort))[0];
    if (!above || (r.price && r.price.cost <= above.price.cost)) return r;
    const per = above.price.bound ? above.price.per : `${above.price.per} at most (what ${above.effort} costs)`;
    return { ...r, price: { cost: above.price.cost, per, bound: true } };
  });
}

/**
 * The cheapest of `routes` by one measure: their prices, all in one unit (`priceRoutes`); a route with no price ranks after every
 * one that has one — an unknown cost is never taken for a low one, nor does it make the others' prices count for nothing — and
 * on equal prices, or with none, the lower rung: the model lower on the job ladder, then the lower effort. A price that is only
 * a bound ("at most what high costs") ranks after the same price measured: the bound is that very route's, and the route it was
 * measured on is the one the source scored — a model scored only at high is not run at low on that score. A route the
 * sources scored themselves, whose price alone is a bound, is no such borrowing: level in price, the lower effort is taken.
 */
function cheapest(routes) {
  const borrowed = (r) => Number(Boolean(r.price.bound) && !r.on?.own);
  const byPrice = (a, b) => (a.price && b.price ? a.price.cost - b.price.cost || borrowed(a) - borrowed(b) : a.price ? -1 : b.price ? 1 : 0);
  return [...routes].sort((a, b) => byPrice(a, b) || compareRoutes(a, b))[0];
}

/**
 * The routes a pick is made among, from the effort at `at` up to the one at `top` (places in `EFFORTS`), each with what the
 * scorecard says of it: one route per run (`runOf`) — Composer at the floor's effort, and only the efforts a model takes, since
 * Grok's max would be its xhigh said again. A model that takes none at the floor or above stays in at its top effort, as it
 * would be asked (`effortOn`): left out, the best-scored route vanished from a larger ask's pool, and with only such models on
 * there was no route at all. A route no source scores is not among them.
 */
function routesFrom(card, usable, at, top) {
  const efforts = (model) => {
    const takes = effortsOf(model);
    if (!takes) return [EFFORTS[at]];
    const from = EFFORTS.slice(at, top + 1).filter((effort) => takes.includes(effort));
    if (from.length > 0) return from;
    // Nothing at or under the cap either (a model of xhigh and max, on a first attempt): its lowest, the nearest it takes.
    const under = takes.filter((effort) => EFFORTS.indexOf(effort) <= top).slice(-1);
    return under.length > 0 ? under : takes.slice(0, 1);
  };
  return usable.flatMap((model) => efforts(model).map((effort) => ({ model, effort, on: routeScore(card, model, effort, EFFORTS) }))).filter((r) => r.on);
}

/** A benchmark vendor's task cost does not establish an arbitrary endpoint's price. */
const benchmarkCostSource = (routes) => costSource(routes.filter((route) => laneOf(route.model) !== 'openai').map((route) => route.on));

/**
 * What a pick would price each route at — `{ model, effort, price }`, `price` null where a route has none — over `usable`, from
 * the `lowest` effort to the `highest`, with the `ledger` or without: the very prices `pickRoute` chooses by, for a look at them
 * alone. Pure.
 */
export function routePrices({ card, usable, ledger = null, highest = null, lowest = null }) {
  const top = highest ? EFFORTS.indexOf(highest) : EFFORTS.length - 1;
  const source = benchmarkCostSource(routesFrom(card, usable, 0, top));
  return boundedFromAbove(priceRoutes(routesFrom(card, usable, Math.min(lowest ? EFFORTS.indexOf(lowest) : 0, top), top), ledger, card, source)).map(({ model, effort, price }) => ({ model, effort, price: price ?? null }));
}

/**
 * The route code picks from the router's sorting and the saved scorecard: the cheapest route — priced from the `ledger` where
 * it can (`priceRoutes`), else by the benchmarks — whose score clears the bar for the kind, at the effort the surface asks for
 * or above, one step more when risky, and no higher than `highest`. risky also makes routine work hard where `hardens`. The
 * floors are taken in turn from the lowest, each needing what the pick one floor down scored, so a larger or risky ask never
 * gets a lower-scoring route than a smaller one of the same kind. A retry passes `above`, the score and effort of the attempt
 * retried: the route must score RETRY_GAIN more, or more at all on another model at that effort, and says whether one did
 * (`climbed`) — a route two hundredths up is the same attempt again. A route in `avoid` (this project's record is against it)
 * is passed over while another clears the bar: the record is a preference, the bar a requirement, so when no other does, one
 * avoided that does is taken before any that does not. When none clears the bar, the best-scored route — on a retry (`above`
 * naming the failed attempt's `model` too), of the other runs that score as much as it, else the best other run, else the
 * failed run, the reason saying which — and no run in `tried`, the routes the chain of retries has failed on, while another
 * may take the work; `lowest` is the effort the walk starts at (a reviewer's medium); `climbed` says whether the pick scores above the attempt, bar or no bar. Scores are
 * compared with `byScore`, so a tie is a tie however the mean was summed. `atLeast` is a score the route must reach whatever
 * the kind: what the job a reviewer judges scores. Null when no route of the `usable` models is on the scorecard. Pure.
 */
export function pickRoute({ card, usable, kind, surface, risky = false, hardens = true, highest = null, lowest = null, avoid = [], tried = [], ledger = null, above = null, atLeast = null }) {
  const asked = risky && hardens && kind === 'routine' ? 'hard' : kind;
  const top = highest ? EFFORTS.indexOf(highest) : EFFORTS.length - 1;
  // The effort the walk starts at: the lowest the caller lets the job run at (a reviewer's medium), in the pick itself — raised
  // after it, a reviewer picked at low for its score was moved to a medium that scored under the job it judged.
  const start = Math.min(lowest ? EFFORTS.indexOf(lowest) : 0, top);
  const floor = Math.max(start, Math.min(EFFORTS.indexOf(SURFACE_EFFORT[surface] ?? 'low') + (risky ? 1 : 0), top));
  const avoided = new Set(avoid.map((route) => runOf(...splitRoute(route))));
  const routesAt = (at) => routesFrom(card, usable, at, top);
  // One source's costs for the whole pick, whatever the floor: the one that prices the most of the routes this job may take.
  const source = benchmarkCostSource(routesAt(0));
  const pricedAt = (at) => boundedFromAbove(priceRoutes(routesAt(at), ledger, card, source));
  const isAvoided = (r) => avoided.has(runOf(r.model, r.effort));
  const climbs = (r) => above === null || byScore(r.on.score, above.score + RETRY_GAIN) >= 0 || (r.effort === above.effort && byScore(r.on.score, above.score) > 0);
  // The runs the job has failed on already — the attempt retried, where the caller names its model, and every attempt before it
  // in the chain (`tried`): none is a route again while another may take the work.
  const failed = new Set([...tried.map((route) => runOf(...splitRoute(route))), ...(above?.model ? [runOf(above.model, above.effort)] : [])]);
  const isTried = (r) => failed.has(runOf(r.model, r.effort));
  const best = (routes) => [...routes].sort((a, b) => byScore(b.on.score, a.on.score) || Number(isAvoided(a)) - Number(isAvoided(b)) || compareRoutes(a, b))[0];
  // A reviewer's bar is no lower than what the job it judges scores (`atLeast`).
  const judged = atLeast !== null && byScore(atLeast, BARS[asked]) > 0;
  let bar = judged ? atLeast : BARS[asked];
  let raisedBy = null;
  let pick = null;
  let clear = [];
  // How a retry was settled when nothing cleared: on another run scoring as much (`level`), on the best of the others though
  // it scores less (`below`), or on the run that failed, there being no other (`only`).
  let fell = null;
  let lastPool = [];
  for (let at = start; at <= floor; at += 1) {
    const pool = pricedAt(at);
    if (pool.length === 0) return null;
    lastPool = pool;
    if (pick && byScore(pick.on.score, bar) > 0) [bar, raisedBy] = [pick.on.score, pick];
    const others = pool.filter((r) => !isTried(r));
    const clears = others.filter((r) => byScore(r.on.score, bar) >= 0 && climbs(r));
    const open = clears.filter((r) => !isAvoided(r));
    clear = open.length > 0 ? open : clears;
    // None clears: the best-scored. On a retry, of the other runs that score what the failed one did or more; else the best
    // of the other runs, said to score less; the failed run only when there is no other. Never a step up the price ladder:
    // the next model up may score less (opus at max failed, and the retry ran on fable at 0.54), or be the run that failed.
    const level = above === null ? others : others.filter((r) => byScore(r.on.score, above.score) >= 0);
    fell = clear.length > 0 ? null : others.length === 0 ? 'only' : above === null ? null : level.length > 0 ? 'level' : 'below';
    pick = clear.length > 0 ? cheapest(clear) : best(fell === 'only' ? pool : fell === 'below' ? others : level);
  }
  // A reviewer's bar is what the judged job scores, and where effort lowers a score nothing at the surface's effort may reach
  // it while a route under that effort does: that one is taken — never under the reviewer's own floor (`start`) — before
  // the best of those that do not. Without it a reviewer scored under the job it judged (haiku/high 0.60 for a job at 0.66,
  // with haiku/medium at 0.71 there to take).
  let under = [];
  if (atLeast !== null && above === null && clear.length === 0 && floor > start) {
    const wide = pricedAt(start).filter((r) => !isTried(r));
    const reach = wide.filter((r) => byScore(r.on.score, bar) >= 0);
    const open = reach.filter((r) => !isAvoided(r));
    under = open.length > 0 ? open : reach;
    if (under.length > 0) pick = cheapest(under);
    // None reaches the bar at any effort: the best-scored of them all, so a judged job under the bar is still not out-scored
    // by its reviewer where a route from the reviewer's floor up scores what it did.
    else if (wide.length > 0 && byScore(pick.on.score, atLeast) < 0 && byScore(best(wide).on.score, pick.on.score) > 0) pick = best(wide);
  }
  const underPrice = () => (pick.price ? `$${pick.price.cost.toFixed(2)} ${pick.price.per}, the cheapest${under.every((r) => r.price) ? '' : ' priced'}` : 'an unknown cost, the lowest');
  const two = (n) => Number(n.toFixed(2));
  const retried = above === null ? '' : ` and ${RETRY_GAIN} more than ${two(above.score)}, what the attempt retried scores — or any more at its effort`;
  const needs = `${asked}${risky ? ', risky' : ''}, ${surface} needs ${two(bar)}${raisedBy ? `, what ${raisedBy.model}/${raisedBy.effort} scores a step smaller` : judged ? ', what the job it judges scores' : ''}${retried}`;
  const price = clear.length > 0 && pick.price ? `$${pick.price.cost.toFixed(2)} ${pick.price.per}, the cheapest${clear.every((r) => r.price) ? '' : ' priced'}` : 'an unknown cost, the lowest';
  const against = clear.length > 0 && isAvoided(pick) ? " — this project's record is against it, and no other route does" : '';
  const why = clear.length > 0
    ? `${needs}; ${pick.model}/${pick.effort} scores ${pick.on.score.toFixed(2)} at ${price} of ${clear.length} that do${against}`
    : under.length > 0
      ? `${needs}; none at ${EFFORTS[floor]} effort or above does — ${pick.model}/${pick.effort} scores ${pick.on.score.toFixed(2)} at ${underPrice()} of ${under.length} at ${EFFORTS[start]} or above that do`
    : fell === 'only'
      ? failed.size > 1
        ? `${needs}; none does, and every route this job may take has failed it: ${lastPool.map((r) => `${r.model}/${r.effort}`).join(', ')}; running ${pick.model}/${pick.effort} again`
        : `${needs}; none does, and ${pick.model}/${pick.effort}, the run that failed, is the only route`
      : fell === 'below'
        ? `${needs}; none does, and no other route scores what the attempt retried did — ${pick.model}/${pick.effort} scores best of the others at ${pick.on.score.toFixed(2)}`
        : fell === 'level' && !climbs(pick)
          ? `${needs}; none does — ${pick.model}/${pick.effort} scores ${pick.on.score.toFixed(2)}, no less than the attempt retried, on another run`
          : `${needs}; none does, and ${pick.model}/${pick.effort} scores best at ${pick.on.score.toFixed(2)}`;
  return { model: pick.model, effort: pick.effort, why, ...(above === null ? {} : { climbed: climbs(pick) }) };
}

/**
 * What Sumo's own jobs of one `agent` have cost, from the ledger, for pricing routes: for each run (`runOf`), what a job done on
 * it costs — everything its finished jobs spent, the failed ones' too, over the jobs it got done — and the same for the
 * typical job's tokens, read from the cache and not, and the requests it took. A job that failed is spend with nothing done: it makes its run dearer,
 * never cheaper (one that died at $0.02 once priced opus at high effort at $0.02 a job, in every project), and a run that
 * has finished none has no price of its own. Only billed work counts: a job that failed at its first request cost nothing and
 * says nothing. A scout's reading prices a scout's route, never a worker's. Neither API gives a cost back here (Cursor's needs
 * a feature this account lacks), and the ledger prices every request as it comes: it is the one measure of what Sumo's own
 * work costs. Null while it holds no job done.
 */
export function ledgerCost(db, agent) {
  const jobs = db
    .prepare(
      `SELECT j.model AS model, j.effort AS effort, j.status AS status, SUM(r.cost_usd) AS cost, SUM(r.input_tokens) AS input, SUM(COALESCE(r.cache_read_tokens, 0)) AS cached,
              SUM(COALESCE(r.cache_creation_tokens, 0)) AS written, SUM(r.output_tokens) AS output, COUNT(*) AS requests,
              SUM(CASE WHEN r.model = j.model THEN COALESCE(r.input_tokens, 0) ELSE 0 END) AS own_input,
              SUM(CASE WHEN r.model = j.model THEN COALESCE(r.cache_read_tokens, 0) ELSE 0 END) AS own_cached,
              SUM(CASE WHEN r.model = j.model THEN COALESCE(r.output_tokens, 0) ELSE 0 END) AS own_output,
              SUM(CASE WHEN r.model = j.model THEN 0 ELSE COALESCE(r.cost_usd, 0) END) AS other_cost
         FROM jobs j JOIN model_runs r ON r.job_id = j.id
        WHERE j.model IS NOT NULL AND j.status IN ('done', 'failed') AND j.agent = ? GROUP BY j.id
        HAVING SUM(r.cost_usd) > 0 OR (j.model LIKE 'openai/%' AND own_input + own_output > 0)`,
    )
    .all(agent);
  const done = jobs.filter((j) => j.status === 'done').length;
  if (done === 0) return null;
  const mean = (k) => jobs.reduce((sum, j) => sum + (j[k] ?? 0), 0) / done;
  const own = new Map();
  for (const j of jobs) {
    const run = runOf(j.model, j.effort);
    const seen = own.get(run) ?? { sum: 0, n: 0 };
    own.set(run, {
      sum: seen.sum + (j.cost ?? 0), n: seen.n + (j.status === 'done' ? 1 : 0),
      ...(laneOf(j.model) === 'openai' ? {
        usage: {
          input: (seen.usage?.input ?? 0) + j.own_input,
          cached: (seen.usage?.cached ?? 0) + j.own_cached,
          output: (seen.usage?.output ?? 0) + j.own_output,
          otherCost: (seen.usage?.otherCost ?? 0) + j.other_cost,
        },
      } : {}),
    });
  }
  return {
    own: new Map([...own].filter(([, { n }]) => n > 0).map(([route, { sum, n, usage }]) => [route, {
      cost: sum / n, jobs: n, ...(usage ? { usage: Object.fromEntries(Object.entries(usage).map(([name, value]) => [name, value / n])) } : {}),
    }])),
    typical: { input: mean('input'), cached: mean('cached'), written: mean('written'), output: mean('output') },
    requests: mean('requests'),
  };
}

/**
 * Prices each route for picking, in one unit. With a `ledger` (`ledgerCost`), what a job costs: the benchmarks' cost of one of
 * their tasks scaled to the size of Sumo's jobs — by how the routes the ledger has priced compare with what the benchmarks say
 * of them — so a dearer effort or model stays dearer; where the benchmarks price no such route, what a job done on the route
 * has cost; else the typical job's tokens at the model's prices. The benchmarks come first because they ran every route on the
 * same tasks: a route's own jobs are whatever work happened to be sent there, and read route by route they priced the owner's
 * opus at high effort ($1.54 a job, five jobs, small fixes among them) under sonnet at high ($1.93, two jobs, one a lint
 * clean-up of 145 requests) and under opus at medium — so routine work in many parts, and hard work in a few files, went to
 * opus at high effort as "the cheapest" (Dec 8 2026). The ledger says how big this user's jobs are, never which route is
 * cheaper. And a route's own jobs never price it under the benchmarks' say of the same model: where the source prices a lower
 * effort of it, an effort the source does not price costs at least that (its own jobs, or the typical job, where they say
 * more); where the source prices only efforts above it, it is left without a price here and takes theirs as a bound
 * (`boundedFromAbove`). Read raw beside scaled prices, sonnet's own $0.60 at high sat under its $0.20 bound at low as $0.03
 * "typical" at medium, and mechanical work in one spot went to medium. Without a ledger, what a benchmark task costs. A benchmark's cost is one `source`'s
 * (`costSource`), never the first that has one for each route: a task on one board is not a task on another, and read that
 * way the order the sources were written in moved 13 of 24 picks. A route that source does not price has none here. A price
 * that is not above zero is none. `routes` are `{ model, effort, on }`; the scale is taken over every route the ledger has
 * priced and the source prices too, whether or not this job may use it.
 */
function priceRoutes(routes, ledger, card, source) {
  const priced = (cost, per) => (cost > 0 ? { cost, per } : null);
  const free = (model) => laneOf(model) === 'openai' && listedPrice(model)?.input === 0 && listedPrice(model)?.output === 0 ? { cost: 0, per: `${ledger ? 'a job' : 'a task'}, at its configured token rates` } : null;
  const benchmark = (on) => on?.costs[source] ?? null;
  if (!ledger) return routes.map((r) => ({ ...r, price: laneOf(r.model) === 'openai' ? free(r.model) : priced(benchmark(r.on), 'a task on the benchmarks') }));
  const ratios = [...ledger.own]
    .filter(([route]) => laneOf(splitRoute(route)[0]) !== 'openai')
    .map(([route, mine]) => [mine, benchmark(routeScore(card, ...splitRoute(route), EFFORTS))])
    .filter(([, cost]) => cost > 0)
    .map(([mine, cost]) => mine.cost / cost)
    .filter((ratio) => ratio > 0)
    .sort((a, b) => a - b);
  const scale = ratios.length > 0 ? ratios[Math.floor(ratios.length / 2)] : null;
  // Priced request by request: a rate card goes by one request's prompt, and a job's tokens read as one prompt put every job
  // on Haiku's card for prompts over 100K, at five times the price.
  const typical = (model) => {
    const t = ledger.typical;
    const n = ledger.requests > 0 ? ledger.requests : 1;
    return n * costOf(modelId(model), { input_tokens: Math.max(0, t.input - t.cached - t.written) / n, cache_read_input_tokens: t.cached / n, cache_creation_input_tokens: t.written / n, output_tokens: t.output / n });
  };
  // Price endpoint requests using the rates the user configured, never a benchmark's vendor or the endpoint's old price.
  // A typical job at an unmeasured endpoint assumes no cache discount; measured runs use their actual cache reads.
  const endpointPrice = (route) => {
    const mine = ledger.own.get(runOf(route.model, route.effort));
    const measured = mine?.usage && mine.usage.input + mine.usage.output > 0;
    const { input, output } = measured ? mine.usage : ledger.typical;
    const cached = measured ? mine.usage.cached : 0;
    const cost = costOf(route.model, { input_tokens: Math.max(0, input - cached), cache_read_input_tokens: cached, output_tokens: output });
    const other = measured ? mine.usage.otherCost : 0;
    return priced(cost + other, measured ? `a job, by the tokens of its ${mine.jobs} done at its configured rates` : "a job, the ledger's typical one at its configured rates");
  };
  const scaled = `a job, from the benchmarks scaled to the ledger's (×${scale?.toPrecision(2)})`;
  // What the source says of the model's other efforts, scaled: the efforts it prices above this one, and the dearest below.
  const others = (r) => {
    const at = effortRank(r.effort);
    const costs = (effortsOf(r.model) ?? []).filter((e) => e !== r.effort).map((e) => [effortRank(e), benchmark(routeScore(card, r.model, e, EFFORTS))]).filter(([, cost]) => cost > 0);
    return { above: costs.some(([rank]) => rank > at), below: Math.max(0, ...costs.filter(([rank]) => rank < at).map(([, cost]) => cost * scale)) };
  };
  return routes.map((r) => {
    const given = free(r.model);
    if (given) return { ...r, price: given };
    if (laneOf(r.model) === 'openai') return { ...r, price: endpointPrice(r) };
    if (benchmark(r.on) > 0 && scale !== null) return { ...r, price: priced(benchmark(r.on) * scale, scaled) };
    const beside = scale === null ? { above: false, below: 0 } : others(r);
    // Priced above by the benchmarks: theirs is the bound, in their unit, and nothing of the route's own is set beside it.
    if (beside.above) return { ...r, price: null };
    const mine = ledger.own.get(runOf(r.model, r.effort));
    const said = mine ? priced(mine.cost, `a job, by its ${mine.jobs} done in the ledger`) : priced(typical(r.model), "a job, the ledger's typical one at its prices");
    // Above every effort the benchmarks price: at least what the dearest of those costs.
    if (beside.below > (said?.cost ?? 0)) return { ...r, price: { cost: beside.below, per: `${scaled} at least (what a lower effort costs)`, bound: true } };
    return { ...r, price: said };
  });
}

/**
 * What routes work over `usable` — `{ card, rule, aside }`: the scorecard of the models switched on (`activeScorecard`), when
 * it lists any of them and scores no other version of one of them — then the router sorts and code picks — or null, with
 * `rule`, what a route's reason says of it, `aside`, why a saved scorecard is not read (for `sumo models`), and `none`, why no
 * model can run here at all (`cannotRun`), where none of `usable` can. One written
 * before the catalog moved a model on is set aside until `/scorecard` writes it again: read, it would leave that model out of
 * routing for want of a score. `who` is whose models `usable` are, for the aside (`sumo models` asks for jobs and for auto).
 * A file that is there and cannot be read is said so in the rule, not passed off as none written. It is said because it was not: with no scorecard written every job went by the rule for a
 * week while `sumo models` drew its table as ever.
 */
export function routingBy(db, usable, who = 'jobs') {
  // Nothing to route to: said as that, with the way out — a scorecard "set aside until /scorecard writes it again" fixed nothing.
  const none = usable.length === 0 ? cannotRun(db) : null;
  if (none) return { card: null, rule: `no model can run here (${none})`, aside: null, none };
  if (!savedScorecard()) return { card: null, rule: scorecardFault() ? `scorecard unreadable (${scorecardFault()}): by the rule` : 'no scorecard: by the rule', aside: null };
  const card = activeScorecard(db);
  const moved = [...new Set(Object.values(card.sources).flatMap((s) => s.entries.filter((e) => usable.includes(e.model) && e.id !== modelId(e.model)).map((e) => e.model)))];
  const aside = moved.length > 0 ? `it scores another version of ${moved.join(', ')}` : usable.some((m) => EFFORTS.some((e) => routeScore(card, m, e, EFFORTS))) ? null : `it scores none of the models ${who} may run on`;
  return aside ? { card: null, rule: `scorecard set aside (${aside}): by the rule`, aside } : { card, rule: null, aside: null };
}

/** Why no model can be routed to here, with what to do, or null while one can: none is on, or only Cursor's in a shell without its key. */
function cannotRun(db) {
  if (usableJobModels(db).length > 0) return null;
  const blocked = Object.entries(modelStates(db)).filter(([name, state]) => laneOf(name) === 'openai' && state.on);
  if (blocked.length > 0) {
    const reasons = blocked.map(([name]) => {
      if (!modelCredentialAvailable(name)) return `${name} needs ${endpointSpec(name).keyEnv}`;
      if (!supportsTools(name)) return `${name} has no tool calling`;
      if (!listedPrice(name)) return `${name} has no configured price`;
      return `${name} has no token usage counts`;
    });
    return `no endpoint model can be routed to: ${reasons.join('; ')} — check the endpoint models in sumo config`;
  }
  return usableJobModels(db, { CURSOR_API_KEY: 'set' }).length > 0
    ? "Cursor's models are on, and this shell has no CURSOR_API_KEY — export it in the shell sumo starts from, or turn one of Claude's on under API models, on the settings page (sumo config)"
    : 'no model is on — turn one on under API models, on the settings page (sumo config)';
}

/** How many of a route's latest jobs its record is read from: a route that failed once is not held against for good. */
const RECORD_JOBS = 5;

/**
 * The routes this project's record is against, for one `agent`'s work: of the run's last RECORD_JOBS jobs as that agent, half or
 * more failed, or their reviews averaged enough Important findings. A scout's failed read says nothing of a worker on the same
 * route (one failed scout once kept every worker off sonnet at high effort), and jobs done since outweigh an old failure.
 */
function troubled(db, projectSlug, agent) {
  // By run, not by label (`runOf`): Composer's jobs carry the effort of the work's floor, and read label by label one failed
  // job at high held the whole run back whatever its ten done at low said.
  const runs = new Map();
  for (const j of db.prepare(`SELECT model, effort, status, important FROM jobs WHERE model IS NOT NULL AND status IN ('done', 'failed') AND project = ? AND agent = ? ORDER BY id DESC`).all(projectSlug, agent)) {
    const run = runOf(j.model, j.effort);
    const last = runs.get(run) ?? runs.set(run, []).get(run);
    if (last.length < RECORD_JOBS) last.push(j);
  }
  return [...runs.values()]
    .filter((jobs) => {
      const failed = jobs.filter((j) => j.status === 'failed').length;
      const reviewed = jobs.filter((j) => j.important !== null);
      return (failed > 0 && failed >= jobs.length - failed) || (reviewed.length > 0 && reviewed.reduce((sum, j) => sum + j.important, 0) / reviewed.length >= RETRY_IMPORTANT_THRESHOLD);
    })
    .map(([j]) => `${j.model}/${j.effort}`);
}

const TASK_CUT = 3500;

/** Per model/effort, over this project's finished jobs: how many, how many reviewed, and how they scored. */
export function routeStats(db, { project } = {}) {
  const where = [`model IS NOT NULL`, `status IN ('done', 'failed')`];
  const params = [];
  if (project) {
    where.push('project = ?');
    params.push(project);
  }
  return db
    .prepare(
      `SELECT model, effort,
              COUNT(*) AS jobs,
              SUM(status = 'done') AS done,
              SUM(status = 'failed') AS failed,
              SUM(important IS NOT NULL) AS reviewed,
              AVG(important) AS avg_important
       FROM jobs WHERE ${where.join(' AND ')} GROUP BY model, effort ORDER BY model, effort`,
    )
    .all(...params)
    .map((r) => ({ model: r.model, effort: r.effort, jobs: r.jobs, done: r.done, failed: r.failed, reviewed: r.reviewed, avgImportant: r.avg_important }));
}

/**
 * Only evidence against a route is shown. A clean record says nothing about what a cheaper route
 * would have done, and the router repeats whatever route it sees praised — so a project that
 * started on the dearest one would never leave it.
 */
function historyText(db, projectSlug) {
  const rows = routeStats(db, { project: projectSlug }).filter((r) => r.failed > 0 || r.avgImportant > 0);
  if (rows.length === 0) return 'no history yet';
  return rows
    .map(
      (r) =>
        `${r.model}/${r.effort}: ${r.jobs} job${r.jobs === 1 ? '' : 's'}, ${r.done} done, ${r.failed} failed, ${r.reviewed} reviewed${
          r.reviewed > 0 ? `, avg ${r.avgImportant.toFixed(1)} Important findings` : ''
        }`,
    )
    .join('\n');
}

/**
 * `jobs, done, failed, reviewed, avg important` — one line per role and model/effort seen, and, where the ledger holds a
 * job's requests, what a job on that route took on average: requests, time, money. A route's price is what a job on it
 * costs, not what a token on it costs — a cheap model that takes ten times the requests is the dear one.
 */
export function statsRows(db, { project } = {}) {
  return db
    .prepare(
      `SELECT j.agent, j.model, j.effort, COUNT(*) AS jobs, SUM(j.status = 'done') AS done, SUM(j.status = 'failed') AS failed,
              SUM(j.important IS NOT NULL) AS reviewed, AVG(j.important) AS important,
              AVG(r.requests) AS requests, AVG(r.seconds) AS seconds, AVG(r.cost) AS cost
       FROM jobs j
       LEFT JOIN (SELECT job_id, COUNT(*) AS requests, SUM(cost_usd) AS cost, (julianday(MAX(ts)) - julianday(MIN(ts))) * 86400 AS seconds
                  FROM model_runs WHERE job_id IS NOT NULL GROUP BY job_id) r ON r.job_id = j.id
       WHERE j.model IS NOT NULL AND j.status IN ('done', 'failed')${project ? ' AND j.project = ?' : ''}
       GROUP BY j.agent, j.model, j.effort ORDER BY j.agent, j.model, j.effort`,
    )
    .all(...(project ? [project] : []));
}

export function statsLines(db, { project } = {}) {
  const rows = statsRows(db, { project });
  if (rows.length === 0) return ['no finished jobs yet'];
  return rows.map(
    (r) =>
      `${r.agent} · ${r.model}/${r.effort}: ${r.jobs} job${r.jobs === 1 ? '' : 's'}, ${r.done} done, ${r.failed} failed, ${r.reviewed} reviewed, avg ${r.reviewed > 0 && r.important !== null ? r.important.toFixed(1) : '-'} important` +
      (r.requests === null ? '' : ` — a job: ${Math.round(r.requests)} request${Math.round(r.requests) === 1 ? '' : 's'}, ${elapsed(Math.round(r.seconds) * 1000)}, $${r.cost === null ? '-' : r.cost.toFixed(2)}`),
  );
}

function stackOf(db, projectSlug) {
  const row = db.prepare(`SELECT body FROM memories WHERE scope = ? AND scan_key = 'stack' AND state = 'active'`).get(`project:${projectSlug}`);
  return row ? row.body.replace(/^stack:\s*/, '') : null;
}

/** What the job being retried ran on and how it ended — without it, a retry is routed exactly like the attempt that failed. */
function retryLine(db, retryOf) {
  const prev = db.prepare('SELECT model, effort, status, important FROM jobs WHERE id = ?').get(retryOf);
  if (!prev) return null;
  const outcome = prev.status === 'failed' ? 'failed' : `was reviewed with ${prev.important ?? 0} Important findings`;
  return `retry of j${retryOf}: it ran on ${prev.model ?? 'no recorded route'}${prev.effort ? `/${prev.effort}` : ''} and ${outcome}`;
}

/** What the router reads of a job. Only sorting it (`classify`), it is not shown the models or their history: code weighs those. */
function routerPrompt(db, { agent, project, task, title, retryOf }, { classify = false } = {}) {
  const stack = stackOf(db, project.slug);
  return [
    `role: ${agent}`,
    `project: ${project.slug}${stack ? ` (${stack})` : ''}`,
    ...(classify
      ? []
      : [`models: ${jobModels(db, { claude: true }).join(', ')}`, ...(retryOf === undefined ? [] : [retryLine(db, retryOf)].filter(Boolean)), 'history:', historyText(db, project.slug)]),
    `title: ${title ?? ''}`,
    '',
    String(task ?? '').slice(0, TASK_CUT),
  ].join('\n');
}

/**
 * The same grammar read for a chat turn: the message is the whole job, there is no brief to size it by
 * and no history of turns, so the kinds are told in terms of what a message asks for.
 */
const CHAT_KINDS =
  'kind: mechanical (a one-line question, a lookup, a typo, a rename, running a command and reporting), routine (an ordinary feature or fix ' +
  'with a clear ask, a summary, an explanation), hard (design, a bug whose cause is unknown, a review of risky code, planning across a ' +
  'codebase), novel (new algorithms, subtle concurrency, deep security review). surface: how much code the turn touches. risky: true when ' +
  'it touches security, credentials, money, migrations or concurrency.';
const CHAT = 'The chat is a coding assistant with a shell and an editor; the turn is what the user just typed.';
const CHAT_ROUTER_SYSTEM = (models) =>
  `You assign one chat turn to a model and an effort level. ${CHAT} Answer with JSON only. First classify the turn, then choose. ` +
  CHAT_KINDS +
  modelRule(models) +
  ' Effort follows surface: low for one spot, ' +
  'medium for a few files, high for many interacting parts. risky raises the effort one step (low, medium, high, xhigh, max) and makes a ' +
  'routine turn hard.';

/**
 * The turn as the router reads it: with no model's name in it. The router answers with a model's name, and one typed in the
 * turn was taken for the answer or the task — "bruh haiku low?" was a request for a haiku, "use opus for this" was opus,
 * "answer fable max" was fable at max. Fencing the turn in tags and telling the router it is data moved none of these, and
 * moved two ordinary turns of twelve (probed Nov 29 2026, on the 4B model that sorted then), so the prompt stays as it was and the name
 * is not shown: a turn that names no model reads exactly as before.
 */
function chatRouterPrompt(db, { project, text }, { classify = false } = {}) {
  const stack = project ? stackOf(db, project.slug) : null;
  const models = classify ? [] : [`models: ${ruleModels(db).join(', ')}`];
  const named = new RegExp(`\\b(?:${NAMED.join('|')})\\b`, 'gi');
  return [`project: ${project ? `${project.slug}${stack ? ` (${stack})` : ''}` : 'none'}`, ...models, 'turn:', String(text ?? '').slice(0, TASK_CUT).replace(named, 'a model')].join('\n');
}

/** The smallest model a job may run on (`jobs.floor`); by default the first rung holds nothing back, even when a new cheaper model appears. */
const jobFloor = (db) => getMeta(db, 'config.jobs.floor') ?? modelLadder(db)[0] ?? CONFIG_DEFAULTS['jobs.floor'];

/** The established Claude rule when available; a standalone endpoint setup can route among its priced, tool-capable models. */
function ruleModels(db) {
  const claude = usableModels(db);
  return claude.length > 0 ? claude : usableJobModels(db).filter((model) => laneOf(model) === 'openai');
}

/**
 * The models a job may be routed to: the ones that are on, from the floor up — or all of them, when none at or above it is on.
 * Cursor's are among them where the scorecard weighs them; the rule names Claude's alone, so where the router chooses by it
 * (`claude`) only Claude's are.
 */
export function jobModels(db, { claude = false } = {}) {
  const usable = claude ? ruleModels(db) : usableJobModels(db);
  const above = usable.filter((m) => ladderRank(m) >= ladderRank(jobFloor(db)));
  return above.length > 0 ? above : usable;
}

/** The model that sorts work for routing — its kind, its surface, whether it is risky: `route.model`, else the cheapest that is on. Null when none can. */
export const sortingModel = (db) => pickedModel(db, 'route.model');
/** A sorting's row in the ledger of model runs, and what a stand-in is told is asking. */
const ROUTE_KIND = 'route';
/**
 * How long a sorting may take: it is asked once, with no second request, and a turn or a job does not wait three minutes
 * on a model that is overloaded before it starts. A sorting of a few hundred tokens answers in a second or two.
 */
export const SORT = { ms: 15_000 };

/**
 * What work is taken to be when it could not be sorted — no model on that can sort, no credential for one, or a sorter
 * that was overloaded, limited or too slow: routine, in a few files, and the route picked for that as for any sorting — by
 * the rule's model for routine work (`rule`, the models it may name) or, with a scorecard, by code. A job so routed is
 * marked risky by its caller, so that it is reviewed: nobody looked at what it touches. `why` is said in the route's reason.
 */
function unsorted(why, rule) {
  const model = rule ? nearestOn(MODELS.filter((m) => rule.includes(m)), 'sonnet') ?? rule[Math.floor(rule.length / 2)] : undefined;
  return { ok: true, unsorted: true, kind: 'routine', surface: 'a few files', risky: false, model, effort: SURFACE_EFFORT['a few files'], reason: `not sorted — ${why}: taken as routine, in a few files` };
}

const askRouter = (db, { agent, project, task, title, retryOf }, { classify = false } = {}) =>
  askFor(db, (agent === 'scout' ? SCOUT_ROUTER_SYSTEM : ROUTER_SYSTEM)(jobModels(db, { claude: true }), classify), routerPrompt(db, { agent, project, task, title, retryOf }, { classify }), jobModels(db, { claude: !classify }), { classify });

/**
 * The sorting model asked once: `{ ok, kind, surface, risky, model, effort, reason }`, or `{ ok: false, error }` when it could
 * not be asked or did not answer — and `outside` when it answered what the schema does not allow, which is no outage. `run`
 * is the call's row in the ledger, where one was made; `sessionId` is the conversation it is for, so `sumo cost --project`
 * finds it. Throws only where there is no model to route to at all.
 */
async function askFor(db, system, prompt, models = usableModels(db), { classify = false, sessionId = null } = {}) {
  const usable = models;
  if (usable.length === 0 && usableJobModels(db).length > 0) throw new UsageError("no Claude model is on, and without a scorecard the router picks among Claude's alone — turn one on under API models, on the settings page (sumo config), or name a model: /model <name>");
  if (usable.length === 0) throw new UsageError(cannotRun(db) ?? 'no model is on — turn one on under API models, on the settings page (sumo config)');
  // The sorting model (`route.model`, else the cheapest that is on) is asked: a paid call, and a row of the ledger whatever came back.
  const sorter = sortingModel(db);
  // Once, and not for long (`SORT`): what the work waits on is the route, and a sorter that is down is routed round, not waited for.
  const noSorter = usable.some((name) => laneOf(name) === 'openai') ? 'no available model can return a structured answer at a known price — pick a suitable model in sumo config' : NONE_ASKABLE;
  const result = sorter === null ? failure(noSorter) : await callModel(db, { system, prompt, schema: classify ? CLASSIFY_SCHEMA : routerSchema(usable), model: sorter, kind: ROUTE_KIND, timeoutMs: SORT.ms, retries: 0 });
  let run = null;
  if (sorter !== null) {
    logRun(db, { kind: ROUTE_KIND, model: sorter, result, note: result.ok ? 'ok' : result.error, now: new Date().toISOString(), sessionId });
    run = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
  }
  if (!result.ok) return { ok: false, error: result.error, run };
  const { kind, surface, model, effort, reason, risky } = result.data ?? {};
  // The same pairing the schema enforces, checked again: a backend without grammar support can still answer anything.
  const fits = classify ? KINDS.includes(kind) && SURFACES.includes(surface) : usable.includes(model) && EFFORTS.includes(effort);
  if (!fits || typeof reason !== 'string' || !reason.trim()) return { ok: false, outside: true, error: `the router answered outside its schema: ${JSON.stringify(result.data)}`, run };
  // Whether the work touches security, credentials, money, migrations or concurrency: kept, so such work is reviewed. Only a plain yes is one.
  return { ok: true, kind, surface, model, effort, reason: reason.replace(/\s+/g, ' ').trim(), risky: risky === true, run };
}

// Routes compared on one scale: by model first, weakest to strongest as the job ladder lists them (`modelLadder`), then by effort.
// The 'none' an old job ran at, from when haiku took no effort, sits below every effort.
const modelRank = ladderRank;
const effortRank = (effort) => EFFORTS.indexOf(effort);
const compareRoutes = (a, b) => modelRank(a.model) - modelRank(b.model) || effortRank(a.effort) - effortRank(b.effort);

/** Whether a retry of `prev` must go above it: the job failed, or drew RETRY_IMPORTANT_THRESHOLD Important findings, on a route Sumo knows. */
const goesAbove = (prev) => Boolean(prev) && modelRank(prev.model) >= 0 && (prev.status === 'failed' || (prev.important ?? 0) >= RETRY_IMPORTANT_THRESHOLD);

/** One step above a route: the next model up that is on, keeping the effort (medium, off an old 'none'); on the top one, the next effort it takes, its top at most. */
function stepAbove({ model, effort }, usable) {
  // The same model through the other lane is no step: past it.
  const next = usable.find((m) => modelRank(m) > modelRank(model) && !sameModel(m, model));
  if (next) return { model: next, effort: EFFORTS.includes(effort) ? effort : 'medium' };
  const top = usable.at(-1);
  // The next effort the top model takes above the one it ran at: Sonnet 4.6 has no xhigh, and high to xhigh was high again.
  const takes = effortsOf(top);
  if (takes) return { model: top, effort: takes.find((e) => effortRank(e) > effortRank(effortOn(top, effort))) ?? takes.at(-1) };
  return { model: top, effort: EFFORTS[Math.min(effortRank(effort) + 1, EFFORTS.length - 1)] };
}

/**
 * What code does to the router's answer before it is a job's route. The router reads only the task's words, the weakest
 * thing to route by, and is merely asked to go above what failed; on the ledger, workers that started on fable finished
 * 2 of 5 at more than twice the price of opus, which finished 5 of 6. So these hold whatever it answers:
 * - A first attempt starts lower: a worker's never runs on fable while opus is on, and no first attempt runs above high effort.
 * - A scout's first attempt does not run on haiku while sonnet is on: on the ledger, haiku scouts left 3 of 11 unfinished,
 *   sonnet and opus ones none of 9 (measured on Haiku 4.5; not yet on 5.5). It runs on sonnet at low effort instead.
 * - A retry of a job that failed, or that drew RETRY_IMPORTANT_THRESHOLD Important findings, runs at least one step above it
 *   (at the top of the ladder there is none: it runs there again, and the policy says so) —
 *   unless the scorecard settled the retry (`climbed`: it scores the attempt retried, and `pickRoute` chose with that in hand):
 *   the ladder's next model up may score less, or be the run that failed.
 * - A reviewer pointed at a job runs on at least that job's model, at medium effort or more — unless the scorecard picked its
 *   route (`asStrong`), held to what the judged job's scores where the card scores it: the dearer model may score less.
 * - Whatever it moves a route to, the effort it keeps is one that model takes.
 * Pure: `retryOf` and `reviews` are the rows (id, model, effort, status, important) of the job retried and the job judged,
 * or nothing; `usable` is the models that are on, cheapest first. An attempt with no route Sumo knows has nothing to go
 * above. `policy` says what changed and why, or is null; `by` is who chose `routed`, the router or the scorecard.
 */
export function routePolicy({ agent, routed, retryOf: prev, reviews: target, usable, floor = null, climbed = false, asStrong = false, by = 'router' }) {
  let route = { model: routed.model, effort: routed.effort };
  const why = [];
  // The user's floor before anything else: a job never starts on a model below it while one at or above it is on.
  if (floor && modelRank(route.model) < modelRank(floor)) {
    const up = usable.find((m) => modelRank(m) >= modelRank(floor));
    if (up) {
      route = { model: up, effort: EFFORTS.includes(route.effort) ? route.effort : 'medium' };
      why.push(`jobs.floor is ${floor}`);
    }
  }
  if (!prev) {
    // Opus only where the floor lets a job start there: with jobs.floor at fable, the move took the job under it.
    if (agent === 'worker' && sameModel(route.model, 'fable') && usable.includes('opus') && !(floor && modelRank('opus') < modelRank(floor))) {
      route.model = 'opus';
      why.push('a first attempt starts on opus, not fable');
    }
    if (agent === 'scout' && sameModel(route.model, 'haiku') && usable.includes('sonnet')) {
      route = { model: 'sonnet', effort: 'low' };
      why.push("a scout's first attempt starts on sonnet at low effort, not haiku");
    }
    // High at most — or, on a model that takes nothing that low, the lowest it takes: a cap it cannot keep is not claimed.
    const capped = effortOn(route.model, 'high') ?? 'high';
    if (effortRank(route.effort) > effortRank('high') && route.effort !== capped) {
      route.effort = capped;
      why.push(effortRank(capped) > effortRank('high') ? `a first attempt runs at the lowest effort ${route.model} takes` : 'a first attempt runs at high effort at most');
    }
  } else if (goesAbove(prev) && !climbed) {
    const step = stepAbove(prev, usable);
    const outcome = prev.status === 'failed' ? 'failed' : `drew ${prev.important} Important findings`;
    const again = (r) => runOf(r.model, r.effort) === runOf(prev.model, prev.effort);
    if (compareRoutes(step, route) > 0) route = step;
    // At the top of the ladder the step is the run that failed: said as that, never as going above.
    if (again(route)) why.push(`nothing is above j${prev.id}'s ${prev.model}/${prev.effort}, which ${outcome}: it runs there again`);
    else if (route === step) why.push(`a retry goes above j${prev.id}'s ${prev.model}/${prev.effort}, which ${outcome}`);
  }
  if (agent === 'reviewer' && target?.model) {
    if (!asStrong && modelRank(route.model) < modelRank(target.model)) {
      // The judged job's model, or the nearest one that is on: above it if there is one, else the top one.
      route.model = usable.find((m) => modelRank(m) >= modelRank(target.model)) ?? usable.at(-1);
      why.push(`a reviewer is at least as strong as j${target.id}'s ${target.model}`);
    }
    if (effortRank(route.effort) < effortRank('medium')) {
      route.effort = 'medium';
      why.push('a reviewer runs at medium effort at least');
    }
  }
  // The effort kept is the one the model is asked at (`effortOn`): a route moved to a model that takes no medium is not stored
  // as its medium. A model that takes none, and an old job's `none`, keep the word they have.
  route.effort = effortOn(route.model, route.effort) ?? route.effort;
  // What was said is named where the policy moved the route off it: on a route left where it was, there is no other to name.
  const moved = route.model !== routed.model || route.effort !== routed.effort;
  return { ...route, policy: why.length === 0 ? null : `${why.join('; ')}${moved ? ` (the ${by} said ${routed.model}/${routed.effort})` : ''}` };
}

/** Where a first attempt may start, of `pool`: a worker's not on fable while opus is there, a scout's not on haiku while sonnet is (`routePolicy`). */
const startsOf = (pool, agent) => pool.filter((m) => !(agent === 'worker' && sameModel(m, 'fable') && pool.includes('opus')) && !(agent === 'scout' && sameModel(m, 'haiku') && pool.includes('sonnet')));

/**
 * The route code would pick for a sorting — a kind, a surface, risky or not — with nothing asked of the router and no job made:
 * a worker's first attempt and a turn on auto, each with its reason, as `sumo route explain` prints them. No project's record
 * is weighed. Without a scorecard read, why the rule chooses instead.
 */
export function explainRoute(db, { kind, surface, risky = false }) {
  if (!KINDS.includes(kind) || !SURFACES.includes(surface)) throw new UsageError(`a kind is one of ${KINDS.join(', ')}; a surface one of ${SURFACES.join(', ')}`);
  if (cannotRun(db)) return [`no route: ${cannotRun(db)}`];
  const pool = jobModels(db);
  const { card, rule } = routingBy(db, pool);
  const auto = routingBy(db, usableJobModels(db), 'auto');
  const choices = ruleModels(db).some((name) => laneOf(name) === 'openai') ? 'the configured endpoint models' : "Claude's models";
  const said = (who, by, pick) => `${who}: ${by.card ? (pick ? `${pick.model}/${pick.effort} — ${pick.why}` : 'no route: the scorecard scores none of its models') : `${by.rule} — the router chooses, among ${choices}`}`;
  if (!card && !auto.card) return [`${rule} — the router chooses, among ${choices}; sumo scorecard write, or /scorecard in a chat, writes one`];
  const ask = { kind, surface, risky };
  const job = card && (pickRoute({ card, usable: startsOf(pool, 'worker'), ...ask, highest: 'high', ledger: ledgerCost(db, 'worker') }) ?? pickRoute({ card, usable: pool, ...ask, highest: 'high', ledger: ledgerCost(db, 'worker') }));
  const turn = auto.card && pickRoute({ card: auto.card, usable: usableJobModels(db), ...ask, ledger: ledgerCost(db, 'worker') });
  return [said("a worker's first attempt", { card, rule }, job), said('a turn on auto', auto, turn)];
}

const jobRoute = (db, id) => (id === undefined || id === null ? null : (db.prepare('SELECT id, model, effort, status, important, retry_of FROM jobs WHERE id = ?').get(id) ?? null));

/** The routes the attempts before `prev` ran on, back along `retry_of`: what a retry of a retry has failed on already. */
function chainBefore(db, prev) {
  const routes = [];
  const seen = new Set([prev?.id]);
  for (let job = jobRoute(db, prev?.retry_of); job && !seen.has(job.id) && routes.length < 50; job = jobRoute(db, job.retry_of)) {
    seen.add(job.id);
    if (job.model) routes.push(`${job.model}/${job.effort}`);
  }
  return routes;
}

/**
 * Chooses a job's model and effort: the router is asked — every job, every retry, no exceptions — and
 * `routePolicy` holds its answer to a few rules. A router that could not be asked, or did not answer in the time it has
 * (`SORT`), refuses nothing: the job is routed unsorted — as routine work in a few files, marked risky so that it is
 * reviewed — and its reason says so and why (`unsorted`); only an answer the schema does not allow refuses the job. A retry tells the router what the previous attempt ran on and how it ended; the models it
 * may pick are the ones that are on (`sumo models`). Then the policy: a worker's first attempt starts on
 * opus, not fable, and no first attempt runs above high effort; a retry of a job that failed or drew enough
 * Important findings runs at least one step above it — the next model up, or on the top one a higher effort —
 * and never below what the router answered; a reviewer created with `--reviews` runs on at least the judged
 * job's model, at medium effort or more; a scout's first attempt runs on sonnet at low effort, not haiku, while sonnet is
 * on. What the policy changed follows the router's reason. `risky` is the router's word on whether the work touches
 * security, credentials, money, migrations or concurrency — kept with the job, so such work is reviewed once it is done.
 */
export async function chooseRoute(db, { agent, project, task, title, retryOf, reviews }) {
  // With a scorecard the router only sorts the job and code picks the route from it; with none, the router chooses by its rule,
  // among Claude's models, as it always has.
  const pool = jobModels(db);
  const { card, rule } = routingBy(db, pool);
  const asked = await askRouter(db, { agent, project, task, title, retryOf }, { classify: card !== null });
  // An answer the schema does not allow is a fault to be seen, and refuses the job; a sorter that could not be asked or did
  // not answer is an outage, and the job is routed all the same (`unsorted`).
  if (!asked.ok && asked.outside) throw new UsageError(`the router failed: ${asked.error} — no job was created`);
  const routed = asked.ok ? asked : unsorted(asked.error, card ? null : jobModels(db, { claude: true }));
  const first = retryOf === undefined || retryOf === null;
  const prev = jobRoute(db, retryOf);
  // A retry on the scorecard goes to a route that scores clearly more than the attempt retried, never back to that one.
  const retried = card && goesAbove(prev) ? routeScore(card, prev.model, prev.effort, EFFORTS) : null;
  const above = retried ? { score: retried.score, effort: prev.effort, model: prev.model } : null;
  const avoid = [...troubled(db, project.slug, agent), ...(above === null ? [] : [`${prev.model}/${prev.effort}`])];
  // A retry of a retry: every route the chain ran on has failed this job, not only the last.
  const tried = prev?.model ? [`${prev.model}/${prev.effort}`, ...chainBefore(db, prev)] : [];
  // Where a first attempt may not start (`routePolicy`) it is not in the pool: moved there after the pick, a worker was put
  // back on the very route the project's record is against, on a score the pick had found too low.
  const starts = first ? startsOf(pool, agent) : pool;
  // A reviewer on the scorecard is held to what the judged job's route scores, not to its place on the price ladder.
  const judged = jobRoute(db, reviews);
  // A reviewer pointed at a job runs at medium effort at least (`routePolicy`): in the pick, so its score holds at that effort.
  const lowest = agent === 'reviewer' && judged?.model ? 'medium' : null;
  const atLeast = card && agent === 'reviewer' && judged?.model ? (routeScore(card, judged.model, judged.effort, EFFORTS)?.score ?? null) : null;
  const pick = (usable) => pickRoute({ card, usable, kind: routed.kind, surface: routed.surface, risky: routed.risky, hardens: agent !== 'scout', highest: first ? 'high' : null, lowest, avoid, tried, ledger: ledgerCost(db, agent), above, atLeast });
  const scored = card && (pick(starts) ?? pick(pool));
  // A scorecard read and no route picked is a refusal, never the router's sorting passed on as a route: it names no model.
  if (card && !scored) throw new UsageError(`no model can run here: the scorecard scores no route this job may take, on ${pool.join(', ')} — sumo scorecard write, or /scorecard in a chat, writes it again, or turn another model on under API models, on the settings page (sumo config) — no job was created`);
  const chosen = scored ? { ...routed, model: scored.model, effort: scored.effort } : routed;
  // A floor naming a model that is on the ladder no longer cuts nothing (`jobModels`), and is said, not held in silence.
  const floor = jobFloor(db);
  const held = ladderRank(floor) >= 0;
  const { model, effort, policy } = routePolicy({ agent, routed: chosen, retryOf: prev, reviews: judged, usable: card ? usableJobModels(db) : ruleModels(db), floor: held ? floor : null, climbed: Boolean(scored) && above !== null, asStrong: Boolean(scored), by: scored ? 'scorecard' : 'router' });
  // Work nobody sorted is reviewed as risky work is: nobody looked at what it touches.
  const said = `${routed.reason}${routed.unsorted ? ', and marked risky so that it is reviewed' : ''}`;
  const route = { model, effort, reason: `router: ${said}${scored ? `; scorecard: ${scored.why}` : `; ${rule}`}${policy ? `; policy: ${policy}` : ''}${held ? '' : `; jobs.floor is ${floor}, which is not on the job ladder now (sumo models): no floor is held`}`, risky: routed.unsorted ? true : routed.risky };
  if (asked.run !== null && asked.run !== undefined) sortings.set(route, asked.run);
  return route;
}

/** The ledger row of the sorting behind a route `chooseRoute` gave: beside the route, never in it — a route is its model, effort, reason and risk. */
const sortings = new WeakMap();

/** What a sorting's row carries for the job it routed (`sortingOf`): the job's own stand-in session, as `sumo cost` reads it. */
const sortedFor = (jobId) => `job:j${jobId}`;

/**
 * A job's sorting, made before the job was, set down as that job's in the ledger once the job is there: `sumo cost --project`
 * then counts it with the job's project. Under the job's stand-in session, not as a request of the job (`job_id`): a job's
 * requests are its own work — what says whether it started, what it took, what its route costs — and the sorting is none of
 * them. `route` is what `chooseRoute` returned; one that was not sorted here has no row.
 */
export function sortingOf(db, route, jobId) {
  const run = sortings.get(route);
  if (run !== undefined) db.prepare('UPDATE model_runs SET session_id = ? WHERE id = ? AND kind = ? AND session_id IS NULL').run(sortedFor(jobId), run, ROUTE_KIND);
}

/**
 * How a conversation on auto holds its route. The router sizes a turn by its words alone, and a turn inside a conversation is
 * rarely its words alone: on the owner's sessions 17 of 36 routed turns went to haiku at low effort, short follow-ups in heavy
 * sessions among them, and each of 30 switches wrote the conversation into another model's cache again (up to 116K tokens).
 * - `followUpWords`: a turn of this many words or fewer is a follow-up — "do it", "corrct thm please": it never moves the
 *   conversation down, nor counts toward moving it; a higher pick for it ("rewrite the auth module") is still taken.
 * - `lowerPicks`: going up is free; going down waits for this many lower picks in a row.
 * - `coldMs`: unless the cache is cold anyway — the chat's breakpoints are kept five minutes (`cache_control: ephemeral`,
 *   src/loop.mjs), and past that every model writes the conversation again whichever is picked.
 * - `smallTokens`: or the conversation is small enough that a switch costs next to nothing.
 */
const HOLD = { followUpWords: 4, lowerPicks: 3, coldMs: 5 * 60_000, smallTokens: 20_000 };

/** Whether a turn is too short to be sized by its words: a few words, on one line. Pure. */
export function isFollowUp(text) {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= HOLD.followUpWords && !/\n/.test(String(text).trim());
}

/**
 * Whether a conversation on `current` moves to the route just `picked` for a turn — `{ kept, lower }`: `kept` null when it
 * moves, else why it stays, in a few words for the screen; `lower` the lower picks in a row so far, for the next turn. `gain`
 * is how the pick compares with the route in hand: above zero it scores more, below less. Up at once; level, it stays; down
 * only after HOLD.lowerPicks in a row, or at once when the cache went cold (`idleMs`) or the conversation is small
 * (`contextTokens`). Pure.
 */
export function holdRoute({ current, picked, gain, lower = 0, contextTokens = 0, idleMs = 0 }) {
  if (!current || (current.model === picked.model && current.effort === picked.effort) || gain > 0) return { kept: null, lower: 0 };
  if (gain === 0) return { kept: 'no gain', lower: 0 };
  if (idleMs > HOLD.coldMs || contextTokens < HOLD.smallTokens || lower + 1 >= HOLD.lowerPicks) return { kept: null, lower: 0 };
  return { kept: `lower pick ${lower + 1} of ${HOLD.lowerPicks}`, lower: lower + 1 };
}

/** How long ago this session's last request was logged, or 0 when none was or the time cannot be read: no reason to think the cache cold. */
function idleSince(db, sessionId, now) {
  const last = sessionId ? db.prepare(`SELECT MAX(ts) AS ts FROM model_runs WHERE session_id = ? AND kind = 'chat'`).get(sessionId)?.ts : null;
  const ms = last ? Date.parse(now ?? '') - Date.parse(last) : 0;
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/**
 * The chat's route for one turn on auto, by the same router — sorting the turn when a scorecard is saved, choosing when none
 * is. A router that could not be asked or did not answer refuses no turn: a conversation with a route stays on it (`kept: not
 * sorted`), and one with none is routed unsorted, as routine work in a few files. A conversation already on a route (`current`, the last turn's answer from
 * here) holds it as `holdRoute` says: the answer then carries `kept`, why it stayed, and `lower`, to be handed back with the
 * next turn. `contextTokens` is the conversation's size; `sessionId` and `now` say how long its cache has sat.
 */
export async function chooseChatRoute(db, { project, text, current = null, contextTokens = 0, sessionId = null, now = null }) {
  // The chat runs on Cursor's models too: with a scorecard they are weighed with Claude's; with none, the rule names Claude's alone.
  const { card, rule } = routingBy(db, usableJobModels(db));
  const classify = card !== null;
  const models = classify ? usableJobModels(db) : ruleModels(db);
  // The route in hand, while its model is still switched on: auto reads the switches each turn.
  const held = current && models.includes(current.model) ? current : null;
  const stays = (kept, lower, why) => ({ model: held.model, effort: held.effort, reason: `${why}; kept on ${held.model}/${held.effort}`, kept, ...(lower > 0 ? { lower } : {}) });
  // A few words say little of a turn's size, and nothing that should move a conversation down: "corrct thm please" in the
  // middle of heavy work. They can still ask for more — "rewrite the auth module" — so the router is asked, and its pick
  // taken only when it is higher; a router that cannot answer leaves a follow-up where the conversation is.
  const followUp = held && isFollowUp(text);
  const followed = () => stays('follow-up', held.lower ?? 0, 'a follow-up: too few words to step down on');
  // Sorting, the router names no model: any that is on will do, Cursor's alone too.
  const asked = await askFor(db, CHAT_ROUTER_SYSTEM(ruleModels(db)), chatRouterPrompt(db, { project, text }, { classify }), models, { classify, sessionId });
  if (!asked.ok && followUp) return followed();
  // A conversation with a route keeps it when the turn could not be sorted — the sorter is an API call, and one that is
  // overloaded or slow is no reason to refuse a turn; with none in hand, the turn is routed unsorted.
  if (!asked.ok && held) return stays('not sorted', held.lower ?? 0, `not sorted — ${asked.error}`);
  if (!asked.ok && asked.outside) throw new UsageError(`the router failed: ${asked.error}`);
  const routed = asked.ok ? asked : unsorted(asked.error, classify ? null : models);
  // A turn edits and runs commands as a worker does: its routes are priced by workers' jobs.
  const scored = card && pickRoute({ card, usable: usableJobModels(db), kind: routed.kind, surface: routed.surface, risky: routed.risky, ledger: ledgerCost(db, 'worker') });
  if (card && !scored) throw new UsageError('no model can run here: the scorecard scores no route this turn may take — /scorecard writes it again, or name a model: /model <name>');
  const picked = scored ? { model: scored.model, effort: scored.effort, reason: `${routed.reason}; scorecard: ${scored.why}` } : { model: routed.model, effort: routed.effort, reason: `${routed.reason}; ${rule}` };
  if (!held) return picked;
  // Compared by score where the scorecard has both, else by rung: the model, then the effort.
  const scoreOf = (r) => (card ? (routeScore(card, r.model, r.effort, EFFORTS)?.score ?? null) : null);
  const [was, is] = [scoreOf(held), scoreOf(picked)];
  const gain = was !== null && is !== null ? byScore(is, was) : compareRoutes(picked, held);
  if (followUp && gain <= 0) return followed();
  const { kept, lower } = holdRoute({ current: held, picked, gain, lower: held.lower ?? 0, contextTokens, idleMs: idleSince(db, sessionId, now) });
  return kept ? stays(kept, lower, `${routed.reason}; the router's pick was ${picked.model}/${picked.effort} — ${kept}`) : picked;
}
