// One search: the facts remembered — or, when asked, the journal instead — every word first, then any word.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDb } from '../src/db.mjs';
import { add, search } from '../src/memory.mjs';
import { addProject } from '../src/projects.mjs';
import { searchAll } from '../src/search.mjs';
import { ensureSession, journalEntry, markInjected, recordReply, recordTurn, searchJournal } from '../src/sessions.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const NOW = '2026-11-18T12:00:00.000Z';
const at = (minutes) => new Date(Date.parse('2026-11-10T09:00:00.000Z') + minutes * 60_000).toISOString();

async function withDb(fn) {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      await fn(db);
    } finally {
      db.close();
    }
  });
}

/** A conversation in the journal: `[who, words]` pairs a minute apart, about `project` when one is named. Returns the ids as typed. */
function talk(db, sessionId, lines, { project = null, from = 0 } = {}) {
  ensureSession(db, { id: sessionId, harness: 'sumo', now: at(from) });
  if (project) markInjected(db, sessionId, project, at(from));
  return lines.map(([who, text], i) => {
    const said = { sessionId, text, now: at(from + i + 1) };
    return who === 'you' ? `t${recordTurn(db, said)}` : `r${recordReply(db, said)}`;
  });
}
const hitsOf = (db, id) => db.prepare('SELECT hits FROM memories WHERE id = ?').get(id).hits;
const refs = (found) => found.conversations.map((h) => h.ref);

test('the journal is searched only when asked: a topic talked through and never made a memory of is nothing in memory, and with turns it is found on the user\'s side and on sumo\'s', async () => {
  await withDb((db) => {
    const [turn, reply] = talk(db, 's1', [
      ['you', 'what would a rewrite of the harness in rust buy us?'],
      ['sumo', 'A rust harness would start faster, but the ledger screen and the tool loop would have to be written again.'],
    ]);
    const unasked = searchAll(db, 'rust harness', { now: NOW });
    assert.deepEqual([unasked.memories, unasked.conversations, unasked.moreSaid], [[], [], 0], 'what was said is not memory');
    const asked = searchAll(db, 'rust harness', { now: NOW, turns: true });
    assert.deepEqual(asked.memories, []);
    assert.deepEqual(new Set(refs(asked)), new Set([turn, reply]));
    assert.deepEqual(asked.conversations.map((h) => h.kind).sort(), ['reply', 'turn']);
    assert.equal(asked.loose, false);

    // Only sumo said "ledger": its replies are kept beside the turns.
    const ledger = searchAll(db, 'ledger', { now: NOW, turns: true });
    assert.deepEqual(refs(ledger), [reply]);
    assert.match(ledger.conversations[0].excerpt, /ledger screen/);
  });
});

test('a memory answers alone: no line of the journal follows it, only the memory shown counts as used, and a search of the journal uses none', async () => {
  await withDb((db) => {
    const { memory } = add(db, { type: 'fact', body: 'the roadmap is kept in the wiki, never in the repo', now: NOW });
    talk(db, 's1', [1, 2, 3, 4, 5].map((n) => ['you', `roadmap idea ${n}: put the wiki page in order`]));
    const found = searchAll(db, 'roadmap wiki', { now: NOW });
    assert.deepEqual(found.memories.map((m) => m.id), [memory.id]);
    assert.deepEqual([found.conversations, found.moreSaid], [[], 0], 'five turns say it, and none is shown or counted');
    assert.equal(hitsOf(db, memory.id), 1);
    const said = searchAll(db, 'roadmap wiki', { now: NOW, turns: true });
    assert.deepEqual([said.memories, said.conversations.length], [[], 5], '--turns is the journal alone');
    assert.equal(hitsOf(db, memory.id), 1, 'a search of the journal uses no memory');
  });
});

