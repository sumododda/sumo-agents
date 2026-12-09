// What `sumo memory adopt` asks of its model, and what it tells the user that will cost: found wanting on the one
// database it was built for — 73 of 127 memories got no proposal, their answers cut off at the limit, and the price
// said before the call was below what was spent. The model here is a stand-in that takes a request as the API would
// (test/fixtures/adopt-model.mjs): it stops at max_tokens, and bills for what it wrote.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from '../src/paths.mjs';
import { sandbox } from './helpers.mjs';

const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
/** The most the model answers in, as model.mjs asks for it, and what a call of n memories asks for: room to think and 640 tokens a memory. */
const CAP = 8192;
const limitFor = (n) => Math.min(CAP, 1536 + 640 * n);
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
  // Each request names the limit its answer must fit, and is small enough to: 520 tokens a memory at the worst measured, thinking and all.
  assert.ok(asked.every((r, i) => r.max_tokens === limitFor(shownIn[i].length)), 'the limit is in the request, as the API is sent it, and is the call\'s own');
  assert.ok(shownIn.every((ids) => ids.length * 520 <= limitFor(ids.length) * 0.75), `room is left in every answer: ${shownIn.map((ids) => ids.length)}`);
  // A scope is kept in one call where it fits, and split evenly where it does not.
  // In as few calls as hold it — one more where a cut was moved a place or two back, not to part two that read alike.
  const most = Math.max(...shownIn.map((ids) => ids.length));
  const calls = shownIn.filter((ids) => ids.some((id) => slate.includes(id))).length;
  assert.ok(calls >= Math.ceil(78 / most) && calls <= Math.ceil(78 / (most - 2)), `${calls} calls of at most ${most}`);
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

