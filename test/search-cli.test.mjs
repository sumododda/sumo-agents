// `sumo search` as it is typed and read: the facts remembered — or, with --turns, the journal — each line saying what it is, when it was said, and the id that opens it.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sandbox } from './helpers.mjs';

const DAY = '2026-11-10';
/** Journal rows written straight in, as the chat would have: `[who, words, project]`, a minute apart. */
function talk(s, sessionId, lines) {
  s.sumo(['config']); // first touch creates the database
  s.sql((db) => {
    db.prepare(`INSERT OR IGNORE INTO sessions (id, harness, started_at) VALUES (?, 'sumo', ?)`).run(sessionId, `${DAY}T09:00:00.000Z`);
    lines.forEach(([who, text, project = null], i) => {
      const ts = `${DAY}T09:${String(i + 1).padStart(2, '0')}:00.000Z`;
      if (who === 'you') db.prepare('INSERT INTO user_turns (session_id, ts, text, project, full_len) VALUES (?, ?, ?, ?, ?)').run(sessionId, ts, text, project, text.length);
      else db.prepare('INSERT INTO replies (session_id, ts, text, project, full_len) VALUES (?, ?, ?, ?, ?)').run(sessionId, ts, text, project, text.length);
    });
  });
}

test('a search answered by a fact prints it with its id and its day, and nothing of the journal under it', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'the roadmap lives in the wiki']);
  talk(s, 'one', [['you', 'where should the roadmap live, the repo or the wiki?'], ['sumo', 'The wiki: the roadmap changes more often than the code.']]);
  const lines = s.sumo(['search', 'roadmap wiki']).out.trim().split('\n');
  assert.equal(lines.length, 1, 'the memory is the answer: what was said that day is not listed under it');
  assert.match(lines[0], /^m1 \[fact·global·stated\] the roadmap lives in the wiki · \d{4}-\d{2}-\d{2}$/);
});

test('what was only said is not memory: a search says nothing in memory, and --turns finds where it was said', () => {
  const s = sandbox();
  talk(s, 'one', [['you', 'should the harness be rewritten in rust?'], ['sumo', 'Not yet: a rust rewrite buys startup time and costs the whole tool loop.']]);
  assert.equal(s.sumo(['search', 'rust rewrite']).out, 'nothing in memory for: rust rewrite\n', 'an explicit nothing, with no line of the journal offered in its place');
  assert.deepEqual(s.sumo(['search', 'rust rewrite', '--turns']).out.trim().split('\n'), [`r1 [sumo said] Not yet: a rust rewrite buys startup time and costs the whole tool loop. · ${DAY}`], 'only the line holding both words');
  assert.equal(s.sumo(['search', 'kubernetes']).out, 'nothing in memory for: kubernetes\n');
});

test('a line that shares one word of several is shown and called loose: no answer, and no use of the memory', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'never push to main; always open a pull request']);
  const out = s.sumo(['search', 'how should I be pushing changes']).out;
  const lines = out.trim().split('\n');
  assert.equal(lines[0], 'a loose match: no line holds two of these words — not an answer to rely on', 'said before what it shows, not after');
  assert.match(lines[1], /^m1 \[fact·global·stated\] never push to main/);
  assert.equal(lines[2], 'lines here holding each word: should 0 · pushing 1 · changes 0', 'and what the next search can be made of');
  assert.equal(s.sql((db) => db.prepare('SELECT hits FROM memories WHERE id = 1').get().hits), 0, 'a loose match is no use of the memory');
});

test('--turns is the journal alone: both sides, no memory, and its own word for nothing', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'the release script signs the build']);
  talk(s, 'one', [['you', 'run the release script'], ['sumo', 'The release script finished: build signed.']]);
  const lines = s.sumo(['search', 'release script', '--turns']).out.trim().split('\n').sort();
  assert.deepEqual(lines, [`r1 [sumo said] The release script finished: build signed. · ${DAY}`, `t1 [you said] run the release script · ${DAY}`]);
  assert.equal(s.sumo(['search', 'kubernetes', '--turns']).out, 'nothing in the journal for: kubernetes\n');
  assert.equal(s.sql((db) => db.prepare('SELECT hits FROM memories WHERE id = 1').get().hits), 0, 'nothing was asked of memory');
  for (const flag of [['--type', 'fact'], ['--archived'], ['--all']]) {
    const refused = s.sumo(['search', 'release', '--turns', ...flag]);
    assert.equal(refused.code, 2, flag[0]);
    assert.match(refused.err, new RegExp(`${flag[0]} is about memories, and --turns searches the journal instead`));
  }
});