test('a search answers with facts: a rule or a workflow holding the words is found only when its kind is asked for, and a search of the facts says how many rules hold them', async () => {
  await withDb((db) => {
    const fact = add(db, { type: 'fact', body: 'the release branch is cut on thursdays', now: NOW }).memory;
    const rule = add(db, { type: 'rule', body: 'never push to the release branch without a review', now: NOW }).memory;
    const flow = add(db, { type: 'procedure', title: 'cut the release branch', body: '1. tag\n2. push', now: NOW }).memory;
    const plain = searchAll(db, 'release branch', { now: NOW });
    assert.deepEqual([plain.memories.map((m) => m.id), plain.rules, plain.archived], [[fact.id], 1, 0]);
    assert.equal(hitsOf(db, rule.id), 0, 'a rule counted is not a rule shown');
    const asked = searchAll(db, 'release branch', { now: NOW, type: 'rule' });
    assert.deepEqual([asked.memories.map((m) => m.id), asked.rules], [[rule.id], 0], 'asked for outright: found, and nothing to point at');
    assert.deepEqual(searchAll(db, 'release branch', { now: NOW, type: 'procedure' }).memories.map((m) => m.id), [flow.id]);
    assert.throws(() => search(db, 'release', { type: 'preference' }), /unknown type "preference" — one of: rule, fact, workflow/);
  });
});

test('what is cut for room was not shown: within a budget the best lines that fit are the answer, the rest is counted, and only those shown count as used', async () => {
  await withDb((db) => {
    const ids = Array.from({ length: 6 }, (_, i) => add(db, { type: 'fact', body: `cache fact ${i}: ${'the build cache is keyed by the lockfile and the toolchain version '.repeat(2)}`, now: NOW }).memory.id);
    const all = searchAll(db, 'build cache', { now: NOW, record: false });
    assert.deepEqual([all.memories.length, all.more], [6, 0], 'no budget, no cut');
    const cut = searchAll(db, 'build cache', { now: NOW, budget: 120 });
    assert.ok(cut.memories.length >= 1 && cut.memories.length < 6, String(cut.memories.length));
    assert.equal(cut.memories.length + cut.more, 6);
    assert.equal(ids.filter((id) => hitsOf(db, id) > 0).length, cut.memories.length);
    assert.equal(searchAll(db, 'build cache', { now: NOW, budget: 1, record: false }).memories.length, 1, 'always one: a budget too small for a line still answers');
  });
});

test('every word is looked for first: what holds them all is the answer, and what holds only one of them is left out', async () => {
  await withDb((db) => {
    const both = add(db, { type: 'fact', body: 'deploy simba on weekdays only', now: NOW }).memory;
    const one = add(db, { type: 'fact', body: 'the deploy script lives in scripts/', now: NOW }).memory;
    assert.deepEqual(search(db, 'deploy weekdays', { now: NOW }).results.map((m) => m.id), [both.id]);
    assert.equal(hitsOf(db, one.id), 0, 'a candidate that was not shown was not used');
    assert.equal(search(db, 'deploy weekdays', { now: NOW }).fellBack, false);
  });
});

test('only when nothing holds every word is any word tried; a result sharing two of several words answers, one sharing a single word is shown as loose and is no use of the memory', async () => {
  await withDb((db) => {
    const { id } = add(db, { type: 'fact', body: 'never push to main; always open a pull request', now: NOW }).memory;
    const two = search(db, 'pull request template wording', { now: NOW, record: false });
    assert.deepEqual([two.results.length, two.fellBack, two.best, two.loose], [1, true, 2, false]);

    const loose = search(db, 'how should I be pushing changes', { now: NOW });
    assert.deepEqual([loose.results.length, loose.fellBack, loose.best, loose.loose], [1, true, 1, true]);

    const all = searchAll(db, 'pushing kubernetes helm', { now: NOW });
    assert.deepEqual([all.memories.length, all.loose], [1, true]);
    assert.equal(hitsOf(db, id), 0, 'one word in common is an accident, not a use');

    // One word asked for is all the words: finding it is an answer.
    assert.equal(search(db, 'push', { now: NOW }).loose, false);
    assert.equal(hitsOf(db, id), 1);
  });
});

test('a word in a memory\'s title or search terms outweighs the same word somewhere in a body', async () => {
  await withDb((db) => {
    const inBody = add(db, { type: 'fact', body: 'the release notes mention the linter once', now: NOW }).memory;
    const inKeys = add(db, { type: 'fact', body: 'always run eslint --fix before committing code', keys: ['linter'], now: NOW }).memory;
    const ranked = (type) => search(db, 'linter', { now: NOW, type, record: false }).results.sort((a, b) => a.rank - b.rank).map((m) => m.id);
    assert.deepEqual(ranked('fact'), [inKeys.id, inBody.id], 'the search term before the word in passing');
    const inTitle = add(db, { type: 'procedure', title: 'linter setup', body: '1. install\n2. configure\n3. wire it into the editor and the hook that runs before a commit', now: NOW }).memory;
    const inSteps = add(db, { type: 'procedure', title: 'before a commit', body: '1. run the linter\n2. run the tests', now: NOW }).memory;
    assert.deepEqual(ranked('procedure'), [inTitle.id, inSteps.id], 'and a title before a step');
  });
});

