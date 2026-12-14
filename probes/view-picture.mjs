#!/usr/bin/env node
// A picture in a file, viewed by the model, live: the editor's `view` of a PNG made here — its left half red, its right
// half blue — goes to the API inside the answer to the call, as sumo's loop sends it, and the model is asked what it
// shows. Passes when the model viewed the file and its reply names both colours: words alone could not tell it them.
//   set -a; source ~/.sumo-agents/eval.env; set +a; node probes/view-picture.mjs            → on haiku, two requests (under a cent)
//   node probes/view-picture.mjs --model sonnet                                              → on another model
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { paramsFor, sendToApi, withPictures } from '../src/loop.mjs';
import { EDITOR_TOOL, runEditor } from '../src/tools.mjs';
import { leaveNothing } from './throwaway.mjs';

const named = process.argv.indexOf('--model');
const model = named === -1 ? 'haiku' : process.argv[named + 1];

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const framed = Buffer.alloc(body.length + 8);
  framed.writeUInt32BE(data.length, 0);
  body.copy(framed, 4);
  framed.writeUInt32BE(crc32(body), body.length + 4);
  return framed;
};
/** A PNG of `side` pixels square, plain RGB: red to the left of the middle, blue to the right. */
const twoColours = (side) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: side }, (_, x) => Buffer.from(x < side / 2 ? [220, 20, 20] : [20, 40, 220]))]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: side }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
};

const root = mkdtempSync(join(tmpdir(), 'sumo-probe-picture-'));
try {
  const path = join(root, 'two.png');
  writeFileSync(path, twoColours(256));
  const params = paramsFor({ model, effort: 'low', tools: [EDITOR_TOOL], system: 'Answer briefly.', text: `View the file ${path} with your editor tool, then say in one line which colour is on its left and which on its right.` });
  const first = await sendToApi(params, {});
  const call = first.content.find((b) => b.type === 'tool_use');
  if (!call) throw new Error(`the model did not view the file: ${first.content.find((b) => b.type === 'text')?.text ?? first.stop_reason}`);
  const out = runEditor(call.input, { cwd: root, roots: [root] });
  console.log(`view: ${out.content}`);
  const answer = { type: 'tool_result', tool_use_id: call.id, content: out.content, is_error: Boolean(out.isError) };
  params.messages.push({ role: 'assistant', content: first.content }, { role: 'user', content: withPictures([answer], new Map(out.images ? [[call.id, out.images]] : []), params.messages) });
  const second = await sendToApi(params, {});
  const said = second.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
  console.log(`${model}: ${said}`);
  console.log(`in ${second.usage?.input_tokens ?? '?'} tokens read, ${second.usage?.output_tokens ?? '?'} written`);
  const saw = /\bred\b[\s\S]*\bblue\b/i.test(said);
  console.log(saw ? 'passed: it saw the picture' : 'FAILED: the reply does not name red, then blue');
  if (!saw) process.exitCode = 1;
} catch (cause) {
  console.log(`failed — ${cause.message}`);
  process.exitCode = 1;
} finally {
  leaveNothing(root);
}
