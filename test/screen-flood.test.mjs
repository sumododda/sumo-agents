// A reply that arrives faster than the screen can be drawn: every word of it is on the screen, drawn a frame at a time
// and not a word at a time, and nothing but the chat is ever written into it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChat } from '../src/chat.mjs';
import { openDb } from '../src/db.mjs';
import { REPO_ROOT } from '../src/paths.mjs';
import { runUi } from '../src/ui.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';
import { fakeTty } from './fixtures/fake-tty.mjs';
import { HAS_PTY } from './helpers.mjs';

const ENTER = '\r';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** A program at a pseudo-terminal of its own, 80 by 24: all it wrote there comes out when it is done. */
const AT_PTY = `import fcntl, os, pty, select, struct, sys, termios, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
deadline = time.time() + 60
while time.time() < deadline:
    if select.select([fd], [], [], 0.05)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            chunk = b''
        sys.stdout.buffer.write(chunk)
    done, status = os.waitpid(pid, os.WNOHANG)
    if done:
        break
else:
    os.kill(pid, 9)
    status = os.waitpid(pid, 0)[1]
sys.exit(os.waitstatus_to_exitcode(status))
`;

/**
 * A chat on a fake terminal in the middle of a turn, its model held until the test is done. `frames()` is how many
 * times the screen has been written to; `reply()` is the words of the reply on it, as one line.
 */
async function replying(body) {
  await withHome(freshHome(), { SUMO_AGENTS_SPAWN_LOG: join(mkdtempSync(join(tmpdir(), 'sumo-agents-spawn-')), 'spawned.log') }, async () => {
    const db = openDb();
    let open;
    const held = new Promise((r) => (open = r));
    const send = async () => {
      await held;
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' };
    };
    const events = new EventEmitter();
    const cwd = mkdtempSync(join(tmpdir(), 'sumo-agents-screen-'));
    const session = createChat(db, { model: 'opus', effort: 'high', cwd, send, out: (t) => events.emit('text', t), watch: (e) => events.emit(e.type, e) });
    const tty = fakeTty({ columns: 80, rows: 100 });
    let written = 0;
    const write = tty.stdout.write;
    tty.stdout.write = (...args) => {
      written++;
      return write(...args);
    };
    // Nothing moves by itself: every frame counted is one the reply asked for.
    const ui = runUi({ session, events, stdin: tty.stdin, stdout: tty.stdout, messages: ['Working'], cwd, logo: [], debug: true, motion: false, notify: false });
    const shows = async (pattern, what) => {
      for (let i = 0; i < 300; i++) {
        if (pattern.test(tty.screen())) return;
        await pause(10);
      }
      assert.fail(`the screen never showed ${what}:\n${tty.screen()}`);
    };
    const reply = () => {
      const rows = tty.screen().split('\n').map((row) => row.trim());
      const from = rows.findIndex((row) => /^[┃>] go$/.test(row)) + 2;
      const to = rows.findIndex((row, i) => i >= from && /Working…/.test(row));
      return rows.slice(from, to).filter(Boolean).join(' ');
    };
    try {
      await shows(/opus · high/, 'the footer');
      await tty.type('go', ENTER);
      await shows(/Working…/, 'the working line');
      await body({ tty, events, shows, reply, frames: () => written });
    } finally {
      open();
      await tty.type('\x04');
      ui.unmount();
      db.close();
    }
  });
}

test('a reply whose words come a millisecond apart is drawn a frame at a time, not a word at a time: every word is on the screen in the order it came, the last one too', async () => {
  await replying(async ({ events, shows, reply, frames }) => {
    const words = Array.from({ length: 400 }, (_, i) => `w${i}`);
    const before = frames();
    for (const word of words) {
      events.emit('text', `${word} `);
      await pause(1);
    }
    events.emit('text', 'the-end');
    await shows(/the-end/, 'the last word of the reply');
    assert.equal(reply(), `⏺ ${words.join(' ')} the-end`);
    const drawn = frames() - before;
    assert.ok(drawn < words.length / 2, `${words.length} words were drawn in ${drawn} frames`);
  });
});

test('what the model thinks, told a millisecond apart, is drawn a frame at a time, and the thought on the screen is the last one told', async () => {
  await replying(async ({ events, shows, frames }) => {
    const before = frames();
    let thought = '';
    for (let i = 0; i < 400; i++) {
      thought += `t${i} `;
      events.emit('thinking', { text: thought });
      await pause(1);
    }
    events.emit('thinking', { text: 'the last thought' });
    await shows(/the last thought/, 'the last thought');
    const drawn = frames() - before;
    assert.ok(drawn < 200, `400 thoughts were drawn in ${drawn} frames`);
  });
});

test('a tool the model calls while its reply is still arriving is on the screen at once, under every word that came before it', async () => {
  await replying(async ({ tty, events }) => {
    events.emit('text', 'Reading it now');
    events.emit('tool', { call: { id: 't1', name: 'bash', input: { command: 'echo flood' } } });
    // No frame's wait: the row is drawn in the turn of the loop the call came in.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const screen = tty.screen();
    assert.match(screen, /Reading it now/);
    assert.match(screen, /echo flood/);
    assert.ok(screen.indexOf('Reading it now') < screen.indexOf('echo flood'), screen);
  });
});

test('at a real terminal a reply that floods in leaves nothing of React\'s on the screen: no "Maximum update depth exceeded" among its words', { skip: !HAS_PTY && 'no python3 pty here' }, async () => {
  const env = { ...process.env, SUMO_AGENTS_HOME: freshHome(), SUMO_AGENTS_SPAWN_LOG: join(mkdtempSync(join(tmpdir(), 'sumo-agents-spawn-')), 'spawned.log'), FLOOD_WORDS: '1500', FLOOD_GAP_MS: '1' };
  // As a person runs it: no CI variable to make Ink hold its frames back, no colour forced by the test runner.
  for (const name of ['CI', 'GITHUB_ACTIONS', 'FORCE_COLOR', 'NODE_ENV']) delete env[name];
  const child = spawn('python3', ['-I', '-c', AT_PTY, process.execPath, '--disable-warning=ExperimentalWarning', join(REPO_ROOT, 'test', 'fixtures', 'flood-chat.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk));
  const code = await new Promise((resolve) => child.on('exit', resolve));
  const shown = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  assert.equal(code, 0, shown.slice(-2000));
  assert.match(shown, /w1499/);
  assert.match(shown, /the-end/);
  const at = shown.indexOf('Maximum update depth exceeded');
  assert.equal(at, -1, `React wrote into the screen:\n${shown.slice(Math.max(0, at - 200), at + 300)}`);
});