test('what was said about another project is counted, not shown — unless the project is named, or everywhere is asked for', async () => {
  await withDb((db) => {
    for (const slug of ['simba', 'nala']) addProject(db, mkdtempSync(join(tmpdir(), `sumo-agents-${slug}-`)), { slug, now: NOW });
    const [open] = talk(db, 's0', [['you', 'the staging certificate renews itself']]);
    const [simba] = talk(db, 's1', [['you', 'simba staging certificate expires in march']], { project: 'simba' });
    const [nala] = talk(db, 's2', [['you', 'nala staging certificate is a wildcard'], ['sumo', 'Noted: the staging certificate for nala is a wildcard.']], { project: 'nala' });

    const plain = searchAll(db, 'staging certificate', { now: NOW, turns: true });
    assert.deepEqual(refs(plain), [open], 'no project named: only what was said about none');
    assert.deepEqual(plain.elsewhere, { 'project:simba': 1, 'project:nala': 2 });

    const inSimba = searchAll(db, 'staging certificate', { now: NOW, project: 'simba', turns: true });
    assert.deepEqual(new Set(refs(inSimba)), new Set([open, simba]));
    assert.deepEqual(inSimba.elsewhere, { 'project:nala': 2 });
    assert.equal(inSimba.conversations.find((h) => h.ref === simba).project, 'simba');

    const all = searchAll(db, 'staging certificate', { now: NOW, everywhere: true, turns: true });
    assert.ok(refs(all).includes(nala));
    assert.deepEqual(all.elsewhere, {});

    // What only another project holds is not shown in this scope.
    assert.deepEqual(refs(searchAll(db, 'wildcard', { now: NOW, turns: true })), []);
  });
});

test('the journal can be held to when it was said', async () => {
  await withDb((db) => {
    const [early] = talk(db, 's1', [['you', 'the deploy window is friday']], { from: 0 });
    const [late] = talk(db, 's2', [['you', 'the deploy window moved to monday']], { from: 3 * 24 * 60 });
    const cut = at(24 * 60);
    assert.deepEqual(refs(searchAll(db, 'deploy window', { now: NOW, before: cut, turns: true })), [early]);
    assert.deepEqual(refs(searchAll(db, 'deploy window', { now: NOW, since: cut, turns: true })), [late]);
  });
});

test('a Japanese word is found inside the run it was written in, in a reply as in a turn; every word still comes before any word', async () => {
  await withDb((db) => {
    const [tokyo, osaka, reply] = talk(db, 's1', [
      ['you', '東京のサーバーを再起動して'],
      ['you', '大阪のサーバーは速い'],
      ['sumo', '東京のサーバーを再起動しました。'],
    ]);
    assert.deepEqual(new Set(searchJournal(db, '東京 サーバー').hits.map((h) => h.ref)), new Set([tokyo, reply]), 'both words: the row holding only one is left out');
    assert.deepEqual(searchJournal(db, 'サーバー').hits.map((h) => h.ref), [reply, osaka, tokyo], 'newest first when all hold it');
    const any = searchJournal(db, '大阪 名古屋');
    assert.deepEqual([any.hits.map((h) => h.ref), any.fellBack, any.best], [[osaka], true, 1]);
    assert.deepEqual(searchJournal(db, 'テ_ト').hits, [], 'what is typed is matched as typed, never as a pattern');
  });
});

