// The chat screen at the terminal this program was started at, its model a stand-in that says FLOOD_WORDS words
// FLOOD_GAP_MS apart: "go" is typed for it, the reply floods in, and it leaves. What the terminal was sent is the test's to read.
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChat } from '../../src/chat.mjs';
import { openDb } from '../../src/db.mjs';
import { runUi } from '../../src/ui.mjs';
import { fakeTty } from './fake-tty.mjs';

const words = Number(process.env.FLOOD_WORDS);
const gap = Number(process.env.FLOOD_GAP_MS);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

const db = openDb();
let said;
const flooded = new Promise((r) => (said = r));
// One paragraph, so the reply grows a row at a time and never stops to measure a finished block.
const send = async (_params, { onText } = {}) => {
  let text = '';
  for (let i = 0; i < words; i++) {
    const chunk = `w${i} `;
    text += chunk;
    onText?.(chunk);
    await pause(gap);
  }
  onText?.('the-end');
  said();
  return { stop_reason: 'end_turn', content: [{ type: 'text', text: `${text}the-end` }], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' };
};
const events = new EventEmitter();
const cwd = mkdtempSync(join(tmpdir(), 'sumo-agents-flood-'));
const session = createChat(db, { model: 'opus', effort: 'high', cwd, send, out: (t) => events.emit('text', t), watch: (e) => events.emit(e.type, e) });
// The keys are this program's own; the screen is the real terminal's.
const keys = fakeTty();
const ui = runUi({ session, events, stdin: keys.stdin, messages: ['Working'], cwd, logo: [], notify: false, progress: false });
// Ink asks the terminal about its keyboard first, and keeps what is typed while it waits.
await pause(500);
await keys.type('go', '\r');
await flooded;
await pause(500);
ui.unmount();
db.close();
process.exit(0);