test('what another project holds is counted, and shown when the project is named — its facts, and with --turns what was said there', () => {
  const s = sandbox();
  s.addProject('simba');
  s.sumo(['add', 'fact', 'simba staging certificate is a wildcard', '--project', 'simba']);
  talk(s, 'one', [['you', 'the staging certificate for simba expires in march', 'simba']]);
  const plain = s.sumo(['search', 'staging certificate']).out;
  assert.equal(plain, 'nothing in memory for: staging certificate\nall the words: simba (1) — search there with --project simba\n', 'both words together are in simba: said, with the project to add');
  assert.equal(s.sumo(['search', 'staging kubernetes']).out, 'nothing in memory for: staging kubernetes\nmatches in other projects, not shown: simba (1) — add --project <name> or --everywhere\n', 'one of the words there is only a count');
  assert.match(s.sumo(['search', 'staging certificate', '--turns']).out, /^nothing in the journal for: staging certificate\nall the words: simba \(1\) /, 'the journal counts its own');
  assert.match(s.sumo(['search', 'staging certificate', '--project', 'simba']).out, /^m1 \[fact·simba·stated\] simba staging certificate is a wildcard · \d{4}-\d\d-\d\d\n$/);
  assert.match(s.sumo(['search', 'staging certificate', '--project', 'simba', '--turns']).out, /^t1 \[you said·simba\] the staging certificate for simba expires in march/);
});

test('--json is one object with its lists named: memories — or with --turns the journal — each row with the id that opens it', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'the roadmap lives in the wiki']);
  s.sumo(['add', 'rule', 'keep the roadmap in the wiki up to date']);
  talk(s, 'one', [['you', 'put the roadmap in the wiki']]);
  const found = JSON.parse(s.sumo(['search', 'roadmap wiki', '--json']).out);
  assert.deepEqual(Object.keys(found), ['memories', 'conversations', 'more', 'moreConversations', 'elsewhere', 'loose', 'rules'], 'a hint is named only when there is one: a rule holds the words');
  assert.deepEqual([found.memories.map((m) => [m.id, m.type]), found.conversations, found.rules], [[[1, 'fact']], [], 1]);
  const said = JSON.parse(s.sumo(['search', 'roadmap wiki', '--turns', '--json']).out);
  assert.deepEqual(Object.keys(said), ['conversations', 'moreConversations', 'elsewhere']);
  assert.deepEqual(said.conversations, [{ kind: 'turn', ref: 't1', id: 1, session_id: 'one', ts: `${DAY}T09:01:00.000Z`, project: null, full_len: 27, excerpt: 'put the roadmap in the wiki', held: 2 }]);
});

test('sumo show opens a turn or a reply whole, by the id a search printed, with what was said around it', () => {
  const s = sandbox();
  const long = `Here is the plan. ${'One more step follows. '.repeat(30)}Done.`;
  talk(s, 'abcdef0123456789', [['you', 'what is the plan?'], ['sumo', long], ['you', 'go ahead'], ['sumo', 'Started.']]);
  const shown = s.sumo(['show', 'r1']).out;
  assert.match(shown, new RegExp(`^r1 \\[sumo said\\] ${DAY} 09:02 · conversation abcdef01\\n\\nHere is the plan\\.`));
  assert.ok(shown.includes(long), 'whole, not the line a search clips it to');
  assert.match(shown, /around it \(sumo show <id> opens one whole\):\n {2}t1 \[you said\] .* what is the plan\?\n> r1 \[sumo said\] .*…\n {2}t2 \[you said\] .* go ahead\n {2}r2 \[sumo said\] .* Started\.\n$/);

  assert.match(s.sumo(['show', 't2']).out, /^t2 \[you said\] .*\n\ngo ahead\n/);
  assert.deepEqual(JSON.parse(s.sumo(['show', 't2', '--json']).out).turn.text, 'go ahead');
  const none = s.sumo(['show', 't99']);
  assert.equal(none.code, 1);
  assert.match(none.err, /no turn t99 in the journal, which keeps 30 days — sumo search "<words>" --turns prints the ids it finds/);
});