test('a line of a long reply shows the part around the words asked for, not its first words', async () => {
  await withDb((db) => {
    const [, reply] = talk(db, 's1', [['you', 'explain the release'], ['sumo', `${'Some preamble about nothing in particular. '.repeat(40)}The publish step needs the reviewer's approval in the release environment. ${'And a long tail. '.repeat(40)}`]]);
    const [hit] = searchJournal(db, 'reviewer approval').hits;
    assert.equal(hit.ref, reply);
    assert.match(hit.excerpt, /^….*reviewer's approval.*…$/);
    assert.ok(hit.excerpt.length <= 202, `${hit.excerpt.length} characters`);
  });
});

test('a turn or a reply is opened whole by the id a search printed, with what was said around it', async () => {
  await withDb((db) => {
    const ids = talk(db, 's1', [
      ['you', 'first question'],
      ['sumo', 'first answer'],
      ['you', 'the one in the middle'],
      ['sumo', 'its answer'],
      ['you', 'a later question'],
      ['sumo', 'a later answer'],
    ]);
    const { entry, around } = journalEntry(db, ids[2]);
    assert.deepEqual([entry.kind, entry.ref, entry.text], ['turn', ids[2], 'the one in the middle']);
    assert.deepEqual(around.map((e) => e.ref), ids.slice(0, 5), 'two either side, in the order it was said');

    assert.equal(journalEntry(db, ids[5]).entry.text, 'a later answer');
    assert.equal(journalEntry(db, 'm12'), null, 'a memory id is not one of these');
    assert.throws(() => journalEntry(db, 't999'), /no turn t999 in the conversations/);
    assert.throws(() => journalEntry(db, 'r999'), /no reply r999/);
  });
});

test('the words a line holds are counted as the index holds them: "policies" is "policy", so a line holding two of three words asked is an answer, not a loose match', async () => {
  await withDb((db) => {
    const [, reply] = talk(db, 's1', [['you', 'how are lookups kept'], ['sumo', 'We cache the lookup and the policy is strict.']]);
    const asked = searchAll(db, 'caching policies kubernetes', { now: NOW, turns: true });
    assert.deepEqual(asked.conversations.map((h) => [h.ref, h.held]), [[reply, 2]]);
    assert.equal(asked.loose, false);

    // The same count holds a question back from the user: memory says "policies", the question "policy".
    const { id } = add(db, { type: 'fact', body: 'Retention policies for the backups are thirty days', now: NOW }).memory;
    assert.deepEqual(search(db, 'what is the retention policy here?', { minShared: 2, now: NOW, record: false }).results.map((m) => m.id), [id]);
  });
});

test('among any-word matches the line holding the most of the words comes first, however many short lines hold one', async () => {
  await withDb((db) => {
    talk(db, 's1', [...Array.from({ length: 40 }, (_, i) => ['you', `${i % 2 ? 'box' : 'data'} ${i}`]), ...Array.from({ length: 9 }, (_, i) => ['you', `tunnel ${i}`])]);
    const [reply] = talk(db, 's2', [['sumo', `${'The move took all weekend and most of it was waiting on rsync to finish. '.repeat(40)}The old box had its data copied to the seagate drive before it was wiped.`]], { from: 60 });
    const asked = searchAll(db, 'box data tunnel kubernetes', { now: NOW, turns: true });
    assert.equal(asked.conversations[0].ref, reply, 'two of the four words: before the short lines that say one, and rank above it word for word');
    assert.equal(asked.loose, false);
  });
});

test('a loose match is not a use of the memory it shows: a fact only ever matched loosely is still put away for want of use', async () => {
  const { archiveUnused } = await import('../src/memory.mjs');
  await withDb((db) => {
    const { id } = add(db, { type: 'fact', body: 'The widget cache must be warmed before the benchmark', provenance: 'observed', writtenBy: 'worker', derivedBy: 'worker', now: at(0) }).memory;
    assert.equal(searchAll(db, 'benchmark kubernetes ingress', { now: at(5) }).loose, true);
    assert.equal(search(db, 'benchmark kubernetes ingress', { now: at(6) }).loose, true);
    assert.equal(hitsOf(db, id), 0);
    assert.equal(archiveUnused(db, new Date(Date.parse(at(0)) + 61 * 86_400_000).toISOString()), 1);
    assert.equal(db.prepare('SELECT state FROM memories WHERE id = ?').get(id).state, 'archived');
  });
});

test('the excerpt shows the word that matched: never a longer word it sits inside, and a word the index matched by its stem', async () => {
  await withDb((db) => {
    const filler = 'Lorem ipsum dolor sit amet consectetur adipiscing. '.repeat(12);
    const [inside, stemmed] = talk(db, 's1', [
      ['sumo', `We start with a restart of the cart service. ${filler}The art of it is the museum loan.`],
      ['sumo', `${filler}The backup policy keeps thirty days of snapshots. ${filler}`],
    ]);
    const art = searchJournal(db, 'art').hits.find((h) => h.ref === inside);
    assert.match(art.excerpt, /The art of it is the museum loan/, '"art" is not found in "start"');
    const policy = searchJournal(db, 'policies').hits.find((h) => h.ref === stemmed);
    assert.match(policy.excerpt, /backup policy keeps thirty days/, 'not the first 200 characters of the reply');
  });
});

test('all the words together in another project is said apart from a count of any-word matches there', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const root = mkdtempSync(join(tmpdir(), 'sumo-search-'));
      addProject(db, root, { slug: 'slate', now: NOW });
      add(db, { type: 'fact', project: 'slate', body: 'The old box data was copied to the backup location on the seagate drive', now: NOW });
      for (let i = 0; i < 3; i++) add(db, { type: 'fact', project: 'slate', body: `Fixture ${i} has its location under tests`, now: NOW });
      add(db, { type: 'fact', body: 'My location is Toronto', now: NOW });
      const asked = searchAll(db, 'old box data location', { now: NOW });
      assert.deepEqual(asked.allElsewhere, { 'project:slate': 1 }, 'the one memory holding every word');
      assert.deepEqual(asked.elsewhere, { 'project:slate': 4 }, 'beside everything there holding any');
      assert.equal(asked.loose, true, 'what is in scope holds one word: still a miss');
      assert.deepEqual(searchAll(db, 'location', { now: NOW }).allElsewhere, {}, 'answered in scope: nothing to point at');
    } finally {
      db.close();
    }
  });
});

