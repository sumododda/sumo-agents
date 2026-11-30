// A project's card: a new rule reaches it, a rule is shown whole or named, and a question is not asked for ever.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { raiseNotice } from '../src/apply.mjs';
import { card } from '../src/card.mjs';
import { openDb } from '../src/db.mjs';
import { add, expireUnusedGotchas, markHits } from '../src/memory.mjs';
import { prime } from '../src/prime.mjs';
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
const rule = (db, body, now, extra = {}) => add(db, { type: 'preference', project: 'slate', body, now, ...extra }).memory.id;
const hits = (db, id) => db.prepare('SELECT hits FROM memories WHERE id = ?').get(id).hits;

test('a rule said after the card filled up reaches the card: being shown is counted once and is not use, so the rules already on it do not hold their place for ever', async () => {
  await withSlate((db) => {
    const old = Array.from({ length: 12 }, (_, i) => rule(db, `old rule ${i}: keep the widget module number ${i} free of side effects in every release build`, day(0)));
    for (let session = 1; session <= 5; session++) card(db, 'slate', { now: day(session) });
    const shownOld = old.filter((id) => hits(db, id) > 0);
    assert.ok(shownOld.length > 0 && shownOld.length < old.length, 'the card has room for some of them');
    for (const id of shownOld) assert.equal(hits(db, id), 1, 'shown five times, counted the first time only');

    const fresh = rule(db, 'from now on never deploy slate on a friday', day(20));
    const shown = card(db, 'slate', { now: day(21) });
    assert.match(shown, new RegExp(`rule m${fresh}: from now on never deploy slate on a friday`), 'the newest rule is on the card');
    assert.ok(shown.indexOf(`rule m${fresh}:`) < shown.indexOf('old rule'), 'and first among the rules');
  });
});

test('on a card a rule found by a search comes before one never used, a pinned one before both, and a new one waits behind neither', async () => {
  await withSlate((db) => {
    const never = rule(db, 'keep the changelog in the imperative mood', day(0));
    const used = rule(db, 'run the linter before every commit', day(1));
    const pinned = rule(db, 'never push straight to the release branch', day(2), { pin: true });
    markHits(db, [used], day(30));
    const fresh = rule(db, 'tag every release with the build number', day(39));
    const order = [...card(db, 'slate', { now: day(40) }).matchAll(/^rule m(\d+)/gm)].map((m) => Number(m[1]));
    assert.deepEqual(order, [pinned, fresh, used, never]);
  });
});

test('a trap an agent filed that a card showed was shown: it is not let go as never shown', async () => {
  await withSlate((db) => {
    const trap = add(db, { type: 'gotcha', project: 'slate', body: 'the seed script is not idempotent', provenance: 'observed', writtenBy: 'worker', now: day(0) }).memory.id;
    assert.match(card(db, 'slate', { now: day(1) }), /gotcha m\d+: the seed script is not idempotent/);
    assert.equal(expireUnusedGotchas(db, day(60)), 0);
  });
});

test('a card shows a rule whole or names it — never the first half of a sentence', async () => {
  await withSlate((db) => {
    const fits = rule(db, 'deploy slate from the release branch only, and never on a friday unless the on-call engineer has said yes in the channel first', day(0));
    const long = rule(db, `never restart the slate workers during a migration ${'because the queue drains slowly and jobs are lost '.repeat(4)}unless the migration is marked safe`, day(0), { topic: 'deploy' });
    const shown = card(db, 'slate', { now: day(1) });
    assert.match(shown, new RegExp(`^rule m${fits}: deploy slate from the release branch only, and never on a friday unless the on-call engineer has said yes in the channel first$`, 'm'), 'over the old 110 columns, and whole');
    assert.match(shown, new RegExp(`^rule m${long}, on deploy \\(sumo show m${long}\\)$`, 'm'), 'too long for a line: named, with how to read it');
    assert.doesNotMatch(shown, /…/, 'nothing of a memory is cut');
  });
});

