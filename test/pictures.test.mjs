// A picture in a file: viewed, it is shown to the model as a picture — and one the API would refuse is said, not sent.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { openDb } from '../src/db.mjs';
import { MAX_PICTURE_SIDE, pictureOf } from '../src/images.mjs';
import { converse, jobParams, PICTURES_MAX } from '../src/loop.mjs';
import { childEnv, runEditor } from '../src/tools.mjs';
import { styles, toolView } from '../src/tty.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const NOW = '2026-12-14T12:00:00.000Z';

/** The start of a PNG of a size: its signature and header chunk. Nothing here reads past them. */
const png = (width, height, more = 0) => {
  const head = Buffer.alloc(33 + more);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(head);
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
};
/** A JPEG whose frame header comes after an APP0 segment and a table, as a camera writes one. */
const jpeg = (width, height) => {
  const frame = Buffer.from('ffc0001108000000000301220002110103110100', 'hex');
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), Buffer.from('ffc4000400ff', 'hex'), frame]);
};
const gif = (width, height) => {
  const head = Buffer.alloc(13);
  head.write('GIF89a', 'latin1');
  head.writeUInt16LE(width, 6);
  head.writeUInt16LE(height, 8);
  return head;
};
/** The three ways a WebP says its size: lossy, lossless, and the extended header. */
const webp = (kind, width, height) => {
  const head = Buffer.alloc(32);
  head.write('RIFF', 0, 'latin1');
  head.write(`WEBP${kind}`, 8, 'latin1');
  if (kind === 'VP8 ') {
    head.writeUInt16LE(width, 26);
    head.writeUInt16LE(height, 28);
  } else if (kind === 'VP8L') {
    head[20] = 0x2f;
    head.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 21);
  } else {
    head.writeUIntLE(width - 1, 24, 3);
    head.writeUIntLE(height - 1, 27, 3);
  }
  return head;
};

const reply = (stop, content) => ({ stop_reason: stop, content, usage: { input_tokens: 100, output_tokens: 10 } });
const view = (id, path) => ({ type: 'tool_use', id, name: 'str_replace_based_edit_tool', input: { command: 'view', path } });
const picturesOf = (message) => message.content.flatMap((b) => (b.type === 'tool_result' && Array.isArray(b.content) ? b.content.filter((c) => c.type === 'image') : []));

test("a picture's kind and size are told from its bytes, whatever its name: PNG, JPEG, GIF and the three WebPs; other bytes are no picture", () => {
  assert.deepEqual(pictureOf(png(1645, 4017)), { mediaType: 'image/png', width: 1645, height: 4017, encoded: 44 });
  assert.deepEqual(pictureOf(jpeg(4032, 3024)), { mediaType: 'image/jpeg', width: 4032, height: 3024, encoded: 64 });
  assert.deepEqual(pictureOf(gif(320, 200)), { mediaType: 'image/gif', width: 320, height: 200, encoded: 20 });
  for (const kind of ['VP8 ', 'VP8L', 'VP8X']) assert.deepEqual(pictureOf(webp(kind, 1200, 630)), { mediaType: 'image/webp', width: 1200, height: 630, encoded: 44 }, kind);
  assert.equal(pictureOf(Buffer.from('%PDF-1.7\n')), null);
  assert.equal(pictureOf(Buffer.alloc(0)), null);
  // Cut off before its size: still a picture by its first bytes, of no size that can be read.
  assert.deepEqual(pictureOf(png(10, 10).subarray(0, 12)), { mediaType: 'image/png', width: 0, height: 0, encoded: 16 });
  assert.deepEqual(pictureOf(Buffer.from('ffd8ffe0', 'hex')), { mediaType: 'image/jpeg', width: 0, height: 0, encoded: 8 });
});

test('a picture viewed is handed on as a picture, with its kind and size in words; on the screen it is what it is, not a count of lines', () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-pictures-'));
  const ctx = { cwd: root, roots: [root] };
  const bytes = png(800, 600);
  writeFileSync(join(root, 'page.png'), bytes);
  const shown = runEditor({ command: 'view', path: 'page.png' }, ctx);
  assert.equal(shown.isError, false);
  assert.match(shown.content, /page\.png is a PNG picture, 800×600 px, 33 bytes — shown with this answer$/);
  assert.deepEqual(shown.images, [{ mediaType: 'image/png', data: bytes.toString('base64') }]);
  // The name does not make it one, and does not hide one.
  writeFileSync(join(root, 'render.out'), jpeg(640, 480));
  assert.equal(runEditor({ command: 'view', path: 'render.out' }, ctx).images[0].mediaType, 'image/jpeg');
  // On the screen: what it is, not a count of lines.
  const drawn = toolView(view('t1', 'page.png'), shown, { cwd: root, s: styles(false) });
  assert.equal(drawn.title, 'Read');
  assert.deepEqual(drawn.lines.map((l) => l.text), ['PNG picture, 800×600 px, 33 bytes']);
});