test('an answer that stops at the limit is asked again in halves, and the halving always finishes: down to one memory if it must, every memory gets its proposal, and only one that fails alone is said to have none', () => {
  const s = home();
  const ids = seed(s, 'project:slate', Array.from({ length: 8 }, (_, i) => fact(i)));
  // An answer of 1,500 tokens a memory: every call of more than one is cut off, and one alone fits.
  const { out, shownIn, plan } = adopt(s, { FAKE_TOKENS_EACH: '1500' });
  assert.deepEqual(shownIn.map((shown) => shown.length), [8, 4, 2, 1, 1, 2, 1, 1, 4, 2, 1, 1, 2, 1, 1], 'halved wherever it was cut off, to the end');
  assert.doesNotMatch(out, /not proposed/);
  for (const id of ids) assert.match(plan, new RegExp(`^keep m${id} fact matter-${id} \\|`, 'm'));
  assert.equal(s.sql((db) => db.prepare(`SELECT COUNT(*) AS n FROM model_runs WHERE note LIKE 'adopt:%cut off%' AND ok = 0`).get().n), 7, 'each answer cut off is a failed call in the ledger, with what it cost');

  // A whole home of them, split over many calls: the same, and within what was said before the first call.
  const many = home();
  seed(many, 'project:slate', Array.from({ length: 40 }, (_, i) => fact(i)));
  seed(many, 'global', Array.from({ length: 9 }, (_, i) => `a global fact number ${i} about the laptop and its ${i} monitors`));
  const whole = adopt(many, { FAKE_TOKENS_EACH: '1500', FAKE_AT_CAP: '1' });
  assert.doesNotMatch(whole.out, /not proposed/);
  assert.deepEqual(whole.shownIn.filter((shown) => shown.length === 1).flat().sort((a, b) => a - b), Array.from({ length: 49 }, (_, i) => i + 1), 'each memory proposed for, alone');
  const said = /at most \$(\d+\.\d\d) \(up to (\d+) calls/.exec(whole.out);
  assert.ok(whole.asked.length <= Number(said[2]), `${whole.asked.length} calls, said up to ${said[2]}`);
  assert.ok(Number(/^spent: .* \$(\d+\.\d+)$/m.exec(whole.out)[1]) <= Number(said[1]));

  // One memory whose answer alone is past the limit cannot be halved: it is said, after one call — and several such in one line.
  const one = home();
  seed(one, 'global', [fact(1), fact(2), fact(3)]);
  const alone = adopt(one, { FAKE_TOKENS_EACH: '9000' });
  assert.deepEqual(alone.shownIn.map((shown) => shown.length), [3, 2, 1, 1, 1]);
  assert.deepEqual(alone.out.match(/^ {2}not proposed for .*$/gm), ['  not proposed for 3 memories of global (m1…m3), kept as they are — alone, the answer was cut off at 2176 tokens']);
});

test('what the model is asked is terse: thinking turned down, a limit to the size of the call, and no field an entry does not need — a memory kept without a sentence keeps its words, unless they are no sentence to keep', () => {
  const s = home();
  const long = `slate has a deploy script that ${'must be run from the repository root and '.repeat(5)}never from a subfolder`;
  const ids = seed(s, 'project:slate', ['the staging database listens on port 5433', long, fact(3)]);
  const table = join(s.root, 'answers.json');
  // Three entries as a model in a hurry writes them: no sentence; none where one was needed; one too long to store.
  const wordy = `The ${'very '.repeat(45)}slow cache of service 3 needs a restart after its config changes.`;
  writeFileSync(table, JSON.stringify({ byId: { [ids[0]]: { id: ids[0], action: 'fact', topic: 'staging-port' }, [ids[1]]: { id: ids[1], action: 'rule', topic: 'deploy-script' }, [ids[2]]: { id: ids[2], action: 'fact', topic: 'cache-restart', sentence: wordy } }, extra: [] }));
  const { out, asked, shownIn, plan } = adopt(s, { FAKE_ANSWERS: table });
  assert.ok(asked.every((r) => r.effort === 'low'), 'sorting is asked at the lowest effort: the thinking was nine tenths of an answer');
  assert.ok(asked.every((r, i) => r.max_tokens === limitFor(shownIn[i].length)));
  const entry = asked[0].schema.properties.memories.items;
  assert.deepEqual(entry.required, ['id', 'action'], 'nothing else must be written');
  assert.match(asked[0].system, /Leave out every field its action does not call for/);
  // A model does not count characters: it is asked for well under what may be stored, and told by how much it was over.
  assert.match(asked[0].system, /twenty-five words at most \(under 160 characters\)/);
  assert.match(entry.properties.sentence.description, /under 160 characters/);
  // Kept with no sentence: its words stay, letter for letter, and it is not counted as reworded.
  assert.match(plan, new RegExp(`^keep m${ids[0]} fact staging-port \\| the staging database listens on port 5433$`, 'm'));
  assert.match(out, /\(0 reworded into one clean sentence/);
  // A sentence too long to store, for a memory that reads well as it is: its own words stay, and nothing is asked again for it.
  assert.match(plan, new RegExp(`^keep m${ids[2]} fact cache-restart \\| slate trap number 3: `, 'm'));
  // What is no sentence as it stands is marked so in what the model is shown — it is not left to count characters —
  assert.match(asked[0].prompt, new RegExp(`^\\[m${ids[1]}\\] \\(derived · fact · said \\S+ · never used · needs a sentence\\) slate has a deploy script`, 'm'));
  assert.match(asked[0].prompt, new RegExp(`^\\[m${ids[0]}\\] \\(derived · fact · said \\S+ · never used\\) the staging`, 'm'));
  // — and without one it is asked for again, and alone; still without one, it is said and kept as it is.
  const tooLong = home();
  const [needy] = seed(tooLong, 'project:slate', [long]);
  writeFileSync(table, JSON.stringify({ byId: { [needy]: { id: needy, action: 'rule', topic: 'deploy-script', sentence: wordy } }, extra: [] }));
  assert.match(adopt(tooLong, { FAKE_ANSWERS: table }).asked[1].prompt, new RegExp(`- m${needy}: the sentence is over 200 characters — a memory is one sentence \\(it was ${wordy.length}: say it in twenty-five words\\)`));
  assert.match(asked.find((r) => r.prompt.includes('Your last answer was refused')).prompt, new RegExp(`- m${ids[1]} is kept without a sentence, and as it stands the sentence is over 200 characters`));
  assert.match(out, new RegExp(`^ {2}not proposed for 1 memory of slate \\(m${ids[1]}\\), kept as it is — alone, the answer was refused: m${ids[1]} is kept without a sentence`, 'm'));
  assert.match(plan, new RegExp(`^keep m${ids[0]} fact staging-port \\|`, 'm'), 'the rest of its call is not lost with it');
});

test('a topic is one memory\'s in a scope whatever its kind: a rule and a fact given one topic are sent back, and one may be merged into the other across kinds', () => {
  const s = home();
  const ids = seed(s, 'project:slate', ['slate uses pnpm, never npm', 'slate moved from pnpm to bun last week']);
  const table = join(s.root, 'answers.json');
  writeFileSync(table, JSON.stringify({ byId: { [ids[0]]: { id: ids[0], action: 'rule', topic: 'package-manager' }, [ids[1]]: { id: ids[1], action: 'fact', topic: 'package-manager' } }, extra: [] }));
  const clash = adopt(s, { FAKE_ANSWERS: table });
  assert.ok(clash.asked[1].prompt.includes(`- m${ids[1]} and m${ids[0]} share the topic package-manager: merge one into the other, or name what tells them apart`));
  // Asked for alone, each is given it again: the plan lets one hold it.
  assert.equal(clash.plan.match(/^keep m\d+ (?:rule|fact) package-manager \|/gm).length, 1);
  assert.equal(clash.plan.match(/^keep m\d+ (?:rule|fact) - \|/gm).length, 1);

  // Said twice, once as how things are done and once as what is so: the fact is merged into the rule.
  writeFileSync(table, JSON.stringify({ byId: { [ids[0]]: { id: ids[0], action: 'merge', into: ids[1] }, [ids[1]]: { id: ids[1], action: 'rule', topic: 'package-manager' } }, extra: [] }));
  const merged = adopt(s, { FAKE_ANSWERS: table });
  assert.equal(merged.asked.length, 1, 'nothing to send back');
  assert.match(merged.plan, new RegExp(`^merge m${ids[0]} into m${ids[1]}$`, 'm'));
  const file = /^to take it: sumo memory adopt --apply (.+)$/m.exec(merged.out)[1];
  assert.equal(s.sumo(['memory', 'adopt', '--apply', file, '--yes']).code, 0);
  assert.deepEqual(s.sql((db) => db.prepare('SELECT id, type, state, topic FROM memories ORDER BY id').all().map((m) => ({ ...m }))), [
    { id: ids[0], type: 'fact', state: 'archived', topic: null },
    { id: ids[1], type: 'rule', state: 'active', topic: 'package-manager' },
  ]);
});

test('the price said before the first call is the most the run can spend — "at most $X", counted from the calls planned and the halvings allowed, each answer at the limit — and a model that bills every answer at the limit spends no more', () => {
  for (const env of [{ FAKE_AT_CAP: '1' }, { FAKE_AT_CAP: '1', FAKE_TOKENS_EACH: '1500' }, { FAKE_AT_CAP: '1', FAKE_TOKENS_EACH: '9000' }, {}]) {
    const s = home();
    seed(s, 'project:slate', Array.from({ length: 78 }, (_, i) => fact(i)));
    seed(s, 'global', Array.from({ length: 49 }, (_, i) => `a global fact number ${i} about the laptop and its ${i} monitors`));
    const { out, asked } = adopt(s, env);
    const said = /^asking \S+ to read 127 memories in (\d+) calls — likely about \$(\d+\.\d\d), at most \$(\d+\.\d\d) \(up to (\d+) calls, were every answer to be asked again, in halves, down to one memory\); nothing is changed by this$/m.exec(out);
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
  assert.match(unjudged.out, /^ {2}not proposed for 52 memories of slate \(m1…m52\), kept as they are — alone, the answer was cut off at 2176 tokens$/m);
  assert.equal(unjudged.plan.match(/^archive m\d+ /gm), null);
  assert.match(unjudged.out, /^ {2}archived by the caps 0$|merge 0 · drop 0 · archived by the caps 0$/m);
  assert.match(unjudged.out, /^ {2}over a cap: slate keeps 52 facts, over the 50 a scope holds: 52 of them were given no proposal, and nothing is put away unjudged — sumo memory adopt again, or archive lines by hand$/m);
});