test('a purge erases sumo\'s replies that said the purged words back — in its conversation and in any other — from the database files and the reply index too, and leaves the other replies', () => {
  const s = sandbox();
  const secret = 'zq7hunter2vault'; // a shape the scrubber does not know, which is when purge is needed
  const quote = `the staging login is admin / ${secret}`;
  talk(s, 'sess-p', [
    ['you', `${quote}, remember that`],
    ['sumo', `Noted, xylophonequark — I will remember that The Staging   login\nis admin / ${secret}.`],
    ['sumo', 'Anything else before I deploy?'],
  ]);
  talk(s, 'other', [['sumo', `In another conversation: ${quote}.`]]);
  s.sql((db) => {
    db.prepare(`INSERT INTO memories (type, scope, body, provenance, state, importance, written_by, source_session, source_turn, source_quote, valid_from, created_at)
      VALUES ('fact', 'global', 'staging login: admin', 'stated', 'active', 0.5, 'scribe', 'sess-p', 1, ?, ?, ?)`).run(quote, `${DAY}T10:00:00.000Z`, `${DAY}T10:00:00.000Z`);
  });
  assert.match(s.sumo(['search', secret, '--turns']).out, /^r\d /m, 'before: the reply is found by the secret');

  const purged = s.sumo(['forget', 'm1', '--purge', '--yes']);
  assert.match(purged.out, /^purged m1 — erased, not recoverable, with the sentence it came from and 2 replies of sumo's that said it back/);
  const left = s.sql((db) => db.prepare('SELECT session_id, text FROM replies ORDER BY id').all().map((r) => ({ ...r })));
  assert.deepEqual(left.map((r) => r.session_id), ['sess-p'], 'the reply that did not say it stays; the one that said it in another conversation went too');
  assert.equal(left[0].text, 'Anything else before I deploy?');
  assert.equal(s.sql((db) => db.prepare(`SELECT COUNT(*) AS n FROM replies_fts WHERE replies_fts MATCH 'xylophonequark'`).get().n), 0, 'gone from the reply index');

  for (const file of ['memory.db', 'memory.db-wal']) {
    const path = join(s.home, file);
    if (existsSync(path)) for (const word of ['xylophonequark', secret]) assert.equal(readFileSync(path).includes(word), false, `${file} still holds a word of an erased reply`);
  }
});

test('a loose match shows three lines at most, the same words said over and over once, and how many more there were', () => {
  const s = sandbox();
  talk(s, 'one', [
    ['you', 'lets rock'], ['sumo', 'The deploy is ready.'], ['you', 'lets rock'], ['sumo', 'The gateway restarted cleanly.'],
    ['you', 'lets rock'], ['sumo', 'A deploy went out at noon.'], ['you', 'rock the gateway config'], ['sumo', 'Nothing about a deploy today.'],
  ]);
  const lines = s.sumo(['search', 'rock deploy kubernetes', '--turns']).out.trim().split('\n');
  assert.equal(lines[0], 'a loose match: no line holds two of these words — not an answer to rely on');
  assert.equal(lines.filter((l) => /^[tr]\d+ /.test(l)).length, 3);
  assert.equal(lines.filter((l) => / lets rock /.test(l)).length, 1, lines.join('\n'));
  assert.match(lines.find((l) => / lets rock /.test(l)), /lets rock · 2026-11-10 \(said 3 times\)$/);
  assert.match(lines[4], /^… \d+ more, as loose$/);
  assert.equal(lines.at(-1), 'lines here holding each word: rock 4 · deploy 3 · kubernetes 0');
});

test('a word in no line as typed is tried as the start of longer words and said so; a word one letter off is offered, never searched for', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'the scribe ran on Qwen3-4B until October']);
  talk(s, 'one', [['you', 'we use Qwen3-4B for the scribe'], ['sumo', 'The color theme of the ledger is set in tty.mjs.']]);
  const byStart = s.sumo(['search', 'qwen']).out.trim().split('\n');
  assert.equal(byStart[0], 'no line holds "qwen" as typed — these hold words that start with it:');
  assert.match(byStart.at(-1), /^m1 \[fact·global·stated\] the scribe ran on Qwen3-4B until October/);
  assert.match(s.sumo(['search', 'qwen', '--turns']).out, /^no line holds "qwen" as typed — these hold words that start with it:\nt1 \[you said\] we use Qwen3-4B for the scribe/, 'the same of the journal');

  assert.equal(s.sumo(['search', 'colour']).out, 'nothing in memory for: colour\ndid you mean: color (for "colour")? Nothing was searched for in its place\n', 'a word the journal holds is offered too');
  const json = JSON.parse(s.sumo(['search', 'colour', '--json']).out);
  assert.deepEqual(json.didYouMean, [{ word: 'colour', meant: 'color' }]);
  assert.equal(JSON.parse(s.sumo(['search', 'qwen', '--json']).out).prefix, true);
});

