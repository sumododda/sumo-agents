// The tidy the memory pass does to memory itself, weekly: the topics and search terms it fills in, and when it is due.
// (What it puts away and prunes is in memory-kinds.test.mjs.) Every model is a stand-in; nothing here is decided by one.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sandbox } from './helpers.mjs';

const DAY = 86_400_000;

/** A memory stored as a row, quicker than through the command: `n` of them in one go, ids in the order given. */
function seed(s, memories) {
  s.sumo(['config']);
  s.sql((db) => {
    const put = db.prepare(`INSERT INTO memories (type, scope, body, topic, keys, provenance, state, importance, written_by, valid_from, created_at)
      VALUES (?, ?, ?, ?, ?, 'stated', 'active', 0.5, 'user', ?, ?)`);
    for (const m of memories) put.run(m.type ?? 'rule', m.scope ?? 'global', m.body, m.topic ?? null, m.keys ?? null, m.at ?? '2026-09-01T00:00:00.000Z', m.at ?? '2026-09-01T00:00:00.000Z');
  });
}

/** What the model answers one kind of tidy call; the other calls get the usual answer. */
const willAnswer = (s, kind, output) => writeFileSync(join(s.root, `model-answer.json.${kind}`), JSON.stringify({ is_error: false, structured_output: output, usage: { input_tokens: 900, output_tokens: 40 }, total_cost_usd: 0 }));

/** Every request the stand-in was sent, in order. */
const asked = (s) => {
  const file = join(s.root, 'model-saw.json.all');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};

