// The chat screen's commands and its box at the edges: what is typed while a hand-off is written, a command sent the moment
// Tab finished it, a file /export would write over, what a resumed session draws again, the history kept between sessions,
// a narrow window, wide characters, a terminal that went away — and the question that asks whether a memory is kept.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { chat, createChat } from '../src/chat.mjs';
import { openDb } from '../src/db.mjs';
import { scratchDir } from '../src/projects.mjs';
import { boxRows } from '../src/editor.mjs';
import { createRenderer, styles, visible } from '../src/tty.mjs';
import { inView, replayOf, runUi } from '../src/ui.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';
import { fakeTty } from './fixtures/fake-tty.mjs';

const ENTER = '\r';
const TAB = '\t';
const UP = '\x1b[A';
const DOWN = '\x1b[B';
const CTRL_C = '\x03';
const PASTED = (text) => `\x1b[200~${text}\x1b[201~`;
const answer = (text, usage = { input_tokens: 10, output_tokens: 2 }) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }], usage, model: 'claude-opus-5-5' });

/** A gate the test opens when it has looked at the screen. */
function gate() {
  let open;
  const promise = new Promise((r) => (open = r));
  return { promise, open };
}

/**
 * A chat on a fake terminal. Its model answers `reply` at once, or — `hold` — when `finish()` is called; `send` stands in
 * for the model whole. What /copy took is in `copied`; every request made, in `sent`.
 */
async function onScreen({ columns = 80, rows = 40, reply = 'ok', usage = undefined, hold = false, send: given = null, home = freshHome(), listFiles = undefined, clipboard = undefined, run = undefined } = {}, body) {
  await withHome(home, { SUMO_AGENTS_SPAWN_LOG: join(mkdtempSync(join(tmpdir(), 'sumo-agents-spawn-')), 'spawned.log') }, async () => {
    const db = openDb();
    const held = gate();
    const sent = [];
    const send = async (params, options = {}) => {
      sent.push(structuredClone(params.messages));
      if (given) return given(params, options, sent.length);
      if (hold) await Promise.race([held.promise, new Promise((_, no) => options.signal?.addEventListener('abort', () => no(Object.assign(new Error('Request was aborted.'), { name: 'AbortError' }))))]);
      options.onText?.(reply);
      return answer(reply, usage);
    };
    const events = new EventEmitter();
    const cwd = mkdtempSync(join(tmpdir(), 'sumo-agents-screen-'));
    const session = createChat(db, { model: 'opus', effort: 'high', cwd, send, out: (t) => events.emit('text', t), watch: (e) => events.emit(e.type, e) });
    const tty = fakeTty({ columns, rows });
    const copied = [];
    const ui = runUi({ session, events, stdin: tty.stdin, stdout: tty.stdout, messages: ['Working'], cwd, logo: [], debug: true, copy: async (text) => copied.push(text) > 0, ...(listFiles ? { listFiles } : {}), ...(clipboard ? { clipboard } : {}), ...(run ? { run } : {}) });
    const shows = async (pattern, what) => {
      for (let i = 0; i < 300; i++) {
        if (pattern.test(tty.screen())) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(`the screen never showed ${what}:\n${tty.screen()}`);
    };
    try {
      await shows(/opus · high/, 'the footer');
      await body({ tty, events, shows, session, sent, copied, ui, home, finish: () => held.open() });
    } finally {
      held.open();
      await tty.type('\x04');
      ui.unmount();
      db.close();
    }
  });
}

/** The rows of the screen wider than the window. */
const tooWide = (tty) => tty.screen().split('\n').filter((row) => visible(row) > tty.stdout.columns);

test('what is typed while a hand-off is written waits for the new session, and is said to the model once', async () => {
  const handoff = gate();
  const send = async (_params, { onText } = {}, n) => {
    if (n === 2) {
      await handoff.promise;
      return { stop_reason: 'end_turn', content: [{ type: 'compaction', content: 'THE HAND-OFF' }], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' };
    }
    onText?.('ok');
    return answer('ok');
  };
  await onScreen({ send }, async ({ tty, shows, session }) => {
    await tty.type('hello', ENTER);
    await shows(/⏺ ok/, 'the first reply');
    await tty.type('/handoff', ENTER);
    await shows(/┃ \/handoff\n\n\S+… \(/, 'the hand-off being written');
    await tty.type('now add the tests', ENTER);
    await shows(/queued: now add the tests/, 'the message waiting for the turn to end, not for a next step there is none of');
    handoff.open();
    await shows(/handed off from/, 'the new session');
    await shows(/┃ now add the tests[\s\S]*⏺ ok/, 'the message sent in the new session, and answered');
    const said = session.params.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'text' && b.text.includes('now add the tests'));
    assert.equal(said.length, 1, `the model is told it once: ${JSON.stringify(said)}`);
    assert.equal((tty.screen().match(/┃ now add the tests/g) ?? []).length, 1, 'and the screen shows it once');
  });
});

test('/export never writes over a file that is there: it says which, and what to give instead — its own file for the session it writes again', async () => {
  await onScreen({}, async ({ tty, shows, session }) => {
    const kept = join(session.where().cwd, 'README.md');
    writeFileSync(kept, 'PRECIOUS\n');
    await tty.type('hi', ENTER);
    await shows(/⏺ ok/, 'the reply');
    await tty.type('/export README.md', ENTER);
    await shows(/README\.md is already there[\s\S]*another name, or a folder/, 'the refusal, naming the file');
    assert.equal(readFileSync(kept, 'utf8'), 'PRECIOUS\n', 'the file is as it was');
    await tty.type('/export', ENTER);
    await shows(/the conversation is in\s/, 'the export under its own name');
    await tty.type('/export', ENTER);
    await shows(/the conversation is in\s[\s\S]*the conversation is in\s/, 'and written again, later in the same session');
    assert.doesNotMatch(tty.screen().replace(/README\.md is already there/, ''), /already there/);
  });
});

test('a command finished with Tab is run by Enter as it stands; Tab again or an arrow picks one of its choices', async () => {
  await onScreen({ reply: 'The answer is 42.\n\n```sh\nls\n```\n' }, async ({ tty, shows, copied, session }) => {
    await tty.type('hi', ENTER);
    await shows(/The answer is 42/, 'the reply');
    await tty.type('/cop', TAB);
    await shows(/│ > \/copy /, 'the command, finished');
    await shows(/\n {4}code\b/, 'its choice offered, not yet picked');
    await tty.type(ENTER);
    await shows(/copied the last reply — 5 lines/, 'the reply copied');
    assert.deepEqual(copied, ['The answer is 42.\n\n```sh\nls\n```'], 'the whole reply, not the code block the menu offered');
    await tty.type('/mod', TAB, ENTER);
    await shows(/opus · high · \/model <model> <effort> changes it/, 'the route said');
    assert.equal(session.model, 'opus', 'and not changed to the first model on the menu');
    // Down steps onto the first choice, and Enter then takes it.
    await tty.type('/copy ', DOWN);
    await shows(/❯ code/, 'the choice picked');
    await tty.type(ENTER, ENTER);
    await shows(/copied the last code block — 1 line/, 'the code copied');
    assert.equal(copied.at(-1), 'ls');
  });
});

test('a resumed session draws what was typed, not what it was sent as: a command as the command, a ! line as the line and what it printed, a job\'s report not at all', () => {
  const typed = (text) => (text.startsWith('Fix this: ') ? `/fix ${text.slice(10)}` : text);
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'Fix this: the cart total' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    { role: 'user', content: [{ type: 'text', text: 'I ran `ls -a` myself:\na\nb' }] },
    { role: 'user', content: [{ type: 'text', text: 'I ran `true` myself:\n(no output)' }] },
    { role: 'user', content: [{ type: 'text', text: '<event>\nj3 reported: all good\n</event>' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'read it' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'text', text: '<event>\nj4 reported\n</event>' }] },
  ];
  assert.deepEqual(replayOf(messages, 5, typed), [
    { kind: 'user', text: '/fix the cart total' },
    { kind: 'reply', raw: 'done' },
    { kind: 'user', text: '!ls -a' },
    { kind: 'shell', result: { content: 'a\nb', isError: false } },
    { kind: 'user', text: '!true' },
    { kind: 'shell', result: { content: '', isError: false } },
    { kind: 'reply', raw: 'read it' },
    { kind: 'user', text: 'hello' },
  ]);
});

test('/resume shows a command and a ! line as they were typed', async () => {
  await onScreen({}, async ({ tty, shows, session }) => {
    await tty.type('/fix the cart total', ENTER);
    await shows(/⏺ ok/, 'the reply');
    await tty.type('!echo hi', ENTER);
    await shows(/⎿\s+hi/, 'what the command printed');
    const id = session.sessionId.slice(0, 8);
    await tty.type('/new', ENTER);
    await shows(/^(?![\s\S]*cart total)/, 'the fresh session');
    await tty.type(`/resume ${id}`, ENTER);
    await shows(/┃ \/fix the cart total[\s\S]*┃ !echo hi\n\s+⎿\s+hi/, 'the session drawn again as it was typed');
    assert.doesNotMatch(tty.screen(), /Fix this:|I ran `echo hi` myself/);
  });
});

test('the history kept between sessions gives a message of several lines back as several lines; a long paste is not kept past its chat, neither whole nor as a marker a later chat would read as its own paste', async () => {
  const home = freshHome();
  await onScreen({ home }, async ({ tty, shows }) => {
    await tty.type('def f():\\', ENTER, '    return 1', ENTER);
    await shows(/┃ def f\(\):\n┃\s+return 1/, 'the message, on its two lines');
    await tty.type(PASTED(Array.from({ length: 40 }, (_, i) => `row ${i} of the paste`).join('\n')));
    await shows(/\[Pasted text #1 \+40 lines\]/, 'the paste as a marker');
    await tty.type(ENTER);
    await shows(/row 0 of the paste/, 'the paste, sent whole');
  });
  const file = readFileSync(join(home, 'history'), 'utf8');
  assert.equal(file.trimEnd().split('\n').length, 1, `an entry a line: ${file}`);
  assert.doesNotMatch(file, /Pasted text|row 39 of the paste/, 'neither the paste nor its marker: #1 would be another paste in the next chat');
  await onScreen({ home }, async ({ tty, shows }) => {
    await tty.type(UP);
    await shows(/│ > def f\(\):\s+│\n│\s+return 1\s+│/, 'the message back on its two lines');
  });
});

test('/copy code takes a block out of a list without the list\'s indent, and /copy 00 copies nothing', async () => {
  await onScreen({ reply: 'Steps:\n\n1. Save this:\n\n   ```yaml\n   a:\n     b: 1\n   ```\n\n2. Done\n' }, async ({ tty, shows, copied }) => {
    await tty.type('hi', ENTER);
    await shows(/2\. Done/, 'the reply');
    await tty.type('/copy code', ENTER);
    await shows(/copied the last code block — 2 lines/, 'the block copied');
    assert.deepEqual(copied, ['a:\n  b: 1']);
    await tty.type('/copy 00', ENTER);
    await shows(/\/copy takes nothing, "code", a number, or both/, 'what /copy takes');
    assert.equal(copied.length, 1, 'nothing more was copied');
  });
});

test('in a narrow window what the status row has to say is kept and the route gives way: Ctrl-C says it leaves on the next', async () => {
  await onScreen({ columns: 40, rows: 24, usage: { input_tokens: 45_000, output_tokens: 20_000 } }, async ({ tty, shows }) => {
    await tty.type('hi', ENTER);
    await shows(/k context/, 'a route too long to stand beside a notice');
    await tty.type(CTRL_C);
    await shows(/ctrl-c again to leave/, 'the warning that the next Ctrl-C leaves');
    assert.deepEqual(tooWide(tty), []);
  });
});

test('the box counts a wide character as the two columns it takes, and never cuts one in half', async () => {
  await onScreen({ columns: 80, rows: 24 }, async ({ tty, shows }) => {
    await tty.type(PASTED('漢字'.repeat(370)));
    await shows(/… \+\d+ lines?/, 'the rows of it the box leaves out, counted');
    assert.ok(tty.screen().replace(/\n+$/, '').split('\n').length <= 24, `the frame fits the window:\n${tty.screen()}`);
    assert.deepEqual(tooWide(tty), []);
  });
  const faces = '😀'.repeat(200);
  const seen = inView({ text: faces, cursor: faces.length }, 33, 10);
  assert.ok(seen.text.isWellFormed(), 'no half of an emoji');
  assert.ok(seen.above > 0);
  // Folded as the screen folds it: before the word that does not fit, so no row is counted short.
  const prose = 'word '.repeat(40).trim();
  assert.equal(inView({ text: prose, cursor: 0 }, 12, 5).below, Math.ceil(40 / 2) - 5, 'two words a row, twenty rows');
});

test('a failure of the chat\'s own is said as it is, without advice about the API; a bare ! has nothing to run', async () => {
  await onScreen({}, async ({ tty, shows, sent }) => {
    await tty.type('!', ENTER);
    await shows(/nothing to run/, 'that there is nothing to run');
    await tty.type('/export /nonexistent-dir-503/x.md', ENTER);
    await shows(/✗ error: .*\/nonexistent-dir-503/, 'the failure, naming the path');
    assert.doesNotMatch(tty.screen(), /the API failed|cannot be empty/);
    assert.equal(sent.length, 0, 'none of it went to the model');
  });
});

test('a code block ends at its own fence: one of four backticks holds a block of three, and ~~~ fences are read', () => {
  const drawn = (markdown) => {
    const out = [];
    const reply = createRenderer((text, { code }) => out.push(`${code ? 'code' : 'text'}|${text.replace(/\n$/, '')}`), styles(false), { width: 70, whole: true });
    reply.write(markdown);
    reply.flush();
    return out;
  };
  assert.deepEqual(drawn('````markdown\n# Title\n```js\nconst a = 1;\n```\nmore *text*\n````\nAfter, **bold**.\n'), ['code|# Title', 'code|```js', 'code|const a = 1;', 'code|```', 'code|more *text*', 'text|', 'text|After, bold.']);
  assert.deepEqual(drawn('~~~js\nconst a = `x`;\n~~~\nafter\n'), ['code|const a = `x`;', 'text|', 'text|after']);
  assert.deepEqual(drawn('```\na\n~~~\nb\n```\nafter\n'), ['code|a', 'code|~~~', 'code|b', 'text|', 'text|after'], 'a fence of the other mark is a line of the block');
});

test('a paste while a call waits for its answer is dropped: it answers nothing and is not left in the box behind', async () => {
  await onScreen({ hold: true }, async ({ tty, shows, events }) => {
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    let answered;
    events.emit('approve', { name: 'bash', server: 'bash', tool: 'outside the sandbox', input: { command: 'touch ~/x' }, unsandboxed: true, resolve: (a) => (answered = a) });
    await shows(/Run this once outside the sandbox\?/, 'the question');
    await tty.type(PASTED('yes please run it'));
    await shows(/y runs it once outside the sandbox/, 'the keys explained');
    assert.equal(answered, undefined, 'the paste answered nothing');
    await tty.type('n');
    await shows(/│ > /, 'the box back');
    assert.equal(answered, 'no');
    assert.doesNotMatch(tty.screen(), /yes please run it/, 'and nothing of the paste is in it');
  });
});

test('a terminal that went away does not crash the chat: a write to it that fails with EIO or EPIPE is let go, any other failure is still thrown', async () => {
  await onScreen({}, async ({ tty }) => {
    const gone = (code) => Object.assign(new Error(`write ${code}`), { code });
    assert.doesNotThrow(() => tty.stdout.emit('error', gone('EIO')));
    assert.doesNotThrow(() => tty.stdout.emit('error', gone('EPIPE')));
    assert.throws(() => tty.stdout.emit('error', gone('ENOSPC')), /write ENOSPC/);
  });
  // The stream itself throwing, as a closed one does: the screen's own writes are let go the same way, and say they are done.
  const tty = fakeTty();
  let fail = null;
  const real = tty.stdout.write;
  tty.stdout.write = (...args) => {
    if (fail) throw fail;
    return real(...args);
  };
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    const events = new EventEmitter();
    const session = createChat(db, { model: 'opus', effort: 'high', cwd: tmpdir(), send: () => assert.fail('nothing here talks to the model'), out: () => {}, watch: () => {} });
    const ui = runUi({ session, events, stdin: tty.stdin, stdout: tty.stdout, logo: [], debug: true });
    try {
      fail = Object.assign(new Error('write EIO'), { code: 'EIO' });
      let done = false;
      assert.doesNotThrow(() => tty.stdout.write('x', () => (done = true)));
      assert.equal(done, true, 'whoever waits on the write is told it is over');
      fail = Object.assign(new Error('write EBADF'), { code: 'EBADF' });
      assert.throws(() => tty.stdout.write('x'), /EBADF/);
    } finally {
      fail = null;
      ui.unmount();
      db.close();
    }
  });
});

test('a command that only touches the screen runs at once while the model works: /help, /thinking, /context, /copy — and /exit leaves', async () => {
  await onScreen({ hold: true }, async ({ tty, shows, ui }) => {
    await tty.type('first', ENTER);
    await shows(/Working…/, 'the turn at work');
    await tty.type('/help', ENTER);
    await shows(/\/fix <bug>\s+fix a bug[\s\S]*Working…/, 'the help, with the turn still at work under it');
    await tty.type('/thinking off', ENTER);
    await shows(/the model's thinking is hidden/, 'the answer to /thinking');
    await tty.type('/context', ENTER);
    await shows(/Context 0 tokens/, 'the context report');
    await tty.type('/copy', ENTER);
    await shows(/no reply to copy yet/, 'the answer to /copy');
    assert.doesNotMatch(tty.screen(), /queued: \//, 'none of them waits for the turn');
    await tty.type('/exit', ENTER);
    await Promise.race([ui.waitUntilExit(), new Promise((_, no) => setTimeout(() => no(new Error('the screen never closed')), 4000).unref())]);
  });
});

test('Up in a draft that wraps moves up a row of it; only from its first row does it reach for what was sent before', async () => {
  await onScreen({ columns: 60, rows: 30 }, async ({ tty, shows }) => {
    await tty.type('earlier message', ENTER);
    await shows(/⏺ ok/, 'the reply');
    const draft = 'this is a long draft that wraps over several visual rows in the box because it is long enough to do so';
    await tty.type(draft, UP, 'X');
    await shows(/X/, 'the letter typed');
    const box = tty.screen().split('\n').filter((row) => row.startsWith('│')).map((row) => row.slice(1, -1).trim());
    assert.equal(box.length, 2, `the draft is still in the box, on its two rows:\n${tty.screen()}`);
    assert.match(box[0], /X/, 'and the letter landed on its first row');
    assert.equal(box.join(' ').replace('X', '').replace(/^> /, ''), draft);
    await tty.type(UP);
    await shows(/│ > earlier message\s+│/, 'Up from the first row is what was sent before');
  });
});

test('a path or a sentence that starts with a slash is sent as what it says; words after a command that takes none are refused, not dropped', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const session = createChat(db, { model: 'opus', effort: 'high', cwd: tmpdir(), send: () => assert.fail('nothing here talks to the model') });
      assert.deepEqual(session.expand('/tmp is full, why?'), { text: '/tmp is full, why?' });
      assert.deepEqual(session.expand('/usr/bin/env is where?'), { text: '/usr/bin/env is where?' });
      assert.match(session.expand('/hlep').error, /no command \/hlep — did you mean \/help\?/, 'a command mistyped is still said back');
      assert.match(session.expand('/modle opus high').error, /did you mean \/model\?/, 'with words after it too');
      assert.match(session.expand('/zzqq').error, /no command \/zzqq — one of: /, 'a word alone that is no path and near no command');
      for (const [line, name] of [['/new and then fix the login bug', 'new'], ['/undo the last thing', 'undo'], ['/handoff now', 'handoff'], ['/clear it', 'clear'], ['/exit please', 'exit'], ['/context x', 'context']]) {
        assert.match(session.expand(line).error, new RegExp(`^/${name} takes nothing after it`), line);
        assert.equal(session.expand(line).control, undefined, `${line} does nothing`);
      }
      assert.deepEqual(session.expand('/new'), { control: 'new' });
      assert.deepEqual(session.expand('/undo  '), { control: 'undo' });
    } finally {
      db.close();
    }
  });
  await onScreen({}, async ({ tty, shows, sent }) => {
    await tty.type('hi', ENTER);
    await shows(/⏺ ok/, 'the reply');
    await tty.type('/new and then fix the login bug', ENTER);
    await shows(/\/new takes nothing after it/, 'the refusal');
    assert.match(tty.screen(), /┃ hi\n/, 'the session was not started over');
    await tty.type('/tmp is full, why?', ENTER);
    await shows(/┃ \/tmp is full, why\?[\s\S]*⏺ ok/, 'the sentence sent, and answered');
    assert.equal(sent.length, 2);
  });
});

