// What `sumo memory adopt` asks of its model, and what it tells the user that will cost: found wanting on the one
// database it was built for — 73 of 127 memories got no proposal, their answers cut off at the limit, and the price
// said before the call was below what was spent. The model here is a stand-in that takes a request as the API would
// (test/fixtures/adopt-model.mjs): it stops at max_tokens, and bills for what it wrote.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from '../src/paths.mjs';
import { sandbox } from './helpers.mjs';

const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
/** The most the model answers in, as model.mjs asks for it. */
const CAP = 8192;
/** What the catalog lists the cheapest model at, per million tokens: the stand-in bills by it. */
const PRICE = { FAKE_PRICE_IN: '0.1', FAKE_PRICE_OUT: '0.5' };

function home() {
  const s = sandbox();
  s.addProject('slate');
  return s;
}
/** Facts a pass derived, put straight into the table: `bodies` in a scope, the first the oldest. */
function seed(s, scope, bodies) {
  return s.sql((db) => {
    const put = db.prepare(`INSERT INTO memories (type, scope, body, provenance, state, importance, written_by, valid_from, created_at, hits, derived_by)
      VALUES ('fact', ?, ?, 'stated', 'active', 0.6, 'scribe', ?, ?, 0, 'v1')`);
    return bodies.map((body, i) => Number(put.run(scope, body, ago(200 - i), ago(200 - i)).lastInsertRowid));
  });
}
/** The dry run, asked of the stand-in: what was printed, each request it was sent, and the plan it wrote. */
function adopt(s, env = {}) {
  const log = join(s.root, `asked-${Math.random()}.jsonl`);
  const run = s.sumo(['memory', 'adopt'], { extraEnv: { SUMO_AGENTS_MODEL_CMD: join(REPO_ROOT, 'test', 'fixtures', 'adopt-model.mjs'), FAKE_LOG: log, ...PRICE, ...env } });
  assert.equal(run.code, 0, run.err);
  const asked = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const file = /^to take it: sumo memory adopt --apply (.+)$/m.exec(run.out)?.[1];
  return { out: run.out, asked, shownIn: asked.map((r) => [...r.prompt.matchAll(/^\[m(\d+)\]/gm)].map((m) => Number(m[1]))), plan: readFileSync(file, 'utf8') };
}
const fact = (i) => `slate trap number ${i}: the ${['cache', 'queue', 'index', 'proxy', 'worker'][i % 5]} of service ${i} needs a restart after its config changes`;

test('no answer is cut off: a call is sized by what its answer costs, a scope too large for one is split, and every memory gets a proposal — 73 of 127 once got none', () => {
  const s = home();
  const slate = seed(s, 'project:slate', Array.from({ length: 78 }, (_, i) => fact(i)));
  seed(s, 'global', Array.from({ length: 23 }, (_, i) => `a global fact number ${i} about the laptop and its ${i} monitors`));
  const { out, asked, shownIn } = adopt(s);
  assert.doesNotMatch(out, /not proposed for|cut off/, out);
  assert.match(out, /^ {2}keep 73: 0 rules, 73 facts/m);
  assert.match(out, /^ {2}merge 0 · drop 0 · archived by the caps 28$/m, 'seventy-eight facts in one project, all judged: fifty stay');
  // Each request names the limit its answer must fit, and is small enough to: about 220 tokens a memory, measured.
  assert.ok(asked.every((r) => r.max_tokens === CAP), 'the limit is in the request, as the API is sent it');
  assert.ok(shownIn.every((ids) => ids.length * 220 <= CAP * 0.75), `room is left in every answer: ${shownIn.map((ids) => ids.length)}`);
  // A scope is kept in one call where it fits, and split evenly where it does not.
  assert.equal(shownIn.filter((ids) => ids.some((id) => slate.includes(id))).length, Math.ceil(78 / Math.max(...shownIn.map((ids) => ids.length))));
  assert.ok(shownIn.every((ids) => ids.every((id) => slate.includes(id)) || ids.every((id) => !slate.includes(id))), 'a call reads one scope');
  assert.deepEqual(shownIn.flat().sort((a, b) => a - b), Array.from({ length: 101 }, (_, i) => i + 1), 'each memory once');
});