test('search terms and a topic are filled in for memories that have none, each checked; a bad one is dropped, never stored', () => {
  const s = sandbox();
  seed(s, [
    { body: 'always run eslint --fix before you commit' },
    { body: 'deploy the docs site from the main branch', topic: 'deploy' },
    { body: 'review every pull request before merging', keys: 'code review' },
  ]);
  willAnswer(s, 'dream-keys', {
    memories: [
      { id: 1, topic: 'Lint before commit', keys: ['lint', 'linter', 'eslint', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'] },
      { id: 2, topic: 'Not A Topic!', keys: ['documentation', 'publish'] },
      { id: 3, topic: 'review-before-merge', keys: ['ignored, it has keys'] },
      { id: 42, topic: 'git', keys: ['nothing asked this'] },
    ],
  });

  const run = s.sumo(['memory', 'run', '--tidy']);
  assert.equal(run.code, 0, run.err);
  const keysCall = asked(s).find((r) => r.kind === 'dream-keys');
  assert.match(keysCall.prompt, /^A topic and search terms for each memory:\n\[m1\] always run eslint --fix before you commit\n\[m2\] deploy the docs site/);
  assert.match(keysCall.system, /`topic`: the one matter the memory is about/, 'the tidy\'s own instructions');
  assert.match(run.out, /a topic and search terms for 3 memories: m1, m2, m3/);
  assert.match(run.out, /dropped — search terms for m42: not one of the memories asked/);

  const rows = s.sql((db) => db.prepare('SELECT id, topic, keys FROM memories ORDER BY id').all().map((r) => ({ ...r })));
  assert.deepEqual(rows[0], { id: 1, topic: 'lint-before-commit', keys: 'lint, linter' }, 'the topic is stored as a matter is named; a word the memory already has, and a secret, are dropped');
  assert.deepEqual(rows[1], { id: 2, topic: 'deploy', keys: 'documentation, publish' }, 'a topic it had is kept; a bad one is never stored');
  assert.deepEqual(rows[2], { id: 3, topic: 'review-before-merge', keys: 'code review' }, 'keys it had are never replaced');
  // What they are for: a search in other words finds the memory.
  assert.match(s.sumo(['search', 'linter', '--type', 'rule']).out, /m1 .*eslint/);
});

test('the tidy is due weekly and for no other reason — conversations finishing bring none; with nothing to tidy a pass has nothing to do', async () => {
  const s = sandbox();
  const { tidyDue } = await import('../src/dream.mjs');
  const { openDb } = await import('../src/db.mjs');
  const due = (now = new Date().toISOString()) => {
    process.env.SUMO_AGENTS_HOME = s.home;
    const db = openDb(join(s.home, 'memory.db'));
    try {
      return tidyDue(db, now);
    } finally {
      db.close();
    }
  };
  const home = process.env.SUMO_AGENTS_HOME;
  try {
    s.sumo(['config']);
    assert.equal(due(), false, 'no memory, no conversation: nothing to tidy');
    seed(s, [{ body: 'keep pull request descriptions short' }]);
    assert.equal(due(), true, 'never tidied');
    assert.match(s.sumo(['memory', 'status']).out, /^last tidy {2}never · weekly sweep: never — due: the next pass tidies$/m);

    willAnswer(s, 'dream-keys', { memories: [] });
    s.sumo(['memory', 'run', '--tidy']);
    assert.equal(due(), false, 'just tidied');
    assert.match(s.sumo(['memory', 'status']).out, /^last tidy {2}\d{4}-\d{2}-\d{2} · weekly sweep: \d{4}-\d{2}-\d{2}$/m);
    assert.doesNotMatch(s.sumo(['memory', 'run']).out, /tidy:/, 'tidied within the week: a pass not asked to tidy does not');
    assert.equal(due(new Date(Date.now() + 8 * DAY).toISOString()), true, 'a week on');

    for (const id of ['one', 'two', 'three']) {
      s.hook('prompt', { session_id: id, prompt: `a message in ${id}` });
      s.hook('session-end', { session_id: id, reason: 'other' });
    }
    assert.equal(due(), false, 'conversations that finished are read once, by the filing: they bring no tidy');
  } finally {
    if (home === undefined) delete process.env.SUMO_AGENTS_HOME;
    else process.env.SUMO_AGENTS_HOME = home;
  }
});

test('the tidy runs on the model that files memory, does nothing while that is off, and one that could not answer leaves it owed', () => {
  const s = sandbox();
  seed(s, [
    { body: 'deploys run from the mac mini in the office' },
    { body: 'deploys run from the linux box in the office' },
  ]);
  const set = (value) => s.sql((db) => db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('config.memory.model', ?)`).run(value));
  const tidying = () => asked(s).filter((r) => String(r.kind).startsWith('dream-'));
  // With the pass off the tidy is not run at all.
  set('off');
  assert.match(s.sumo(['memory', 'run', '--tidy']).out, /^tidy: nothing to do — memory\.model is off/);
  assert.deepEqual(tidying(), []);

  set('sonnet');
  s.sql((db) => db.prepare(`DELETE FROM meta WHERE key = 'dream.last_tidy'`).run());
  const failing = s.sumo(['memory', 'run', '--tidy'], { extraEnv: { STUB_FAILS: 'dream-keys' } });
  assert.match(failing.out, /^tidy: failed — /);
  assert.equal(s.sql((db) => db.prepare(`SELECT value FROM meta WHERE key = 'dream.last_tidy'`).get()), undefined, 'still due');
  assert.match(s.sumo(['memory', 'status']).out, /due: the next pass tidies/);

  // Answered, it ran on the model picked, and each call is a row of the ledger: a tidy is paid for.
  willAnswer(s, 'dream-keys', { memories: [] });
  assert.match(s.sumo(['memory', 'run', '--tidy']).out, /^tidy: /);
  assert.ok(tidying().length > 0);
  assert.deepEqual([...new Set(tidying().map((r) => r.model))], ['sonnet']);
  assert.deepEqual(s.sql((db) => db.prepare(`SELECT DISTINCT kind, model FROM model_runs WHERE ok = 1`).all().map((r) => ({ ...r }))), [{ kind: 'dream', model: 'sonnet' }]);
});

test('one tidy catches up: topics and search terms are asked for batch after batch until none is left, five calls at most', () => {
  const s = sandbox();
  seed(s, Array.from({ length: 130 }, (_, i) => ({ body: `statement number ${i} about the widget called item${i}` })));
  willAnswer(s, 'dream-keys', { memories: Array.from({ length: 130 }, (_, i) => ({ id: i + 1, topic: `widget-item-${i}`, keys: ['gadget'] })) });
  const calls = (kind) => asked(s).filter((r) => r.kind === kind).length;
  const lacking = () => s.sql((db) => db.prepare('SELECT COUNT(*) AS n FROM memories WHERE keys IS NULL').get().n);

  assert.equal(s.sumo(['memory', 'run', '--tidy']).code, 0);
  assert.equal(calls('dream-keys'), 5, 'twenty a call, five calls: a hundred in one tidy, where one call left a backlog that only grew');
  assert.equal(lacking(), 30);

  assert.equal(s.sumo(['memory', 'run', '--tidy']).code, 0);
  assert.equal(calls('dream-keys'), 7, 'the thirty left take two calls, and no third is made for nothing');
  assert.equal(lacking(), 0);
  assert.deepEqual([...new Set(asked(s).map((r) => r.kind))], ['dream-keys'], 'the one thing a tidy asks a model');
});

test('a tidy whose model gives nothing for some memories asks about each once, and one whose model is down stops at the first call', () => {
  const s = sandbox();
  seed(s, Array.from({ length: 50 }, (_, i) => ({ body: `statement number ${i} about the widget called item${i}` })));
  willAnswer(s, 'dream-keys', { memories: [] });
  const calls = (kind) => asked(s).filter((r) => r.kind === kind).length;
  assert.equal(s.sumo(['memory', 'run', '--tidy']).code, 0);
  assert.equal(calls('dream-keys'), 3, 'fifty memories, each asked about once: not the same twenty five times');

  // Asked once is asked: given nothing, none of the fifty is put to the model again — next week, or ever.
  s.sumo(['memory', 'run', '--tidy']);
  assert.equal(calls('dream-keys'), 3);

  seed(s, Array.from({ length: 50 }, (_, i) => ({ body: `a later statement number ${i} about the gadget called part${i}` })));
  writeFileSync(join(s.root, 'model-answer.json.dream-keys'), JSON.stringify({ is_error: true, result: 'the model is not answering' }));
  const before = calls('dream-keys');
  s.sumo(['memory', 'run', '--tidy']);
  assert.equal(calls('dream-keys') - before, 1, 'asked once, not five times');
});
