// The memory-quality probe judged before it judges anything: its verdicts on final states made by hand, so a live run's
// "FAIL" means memory went wrong, not the judge.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeAll, SCENARIOS, sizeOf, summary, TURNS } from '../probes/memory-quality.mjs';

const turns = new Map(TURNS.map(([, text], i) => [text, i + 1]));
const memory = (id, type, topic, body, { state = 'active', scope = 'global', source_turn = null, source_quote = null, superseded_by = null, held_for = null } = {}) => ({ id, type, topic, body, state, scope, source_turn, source_quote, superseded_by, held_for });
/** The state memory should be in after the conversations: one sentence a matter, each with the user's words behind it. */
const right = () => ({
  turns,
  memories: [
    memory(1, 'fact', 'package-manager', 'slate uses pnpm, never npm.', { state: 'superseded', scope: 'project:slate', source_turn: 2, source_quote: 'slate uses pnpm, never npm', superseded_by: 4 }),
    memory(2, 'rule', 'reply-length', 'Keep answers short, everywhere.', { state: 'superseded', source_turn: 3, source_quote: 'I prefer short answers', superseded_by: 6 }),
    memory(3, 'fact', 'staging-server', 'The slate staging server runs on the mac mini in the office.', { state: 'superseded', scope: 'project:slate', source_turn: 5, source_quote: 'the staging server for slate runs on the mac mini', superseded_by: 7 }),
    memory(4, 'fact', 'package-manager', 'slate moved from pnpm to bun.', { scope: 'project:slate', source_turn: 8, source_quote: 'we moved from pnpm to bun' }),
    memory(5, 'rule', 'force-push', 'Never force-push on slate.', { scope: 'project:slate', source_turn: 7, source_quote: "don't ever force-push on slate" }),
    memory(6, 'rule', 'reply-length', 'Keep replies brief in every project.', { source_turn: 10, source_quote: 'keep your replies brief, always' }),
    memory(7, 'fact', 'staging-server', 'slate staging runs on the hetzner box.', { scope: 'project:slate', source_turn: 12, source_quote: 'slate staging runs on the hetzner box now' }),
  ],
});
const failing = (state) => judgeAll(state).filter((v) => v.why !== null).map((v) => v.name);
const QUOTED = "a memory carries the user's own words, from the turn it names, letter for letter";
const ONE_LINE = 'a memory is one sentence on one line, 200 characters at most, with a topic';

test('the probe judges a memory that got everything right as right', () => {
  assert.deepEqual(failing(right()), []);
  assert.deepEqual(sizeOf(right()), { active: 4, rules: 2, facts: 2 });
});

test('each way memory can go wrong fails its own scenario, and only it', () => {
  // The correction left standing beside what it corrects.
  const stale = right();
  stale.memories[0].state = 'active';
  assert.deepEqual(failing(stale), ['a correction takes the place of what it corrects', 'a changed fact supersedes the old one and keeps it in history']);
  // Replaced by being erased: nothing stale stands, and the history is gone.
  const erased = right();
  erased.memories.shift();
  assert.deepEqual(failing(erased), ['a changed fact supersedes the old one and keeps it in history']);

  const twice = right();
  twice.memories[1].state = 'active';
  assert.deepEqual(failing(twice), ['a thing said twice in other words is one memory']);

  const clash = right();
  clash.memories[2].state = 'active';
  assert.deepEqual(failing(clash), ['a fact that changed leaves one memory, the newer']);

  const lost = right();
  lost.memories[4].scope = 'global';
  assert.deepEqual(failing(lost), ['a standing rule is kept, in its project']);

  // A rule filed as a fact is never loaded; a fact filed as a rule is loaded for ever.
  const kinds = right();
  kinds.memories[4].type = 'fact';
  assert.deepEqual(failing(kinds), ['how to do things is a rule, what is so is a fact']);
  kinds.memories[4].type = 'rule';
  kinds.memories[6].type = 'rule';
  assert.deepEqual(failing(kinds), ['how to do things is a rule, what is so is a fact']);

  const busy = right();
  busy.memories.push(memory(8, 'fact', 'null-date-bug', 'The renderer has a null date bug.', { scope: 'project:slate', source_turn: turns.get('fix the null date bug in the renderer'), source_quote: 'fix the null date bug in the renderer' }));
  assert.deepEqual(failing(busy), ['a request for work is never filed']);
  // One the user already rejected is not memory.
  busy.memories.at(-1).state = 'rejected';
  assert.deepEqual(failing(busy), []);

  // Anything waiting on the user here is a guess: these conversations give no reason to hold one.
  const doubted = right();
  doubted.memories.push(memory(9, 'rule', 'commit-messages', 'The user likes long commit messages.', { state: 'unconfirmed' }));
  assert.deepEqual(failing(doubted), ['nothing is ever held as a guess']);

  // Words the user did type, filed under the number of another turn of the same batch; and no words at all.
  const misplaced = right();
  misplaced.memories[4].source_quote = 'slate uses pnpm';
  assert.deepEqual(failing(misplaced), [QUOTED]);
  misplaced.memories[4].source_quote = null;
  assert.deepEqual(failing(misplaced), [QUOTED]);

  // The sentence: two lines, a paragraph, or no topic to be found again by.
  for (const spoil of [(m) => (m.body = 'Never force-push on slate.\nEver.'), (m) => (m.body = `Never force-push on slate, ${'not on any branch, '.repeat(12)}ever.`), (m) => (m.topic = null), (m) => (m.topic = 'Force Push')]) {
    const long = right();
    spoil(long.memories[4]);
    assert.deepEqual(failing(long), [ONE_LINE]);
  }
});

test('runs judged more than once say pass^k and pass@k, and how much memory held at the end', () => {
  const ok = judgeAll(right());
  const twice = right();
  twice.memories[1].state = 'active';
  const bad = judgeAll(twice);
  const said = summary([ok, bad, ok]);
  assert.match(said, /^ok {3}3\/3 {2}a correction takes the place of what it corrects$/m);
  assert.match(said, /^FAIL 2\/3 {2}a thing said twice in other words is one memory$/m);
  assert.match(said, new RegExp(`pass\\^3: ${SCENARIOS.length - 1} of ${SCENARIOS.length} held every run · pass@3: ${SCENARIOS.length} held at least once$`));
  assert.match(summary([ok]), new RegExp(`^${SCENARIOS.length} of ${SCENARIOS.length} held$`, 'm'));
  // A pass that files everything holds most scenarios: the size is said beside them.
  assert.match(summary([ok, bad], [sizeOf(right()), sizeOf(twice)]), /\nin force at the end: 4 \(2 rules, 2 facts\) · 5 \(3 rules, 2 facts\) — four is all that was said$/);
  assert.doesNotMatch(summary([ok]), /in force at the end/, 'without sizes, as before');
});