test('a picture the API would refuse is not sent: a side too long, one too big, one whose size cannot be read — each said with what to do', () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-pictures-'));
  const ctx = { cwd: root, roots: [root] };
  writeFileSync(join(root, 'tall.png'), png(1645, MAX_PICTURE_SIDE + 1));
  const tall = runEditor({ command: 'view', path: 'tall.png' }, ctx);
  assert.equal(tall.isError, true);
  assert.equal(tall.images, undefined);
  assert.match(tall.content, /tall\.png is a PNG picture of 1645×3001 px — not shown: a side over 3000 px/);
  assert.match(tall.content, /sips -Z 2576 /);
  writeFileSync(join(root, 'edge.png'), png(MAX_PICTURE_SIDE, MAX_PICTURE_SIDE));
  assert.equal(runEditor({ command: 'view', path: 'edge.png' }, ctx).isError, false);

  writeFileSync(join(root, 'big.png'), png(2000, 2000, 7_600_000));
  const big = runEditor({ command: 'view', path: 'big.png' }, ctx);
  assert.equal(big.isError, true);
  assert.equal(big.images, undefined);
  assert.match(big.content, /big\.png is a PNG picture of 10\.1 MB once encoded — not shown: the API takes 10 MB/);

  writeFileSync(join(root, 'cut.png'), png(10, 10).subarray(0, 12));
  const cut = runEditor({ command: 'view', path: 'cut.png' }, ctx);
  assert.equal(cut.isError, true);
  assert.match(cut.content, /cut\.png is a PNG picture whose size cannot be read — not shown/);

  // Any other binary is still said to be one.
  writeFileSync(join(root, 'blob.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d]));
  assert.match(runEditor({ command: 'view', path: 'blob.bin' }, ctx).content, /is a binary file \(8 bytes\) — not shown/);
});

test('the picture joins the conversation inside the answer to its call, after the words; past what a request takes, it is said and not sent', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const root = mkdtempSync(join(tmpdir(), 'sumo-agents-pictures-'));
      const bytes = png(800, 600);
      writeFileSync(join(root, 'page.png'), bytes);
      const params = jobParams({ job: { agent: 'worker', model: 'sonnet', effort: 'medium' }, text: 'the brief', system: 'rules' });
      const results = [];
      const send = async () => (params.messages.length === 1 ? reply('tool_use', [view('t1', 'page.png')]) : reply('end_turn', [{ type: 'text', text: 'seen' }]));
      const outcome = await converse(db, params, { send, ctx: { cwd: root, roots: [root], env: childEnv() }, ledger: { kind: 'worker' }, now: () => NOW, onResult: (_call, result) => results.push(result) });
      assert.equal(outcome.stop, 'end_turn');
      const [answer] = params.messages[2].content;
      assert.equal(answer.type, 'tool_result');
      assert.equal(answer.is_error, false);
      assert.deepEqual(answer.content.map((b) => b.type), ['text', 'image']);
      assert.match(answer.content[0].text, /page\.png is a PNG picture, 800×600 px/);
      assert.deepEqual(answer.content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } });
      // Whoever draws the answer is handed words, as for any other.
      assert.equal(typeof results[0].content, 'string');
      assert.equal(results[0].picture, true);
      assert.equal(results[0].images, undefined, 'never its bytes: megabytes kept with every row drawn');

      // A conversation already holding all the pictures a request's tool results may: the next one is said, not sent.
      const full = jobParams({ job: { agent: 'worker', model: 'sonnet', effort: 'medium' }, text: 'the brief', system: 'rules' });
      const one = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } };
      full.messages[0].content.push(...Array.from({ length: PICTURES_MAX }, () => one));
      const again = async () => (full.messages.length === 1 ? reply('tool_use', [view('t1', 'page.png')]) : reply('end_turn', [{ type: 'text', text: 'ok' }]));
      await converse(db, full, { send: again, ctx: { cwd: root, roots: [root], env: childEnv() }, ledger: { kind: 'worker' }, now: () => NOW });
      const [kept] = full.messages[2].content;
      assert.equal(typeof kept.content, 'string');
      assert.match(kept.content, new RegExp(`not shown after all: this conversation already holds ${PICTURES_MAX} pictures`));
    } finally {
      db.close();
    }
  });
});

test('a request the API refuses over a picture just viewed is sent again without it, once, the model told why; history before it is not touched', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const root = mkdtempSync(join(tmpdir(), 'sumo-agents-pictures-'));
      writeFileSync(join(root, 'page.png'), png(800, 600));
      const params = jobParams({ job: { agent: 'worker', model: 'sonnet', effort: 'medium' }, text: 'the brief', system: 'rules' });
      const refusal = Anthropic.APIError.generate(400, { type: 'error', error: { type: 'invalid_request_error', message: 'messages.2.content.0.tool_result.content.1.image.source.base64: Could not process image' } }, undefined, new Headers());
      const sent = [];
      const send = async (p) => {
        sent.push(p.messages.length === 3 ? picturesOf(p.messages[2]).length : null);
        if (p.messages.length === 1) return reply('tool_use', [view('t1', 'page.png')]);
        if (picturesOf(p.messages[2]).length > 0) throw refusal;
        return reply('end_turn', [{ type: 'text', text: 'went on' }]);
      };
      const outcome = await converse(db, params, { send, ctx: { cwd: root, roots: [root], env: childEnv() }, ledger: { kind: 'worker' }, now: () => NOW });
      assert.equal(outcome.stop, 'end_turn');
      assert.deepEqual(sent, [null, 1, 0], 'refused with the picture, sent once more without it');
      const [answer] = params.messages[2].content;
      assert.deepEqual(answer.content.map((b) => b.type), ['text', 'text']);
      assert.match(answer.content[1].text, /the API refused this picture, so it is not shown: .*Could not process image/);

      // A refusal that is not about a picture, or with no picture in the round, ends the run as it always did.
      const plain = jobParams({ job: { agent: 'worker', model: 'sonnet', effort: 'medium' }, text: 'the brief', system: 'rules' });
      const failed = await converse(db, plain, { send: async () => { throw refusal; }, ctx: { cwd: root, roots: [root], env: childEnv() }, ledger: { kind: 'worker' }, now: () => NOW });
      assert.equal(failed.stop, 'error');
    } finally {
      db.close();
    }
  });
});
