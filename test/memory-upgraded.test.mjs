// A home from before rules and facts, between the upgrade and its adoption: it can always be adopted, it is told
// that it waits, and nothing it loads rests on a cap that does not hold yet. And what the model's shell may not start,
// now that the memory pass is a paid call.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChat } from '../src/chat.mjs';
import { openDb } from '../src/db.mjs';
import { REPO_ROOT } from '../src/paths.mjs';
import { withHome } from './fixtures/env-sandbox.mjs';
import { database19, oldMemory } from './fixtures/schema19.mjs';
import { HAS_PTY, sandbox } from './helpers.mjs';

const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

/** A 0.9.0 home, filled by `fill(db)` before sumo first opens it. */
function oldHome(fill) {
  const s = sandbox();
  const db = database19(join(s.home, 'memory.db'));
  db.prepare(`INSERT INTO sessions (id, harness, started_at) VALUES ('s1', 'sumo', ?)`).run(ago(120));
  fill(db);
  db.close();
  return s;
}
const turn = (db, days, text) => db.prepare(`INSERT INTO user_turns (session_id, ts, text, scribed) VALUES ('s1', ?, ?, 1)`).run(ago(days), text);
const mark = (s) => s.sql((db) => db.prepare(`SELECT value FROM meta WHERE key = 'memory.adopt'`).get()?.value ?? null);
const turns = (s) => s.sql((db) => db.prepare('SELECT COUNT(*) AS n FROM user_turns').get().n);

test('a home with a journal and nothing to sort can be adopted: sumo memory adopt says what it would prune and changes nothing, and on a yes it is the adoption — the journal pruned, the mark cleared', () => {
  const s = oldHome((db) => {
    turn(db, 99, 'something said in the summer');
    turn(db, 2, 'something said this week');
  });
  assert.match(s.sumo(['memory', 'status']).out, /^adopt {6}memory from before waits to be adopted/m);
  // The tidy waits, as for any home not yet adopted.
  s.sumo(['memory', 'run', '--tidy']);
  assert.equal(turns(s), 2);

  // Alone: what it would do, and how to take it — nothing wrong, so no failure.
  const dry = s.sumo(['memory', 'adopt']);
  assert.equal(dry.code, 0, dry.err);
  assert.equal(dry.out, 'nothing to sort: memory holds no rule or fact in force, so no model is asked and no plan is written\nadopting this home prunes its journal to 30 days — 1 turn and 0 replies older than that would go (1 of the turns no pass had read) — and from then on the weekly tidy keeps it so\nnothing has been changed. to take it: sumo memory adopt --yes\n');
  assert.deepEqual([mark(s), turns(s)], ['due', 2]);

  if (HAS_PTY) {
    const no = s.typed(['memory', 'adopt'], 'y', 'Type yes to adopt:');
    assert.match(no.out, /1 turn and 0 replies older than that would go/);
    assert.match(no.out, /nothing was changed/);
    assert.deepEqual([mark(s), turns(s)], ['due', 2], 'a y is not the yes that was asked for');
  }
  const done = s.sumo(['memory', 'adopt', '--yes']);
  assert.equal(done.code, 0, done.err);
  assert.match(done.out, /^adopted: nothing to sort\njournal: 1 turn and 0 replies older than 30 days pruned; from here the weekly tidy keeps it so$/m);
  assert.notEqual(mark(s), 'due');
  assert.equal(turns(s), 1);
  assert.doesNotMatch(s.sumo(['memory', 'status']).out, /^adopt/m);
  // Adopted, and asked again: nothing to do, and still nothing wrong.
  const again = s.sumo(['memory', 'adopt']);
  assert.deepEqual([again.code, again.out], [0, 'nothing to adopt: memory holds no rule or fact in force, and this home is adopted already\n']);
});

test('the upgrade marks a home as waiting only when an adoption would have something to act on: memories in force to sort, or a journal past its thirty days', () => {
  const due = (fill) => mark(((s) => (s.sumo(['memory', 'status']), s))(oldHome(fill)));
  assert.equal(due((db) => turn(db, 3, 'said this week')), null, 'a journal with nothing old in it, and no memory');
  assert.equal(due((db) => oldMemory(db, { type: 'preference', state: 'rejected', own: true, body: 'a guess refused long ago' })), null, 'nothing in force');
  assert.equal(due((db) => oldMemory(db, { type: 'fact', scope: 'global', scanKey: 'stack', body: 'stack: node' })), null, 'what was read off a project is not memory to sort');
  assert.equal(due((db) => turn(db, 99, 'said in the summer')), 'due');
  assert.equal(due((db) => oldMemory(db, { type: 'gotcha', body: 'the cache must be cleared by hand' })), 'due');
});