test('a notice is asked for two weeks and on three days at most, then left to the memory page; a new one is still asked', async () => {
  await withSlate((db) => {
    const a = add(db, { type: 'fact', body: 'staging runs on the mac mini', now: day(0) }).memory.id;
    const b = add(db, { type: 'fact', body: 'staging runs on the hetzner box', now: day(0) }).memory.id;
    raiseNotice(db, { kind: 'contradiction', a, b, note: 'two hosts for staging', now: day(0) });
    const ASK = /Ask the user: m\d+ and m\d+ disagree — two hosts for staging/;
    for (const session of [1, 2, 3]) assert.match(prime(db, { now: day(session) }), ASK, `session ${session} is asked`);
    // An asking is a day: the block built again the same day — a /new, a `sumo prime` — is the same asking.
    for (let again = 0; again < 4; again++) assert.match(prime(db, { now: day(3) }), ASK, 'still asked that day, however often the block is built');
    assert.doesNotMatch(prime(db, { now: day(4) }), ASK, 'asked three times and unanswered: it waits on the memory page');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notices').get().n, 1, 'and is still there to settle');

    const c = add(db, { type: 'preference', body: 'answer in short sentences', now: day(5) }).memory.id;
    const d = add(db, { type: 'preference', body: 'keep replies brief', now: day(5) }).memory.id;
    raiseNotice(db, { kind: 'lookalike', a: c, b: d, note: 'they say the same thing', now: day(5) });
    assert.match(prime(db, { now: day(6) }), /m\d+ and m\d+ look alike/, 'a notice raised since is asked');
    assert.doesNotMatch(prime(db, { now: day(5 + 15) }), /look alike/, 'and not past two weeks, asked or not');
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

test('a notice about a project memory and one that holds everywhere is asked with the project\'s card when the session started elsewhere — once inside the project, the block asks it', async () => {
  await withSlate((db) => {
    const everywhere = add(db, { type: 'preference', body: 'always use pnpm for installs', now: day(0) }).memory.id;
    const here = rule(db, 'slate uses bun for installs', day(0));
    raiseNotice(db, { kind: 'contradiction', a: everywhere, b: here, note: 'two tools for installs', now: day(0) });
    // Two that hold everywhere are the block's to ask, in any session: never a card's.
    const other = add(db, { type: 'preference', body: 'always use yarn for installs', now: day(0) }).memory.id;
    raiseNotice(db, { kind: 'contradiction', a: everywhere, b: other, note: 'both everywhere', now: day(0) });
    const ASK = new RegExp(`^Ask the user: m${everywhere} and m${here} disagree — two tools for installs`, 'm');
    assert.doesNotMatch(prime(db, { now: day(1) }), ASK, 'the block of a session started nowhere does not know slate');
    const shown = card(db, 'slate', { now: day(1), asks: true });
    assert.match(shown, ASK, 'so slate\'s card asks');
    assert.doesNotMatch(shown, /both everywhere/);
    assert.doesNotMatch(card(db, 'quartz', { now: day(1), asks: true }), /Ask the user/, 'never another project\'s card');
    assert.match(prime(db, { now: day(1), project: 'slate' }), ASK);
  });
});

test('a day a notice was asked on is the user\'s day: an evening that runs past midnight UTC is one asking, not two', async () => {
  const zone = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    await withSlate((db) => {
      const a = rule(db, 'use eslint for linting', day(0));
      const b = rule(db, 'use biome for linting', day(0));
      raiseNotice(db, { kind: 'lookalike', a, b, note: 'they look alike', now: day(0) });
      const asked = (now) => /Ask the user: m\d+ and m\d+ look alike/.test(card(db, 'slate', { now, asks: true }));
      // Half past six and half past seven on the same evening in New York — two days by UTC's count — then nine in the evening of the next two days.
      for (const now of ['2026-11-02T23:30:00.000Z', '2026-11-03T00:30:00.000Z', '2026-11-04T02:00:00.000Z', '2026-11-05T02:00:00.000Z']) assert.equal(asked(now), true, now);
      assert.equal(db.prepare(`SELECT value FROM meta WHERE key LIKE 'notice.asked.%'`).get().value, '2026-11-02,2026-11-03,2026-11-04');
      assert.equal(asked('2026-11-06T02:00:00.000Z'), false, 'three days of the user\'s, then the memory page');
    });
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