test('a scope split across calls keeps what may say one thing in one call: said twice far apart, the two are still read together and merged — and the plan says the scope was read in parts', () => {
  const s = home();
  const bodies = Array.from({ length: 60 }, (_, i) => fact(i));
  // The same trap filed twice, sixty memories apart, and a third time in other words.
  bodies[2] = 'the staging database listens on port 5433 and not on 5432';
  bodies[57] = 'The staging database listens on port 5433, and not on 5432.';
  const ids = seed(s, 'project:slate', bodies);
  const { out, shownIn, plan } = adopt(s);
  assert.ok(shownIn.length > 1, 'more than one call for the scope');
  assert.ok(shownIn.some((shown) => shown.includes(ids[2]) && shown.includes(ids[57])), 'near in words, they share a call whatever their ids');
  assert.match(plan, new RegExp(`^merge m${ids[57]} into m${ids[2]}$`, 'm'));
  assert.match(out, /^ {2}merge 1 · drop 0 · archived by the caps 9$/m);
  assert.doesNotMatch(plan, new RegExp(`^archive m${ids[2]} `, 'm'), 'the one another is merged into is not the cap\'s to put away, old as it is');
  // And the plan says a scope was read in parts, so a twin missed across calls is the reader's to merge.
  assert.match(plan, /^# slate was read in \d+ calls, those nearest in words together: two that say one thing in different words may have been read apart — merge them here by hand$/m);
});

test('an answer that still stops at the limit is asked again in halves, down to one memory, within a bound on the calls; only what still fails is said to have no proposal', () => {
  const s = home();
  const ids = seed(s, 'project:slate', Array.from({ length: 8 }, (_, i) => fact(i)));
  // An answer of 3,000 tokens a memory: eight are cut off, and four; two fit.
  const { out, shownIn, plan } = adopt(s, { FAKE_TOKENS_EACH: '3000' });
  assert.deepEqual(shownIn.map((shown) => shown.length), [8, 4, 2, 2, 4], 'halved where it was cut off, and no further than the calls it may make');
  assert.match(out, /^ {2}not proposed for 4 memories of slate \(m\d+…m\d+\), kept as they are — the answer was cut off at 8192 tokens, and the calls this run may make were used up$/m);
  const proposed = shownIn.filter((shown) => shown.length === 2).flat();
  for (const id of ids) assert.match(plan, new RegExp(`^keep m${id} fact ${proposed.includes(id) ? `matter-${id}` : '-'} \\|`, 'm'));
  assert.equal(s.sql((db) => db.prepare(`SELECT COUNT(*) AS n FROM model_runs WHERE note LIKE 'adopt:%cut off%' AND ok = 0`).get().n), 3, 'each answer cut off is a failed call in the ledger, with what it cost');

  // One memory whose answer alone is past the limit cannot be halved: it is said, after one call.
  const one = home();
  seed(one, 'global', [fact(1)]);
  const alone = adopt(one, { FAKE_TOKENS_EACH: '9000' });
  assert.equal(alone.asked.length, 1);
  assert.match(alone.out, /^ {2}not proposed for 1 memory of global \(m1\), kept as it is — the answer was cut off at 8192 tokens$/m);
});

test('the price said before the first call is the most the run can spend — "at most $X", counted from the calls planned and the halvings allowed, each answer at the limit — and a model that bills every answer at the limit spends no more', () => {
  for (const env of [{ FAKE_AT_CAP: '1' }, { FAKE_AT_CAP: '1', FAKE_TOKENS_EACH: '3000' }, {}]) {
    const s = home();
    seed(s, 'project:slate', Array.from({ length: 78 }, (_, i) => fact(i)));
    seed(s, 'global', Array.from({ length: 49 }, (_, i) => `a global fact number ${i} about the laptop and its ${i} monitors`));
    const { out, asked } = adopt(s, env);
    const said = /^asking \S+ to read 127 memories in (\d+) calls — likely about \$(\d+\.\d\d), at most \$(\d+\.\d\d) \(up to (\d+) calls, should answers have to be asked again\); nothing is changed by this$/m.exec(out);
    assert.ok(said, out.split('\n')[0]);
    const spent = Number(/^spent: [\d,]+ tokens in, [\d,]+ out, \$(\d+\.\d+)$/m.exec(out)[1]);
    assert.ok(spent > 0 && spent <= Number(said[3]), `spent $${spent}, said at most $${said[3]} (${JSON.stringify(env)})`);
    assert.ok(asked.length <= Number(said[4]), `${asked.length} calls, said up to ${said[4]}`);
    assert.ok(Number(said[2]) <= Number(said[3]));
    // Nothing is sent before the line that says what it may cost.
    assert.ok(out.startsWith('asking '));
  }
});

test('the caps are held after the sorting, by kind, and only on what was judged: a memory the model made a rule is no fact to put away, and one it gave no proposal for is never archived unjudged', () => {
  const s = home();
  // Fifty-two derived facts in one project; the oldest and least used reads as a rule.
  const bodies = Array.from({ length: 52 }, (_, i) => fact(i));
  bodies[0] = 'All personal info must be redacted before sending to any LLM.';
  const ids = seed(s, 'project:slate', bodies);
  const sorted = adopt(s);
  assert.match(sorted.plan, new RegExp(`^keep m${ids[0]} rule matter-${ids[0]} \\| All personal info must be redacted`, 'm'), 'sorted as a rule, it is not among the facts');
  assert.deepEqual(sorted.plan.match(/^archive m\d+ /gm), [`archive m${ids[1]} `], 'fifty-one facts: one goes, the least used of them');

  // The model answers nothing it is asked: nobody judged these, and none is put away for being the least used.
  const unjudged = adopt(s, { FAKE_TOKENS_EACH: '9000' });
  assert.match(unjudged.out, /not proposed for/);
  assert.equal(unjudged.plan.match(/^archive m\d+ /gm), null);
  assert.match(unjudged.out, /^ {2}archived by the caps 0$|merge 0 · drop 0 · archived by the caps 0$/m);
  assert.match(unjudged.out, /^ {2}over a cap: slate keeps 52 facts, over the 50 a scope holds: 52 of them were given no proposal, and nothing is put away unjudged — sumo memory adopt again, or archive lines by hand$/m);
});