test('while a home waits to be adopted its caps do not hold, and nothing rests on them: the block and a brief load thirty rules a scope — pinned, then the newest — count the rest naming adopt, and say it waits; a rule held for a full scope is told the same', async () => {
  const s = oldHome((db) => {
    for (let i = 0; i < 45; i++) oldMemory(db, { type: 'preference', own: true, pinned: i === 3 ? 1 : 0, body: `old preference number ${i}: do the thing the way number ${i} says`, at: ago(100 - i) });
    db.prepare(`INSERT INTO projects (slug, name, path, created_at) VALUES ('slate', 'slate', '/tmp/projects/slate', ?)`).run(ago(120));
  });
  const block = s.sumo(['prime']).out;
  const shown = block.match(/^- m\d+ .*$/gm);
  assert.equal(shown.length, 30, 'thirty, not forty-five');
  assert.match(shown[0], /^- m4 old preference number 3:/, 'the pinned one first');
  assert.match(shown[1], /^- m45 old preference number 44: do the thing the way number 44 says$/, 'then the newest, each whole');
  assert.match(block, /^\(15 more rules are in force here and not loaded: 45 are held, over the 30 a scope holds, until sumo memory adopt has sorted them\)$/m);
  assert.match(block, /^Memory from an earlier sumo waits to be adopted \(the user has been told\): sumo memory adopt is theirs to run\. Until then more rules may be in force than are loaded here, and facts are unsorted\.$/m);

  // A job's brief carries the same thirty, and the count.
  s.routerWillSay('sonnet', 'medium');
  assert.equal(s.sumo(['job', 'new', '--project', 'slate', '--title', 'tidy the readme', '--agent', 'scout'], { input: 'Read the readme and say what is stale.' }).code, 0);
  const brief = s.sumo(['job', 'brief', '1']).out;
  assert.equal(brief.match(/^- m\d+ old preference number/gm).length, 30);
  assert.match(brief, /^\(15 more rules are in force here and not loaded: /m);

  // A new rule: the scope is over its cap, all of it the user's own. The line says what will make room.
  const held = s.sumo(['add', 'rule', 'never rebase a shared branch']);
  assert.match(held.out, /^held: global holds 45 rules, over the 30 a scope holds, each one the user's own — this home waits to be adopted: sumo memory adopt sorts them and makes room \(or they let one go: sumo forget <id>\), then sumo confirm m46$/m);

  // The chat says it once as it opens, as it says how the scorecard stands.
  await withHome(s.home, {}, async () => {
    const db = openDb();
    try {
      const notes = [];
      const chat = createChat(db, { model: 'opus', effort: 'high', cwd: tmpdir(), send: async () => ({}), watch: (e) => e.type === 'note' && notes.push(e.text) });
      chat.adoptUnasked();
      assert.deepEqual(notes, ['memory from an earlier sumo waits to be adopted: sumo memory adopt shows a plan — nothing is archived, pruned or sorted until you take it']);
    } finally {
      db.close();
    }
  });

  // Adopted, the bound is the cap's again and nothing is said of waiting — also where the user chose to keep more than thirty.
  s.sql((db) => db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('config.memory.model', 'off')`).run());
  const plan = /^to take it: sumo memory adopt --apply (.+)$/m.exec(s.sumo(['memory', 'adopt']).out)[1];
  assert.equal(s.sumo(['memory', 'adopt', '--apply', plan, '--yes']).code, 0);
  const after = s.sumo(['prime']).out;
  assert.equal(after.match(/^- m\d+ old preference number/gm).length, 45, 'theirs, kept by their yes: every one, whole');
  assert.doesNotMatch(after, /waits to be adopted|not loaded/);
});

test('the memory pass is a paid call, and the model\'s shell does not start one: sumo memory run is refused there, naming what files memory and what the user runs — in the chat as at the command line — and no guide tells the model to run it', async () => {
  const s = sandbox();
  s.sumo(['config']);
  for (const args of [['memory', 'run'], ['memory', 'run', '--auto'], ['memory', 'run', '--tidy']]) {
    for (const extraEnv of [{ SUMO_TOOL: '1' }, { CLAUDECODE: '1' }]) {
      const run = s.sumo(args, { extraEnv });
      assert.equal(run.code, 1, args.join(' '));
      assert.match(run.err, /the memory pass is a paid call, and the user's to start: it runs by itself when a conversation is over, and they run sumo memory run/);
    }
  }
  assert.equal(s.sql((db) => db.prepare('SELECT COUNT(*) AS n FROM model_runs').get().n), 0, 'nothing was asked of a model');
  // By the user, and as a session starts it, it runs as before.
  assert.equal(s.sumo(['memory', 'run']).code, 0);
  assert.equal(s.sumo(['memory', 'run', '--auto']).code, 0);

  // In the chat it is no longer run in the chat's own process, where the credential is: the shell's sumo refuses it, the same.
  await withHome(s.home, {}, async () => {
    const db = openDb();
    try {
      const seen = [];
      const replies = [
        { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'bash', input: { command: 'sumo memory run --tidy' } }], usage: { input_tokens: 1, output_tokens: 1 }, model: 'claude-opus-5-5' },
        { stop_reason: 'end_turn', content: [{ type: 'text', text: 'it is yours to run' }], usage: { input_tokens: 1, output_tokens: 1 }, model: 'claude-opus-5-5' },
      ];
      const send = async (request) => (seen.push(structuredClone(request)), replies.shift());
      const chat = createChat(db, { model: 'opus', effort: 'high', cwd: tmpdir(), send });
      chat.start('startup');
      await chat.say('tidy my memory');
      const result = seen[1].messages.at(-1).content[0];
      assert.equal(result.is_error, true);
      assert.match(result.content, /the memory pass is a paid call, and the user's to start/);
    } finally {
      db.close();
    }
  });

  for (const file of ['AGENTS.md', 'guides/memory.md', 'prompts/agent.md']) assert.doesNotMatch(readFileSync(join(REPO_ROOT, file), 'utf8'), /(?:^- `sumo memory run)|(?:run `?sumo memory run)|(?:`sumo memory run[^`]*` when asked)/m, `${file} tells the model to run the pass`);
});