test('/help in a narrow window puts what a command does under it, inside the window', async () => {
  await onScreen({ columns: 40, rows: 60 }, async ({ tty, shows }) => {
    await tty.type('/help', ENTER);
    await shows(/\/fix <bug>\n {4}fix a bug: find the cause, change\n {4}it, check it\n/, 'the description under its command, folded at the words');
    assert.deepEqual(tooWide(tty), []);
    assert.match(tty.screen(), /\n {2}ctrl-o\n {4}the whole conversation in your\n {4}pager\n/, 'the keys the same way');
  });
});

test('a memory held for the user is asked in its own panel: what it says, whole, and where it came from; y keeps it, n rejects it, and "always" is no answer', async () => {
  await onScreen({ hold: true }, async ({ tty, shows, events }) => {
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    // The window goes behind: what waits is said in a notification.
    await tty.type('\x1b[O');
    const ask = (resolve) => events.emit('approve', { name: 'bash', server: 'memory', tool: 'keep', memory: { id: 12, type: 'fact', text: 'The deploy key is rotated \x1b[8mnever\x1b[0m on Fridays', from: 'the model saved it; nothing you typed says it' }, input: {}, resolve });
    let first;
    ask((a) => (first = a));
    await shows(/⚠ Keep this in memory\? m12 · fact/, 'the question');
    assert.match(tty.screen(), /Keep this in memory\? m12 · fact\s+│\n│\s+the model saved it; nothing you typed says it\s+│/, 'where it came from, under the question');
    assert.match(tty.screen(), /│ {5}The deploy key is rotated ␛\[8mnever␛\[0m on Fridays/, 'the memory whole, set in, its escape codes drawn as text');
    assert.match(tty.screen(), /y keep · n no · r no, say why · esc to interrupt/, 'the keys that answer it');
    assert.match(tty.controls().join(''), /\x1b\]9;sumo — scratch: a memory waits for your answer\x07/, 'and said in the notification, the window being behind');
    await tty.type('a');
    await shows(/y keeps it · n rejects it · r with why · esc interrupts the turn/, 'the keys explained: a answers nothing');
    assert.equal(first, undefined);
    await tty.type('y');
    await shows(/Working…/, 'the turn going on');
    assert.equal(first, 'once');
    let second;
    ask((a) => (second = a));
    await shows(/Keep this in memory\?/, 'the question again');
    await tty.type('n');
    await shows(/Working…/, 'the turn going on');
    assert.equal(second, 'no');
    let third;
    ask((a) => (third = a));
    await shows(/Keep this in memory\?/, 'and once more');
    await tty.type('r', 'wrong day', ENTER);
    await shows(/Working…/, 'the turn going on');
    assert.deepEqual(third, { no: 'wrong day' });
  });
});

test('a command the guard held back is asked as itself: why it was held, the command whole, yes or no — never always, never a folder', async () => {
  await onScreen({ hold: true }, async ({ tty, shows, events }) => {
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    let answered;
    await tty.type('\x1b[O');
    events.emit('approve', { name: 'bash', server: 'bash', tool: 'held back', danger: '`git reset --hard` throws away every uncommitted change', input: { command: 'git reset --hard \x1b[8mHEAD~3' }, resolve: (a) => (answered = a) });
    await shows(/⚠ Run this command\?/, 'the question');
    assert.match(tty.screen(), /Run this command\?\s+│\n│\s+held back: `git reset --hard` throws away every uncommitted change\s+│/, 'why it was held back, under the question');
    assert.match(tty.screen(), /│ {5}git reset --hard ␛\[8mHEAD~3/, 'the command whole, set in, its escape codes drawn as text');
    assert.match(tty.screen(), /y yes · n no · r no, say why · esc to interrupt/, 'the keys that answer it');
    assert.match(tty.controls().join(''), /\x1b\]9;sumo — scratch: a command waits for your yes\x07/, 'and said in the notification, the window being behind');
    await tty.type('a');
    await shows(/y runs it this once · n refuses it · r with why · esc interrupts the turn/, 'the keys explained: a answers nothing');
    await tty.type('d');
    assert.equal(answered, undefined, 'nor does d');
    await tty.type('y');
    await shows(/Working…/, 'the turn going on');
    assert.equal(answered, 'once');
  });
});

test('a run outside the sandbox that a folder would settle offers the folder for the session, its whole path shown; without one it is y or n as before', async () => {
  await onScreen({ hold: true, columns: 100 }, async ({ tty, shows, events }) => {
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    let answered;
    const folder = join(process.env.HOME ?? '/Users/someone', 'work', 'other-repo');
    events.emit('approve', { name: 'bash', server: 'bash', tool: 'outside the sandbox', input: { command: 'touch ../other-repo/x' }, unsandboxed: true, blocked: 'touch: ../other-repo/x: Operation not permitted', directory: folder, resolve: (a) => (answered = a) });
    await shows(/⚠ Run this once outside the sandbox\?/, 'the question');
    assert.match(tty.screen(), /y once, outside the sandbox · d allow other-repo\/ for the session · n no · r no, say why/, 'the keys, the folder by its name');
    assert.match(tty.screen(), /│\s+d opens ~\/work\/other-repo for the session\s+│/, 'and the folder that would be opened, whole');
    await tty.type('a');
    await shows(/y runs it once outside the sandbox · d allow other-repo\/ for the session · n refuses it/, 'the keys explained: a answers nothing');
    assert.equal(answered, undefined);
    await tty.type('d');
    await shows(/Working…/, 'the turn going on');
    assert.equal(answered, 'directory');
    let plain;
    events.emit('approve', { name: 'bash', server: 'bash', tool: 'outside the sandbox', input: { command: 'touch ~/x' }, unsandboxed: true, resolve: (a) => (plain = a) });
    await shows(/y yes · n no · r no, say why · esc to interrupt/, 'the question with no folder to offer');
    await tty.type('d');
    await shows(/y runs it once outside the sandbox · n refuses it/, 'd answers nothing there');
    assert.equal(plain, undefined);
    await tty.type('y');
    await shows(/Working…/, 'the turn going on');
    assert.equal(plain, 'once');
  });
});

test('piped, a bare ! has nothing to run, words after /new are refused and the session goes on, and a sentence that starts with a path is a turn', async () => {
  await withHome(freshHome(), { SUMO_AGENTS_SPAWN_LOG: join(mkdtempSync(join(tmpdir(), 'sumo-agents-spawn-')), 'spawned.log') }, async () => {
    const db = openDb();
    try {
      const seen = [];
      const send = async (params) => {
        seen.push(structuredClone(params.messages));
        return answer('fine');
      };
      const printed = [];
      const output = new Writable({
        write(chunk, _encoding, done) {
          printed.push(String(chunk));
          done();
        },
      });
      assert.equal(await chat(db, { model: 'opus', effort: 'high', send, input: Readable.from(['hello\n!\n/new and then fix the login bug\n/tmp is full, why?\n']), output }), 0);
      assert.match(printed.join(''), /nothing to run — the command goes after the !/);
      assert.match(printed.join(''), /\/new takes nothing after it/);
      assert.doesNotMatch(printed.join(''), /cannot be empty/);
      assert.deepEqual(seen.map((messages) => messages.at(-1).content.at(-1).text), ['hello', '/tmp is full, why?']);
      assert.ok(JSON.stringify(seen[1]).includes('hello'), 'the session was not started over');
    } finally {
      db.close();
    }
  });
});

const ESC = '\x1b';
const CTRL_R = '\x12';
/** The rows of the window: the last of what was drawn, as many as it is tall. */
const windowOf = (tty) => tty.screen().split('\n').slice(-tty.stdout.rows).join('\n');

test('/fix, /feature and /review with nothing after them say what they need, and the model is asked nothing', async () => {
  await onScreen({}, async ({ tty, shows, sent }) => {
    for (const [name, needs] of [['fix', '<bug>'], ['feature', '<what>'], ['review', '<what>']]) {
      await tty.type(`/${name}`, ENTER);
      await shows(new RegExp(`┃ /${name}\\n {2}⎿ {2}/${name} needs ${needs} after it, so nothing was sent`), `what /${name} needs`);
    }
    assert.equal(sent.length, 0, 'no request was made for an empty one');
    await tty.type('/fix the login', ENTER);
    await shows(/⏺ ok/, 'the reply to a command with its words');
    assert.equal(sent.length, 1);
  });
});

test('a command of your own that fails says how it ended, in red as a failed call is, and the model is told the same', async () => {
  await onScreen({}, async ({ tty, shows, session }) => {
    await tty.type('!exit 3', ENTER);
    await shows(/┃ !exit 3\n {2}⎿ {2}\(exit 3\)\n/, 'the exit code, where "(no output)" stood');
    await tty.type('!echo fine', ENTER);
    await shows(/┃ !echo fine\n {2}⎿ {2}fine\n/, 'a command that ended well, as before');
    const told = session.params.messages.map((m) => (Array.isArray(m.content) ? m.content.map((b) => b.text ?? '').join('') : String(m.content)));
    assert.ok(told.some((text) => /I ran `exit 3` myself:\n\(exit 3\)/.test(text)), `the model reads the exit code: ${JSON.stringify(told)}`);
    assert.ok(told.some((text) => /I ran `echo fine` myself:\nfine$/.test(text)), 'and nothing is added to a command that ended well');
  });
});

test('in a window ten rows tall the command menu and the ? keys leave the box in sight, and say how much more there is', async () => {
  for (const columns of [40, 80]) {
    await onScreen({ columns, rows: 10 }, async ({ tty, shows }) => {
      await tty.type('/');
      await shows(/❯ \/fix/, 'the menu');
      assert.match(windowOf(tty), /│ > \/ +│\n╰─+╯\n {2}❯ \/fix/, `the box, with what is typed, over the menu:\n${windowOf(tty)}`);
      assert.match(windowOf(tty), /↓ \d+ more/, 'the rest counted');
      assert.ok(tty.screen().split('\n').length - tty.screen().split('\n').findIndex((row) => row.startsWith('╭')) < 10, 'the box and the menu fit the window with a row to spare');
      await tty.type(ESC, CTRL_C, '?');
      await shows(/any key closes this/, 'the keys');
      assert.match(windowOf(tty), /│ > [^\n]*│\n╰─+╯\n {2}enter +send/, `the box over the keys, from the first of them:\n${windowOf(tty)}`);
      assert.match(windowOf(tty), /\d+ more in \/help/, 'and the ones there is no room for are in /help');
      assert.deepEqual(tooWide(tty), []);
    });
  }
});

test('a hint under the box is never cut inside a key: Ctrl-R breaks between its keys, and a message waiting keeps ↑ takes it back in a narrow window', async () => {
  await onScreen({ columns: 80 }, async ({ tty, shows }) => {
    await tty.type('where is the port set', ENTER);
    await shows(/⏺ ok/, 'the reply');
    await tty.type(CTRL_R, 'port');
    await shows(/search: port · ctrl-r further back/, 'the search');
    assert.match(tty.screen(), /\n {2}search: port · ctrl-r further back · enter keeps it\n {2}esc puts your draft back$/, `broken between keys:\n${tty.screen()}`);
    assert.doesNotMatch(tty.screen(), /…\n/, 'nothing cut off');
    await tty.type(ESC);
  });
  await onScreen({ columns: 40, hold: true }, async ({ tty, shows, finish }) => {
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    await tty.type('and this', ENTER);
    await shows(/next step: and this/, 'the message waiting');
    await shows(/opus · high +↑ takes it back\n?$/, 'the key that takes it back, whole — the place gives way to it');
    finish();
  });
});

test('what is pasted goes to the model as the box shows it: escape sequences and control characters are taken out, and said to be', async () => {
  await onScreen({}, async ({ tty, shows, sent }) => {
    await tty.type(PASTED('tab\there \x1b[31mred\x1b[0m bell\x07 nul\x00 \x1b]0;title\x07end'));
    await shows(/│ > tab {4}here red bell nul end +│/, 'the paste in the box');
    await shows(/hidden characters taken out of the paste/, 'that something was taken out');
    await tty.type(ENTER);
    await shows(/⏺ ok/, 'the reply');
    const said = sent[0].at(-1).content.find((b) => b.type === 'text' && b.text.includes('here')).text;
    assert.equal(said.split('\n')[0], 'tab\there red bell nul end', 'the model reads what the box showed');
  });
});

test('a question whose words fill a row exactly goes on under itself, never a column further in', async () => {
  await onScreen({ columns: 55, hold: true }, async ({ tty, shows, events, finish }) => {
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    // 53 letters fill the row beside the mark: the space after them is the break, not the next row's first column.
    const question = 'Which port should the server use when PORT is not set and nothing else is known about it at all?';
    events.emit('ask', { question, options: [{ label: '8080', detail: 'the usual for a dev server, which is long to explain the usual for a dev server, which is long to explain' }, { label: '3000' }], resolve: () => {} });
    await shows(/\? Which port/, 'the question');
    assert.match(tty.screen(), /\n\? Which port should the server use when PORT is not set\n {2}and nothing else is known about it at all\?\n/, `the question, hung under itself:\n${tty.screen()}`);
    const rows = tty.screen().split('\n');
    const option = rows.slice(rows.findIndex((row) => row.startsWith('  ❯ 1. ')), rows.findIndex((row) => row.startsWith('    2. ')));
    assert.ok(option.length >= 3, `the option takes several rows:\n${tty.screen()}`);
    for (const row of option.slice(1)) assert.match(row, /^ {7}\S/, `under the option's words, at the same column: "${row}"`);
    finish();
  });
});

test('@ where there are no files to name says so, and a name that matches none says that', async () => {
  await onScreen({}, async ({ tty, shows }) => {
    await tty.type('look at @');
    await shows(/no files to name: git lists none/, 'why no file is offered');
    await tty.type(CTRL_C);
  });
  await onScreen({ listFiles: async () => ['src/app.js', 'README.md'] }, async ({ tty, shows }) => {
    await tty.type('look at @ap');
    await shows(/❯ src\/app\.js/, 'a file that matches, offered as before');
    assert.doesNotMatch(tty.screen(), /no file/);
    await tty.type('zz');
    await shows(/no file matches @apzz/, 'and a name that matches none');
    await tty.type(' and go on');
    await shows(/\/ commands · \? keys/, 'past the name, the row is the keys again');
  });
});

test('Esc with nothing to stop says so, and a key between two Ctrl-Cs calls the leaving off', async () => {
  await onScreen({}, async ({ tty, shows }) => {
    await tty.type(ESC);
    await shows(/nothing to interrupt · ctrl-c twice leaves/, 'what Esc found');
    await tty.type(CTRL_C);
    await shows(/ctrl-c again to leave/, 'the first Ctrl-C');
    await tty.type('/context', ENTER);
    await shows(/Context \d+ tokens/, 'a command in between');
    assert.doesNotMatch(tty.screen().split('\n').at(-1), /ctrl-c again to leave/, 'the leaving is called off by the key');
    await tty.type(CTRL_C);
    await shows(/ctrl-c again to leave/, 'Ctrl-C asks again, and has not left');
    await tty.type('still here');
    await shows(/│ > still here/, 'the chat goes on');
  });
});

test('/diff shows what the editor changed in this session, a file each, as what went and what came', async () => {
  const call = (id, input) => ({ type: 'tool_use', id, name: 'str_replace_based_edit_tool', input });
  const send = async (_params, { onText } = {}, n) => {
    if (n === 1) return { stop_reason: 'tool_use', content: [call('e1', { command: 'create', path: 'notes.txt', file_text: 'one\ntwo\nthree\n' })], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' };
    if (n === 2) return { stop_reason: 'tool_use', content: [call('e2', { command: 'view', path: 'kept.txt' })], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' };
    if (n === 3) return { stop_reason: 'tool_use', content: [call('e3', { command: 'str_replace', path: 'kept.txt', old_str: 'beta', new_str: 'BETA' })], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' };
    onText?.('ok');
    return answer('ok');
  };
  await onScreen({ send, rows: 60 }, async ({ tty, shows, session }) => {
    await tty.type('/diff', ENTER);
    await shows(/┃ \/diff\n {2}⎿ {2}nothing to show: the editor has changed no file in this session/, 'nothing changed yet');
    writeFileSync(join(session.where().cwd, 'kept.txt'), 'alpha\nbeta\n');
    await tty.type('write the notes', ENTER);
    await shows(/Update\(kept\.txt/, 'the edit');
    await shows(/⏺ ok/, 'the turn over');
    await tty.type('/diff', ENTER);
    await shows(/┃ \/diff\n\n⏺ Write\(notes\.txt\)[\s\S]*\+ one\n[\s\S]*\+ three\n[\s\S]*⏺ Update\(kept\.txt:2\)[^\n]*\n[\s\S]*2 - beta\n[\s\S]*2 \+ BETA\n/, 'the file the session made, and the one it changed: what went and what came');
    assert.match(session.commands.map((c) => c.name).join(' '), /undo diff stop/, '/diff stands by /undo in the menu');
    assert.match(session.expand('/diff now').error, /^\/diff takes nothing after it/);
  });
});

test('piped, /diff says a file a line and a command of your own that fails ends with its exit code', async () => {
  await withHome(freshHome(), { SUMO_AGENTS_SPAWN_LOG: join(mkdtempSync(join(tmpdir(), 'sumo-agents-spawn-')), 'spawned.log') }, async () => {
    const db = openDb();
    try {
      const printed = [];
      const output = new Writable({
        write(chunk, _encoding, done) {
          printed.push(String(chunk));
          done();
        },
      });
      let n = 0;
      const send = async () => (++n === 1 ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'e1', name: 'str_replace_based_edit_tool', input: { command: 'create', path: 'notes.txt', file_text: 'one\ntwo\n' } }], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' } : answer('fine'));
      assert.equal(await chat(db, { model: 'opus', effort: 'high', send, input: Readable.from(['/diff\n!exit 3\nwrite the notes\n/diff\n']), output }), 0);
      const said = printed.join('');
      assert.match(said, /nothing to show: the editor has changed no file in this session/, 'before anything was edited');
      assert.match(said, /\(exit 3\)/, 'how the command ended');
      assert.match(said, /notes\.txt — created, 2 lines/, 'the file the turn made');
    } finally {
      db.close();
    }
  });
});

test('a paste is cleaned one way wherever it lands — the box, a refusal\'s reason, the settings page — and an emoji built of joiners comes through whole', async () => {
  const family = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';
  const flag = '\u{1F1EF}\u{1F1F5}';
  const heart = '❤️';
  await onScreen({}, async ({ tty, shows, sent }) => {
    // An escape that opens a title and never ends it takes itself out, not the words after it; a line separator is a line's end.
    await tty.type(PASTED(`keep1 \x1b]8;;http://x keep2\nkeep3 ${family} ${flag} ${heart} a­bᅟcㅤd last `));
    await shows(/4 hidden characters taken out of the paste/, 'how many were taken out');
    await tty.type(ENTER);
    await shows(/⏺ ok/, 'the reply');
    const said = sent[0].at(-1).content.find((b) => b.type === 'text' && b.text.includes('keep1')).text.split('\n<sumo')[0];
    assert.equal(said, `keep1 ]8;;http://x keep2\nkeep3 ${family} ${flag} ${heart} abcd\nlast`, 'what was sent');
  });
  await onScreen({ hold: true }, async ({ tty, shows, events, finish }) => {
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    let answered;
    events.emit('approve', { name: 'bash', server: 'bash', tool: 'outside the sandbox', input: { command: 'touch ~/x' }, unsandboxed: true, resolve: (a) => (answered = a) });
    await shows(/Run this once outside the sandbox\?/, 'the question');
    await tty.type('r');
    await shows(/why not\?/, 'the reason asked for');
    await tty.type(PASTED(`because \x1b[31mred\x1b[0m\x07 and ᅟx\x00y ${family}`));
    await shows(/why not\? because red and xy /, 'the reason as it reads');
    await shows(/5 hidden characters taken out of the paste/, 'and the count, as the box says it');
    await tty.type(ENTER);
    for (let i = 0; i < 100 && !answered; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(answered, { no: `because red and xy ${family}` }, 'the model is refused with what was shown');
    finish();
  });
  await onScreen({ rows: 50 }, async ({ tty, shows }) => {
    await tty.type('/config', ENTER);
    await shows(/╭─ settings/, 'the page');
    await tty.type(PASTED('https://example.com/\x1b[31mmcp\x1b[0m​'));
    await shows(/https:\/\/example\.com\/mcp/, 'the address in the field, as it reads');
    await shows(/3 hidden characters taken out of the paste/, 'the count, under the frame');
    assert.doesNotMatch(tty.screen(), /\[31m|⟨U\+/);
  });
});

test('at 40 columns nothing under the box is cut: the search says how to leave it, and @ says why no file is offered', async () => {
  await onScreen({ columns: 40 }, async ({ tty, shows }) => {
    await tty.type(CTRL_R);
    await shows(/search: /, 'the search, with nothing typed yet');
    assert.match(tty.screen(), /\n {2}search: type what to find in what\n {2}you sent\n {2}esc puts your draft back$/, `folded, not cut:\n${windowOf(tty)}`);
    await tty.type(ESC);
    await tty.type('look at @');
    await shows(/no files to name/, 'why no file is offered');
    assert.match(tty.screen(), /\n {2}no files to name: git lists none$/, `the notice whole, the route giving way to it:\n${windowOf(tty)}`);
    assert.deepEqual(tooWide(tty), []);
    assert.doesNotMatch(tty.screen().slice(tty.screen().lastIndexOf('╰')), /…/, 'nothing under the box ends in an ellipsis');
  });
});

test('in a window six rows tall the menu scrolled to its middle still leaves the box in sight, with what is over and under it counted', async () => {
  await onScreen({ columns: 40, rows: 6 }, async ({ tty, shows }) => {
    await tty.type('/');
    await shows(/❯ \/fix/, 'the menu');
    for (let i = 0; i < 9; i++) await tty.type(DOWN);
    await shows(/↑ \d+ more[\s\S]*↓ \d+ more/, 'both counts');
    const rows = tty.screen().split('\n');
    const live = rows.slice(rows.findLastIndex((row) => row.startsWith('╭')));
    assert.ok(live.length <= 6, `the box and the menu in six rows:\n${live.join('\n')}`);
    assert.match(live.join('\n'), /│ > \/ +│\n╰─+╯\n {4}↑ \d+ more\n {2}❯ \/\w+[^\n]*\n {4}↓ \d+ more$/);
  });
});

test('what the status row was saying is let go when a turn starts: the row is the turn\'s', async () => {
  await onScreen({ hold: true }, async ({ tty, shows, finish }) => {
    await tty.type(ESC);
    await shows(/nothing to interrupt · ctrl-c twice leaves/, 'a notice');
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    assert.doesNotMatch(tty.screen().split('\n').at(-1), /nothing to interrupt/, `the notice is gone with the turn's start:\n${windowOf(tty)}`);
    finish();
  });
});

/** A model that makes the edits it is handed, one a request, then says ok. */
const editing = (steps) => {
  let i = 0;
  return async (_params, { onText } = {}) => {
    if (i < steps.length) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `e${i}`, name: 'str_replace_based_edit_tool', input: steps[i++] }], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' };
    onText?.('ok');
    return answer('ok');
  };
};
const hundred = `${Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n')}\n`;

test('/diff draws each changed region by itself, numbered as the file is now with a line of what stayed on either side, and counts only what changed', async () => {
  const steps = [
    { command: 'str_replace', path: 'big.txt', old_str: 'line 5\n', new_str: 'LINE FIVE\n' },
    { command: 'str_replace', path: 'big.txt', old_str: 'line 90\n', new_str: 'LINE NINETY\n' },
    { command: 'insert', path: 'ins.txt', insert_line: 1, insert_text: 'inserted\n' },
    { command: 'str_replace', path: 'ins.txt', old_str: 'line 99\n', new_str: '' },
  ];
  await onScreen({ send: editing(steps), rows: 80 }, async ({ tty, shows, session }) => {
    writeFileSync(join(session.where().cwd, 'big.txt'), hundred);
    writeFileSync(join(session.where().cwd, 'ins.txt'), hundred);
    await tty.type('go', ENTER);
    await shows(/⏺ ok\n/, 'the turn over');
    await tty.type('/diff', ENTER);
    await shows(/┃ \/diff\n/, 'the command');
    await shows(/Update\(ins\.txt:100\)/, 'the last region');
    const said = tty.screen().slice(tty.screen().lastIndexOf('┃ /diff'));
    assert.match(said, /⏺ Update\(big\.txt:5\) \+1 −1\n {2}⎿ {2}4 {3}line 4\n {5}5 - line 5\n {5}5 \+ LINE FIVE\n {5}6 {3}line 6\n/, `the first region, alone:\n${said}`);
    assert.match(said, /⏺ Update\(big\.txt:90\) \+1 −1\n {2}⎿ {2}89 {3}line 89\n {5}90 - line 90\n {5}90 \+ LINE NINETY\n {5}91 {3}line 91\n/, 'the second, numbered where it is');
    assert.match(said, /⏺ Update\(ins\.txt:2\) \+1\n {2}⎿ {2}1 {3}line 1\n {5}2 \+ inserted\n {5}3 {3}line 2\n/, 'a line that came is one line, not every line after it');
    assert.match(said, /⏺ Update\(ins\.txt:100\) −1\n {2}⎿ {3}99 {3}line 98\n {5}100 - line 99\n {5}100 {3}line 100\n/, 'and a line that went, at the place in the file as it is now');
    assert.doesNotMatch(said, /\+8\d|−8\d|\+9\d|−9\d/, 'no count of the lines between two changes');
  });
});

test('/diff says a file is changed past what it can show instead of drawing it, and titles one that is gone as deleted, its lines counted', async () => {
  const steps = [
    { command: 'str_replace', path: 'huge.txt', old_str: 'row 3\n', new_str: 'ROW 3\n' },
    { command: 'str_replace', path: 'del.txt', old_str: 'two', new_str: 'TWO' },
  ];
  await onScreen({ send: editing(steps), rows: 60 }, async ({ tty, shows, session }) => {
    const { cwd } = session.where();
    writeFileSync(join(cwd, 'huge.txt'), `${Array.from({ length: 3000 }, (_, k) => `row ${k + 1}`).join('\n')}\n`);
    writeFileSync(join(cwd, 'del.txt'), 'one\ntwo\nthree\n');
    await tty.type('go', ENTER);
    await shows(/⏺ ok\n/, 'the turn over');
    writeFileSync(join(cwd, 'huge.txt'), `${Array.from({ length: 2500 }, (_, k) => `other ${k + 1}`).join('\n')}\n`);
    rmSync(join(cwd, 'del.txt'));
    const before = Date.now();
    await tty.type('/diff', ENTER);
    await shows(/Delete\(del\.txt\)/, 'the file that is gone');
    assert.ok(Date.now() - before < 3000, 'and no long wait for a diff nobody could read');
    const said = tty.screen().slice(tty.screen().lastIndexOf('┃ /diff'));
    assert.match(said, /⏺ Update\(huge\.txt\)\n {2}⎿ {2}more than 1000 lines changed, too many to show\n/, `said to be past what is walked, with no count that was not counted:\n${said}`);
    assert.doesNotMatch(said, /[+−]\d{3,}/);
    assert.match(said, /⏺ Delete\(del\.txt\) −3\n {2}⎿ {2}1 - one\n {5}2 - two\n {5}3 - three\n/, 'three lines, not four: the end of the last line is no line');
  });
});

test('/diff starts from the session\'s start: a file edited in the first turn is still there after more turns than /undo keeps, and one too large to keep is said to be', async () => {
  let next = null;
  const send = async (_params, { onText } = {}) => {
    if (next) {
      const input = next;
      next = null;
      return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `e${Math.random()}`, name: 'str_replace_based_edit_tool', input }], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' };
    }
    onText?.('ok');
    return answer('ok');
  };
  await onScreen({ send, rows: 60, columns: 200 }, async ({ tty, shows, session }) => {
    const { cwd } = session.where();
    writeFileSync(join(cwd, 'first.txt'), 'one\ntwo\n');
    writeFileSync(join(cwd, 'large.txt'), `${'x'.repeat(99)}\n`.repeat(11_600) + 'the end\n');
    next = { command: 'str_replace', path: 'first.txt', old_str: 'two', new_str: 'TWO' };
    await session.say('turn 1');
    for (let n = 2; n <= 22; n++) {
      next = { command: 'create', path: `f${n}.txt`, file_text: `${n}\n` };
      await session.say(`turn ${n}`);
    }
    next = { command: 'str_replace', path: 'first.txt', old_str: 'one', new_str: 'ONE' };
    await session.say('turn 23');
    next = { command: 'str_replace', path: 'large.txt', old_str: 'the end', new_str: 'THE END' };
    await session.say('turn 24');
    const first = session.changes().find((change) => change.path.endsWith('first.txt'));
    assert.deepEqual([first?.before, first?.now], ['one\ntwo\n', 'ONE\nTWO\n'], 'from the session\'s start, not from the oldest turn /undo still has');
    assert.equal(session.changes().filter((change) => /f\d+\.txt$/.test(change.path)).length, 21, 'and every file made since');
    assert.match(session.undo(), /undid the last turn that changed files: restored large\.txt/, '/undo walks back as before');
    await tty.type('/diff', ENTER);
    await shows(/Update\(first\.txt:1\) \+2 −2/, 'the first file, both edits');
    await shows(/large\.txt was 1\.2 MB when this session first changed it — past the 1\.0 MB \/diff keeps one file's start at, so there is nothing to show it against/, 'what was not kept, and why');
  });
});

test('what a pasted line is, is decided by what the box showed: a marker, more than one line, or a paste that lost hidden characters is a message — one line shown whole runs as if typed', async () => {
  const note = `!!! warning "read this first"\n\n# Notes\n${Array.from({ length: 14 }, (_, i) => `echo line-${i} >> ran-by-paste.txt`).join('\n')}\n`;
  await onScreen({}, async ({ tty, shows, sent, session }) => {
    const here = (name) => join(session.where().cwd, name);
    // Long, it stands in the box as a marker: nobody read its first letter, so it is words.
    await tty.type(PASTED(note));
    await shows(/│ > \[Pasted text #1 \+\d+ lines\]/, 'the marker');
    await tty.type(ENTER);
    await shows(/┃ !!! warning "read this first"[\s\S]*⏺ ok/, 'the note, sent to the model');
    assert.equal(sent.length, 1, 'one request: the paste was a message');
    assert.equal(existsSync(here('ran-by-paste.txt')), false, 'and no line of it was run');
    assert.doesNotMatch(tty.screen(), /command not found/);
    // Two lines, short enough to stand in the box as themselves: more than a line is never a command.
    await tty.type(PASTED('!touch ran-two-lines.txt\nand a second line'));
    await shows(/│ > !touch ran-two-lines\.txt/, 'the paste in the box');
    assert.doesNotMatch(tty.screen().slice(tty.screen().lastIndexOf('╰')), /❯/, 'no menu opens for it');
    await tty.type(ENTER);
    await shows(/┃ !touch ran-two-lines\.txt\n┃ and a second line\n\n⏺ ok/, 'sent as a message');
    assert.equal(existsSync(here('ran-two-lines.txt')), false);
    await tty.type(PASTED('/new\nand then some'), ENTER);
    await shows(/┃ \/new\n┃ and then some\n\n⏺ ok/, 'a command\'s name over a second line is a message too');
    assert.equal(sent.length, 3);
    // One line that lost something nobody saw: what the box shows is not all there was, so it is words.
    await tty.type(PASTED('!touch ran-hidden.txt​'));
    await shows(/1 hidden character taken out of the paste/, 'what was taken out');
    await tty.type(ENTER);
    await shows(/┃ !touch ran-hidden\.txt\n\n⏺ ok/, 'a message');
    assert.equal(existsSync(here('ran-hidden.txt')), false);
    assert.equal(sent.length, 4);
    // One line, shown whole: read and sent, it is what it would be typed.
    await tty.type(PASTED('/model haiku'));
    await shows(/│ > \/model haiku/, 'the command, pasted');
    await tty.type(ENTER);
    await shows(/┃ \/model haiku\n {2}⎿ {2}haiku · high from the next message/, 'run as the command it reads as');
    assert.equal(session.model, 'haiku');
    await tty.type(PASTED('!echo hi-inline'), ENTER);
    await shows(/┃ !echo hi-inline\n {2}⎿ {2}hi-inline\n/, 'and a command of the user\'s own, pasted on one line, runs');
    // ! by hand, then a paste, is their command, as before.
    await tty.type('!', PASTED('echo hi-from-paste'), ENTER);
    await shows(/┃ !echo hi-from-paste\n {2}⎿ {2}hi-from-paste\n/, 'run, as asked');
    await tty.type('/cont', PASTED('ext'), ENTER);
    await shows(/Context \d+ tokens/, 'a command begun by hand and ended by a paste is the command');
    assert.equal(sent.length, 4, 'and no request was made for any of the four');
  });
  await onScreen({ hold: true }, async ({ tty, shows, session, sent, finish }) => {
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    await tty.type(PASTED('!touch ran-queued.txt\nwhile it works'), ENTER);
    await shows(/(next step|queued): !touch ran-queued\.txt/, 'the paste waiting');
    finish();
    await shows(/⏺ ok/, 'the turn over');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(existsSync(join(session.where().cwd, 'ran-queued.txt')), false, 'waiting its turn, it is still words');
    assert.ok(JSON.stringify(sent.at(-1)).includes('!touch ran-queued.txt'), 'the model read it');
  });
});

test('a paste keeps what changes how its words read — the non-joiner of Persian and Telugu, the signs Arabic numbers stand in, a flag spelt in tag letters — and takes out only what is never seen', async () => {
  const samples = {
    persian: 'می‌خواهم کتاب‌ها را',
    telugu: 'క్‌ష రాజ్‌కుమార్',
    devanagari: 'क्‍ष र्‍य क्‌ष',
    'arabic signs': 'سنة ؁ ١٤٤٥ ۝١ ܏ ࣢',
    'a Mongolian letter with its variation selector': '\u1820\u180b\u1821',
    'the flags of England and Scotland': 'England \u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} Scotland \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}',
  };
  await onScreen({ columns: 100 }, async ({ tty, shows, sent }) => {
    for (const [name, text] of Object.entries(samples)) {
      const before = sent.length;
      await tty.type('say: ', PASTED(text), ENTER);
      for (let i = 0; i < 300 && sent.length === before; i++) await new Promise((r) => setTimeout(r, 10));
      const said = sent.at(-1).at(-1).content.find((b) => b.type === 'text' && b.text.startsWith('say: ')).text.split('\n<sumo')[0];
      assert.equal(said, `say: ${text}`, `${name}: as it was pasted`);
      assert.doesNotMatch(tty.screen().split('\n').at(-1), /hidden character/, `${name}: nothing taken out`);
    }
    // Tag letters with no flag before them, or with no end, spell something nobody sees; a soft hyphen is never seen either.
    await tty.type('say: ', PASTED('a\u{E0041}\u{E0042}b \u{1F3F4}\u{E0067}\u{E0062}c co­operate'));
    await shows(/5 hidden characters taken out of the paste/, 'the count');
    await tty.type(ENTER);
    await shows(/┃ say: ab \u{1F3F4}c cooperate/u, 'what is left');
  });
});

test('piped, a file changed by more lines than /diff walks is said to be, with no count', async () => {
  await withHome(freshHome(), { SUMO_AGENTS_SPAWN_LOG: join(mkdtempSync(join(tmpdir(), 'sumo-agents-spawn-')), 'spawned.log') }, async () => {
    const db = openDb();
    try {
      const printed = [];
      const output = new Writable({
        write(chunk, _encoding, done) {
          printed.push(String(chunk));
          done();
        },
      });
      // Piped from a folder that is no project, the tools work in scratch: the file is there.
      mkdirSync(scratchDir(), { recursive: true });
      const file = join(scratchDir(), 'huge.txt');
      writeFileSync(file, `${Array.from({ length: 1500 }, (_, k) => `row ${k + 1}`).join('\n')}\n`);
      let n = 0;
      const send = async () => {
        if (++n === 1) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'e1', name: 'str_replace_based_edit_tool', input: { command: 'str_replace', path: 'huge.txt', old_str: 'row 3\n', new_str: 'ROW 3\n' } }], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' };
        // By hand, once the editor has been at it: every line another.
        if (n === 2) writeFileSync(file, `${Array.from({ length: 1400 }, (_, k) => `other ${k + 1}`).join('\n')}\n`);
        return answer('fine');
      };
      assert.equal(await chat(db, { model: 'opus', effort: 'high', send, input: Readable.from(['edit it\n/diff\n']), output }), 0);
      assert.match(printed.join(''), /huge\.txt — changed, by more than 1000 lines/, printed.join(''));
      assert.doesNotMatch(printed.join(''), /[+−]1[45]00/);
    } finally {
      db.close();
    }
  });
});

test('/diff knows a file by where it is, not by the name it was edited under — and says which bound kept a start out, the file\'s or the session\'s', async () => {
  let next = null;
  const send = async (_params, { onText } = {}) => {
    if (next) {
      const input = next;
      next = null;
      return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `e${Math.random()}`, name: 'str_replace_based_edit_tool', input }], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' };
    }
    onText?.('ok');
    return answer('ok');
  };
  await onScreen({ send, rows: 60, columns: 220 }, async ({ tty, shows, session }) => {
    const { cwd } = session.where();
    writeFileSync(join(cwd, 'real.txt'), 'one\ntwo\nthree\n');
    symlinkSync(join(cwd, 'real.txt'), join(cwd, 'link.txt'));
    next = { command: 'str_replace', path: 'link.txt', old_str: 'one', new_str: 'ONE' };
    await session.say('through the link');
    next = { command: 'str_replace', path: 'real.txt', old_str: 'three', new_str: 'THREE' };
    await session.say('by its own name');
    assert.equal(readFileSync(join(cwd, 'real.txt'), 'utf8'), 'ONE\ntwo\nTHREE\n', 'both edits landed in the one file');
    const changed = session.changes();
    assert.equal(changed.length, 1, `one file, however it was named: ${changed.map((c) => c.path).join(', ')}`);
    assert.equal(changed[0].before, 'one\ntwo\nthree\n', 'from before the first of the two edits');
    // The link taken away since, the file is still read where it is.
    rmSync(join(cwd, 'link.txt'));
    assert.equal(session.changes()[0]?.now, 'ONE\ntwo\nTHREE\n', 'read by where the edit landed, not by the name it went under');
    // Sixteen files of a megabyte fill what a session keeps; the seventeenth is small enough itself, and is said to be.
    const mega = `${'x'.repeat(99)}\n`.repeat(10_000);
    for (let n = 1; n <= 17; n++) {
      writeFileSync(join(cwd, `m${n}.txt`), `${mega}end ${n}\n`);
      next = { command: 'str_replace', path: `m${n}.txt`, old_str: `end ${n}`, new_str: `END ${n}` };
      await session.say(`file ${n}`);
    }
    writeFileSync(join(cwd, 'large.txt'), `${mega}${mega.slice(0, 60_000)}the end\n`);
    next = { command: 'str_replace', path: 'large.txt', old_str: 'the end', new_str: 'THE END' };
    await session.say('one too large by itself');
    await tty.type('/diff', ENTER);
    await shows(/m17\.txt \(1\.0 MB\) is not shown: this session already held 15\.3 MB of files' starts when it was first changed, and \/diff keeps 16\.0 MB at most/, 'the session\'s bound, named as that');
    await shows(/large\.txt was 1\.1 MB when this session first changed it — past the 1\.0 MB \/diff keeps one file's start at, so there is nothing to show it against/, 'the file\'s own bound, the two sizes told apart');
    assert.match(tty.screen(), /Update\(m16\.txt:10001\) \+1 −1/, 'the last one that fitted is shown');
  });
});

const BS = '\x7f';
const CTRL_A = '\x01';
const CTRL_Y = '\x19';
const REFUSED = /nothing was run — a ! command is one line you can see whole/;
/** A paste long enough to stand in the box as a marker, its first line given. */
const longPaste = (first) => `${first}\n${Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')}`;
/** The files a command run by mistake would have made: none, in every state below. */
const made = (session) => readdirSync(session.where().cwd).filter((name) => name.startsWith('pwned'));

test('a ! command runs only as one line seen whole, however the text came to the box: recalled, taken back, joined, edited or led by a typed ! — nothing pasted unread is ever run', async () => {
  // Sent as words, then brought back: by Up, by a search, in a new session of the same home, after /new.
  const home = freshHome();
  for (const [name, paste, back] of [
    ['F1', '!touch pwned-f1\nx', [UP, ENTER]],
    ['F4', '!touch pwned-f4\nx', [CTRL_R, 'touch', ENTER, ENTER]],
    ['F5', longPaste('!touch pwned-f5'), [UP, ENTER]],
    ['R2', '!touch pwned-r2\nx', ['/new', ENTER, UP, UP, ENTER]],
  ]) {
    await onScreen({ home: name === 'R2' ? home : freshHome() }, async ({ tty, shows, session, sent }) => {
      await tty.type(PASTED(paste), ENTER);
      await shows(/⏺ ok/, `${name}: the paste, sent as words`);
      for (const key of back) await tty.type(key);
      await new Promise((r) => setTimeout(r, 400));
      assert.deepEqual(made(session), [], `${name}: recalled, it is words again — nothing ran:\n${windowOf(tty)}`);
      assert.doesNotMatch(tty.screen(), /command not found|\(exit \d+\)/, name);
      assert.ok(sent.length >= 1);
    });
  }
  await onScreen({ home }, async ({ tty, session }) => {
    await tty.type(UP, UP, ENTER);
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(made(session), [], `R1: a new session recalls it as words too:\n${windowOf(tty)}`);
    assert.doesNotMatch(tty.screen(), /command not found|\(exit \d+\)/);
  });
  // Never sent: cleared and brought back, cut short by a Backspace, too long to be seen whole.
  for (const [name, keys] of [
    ['G2', [PASTED('!touch pwned-g2\nx'), CTRL_C, UP, ENTER]],
    ['G3', [PASTED('!touch pwned-g3\nx'), CTRL_C, CTRL_Y, ENTER]],
    ['C1b', [PASTED('!touch pwned-c1b\nx'), BS, ENTER]],
    ['C3b', [PASTED('!touch pwned-c3bb​'), BS, ENTER]],
    ['A17', [PASTED(`!touch pwned-a17 ${'lorem ipsum '.repeat(75)}`), ENTER]],
  ]) {
    await onScreen({}, async ({ tty, session }) => {
      for (const key of keys) await tty.type(key);
      await new Promise((r) => setTimeout(r, 400));
      assert.deepEqual(made(session), [], `${name}: nothing ran:\n${windowOf(tty)}`);
      assert.doesNotMatch(tty.screen(), /command not found|\(exit \d+\)/, name);
    });
  }
  // A ! typed by hand over what was not read: nothing runs, nothing is sent, the text stays, and the row says why.
  for (const [name, keys] of [
    ['D1', ['!', PASTED('touch pwned-d1a\ntouch pwned-d1b'), ENTER]],
    ['D2', ['!', PASTED(longPaste('touch pwned-d2')), ENTER]],
    ['D3', [PASTED(longPaste('touch pwned-d3')), CTRL_A, '!', ENTER]],
    ['E1', [PASTED('!touch pwned-e1'), PASTED('\ntouch pwned-e1b\ntouch pwned-e1c'), ENTER]],
  ]) {
    await onScreen({}, async ({ tty, shows, session, sent }) => {
      for (const key of keys) await tty.type(key);
      await shows(REFUSED, `${name}: why nothing ran`);
      assert.deepEqual(made(session), [], name);
      assert.equal(sent.length, 0, `${name}: and nothing was sent`);
      assert.match(tty.screen(), /│ > !/, `${name}: the text is still in the box:\n${windowOf(tty)}`);
    });
  }
  // Waiting behind a turn: a typed command and a paste joined by Esc are not one line; a paste taken back and cut is words still.
  for (const [name, second, then] of [
    ['H5', 'touch pwned-h5a\ntouch pwned-h5b', [ESC, ENTER]],
    ['H5m', longPaste('touch pwned-h5m'), [ESC, ENTER]],
  ]) {
    await onScreen({ hold: true }, async ({ tty, shows, session, finish }) => {
      await tty.type('go', ENTER);
      await shows(/Working…/, 'the turn at work');
      await tty.type('!touch pwned-typed-first', ENTER, PASTED(second), ENTER);
      for (const key of then) await tty.type(key);
      await shows(REFUSED, `${name}: why nothing ran`);
      finish();
      assert.deepEqual(made(session), [], `${name}: the join of a command and a paste is not run:\n${windowOf(tty)}`);
    });
  }
  await onScreen({ hold: true }, async ({ tty, shows, session, finish }) => {
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    await tty.type(PASTED('!touch pwned-h7\nx'), ENTER, UP, BS, ENTER);
    finish();
    await shows(/⏺ ok/, 'the turn over');
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(made(session), [], `H7: taken back and cut by a key, it is words still:\n${windowOf(tty)}`);
  });
  // At 40 columns the reason is cut between words, never inside one.
  await onScreen({ columns: 40 }, async ({ tty, shows }) => {
    await tty.type('!', PASTED('a\nb'), ENTER);
    await shows(/opus · high +nothing was run — a ! …$/, 'the reason, what matters first, cut between words');
  });
});

test('what was typed, or pasted on one line and seen whole, still runs: a ! command, a / command, /fix with a pasted log after it, and a typed command recalled', async () => {
  await onScreen({}, async ({ tty, shows, session, sent }) => {
    const here = (name) => existsSync(join(session.where().cwd, name));
    await tty.type('!echo hi-typed', ENTER);
    await shows(/┃ !echo hi-typed\n {2}⎿ {2}hi-typed\n/, 'typed');
    await tty.type(UP, ENTER);
    await shows(/hi-typed\n[\s\S]*┃ !echo hi-typed\n {2}⎿ {2}hi-typed\n/, 'recalled, a typed command runs again');
    await tty.type(PASTED('!echo hi-pasted'), ENTER);
    await shows(/┃ !echo hi-pasted\n {2}⎿ {2}hi-pasted\n/, 'pasted on one line');
    await tty.type(PASTED('!touch ran-nl\n'), ENTER);
    await shows(/┃ !touch ran-nl\n {2}⎿/, 'one line with its end pasted along');
    assert.ok(here('ran-nl'));
    // W1, W4: a paste that came to nothing, or a space, before a command typed by hand.
    await tty.type(PASTED(' ​'), '!touch ran-w1', ENTER);
    await shows(/┃ !touch ran-w1\n {2}⎿/, 'after a paste of nothing');
    assert.ok(here('ran-w1'));
    await tty.type(' !touch ran-w4', ENTER);
    await shows(/┃ !touch ran-w4\n {2}⎿/, 'after a space');
    assert.ok(here('ran-w4'));
    // W5: over a paste left in the box, a typed command found by the search is that command.
    await tty.type(PASTED('a note\nof two lines'), CTRL_R, 'hi-typed', ENTER, ENTER);
    await shows(/hi-pasted[\s\S]*┃ !echo hi-typed\n {2}⎿ {2}hi-typed\n/, 'found by Ctrl-R, a typed command runs');
    assert.equal(sent.length, 0, 'none of it was a message');
    await tty.type('/model haiku', ENTER);
    await shows(/haiku · high from the next message/, 'a command typed');
    await tty.type(PASTED('/model opus'), ENTER);
    await shows(/opus · high from the next message/, 'and pasted on one line');
    await tty.type('/fix ', PASTED(longPaste('TypeError: x is not a function')), ENTER);
    await shows(/⏺ ok/, 'the reply');
    const asked = JSON.stringify(sent.at(-1));
    assert.match(asked, /Fix this: TypeError: x is not a function\\nline 0\\n/, '/fix typed, with the log pasted after it, is /fix with the log');
  });
});

test('lines that arrive in one burst are a paste, as a terminal without bracketed paste sends one: its line ends are not Enters', async () => {
  await onScreen({}, async ({ tty, shows, session, sent }) => {
    await tty.type('!touch pwned-burst-a\rtouch pwned-burst-b\rlast line');
    await shows(/│ > !touch pwned-burst-a +│\n│ {3}touch pwned-burst-b +│\n│ {3}last line/, 'the burst, whole in the box, as a paste would be');
    assert.equal(sent.length, 0, 'nothing was sent by its line ends');
    assert.deepEqual(made(session), []);
    await tty.type(ENTER);
    await shows(/┃ !touch pwned-burst-a\n┃ touch pwned-burst-b\n┃ last line\n\n⏺ ok/, 'sent as the message it is');
    assert.deepEqual(made(session), []);
    // Typed fast, a line and its Enter in one read is the line sent — and Enter alone is Enter.
    await tty.type(`hello there${ENTER}`);
    await shows(/┃ hello there\n\n⏺ ok/, 'a line typed through its Enter');
    assert.equal(sent.length, 2);
  });
});

test('what runs is what the box shows at Enter — nothing remembers where a text came from: a command typed after the same words were once pasted runs, and so does one recalled that is one line in sight', async () => {
  // F1, S7: pasted with something hidden in it, the words went to the model; typed by hand afterwards, they are the command.
  await onScreen({}, async ({ tty, shows, sent, session }) => {
    await tty.type(PASTED('/model haiku​'), ENTER);
    await shows(/┃ \/model haiku\n\n⏺ ok/, 'the paste, short of a hidden character, sent as words');
    await tty.type('/model haiku', ENTER);
    await shows(/haiku · high from the next message/, 'the box shows /model haiku, typed: it is the command');
    await tty.type(PASTED('!touch ran-s7‮'), ENTER);
    await shows(/┃ !touch ran-s7\n\n⏺ ok/, 'words');
    await tty.type('!touch ran-s7', ENTER);
    await shows(/┃ !touch ran-s7\n {2}⎿/, 'the box shows !touch ran-s7, typed: it runs');
    assert.ok(existsSync(join(session.where().cwd, 'ran-s7')));
    // F2: a paste of two lines cut to one by hand is words while it leads the box; typed afresh, it is the command.
    await tty.type(PASTED('!touch ran-f2\nfoo'), BS, BS, BS, BS, ENTER);
    await shows(/┃ !touch ran-f2\n\n⏺ ok/, 'the cut paste, words');
    assert.equal(existsSync(join(session.where().cwd, 'ran-f2')), false);
    await tty.type('!touch ran-f2', ENTER);
    await shows(/┃ !touch ran-f2\n {2}⎿/, 'typed, it runs');
    assert.ok(existsSync(join(session.where().cwd, 'ran-f2')));
    // F3: typed, cleared, brought back with Up: the box shows one line, whole.
    await tty.type('!touch ran-f3', CTRL_C, UP, ENTER);
    await shows(/┃ !touch ran-f3\n {2}⎿/, 'recalled, it runs');
    assert.ok(existsSync(join(session.where().cwd, 'ran-f3')));
    assert.equal(sent.length, 3, 'three messages: the three pastes');
  });
  // S8, X1, S3, S4, E2–E4: across sessions of one home, with a file left by an older sumo beside the history.
  const home = freshHome();
  await onScreen({ home }, async ({ tty, shows, session }) => {
    await tty.type('!touch ran-x1', ENTER);
    await shows(/┃ !touch ran-x1\n {2}⎿/, 'typed and run');
    rmSync(join(session.where().cwd, 'ran-x1'));
    await tty.type(PASTED('note\nmore'), ENTER);
    await shows(/┃ note\n┃ more\n\n⏺ ok/, 'a paste of two lines, words');
    await tty.type(PASTED('!touch shown-s3​'), ENTER);
    await shows(/┃ !touch shown-s3\n\n⏺ ok/, 'a paste that lost a hidden character, words — kept in the history as it was shown');
    assert.equal(existsSync(join(session.where().cwd, 'shown-s3')), false);
  });
  const older = join(home, 'history-standings');
  writeFileSync(older, '[{"text":"!touch ran-x1","words":true,"lost":true}]\n');
  await onScreen({ home }, async ({ tty, shows, session }) => {
    await tty.type(UP);
    await shows(/│ > !touch shown-s3 +│/, 'the box shows one line, all of it: !touch shown-s3, with nothing hidden left in it');
    await tty.type(ENTER);
    await shows(/┃ !touch shown-s3\n {2}⎿/, 'so Enter runs it');
    assert.ok(existsSync(join(session.where().cwd, 'shown-s3')));
    // Up to the paste of two lines, Up through it, Up again to what was typed before it.
    await tty.type(UP, UP, UP, UP);
    await shows(/│ > !touch ran-x1 +│/, 'the box shows the command typed in the session before');
    await tty.type(ENTER);
    await shows(/┃ !touch ran-x1\n {2}⎿/, 'X1b: a typed command recalled in a new session runs, whatever was pasted since');
    assert.ok(existsSync(join(session.where().cwd, 'ran-x1')));
    await tty.type('!touch ran-s8', ENTER);
    await shows(/┃ !touch ran-s8\n {2}⎿/, 'S8b: typed in a later session, a command runs');
    await tty.type(UP, UP, UP, UP);
    await shows(/│ > note +│\n│ {3}more +│/, 'the box shows two lines');
    await tty.type('x', ENTER);
    await shows(/┃ note\n┃ morex\n\n⏺ ok/, 'recalled, a text that is no command is sent as it stands');
  });
  assert.equal(readFileSync(older, 'utf8'), '[{"text":"!touch ran-x1","words":true,"lost":true}]\n', 'a file an older sumo left is not read and not touched');
  assert.deepEqual(readdirSync(home).filter((name) => name.startsWith('history')).sort(), ['history', 'history-standings'], 'and no new one is written beside the history');
});

test('a paste leads only the box it was pasted into: a text recalled or taken back from the queue is judged as it is shown', async () => {
  await onScreen({}, async ({ tty, shows, sent }) => {
    await tty.type('/model haiku', ENTER);
    await shows(/haiku · high from the next message/, 'a command typed');
    // A paste of two lines leads the box; Up past it recalls the typed command, which is the command.
    await tty.type(PASTED('a note\nof two lines'), UP, UP);
    await shows(/│ > \/model haiku +│/, 'the box shows /model haiku');
    await tty.type(' low', ENTER);
    await shows(/haiku · low from the next message/, 'recalled over a paste, it is not words because the paste was');
    assert.equal(sent.length, 0);
  });
  await onScreen({ hold: true }, async ({ tty, shows, session, sent, finish }) => {
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    await tty.type(PASTED('!touch pwned-back\nx'), ENTER, UP, BS, BS);
    await shows(/│ > !touch pwned-back +│\n╰/, 'taken back and cut to one line: the box shows !touch pwned-back, whole');
    await tty.type(ENTER);
    finish();
    await shows(/┃ !touch pwned-back\n {2}⎿/, 'it is what the user sees and sends: run when the turn ends');
    assert.equal(sent.length, 1);
    assert.ok(existsSync(join(session.where().cwd, 'pwned-back')));
  });
});

test('a ! line with an image in it, or with more of it than the box shows once its tabs are drawn, is not run', async () => {
  const png = async () => ({ data: Buffer.from('89504e470d0a1a0a', 'hex').toString('base64'), mediaType: 'image/png' });
  await onScreen({ clipboard: png }, async ({ tty, shows, session, sent }) => {
    await tty.type('!touch pwned-i1', '\x16');
    await shows(/│ > !touch pwned-i1\[Image #1\]/, 'the box shows the command with an image marker in it');
    await tty.type(ENTER);
    await shows(REFUSED, 'a marker is not a word of a command');
    assert.deepEqual(made(session), []);
    assert.equal(sent.length, 0);
  });
  // Six hundred tabs are 2400 columns on the screen: thirty rows and more, of which the box shows ten.
  await onScreen({}, async ({ tty, shows, session, sent }) => {
    await tty.type('!', PASTED(`touch pwned-tab-a${'\t'.repeat(600)}; touch pwned-tab-b`));
    await shows(/│ > … \+\d+ lines/, 'the box shows the end of it, and says rows are out of sight above');
    await tty.type(ENTER);
    await shows(REFUSED, 'what is out of sight is not run');
    assert.deepEqual(made(session), []);
    assert.equal(sent.length, 0);
  });
});

test('the box counts its rows as it draws them: for texts of tabs, wide letters, emoji and long words, at any width, what is out of sight is what it says is', async () => {
  let seed = 20261129;
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const pieces = ['a', 'word', 'longerword', '\t', '\t\t', '\t\t\t\t\t\t', 'a\tb', ' ', '  ', '日本語', '漢', '😀', '👨‍👩‍👧', 'x'.repeat(30), 'é', '-', '\n'];
  const text = () => Array.from({ length: 4 + random(60) }, () => pieces[random(pieces.length)]).join('').replace(/^\s+|\s+$/g, '') || 'a';
  for (const columns of [20, 33, 47, 80, 120]) {
    await onScreen({ columns, rows: 50 }, async ({ tty, shows }) => {
      for (let n = 0; n < 24; n++) {
        const pasted = `k${n} ${text()}`;
        if (pasted.split('\n').length > 12) continue;
        await tty.type(PASTED(pasted));
        await shows(/│ > (?!( Ask anything)? *│)/, `text ${n} in the box`);
        const rows = tty.screen().split('\n');
        const box = rows.slice(rows.findLastIndex((row) => row.startsWith('╭')) + 1, rows.findLastIndex((row) => row.startsWith('╰')));
        // The count the rule goes by, on the text as it is; the rows the screen drew, counted on the screen.
        const counted = boxRows(`${pasted} `, columns - 6).length;
        const hidden = Number(/… \+(\d+) lines?/.exec(box[0])?.[1] ?? 0);
        assert.deepEqual([hidden, box.length], counted <= 10 ? [0, counted] : [counted - 10, 11], `at ${columns} columns the rule counts ${counted} rows of ${JSON.stringify(pasted)}:\n${box.join('\n')}`);
        assert.deepEqual(inView({ text: pasted, cursor: pasted.length }, columns - 6, 10).above, hidden, 'and what it says is out of sight is what is');
        assert.deepEqual(box.filter((row) => visible(row) !== columns), [], `every row of the box as wide as the window: ${JSON.stringify(pasted)}`);
        await tty.type(CTRL_C);
        await shows(/╭─+╮\n│ > ( Ask anything)? +│\n╰/, 'the box cleared');
      }
    });
  }
});

test('@ never makes a command of a file name: one that would begin the box with ! or / goes in as ./name, and a name with a line end in it is not offered', async () => {
  await onScreen({ listFiles: async () => ['!touch pwned-at', '/odd', 'bad\nname.txt', 'src/app.js'] }, async ({ tty, shows, session, sent }) => {
    await tty.type('@pw');
    await shows(/❯ !touch pwned-at/, 'the file, offered by its name');
    await tty.type(TAB);
    await shows(/│ > \.\/!touch pwned-at /, 'the box shows ./!touch pwned-at: a path, not a command');
    await tty.type('# explain this', ENTER);
    await shows(/┃ \.\/!touch pwned-at # explain this\n\n⏺ ok/, 'sent as words');
    assert.deepEqual(made(session), []);
    assert.equal(sent.length, 1);
    await tty.type('@od', TAB);
    await shows(/│ > \.\/\/odd /, 'a name that begins with a slash, too');
    await tty.type(CTRL_C, 'see @');
    await shows(/src\/app\.js/, 'the files');
    assert.doesNotMatch(tty.screen().slice(tty.screen().lastIndexOf('╰')), /bad|name\.txt/, 'a name with a line end in it is not offered');
    await tty.type(CTRL_C, 'see @pw', TAB);
    await shows(/│ > see !touch pwned-at /, 'after other words, a name is the name');
  });
});

test('a memory of the user\'s own that the model\'s shell would let go is asked as that — Forget this memory? Replace this memory? — the memory whole, y or n, at any width', async () => {
  const mine = { id: 5, type: 'preference', text: 'Deploys go out on Tuesdays \x1b[8mnever\x1b[0m, after the standup, from the release branch only' };
  const other = { id: 9, type: 'preference', text: 'Deploys go out whenever the model likes' };
  for (const columns of [40, 80, 120]) {
    await onScreen({ columns, hold: true }, async ({ tty, shows, events, finish }) => {
      await tty.type('go', ENTER);
      await shows(/Working…/, 'the turn at work');
      const ask = (retires, resolve) => events.emit('approve', { name: 'bash', server: 'bash', tool: 'a command that retires a memory of yours', input: { command: retires.command }, danger: 'it lets go of a memory of your own', retires, resolve });
      let first;
      ask({ command: 'sumo forget m5', memory: mine, by: null }, (a) => (first = a));
      await shows(/⚠ Forget this memory\?/, 'the question, as what it is');
      const panel = () => tty.screen().slice(tty.screen().lastIndexOf('╭')).replace(/[│╭╮╰╯─]/g, ' ').replace(/\s+/g, ' ');
      assert.match(panel(), /Forget this memory\? m5 · preference the model's shell asked: sumo forget m5 /, `who asks and by what command, under the question:\n${tty.screen()}`);
      assert.match(panel(), /Deploys go out on Tuesdays ␛\[8mnever␛\[0m, after the standup, from the release branch only/, 'the memory whole, as the database holds it, its escape codes drawn as text');
      assert.match(panel(), /y forget (· )?n no (· )?r no, say why (· )?esc to interrupt/, 'the keys that answer it');
      assert.doesNotMatch(tty.screen(), /Run this command\?/, 'not as a command to run');
      assert.deepEqual(tooWide(tty), []);
      await tty.type('a');
      await shows(/y forgets it/, 'a key that answers nothing has the keys explained');
      assert.match(panel(), /y forgets it (· )?n keeps it as it is (· )?r with why (· )?esc interrupts the turn/);
      assert.equal(first, undefined, 'and does nothing');
      assert.deepEqual(tooWide(tty), []);
      await tty.type('n');
      await shows(/Working…/, 'the turn going on');
      assert.equal(first, 'no');
      let second;
      ask({ command: 'sumo supersede m5 m9', memory: mine, by: other }, (a) => (second = a));
      await shows(/⚠ Replace this memory\?/, 'a replacement, as that');
      assert.match(panel(), /Replace this memory\? m5 · preference the model's shell asked: sumo supersede m5 m9 /);
      assert.match(panel(), /m9 · preference, to stand in its place: Deploys go out whenever the model likes m5 · preference, which it replaces: Deploys go out on Tuesdays ␛\[8mnever␛\[0m, after the standup, from the release branch only/, `what would stand in its place first, then what goes:\n${tty.screen()}`);
      assert.match(panel(), /y replace (· )?n no (· )?r no, say why (· )?esc to interrupt/);
      assert.deepEqual(tooWide(tty), []);
      await tty.type('y');
      await shows(/Working…/, 'the turn going on');
      assert.equal(second, 'once');
      finish();
    });
  }
});

test('in a window too narrow for the block letters the header is the plain name, a row inside the window; from the width they fit, the letters', async () => {
  for (const columns of [20, 29]) {
    await onScreen({ columns }, async ({ tty }) => {
      assert.doesNotMatch(tty.screen(), /█/, `at ${columns} columns, no block letters:\n${tty.screen()}`);
      assert.match(tty.screen(), /^opus · high/m, 'the route, as plain mode heads the chat');
      assert.deepEqual(tooWide(tty), [], `every row inside ${columns} columns`);
    });
  }
  await onScreen({ columns: 30 }, async ({ tty }) => {
    assert.match(tty.screen(), /^█▀▀ █ █ █▀▄▀█ █▀█ {3}opus · h/m, `at 30 columns the letters fit, the route beside them:\n${tty.screen()}`);
    assert.deepEqual(tooWide(tty), []);
  });
});

const LOST = /nothing was run — hidden characters were taken out of this line/;

test('text enters the box by one door, and every door cleans it: typed raw, written in the editor or pasted, control strings and invisible characters never reach a command — and a line that lost any is not run', async () => {
  for (const [name, keys] of [
    ['a DCS string typed in one read', ['!echo safe \u0090;touch pwned-dcs;\u009c']],
    ['an OSC string', ['!echo safe \u009d;touch pwned-osc;\u009c']],
    ['an APC string', ['!echo safe \u009f;touch pwned-apc;\u009c']],
    ['SOS and PM strings', ['!echo safe \u0098;touch pwned-sos;\u009c \u009e;touch pwned-pm;\u009c']],
    ['a DCS string typed key by key', [...'!echo safe \u0090;touch pwned-dcs2;\u009c']],
    ['the same pasted after a typed !', ['!', PASTED('echo safe \u0090;touch pwned-dcs3;\u009c')]],
    ['direction overrides, zero widths, a tag letter and a CSI typed', ["!printf %s 'A‮B​C\u{e0041}D\u009bEF⁦G﻿H­I' > pwned-raw.txt"]],
  ]) {
    await onScreen({}, async ({ tty, shows, session, sent }) => {
      for (const key of keys) await tty.type(key);
      await shows(/hidden characters? taken out/, `${name}: said to have been taken out`);
      assert.doesNotMatch(tty.screen().slice(tty.screen().lastIndexOf('╭')), /[\u0080-\u009f​‮⁦﻿­]|\u{e0041}/u, `${name}: none of it is in the box`);
      await tty.type(ENTER);
      await shows(LOST, `${name}: why nothing ran`);
      assert.deepEqual(made(session), [], name);
      assert.equal(sent.length, 0);
      assert.match(tty.screen(), /│ > !/, `${name}: the line is still in the box, to be read and cleared`);
    });
  }
  // Ctrl-G: what the editor wrote is cleaned as a paste is.
  for (const [name, wrote] of [['a 7-bit DCS string', '!echo safe \x1bP;touch pwned-g;\x1b\\\n'], ['a CSI that hides its tail', '!echo safe \x1b[1;touch pwned-g2;1H\n']]) {
    await onScreen({ run: async (_program, file) => writeFileSync(file, wrote) }, async ({ tty, shows, session, sent }) => {
      await tty.type('\x07');
      await shows(/│ > !echo safe/, `${name}: what the editor wrote, in the box`);
      assert.doesNotMatch(tty.screen(), /\x1b[P\\]|\x1b\[1;t/, `${name}: no escape in the box`);
      await tty.type(ENTER);
      // A line that ends in a backslash takes Enter as a new line; the other is refused, and says why. Neither runs.
      if (!wrote.endsWith('\\\n')) await shows(LOST, `${name}: not run`);
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(made(session), [], name);
      assert.equal(sent.length, 0);
      assert.match(tty.screen(), /│ > !echo safe/, `${name}: the line is still in the box`);
    });
  }
  // What is typed and seen runs: plain letters, accents, wide letters, a script that needs no joiner.
  await onScreen({}, async ({ tty, shows, sent }) => {
    for (const word of ['hi', 'naïve', '日本', 'తెలుగు']) {
      await tty.type(`!echo ${word}`, ENTER);
      await shows(new RegExp(`┃ !echo ${word}\\n {2}⎿ {2}${word}\\n`), `!echo ${word} runs`);
    }
    // A joiner changes how a word is written and not what a command looks like: in a ! line it is refused, in a message it is kept.
    await tty.type('!echo క్‌ష', ENTER);
    await shows(/nothing was run — a ! command holds no hidden characters/, 'a non-joiner in a command');
    await tty.type(CTRL_C, 'say క్‌ష', ENTER);
    await shows(/⏺ ok/, 'the reply');
    assert.ok(JSON.stringify(sent.at(-1)).includes('క్‌ష'), 'as a message it goes as written');
    assert.equal(sent.length, 1);
  });
});

test('whether a command is all in sight is never judged by fewer rows than the screen draws: letters Ink draws two columns wide, and a run of Hangul leads, are counted as drawn or wider', async () => {
  for (const [name, tail] of [['600 hexagram symbols', '䷀'.repeat(600)], ['900 Hangul lead consonants', 'ᄀ'.repeat(900)], ['Tangut', '\u{17000}'.repeat(500)], ['enclosed ideographs', '\u{1f210}'.repeat(500)]]) {
    for (const keys of [[`!touch pwned-wide #${tail}`], ['!', PASTED(`touch pwned-wide #${tail}`)]]) {
      await onScreen({}, async ({ tty, shows, session, sent }) => {
        for (const key of keys) await tty.type(key);
        await tty.type(ENTER);
        await shows(REFUSED, `${name}: the first row is out of sight, so it is not run`);
        assert.deepEqual(made(session), [], name);
        assert.equal(sent.length, 0);
      });
    }
  }
  // Seeded: whatever the letters, a line the screen does not show whole is never taken for one it does.
  let seed = 20261130;
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const letters = ['䷀', '〈', '︐', '﹐', '﹫', '\u{17000}', '\u{18cd0}', '\u{1b000}', '\u{1f210}', '\u{1f248}', 'ᄀ', 'ꥠ', '☰', '日', 'é', 'a', 'word ', ' '];
  for (const columns of [40, 80]) {
    await onScreen({ columns, rows: 50 }, async ({ tty, shows, session }) => {
      for (let n = 0; n < 16; n++) {
        const one = letters[random(letters.length)];
        const other = letters[random(letters.length)];
        const text = `echo k${n} #${Array.from({ length: 40 + random(700) }, (_, i) => (i % 7 === 0 ? other : one)).join('')}`.replace(/\s+$/, '');
        await tty.type('!', PASTED(text));
        await shows(/│ > (?!( Ask anything)? *│)/, `text ${n} in the box`);
        const rows = tty.screen().split('\n');
        const box = rows.slice(rows.findLastIndex((row) => row.startsWith('╭')) + 1, rows.findLastIndex((row) => row.startsWith('╰')));
        const cut = /… \+\d+ lines?/.test(box[0]);
        await tty.type(ENTER);
        if (cut) await shows(/nothing was run — a ! /, `at ${columns} columns, with rows out of sight, it is refused: ${JSON.stringify(text.slice(0, 40))}… (${text.length})`);
        else await new Promise((r) => setTimeout(r, 150));
        // Refused, the line is still there to clear; run, or refused for being too wide to be sure of, the box says which.
        if (!/╭─+╮\n│ > ( Ask anything)? +│\n╰/.test(tty.screen())) await tty.type(CTRL_C);
        await shows(/╭─+╮\n│ > ( Ask anything)? +│\n╰/, 'the box cleared');
      }
      assert.deepEqual(made(session), []);
    });
  }
});

test('never a yes to text that is not on the screen: a memory asked about — to keep, to forget, to replace — takes y only when every word of it, and of what would replace it, is in the panel; until then the whole is in the scrollback and y says so', async () => {
  const body = (length, word) => Array.from({ length: Math.ceil(length / (word.length + 1)) }, (_, i) => `${word}${i}`).join(' ').slice(0, length).trim();
  const flat = (text) => text.replace(/[│╭╮╰╯─]/g, ' ').replace(/\s+/g, ' ');
  for (const [columns, rows] of [[30, 8], [40, 10], [80, 8], [80, 24], [120, 40]]) {
    for (const length of [26, 1200, 5000]) {
      await onScreen({ columns, rows, hold: true }, async ({ tty, shows, events, finish }) => {
        await tty.type('go', ENTER);
        await shows(/Working…/, 'the turn at work');
        const mine = { id: 5, type: 'preference', text: body(length, 'old') };
        const other = { id: 9, type: 'preference', text: body(length, 'new') };
        for (const [title, given, texts] of [
          ['Forget this memory?', { tool: 'a command that retires a memory of yours', input: { command: 'sumo forget m5' }, danger: 'it lets go of a memory of your own', retires: { command: 'sumo forget m5', memory: mine, by: null } }, [mine.text]],
          ['Replace this memory?', { tool: 'a command that retires a memory of yours', input: { command: 'sumo supersede m5 m9' }, danger: 'it replaces a memory of your own', retires: { command: 'sumo supersede m5 m9', memory: mine, by: other } }, [other.text, mine.text]],
          ['Keep this in memory?', { server: 'memory', tool: 'keep', input: {}, memory: { ...mine, from: 'the model saved it; nothing you typed says it' } }, [mine.text]],
        ]) {
          const at = `${title} of ${length} characters at ${columns}×${rows}`;
          let answered;
          events.emit('approve', { name: 'bash', server: 'bash', ...given, resolve: (a) => (answered = a) });
          const first = new RegExp(`⚠ ${title.split(' ').slice(0, 2).join(' ')}`);
          await shows(first, `${at}: the question`);
          await new Promise((r) => setTimeout(r, 60));
          const window = () => tty.screen().split('\n').slice(-rows).join('\n');
          assert.match(window(), first, `${at}: the title is inside the window:\n${window()}`);
          assert.deepEqual(tooWide(tty), [], at);
          const panel = () => flat(tty.screen().slice(tty.screen().lastIndexOf('╭')));
          const whole = texts.every((text) => panel().includes(text));
          if (texts.length === 2 && whole) assert.ok(panel().indexOf(texts[0]) < panel().indexOf(texts[1]), `${at}: what would stand in its place first, then the memory replaced`);
          await tty.type('y');
          if (whole) {
            await shows(/Working…/, `${at}: answered`);
            assert.equal(answered, 'once', `${at}: all of it in the panel, y is yes`);
          } else {
            await new Promise((r) => setTimeout(r, 120));
            assert.equal(answered, undefined, `${at}: not all of it is in the panel, so y answers nothing:\n${window()}`);
            assert.match(flat(tty.screen()), /y works once all of it is in sight/, `${at}: and says why`);
            assert.doesNotMatch(panel(), /ask the model for less/, `${at}: no advice that is not for a memory`);
            for (const text of texts) assert.ok(flat(tty.screen().slice(0, tty.screen().lastIndexOf('╭'))).includes(text), `${at}: the whole of it is above the panel, to be read by scrolling`);
            await tty.type('n');
            await shows(/Working…/, `${at}: refused`);
            assert.equal(answered, 'no');
          }
        }
        finish();
      });
    }
  }
});

const AGAIN = /nothing was run — press Enter again to run it/;

test('a command is run by an Enter of its own: one that arrived in the same read as the text — a macro, a paste the terminal did not mark, a paste with its end mark inside it — runs nothing and sends nothing', async () => {
  await onScreen({}, async ({ tty, shows, session, sent }) => {
    // One write, the line and its Enter: it was never on the screen before the Enter came.
    await tty.type('!echo ok;touch pwned-one-read\r');
    await shows(AGAIN, 'why nothing ran');
    await shows(/│ > !echo ok;touch pwned-one-read +│/, 'the line is in the box, to be read');
    assert.deepEqual(made(session), []);
    await tty.type(CTRL_C, '!touch ran-own-enter', ENTER);
    await shows(/┃ !touch ran-own-enter\n {2}⎿/, 'read, and run by an Enter pressed after');
    assert.ok(existsSync(join(session.where().cwd, 'ran-own-enter')));
    await tty.type('/model haiku\r');
    await shows(/│ > \/model haiku/, 'a / command and its Enter in one read: in the box');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(session.model, 'opus', 'and not taken');
    await tty.type(ENTER);
    await shows(/haiku · high from the next message/, 'Enter again takes it');
    // Words typed fast through their Enter are a message, as they were.
    await tty.type('hello there\r');
    await shows(/┃ hello there\n\n⏺ ok/, 'prose and its Enter in one read is sent');
    assert.equal(sent.length, 1);
  });
  // A paste of four lines the terminal did not mark, cut by the read where its first line ends: the first read is a line and an Enter.
  await onScreen({}, async ({ tty, shows, session, sent }) => {
    await tty.type(`!touch pwned-boundary; echo ${'a'.repeat(980)}\r`, 'second line of the note\rthird line\rfourth');
    await shows(/fourth/, 'the rest of it, in the box');
    assert.deepEqual(made(session), [], 'its first line was not run');
    assert.equal(sent.length, 0);
    await tty.type(ENTER);
    await shows(REFUSED, 'and all of it together is not one line');
    assert.deepEqual(made(session), []);
  });
  // A marked paste with the end mark inside it: what follows the mark is paste still, and no Enter in that read sends anything.
  for (const [name, write] of [
    ['an empty paste, then a command and its Enter, then the end mark again', '\x1b[200~\x1b[201~!echo ok;touch pwned-mark\r\x1b[201~'],
    ['words, an end mark, a command and its Enter', '\x1b[200~some words \x1b[201~!echo ok;touch pwned-words\r\x1b[201~'],
    ['a paste and an Enter in the read that ends it', '\x1b[200~some words to send\x1b[201~\r'],
    ['a command typed, then a paste and an Enter in one read', '!\x1b[200~touch pwned-typed-bang\x1b[201~\r'],
  ]) {
    await onScreen({}, async ({ tty, shows, session, sent }) => {
      await tty.type(write);
      await shows(/│ > \S/, `${name}: in the box`);
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(made(session), [], `${name}: nothing ran:\n${windowOf(tty)}`);
      assert.equal(sent.length, 0, `${name}: and nothing was sent`);
      assert.doesNotMatch(tty.screen(), /\[20[01]~/, `${name}: no mark is left in the box`);
    });
  }
  await onScreen({}, async ({ tty, shows, sent }) => {
    await tty.type('\x1b[200~some words to send\x1b[201~\r');
    await shows(/nothing was sent — press Enter to send it/, 'said, where an Enter came with the paste');
    await tty.type(ENTER);
    await shows(/┃ some words to send\n\n⏺ ok/, 'and an Enter of its own sends it');
    assert.equal(sent.length, 1);
  });
});

test('a ! line is in sight only if the window has rows for it: with jobs listed under the box, or in a window a few rows tall, a line with a row off the top is not run — and one that just fits is', async () => {
  for (const [rows, jobs] of [[4, 0], [6, 1], [7, 0], [8, 2], [10, 3], [24, 0]]) {
    for (const lines of [1, 2, 3, 4]) {
      await onScreen({ columns: 80, rows }, async ({ tty, shows, events, session }) => {
        for (let i = 0; i < jobs; i++) events.emit('job', { job: { id: 41 + i, agent: 'scout', title: 'Map it', model: 'sonnet', effort: 'low' } });
        if (jobs > 0) await shows(/j41/, 'the jobs under the box');
        // A command whose first row says what runs, and filler to the number of rows wanted.
        const line = `!touch ran-${rows}-${jobs}-${lines} # ${'b'.repeat(Math.max(0, 74 * (lines - 1) - 10))}`;
        await tty.type(line);
        await shows(/│ > \S|│ {3}b/, 'the line in the box');
        await new Promise((r) => setTimeout(r, 80));
        const inWindow = tty.screen().split('\n').slice(-rows).some((row) => row.includes(`touch ran-${rows}-${jobs}-${lines} `));
        await tty.type(ENTER);
        await new Promise((r) => setTimeout(r, 500));
        const ran = existsSync(join(session.where().cwd, `ran-${rows}-${jobs}-${lines}`));
        if (!inWindow) assert.equal(ran, false, `at 80×${rows} with ${jobs} jobs, ${lines} rows: the first row is off the window, so it is not run:\n${windowOf(tty)}`);
        else if (lines === 1 && rows >= 6) assert.equal(ran, true, `at 80×${rows} with ${jobs} jobs a line of one row in sight runs:\n${windowOf(tty)}`);
        if (ran) assert.ok(inWindow, 'what ran was in the window');
      });
    }
  }
  // Exactly the rows the window gives: of seven, one under the frame, the status, the frame's edge — and four for the text.
  await onScreen({ columns: 80, rows: 7 }, async ({ tty, shows, session }) => {
    await tty.type(`!touch ran-exact # ${'b'.repeat(74 * 3 - 10)}`);
    await shows(/b +│\n╰/, 'four rows of it');
    assert.ok(tty.screen().split('\n').slice(-7).some((row) => row.includes('touch ran-exact')), 'its first row is the window\'s first');
    await tty.type(ENTER);
    await shows(/┃ !touch ran-exact/, 'run');
    assert.ok(existsSync(join(session.where().cwd, 'ran-exact')));
  });
});

test('a ! line that holds the mark of a byte that could not be read is not run, and the whole of a memory put in the scrollback is folded, not cut', async () => {
  await onScreen({}, async ({ tty, shows, session, sent }) => {
    await tty.type('!touch pwned-fffd�', ENTER);
    await shows(/nothing was run — this line holds a character that could not/, 'why');
    assert.deepEqual(made(session), []);
    assert.equal(sent.length, 0);
    await tty.type(CTRL_C, 'what is �?', ENTER);
    await shows(/⏺ ok/, 'in a message it is a character like another');
  });
  await onScreen({ columns: 20, rows: 12, hold: true }, async ({ tty, shows, events, finish }) => {
    await tty.type('go', ENTER);
    await shows(/Working…/, 'the turn at work');
    const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    events.emit('approve', { name: 'bash', server: 'memory', tool: 'keep', input: {}, memory: { id: 5, type: 'fact', text, from: 'the model saved it' }, resolve: () => {} });
    await shows(/Keep this/, 'the question');
    await new Promise((r) => setTimeout(r, 200));
    const above = tty.screen().slice(0, tty.screen().lastIndexOf('╭'));
    assert.ok(above.replace(/\s+/g, ' ').includes(text), `the whole of it above the panel:\n${above}`);
    assert.doesNotMatch(above.slice(above.indexOf('word0')), /…/, 'none of it cut');
    assert.deepEqual(tooWide(tty), []);
    finish();
  });
});