test('a word no line holds as typed is tried as the start of longer words — only then, and only a word of four letters or more', async () => {
  await withDb((db) => {
    const [turn] = talk(db, 's1', [['you', 'we use Qwen3-4B for the scribe and an artisan theme']]);
    const byStart = searchAll(db, 'qwen', { now: NOW, turns: true });
    assert.deepEqual([refs(byStart), byStart.prefix, byStart.loose], [[turn], true, false]);
    assert.match(byStart.conversations[0].excerpt, /Qwen3-4B/);
    assert.deepEqual(refs(searchAll(db, 'art', { now: NOW, turns: true })), [], '"art" is not every word that starts with it');
    assert.equal(searchAll(db, 'scribe', { now: NOW, turns: true }).prefix, false, 'a word found as typed is not widened');
    // The same of memories: "qwen" finds the fact that says "Qwen3-4B".
    const { id } = add(db, { type: 'fact', body: 'the scribe ran on Qwen3-4B until October', now: NOW }).memory;
    const fact = searchAll(db, 'qwen', { now: NOW });
    assert.deepEqual([fact.memories.map((m) => m.id), fact.prefix], [[id], true]);
  });
});

test('a search that answered nothing offers a word one letter away that the indexes hold, and how many lines hold each word of a loose one', async () => {
  await withDb((db) => {
    talk(db, 's1', [['you', 'set the color theme of the header'], ['sumo', 'The header glyph is drawn in tty.mjs.'], ['you', 'check the logs for sleep calls']]);
    const asked = searchAll(db, 'colour theme sleek', { now: NOW, turns: true });
    assert.equal(asked.loose, true);
    assert.deepEqual(asked.byWord, [{ word: 'colour', lines: 0 }, { word: 'theme', lines: 1 }, { word: 'sleek', lines: 0 }]);
    assert.deepEqual(asked.didYouMean.find((w) => w.word === 'colour'), { word: 'colour', meant: 'color' });
    assert.deepEqual(searchAll(db, 'logo', { now: NOW }).didYouMean, [], 'a short word is one letter from too many to guess');
    assert.deepEqual(searchAll(db, 'header', { now: NOW }).didYouMean, [], 'nothing is offered for a search that was answered');
  });
});

test('a word one letter off is offered also when the index keeps the word it meant by another stem: polcy for policy, deploymnt for deployment', async () => {
  await withDb((db) => {
    talk(db, 's1', [['you', 'the deployment policy for kubernetes needs formatting rules'], ['sumo', 'Policies are kept in the wiki.']]);
    for (const [typed, meant] of [['polcy', 'policy'], ['deploymnt', 'deployment'], ['formattin', 'formatting'], ['kubernetis', 'kubernetes']]) {
      assert.deepEqual(searchAll(db, typed, { now: NOW }).didYouMean, [{ word: typed, meant }], typed);
    }
    assert.deepEqual(searchAll(db, 'polar', { now: NOW }).didYouMean, [], 'starting alike is not one letter off');
    assert.deepEqual(searchAll(db, 'depot', { now: NOW }).didYouMean, []);
  });
});