test('a day is the user\'s day: a memory said in the evening is dated that evening, and --since and --before cut at their midnight, not at UTC\'s', () => {
  const s = sandbox();
  const there = { extraEnv: { TZ: 'America/New_York' } };
  s.sumo(['add', 'fact', 'the zebra crossing is repainted in spring']);
  // 01:30 UTC on the 29th is 8:30 in the evening of the 28th in New York.
  s.sql((db) => db.prepare(`UPDATE memories SET created_at = '2026-11-29T01:30:00.000Z', valid_from = '2026-11-29T01:30:00.000Z'`).run());
  talk(s, 'late', [['you', 'the zebra crossing again']]);
  s.sql((db) => db.prepare(`UPDATE user_turns SET ts = '2026-11-29T01:31:00.000Z'`).run());
  assert.match(s.sumo(['search', 'zebra crossing'], there).out, /^m1 \[fact·global·stated\] the zebra crossing is repainted in spring · 2026-11-28$/m);
  assert.match(s.sumo(['search', 'zebra crossing', '--turns'], there).out, /^t1 \[you said\] the zebra crossing again · 2026-11-28$/m);
  assert.match(s.sumo(['show', 'm1'], there).out, /^said: 2026-11-28$/m);
  assert.match(s.sumo(['history', 'm1'], there).out, /^m1 {2}2026-11-28 → /);
  assert.match(s.sumo(['search', 'zebra', '--since', '2026-11-28'], there).out, /^m1 /);
  assert.match(s.sumo(['search', 'zebra', '--before', '2026-11-29'], there).out, /^m1 /, 'said on the 28th, as they lived it');
  assert.match(s.sumo(['search', 'zebra', '--since', '2026-11-29'], there).out, /^nothing in memory for: zebra/);
  // Where the clock is UTC's, the day is UTC's.
  assert.match(s.sumo(['search', 'zebra crossing'], { extraEnv: { TZ: 'UTC' } }).out, /repainted in spring · 2026-11-29$/m);
  const bad = s.sumo(['search', 'zebra', '--since', '2026-02-30'], there);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--since takes a day \(YYYY-MM-DD\)/);
  assert.match(s.sumo(['help', 'search']).out, /your own days/);
});

test('a number written with dots is looked for whole: one address does not find another on the part they share', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'The deploy server is blekbox at 10.0.0.5']);
  s.sumo(['add', 'fact', 'the api targets python 3.12']);
  assert.match(s.sumo(['search', '10.0.0.5']).out, /^m1 /);
  assert.equal(s.sumo(['search', '10.0.0.7']).out, 'nothing in memory for: 10.0.0.7\n');
  assert.match(s.sumo(['search', 'python 3.12']).out, /^m2 /);
  assert.doesNotMatch(s.sumo(['search', 'python 3.11']).out, /^m2 \[fact·global·stated\] the api targets python 3\.12 · \d{4}-\d\d-\d\d\n$/, 'not an answer for another version');
});

test('a version and a date are looked for whole, with or without the v: 0.8.21 finds v0.8.21, v0.8.2 is not v0.8.21, and one day is not another of its month', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'released v0.8.2 on 2026-11-19 with the scorecard']);
  s.sumo(['add', 'fact', 'released v0.8.21 hotfix later']);
  s.sumo(['add', 'fact', 'the sandbox landed in 0.3.0']);
  const found = (query) => s.sumo(['search', query]).out.trim().split('\n').map((l) => l.split(' ')[0]);
  assert.deepEqual(found('0.8.21'), ['m2']);
  assert.deepEqual(found('v0.8.21'), ['m2']);
  assert.deepEqual(found('v0.8.2'), ['m1'], 'not the hotfix, which only starts as it does');
  assert.deepEqual(found('0.8.2'), ['m1']);
  assert.deepEqual(found('v0.3.0'), ['m3'], 'written without the v, asked for with it');
  assert.deepEqual(found('released v0.8.2'), ['m1']);
  assert.deepEqual(found('2026-11-19'), ['m1']);
  assert.equal(s.sumo(['search', '2026-11-29']).out, 'nothing in memory for: 2026-11-29\n', 'the year and the month alone are not the day');
  assert.deepEqual(found('2026-11'), ['m1'], 'a month is asked for as a month');
});

test('sumo show of a turn says when it was said on the user\'s own clock, as the line that led there does', () => {
  const s = sandbox();
  talk(s, 'late', [['you', 'the zebra crossing again'], ['sumo', 'Noted.']]);
  s.sql((db) => {
    db.prepare(`UPDATE user_turns SET ts = '2026-11-29T01:31:00.000Z'`).run();
    db.prepare(`UPDATE replies SET ts = '2026-11-29T01:32:00.000Z'`).run();
  });
  const there = s.sumo(['show', 't1'], { extraEnv: { TZ: 'America/New_York' } }).out;
  assert.match(there, /^t1 \[you said\] 2026-11-28 20:31 · conversation late$/m);
  assert.match(there, /^ {2}r1 \[sumo said\] 2026-11-28 20:32 Noted\.$/m);
  assert.match(s.sumo(['show', 't1'], { extraEnv: { TZ: 'Asia/Kolkata' } }).out, /^t1 \[you said\] 2026-11-29 07:01 · /m);
  assert.match(s.sumo(['show', 't1'], { extraEnv: { TZ: 'UTC' } }).out, /^t1 \[you said\] 2026-11-29 01:31 · /m);
});
