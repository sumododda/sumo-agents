// A project's card: its rules, every one and whole; what the project is, under a budget; and no fact.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { card } from '../src/card.mjs';
import { openDb } from '../src/db.mjs';
import { add } from '../src/memory.mjs';
import { addAlias, addProject, detect } from '../src/projects.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const day = (n) => new Date(Date.parse('2026-11-01T09:00:00.000Z') + n * 86_400_000).toISOString();

async function withSlate(fn) {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const root = mkdtempSync(join(tmpdir(), 'sumo-card-'));
      for (const name of ['slate', 'quartz']) {
        mkdirSync(join(root, name));
        addProject(db, join(root, name), { now: day(0) });
      }
      await fn(db);
    } finally {
      db.close();
    }
  });
}
const rule = (db, body, now, extra = {}) => add(db, { type: 'rule', project: 'slate', body, now, ...extra }).memory.id;
const hits = (db, id) => db.prepare('SELECT hits FROM memories WHERE id = ?').get(id).hits;

test('a card says the project\'s rules, every one and whole, the pinned first — outside its budget, which is for what the project is', async () => {
  await withSlate((db) => {
    const first = rule(db, 'keep the changelog in the imperative mood', day(0));
    const long = rule(db, `never restart the slate workers during a migration ${'because the queue drains slowly and jobs are lost '.repeat(4)}unless the migration is marked safe`, day(1));
    const pinned = rule(db, 'never push straight to the release branch', day(2), { pin: true });
    const many = Array.from({ length: 20 }, (_, i) => rule(db, `rule ${i}: keep the widget module number ${i} free of side effects in every release build`, day(3)));
    add(db, { type: 'rule', project: 'quartz', body: 'quartz ships on mondays', now: day(0) });
    add(db, { type: 'rule', body: 'answer in short sentences', now: day(0) });
    const shown = card(db, 'slate', { now: day(4), budget: 60 });
    const order = [...shown.matchAll(/^- m(\d+) /gm)].map((m) => Number(m[1]));
    assert.deepEqual(order, [pinned, first, long, ...many], 'all of them, whatever the budget; pinned first, then as they were said');
    assert.match(shown, /^rules — they hold for all work here:$/m);
    assert.ok(shown.includes(`- m${long} never restart the slate workers during a migration ${'because the queue drains slowly and jobs are lost '.repeat(4)}unless the migration is marked safe\n`), 'whole, however long: half a rule can say its opposite');
    assert.doesNotMatch(shown, /quartz ships|short sentences/, 'another project\'s rules and those that hold everywhere are not the card\'s');
  });
});

test('a card carries no fact: a project\'s facts and traps are looked up, and the card does not say to go and search', async () => {
  await withSlate((db) => {
    add(db, { type: 'fact', project: 'slate', body: 'the seed script is not idempotent', provenance: 'observed', writtenBy: 'worker', derivedBy: 'worker', now: day(0) });
    add(db, { type: 'fact', project: 'slate', body: 'slate staging runs on the mac mini', now: day(0) });
    add(db, { type: 'fact', project: 'slate', body: 'stack: node 24, pnpm', scanKey: 'stack', provenance: 'scanned', writtenBy: 'scanner', now: day(0) });
    const shown = card(db, 'slate', { now: day(1) });
    assert.match(shown, /^stack: node 24, pnpm$/m, 'what was read off the project\'s files is what the project is');
    assert.doesNotMatch(shown, /seed script|mac mini|sumo search/);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE hits > 0`).get().n, 0, 'and nothing is counted as used for standing on a card');
  });
});

test('a rule a card shows for the first time is counted as loaded, once: one no session ever loaded is the first put away when its scope is full', async () => {
  await withSlate((db) => {
    const id = rule(db, 'run the linter before every commit', day(0));
    assert.equal(hits(db, id), 0);
    for (let session = 1; session <= 5; session++) card(db, 'slate', { now: day(session) });
    assert.equal(hits(db, id), 1, 'shown five times, counted the first time only');
  });
});

test('a line of the card that does not fit its budget is left out whole and counted', async () => {
  await withSlate((db) => {
    for (const key of ['instructions', 'stack', 'commands', 'index', 'about']) add(db, { type: 'fact', project: 'slate', body: `${key}: ${'what the scanner read about this part of the project '.repeat(3)}`, scanKey: key, provenance: 'scanned', writtenBy: 'scanner', now: day(0) });
    const shown = card(db, 'slate', { now: day(1), budget: 90 });
    assert.match(shown, /^instructions: /m, 'what matters most is kept');
    assert.match(shown, /^\(\+\d more lines? left out for room\)$/m);
    assert.doesNotMatch(shown, /sumo search/);
  });
});

test('an alias that is one of sumo\'s own words is refused, and one saved before stops naming its project in a sentence — said on the card, and still good with --project', async () => {
  await withSlate((db) => {
    for (const word of ['jobs', 'resume', 'memory', 'session']) assert.throws(() => addAlias(db, 'quartz', word), /too ordinary a word to name a project/, word);
    // As the owner's database had them, from before the words were listed.
    db.prepare('INSERT INTO project_aliases (alias, slug) VALUES (?, ?), (?, ?), (?, ?)').run('jobs', 'quartz', 'resume', 'quartz', 'qtz', 'quartz');
    assert.deepEqual(detect(db, 'lets rock, resume the slate bring-up and check the jobs'), ['slate']);
    assert.deepEqual(detect(db, 'compare qtz with slate'), ['slate', 'quartz'], 'named by its own name first, then by an alias');
    const header = card(db, 'quartz', { now: day(1) }).split('\n')[0];
    assert.match(header, /also called: qtz · only with --project, too ordinary a word to mean it in a sentence: jobs, resume$/);
    assert.match(card(db, 'resume', { now: day(1) }), /^<project quartz>/, 'the name still opens the project when it is given as one');
  });
});
