// A job's Herdr tab does not outlive the job: the closes that could be missed.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeTab, openWatchTab } from '../src/herdr.mjs';
import { sandbox } from './helpers.mjs';

/** A `herdr` on the PATH that writes down what it was asked, one call a line, and answers as Herdr does. */
function fakeHerdr(s) {
  const bin = join(s.root, 'bin');
  const log = join(s.root, 'herdr.log');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'herdr'), `#!/bin/sh\necho "$@" >> '${log}'\necho '{"result":{"type":"ok"}}'\n`);
  chmodSync(join(bin, 'herdr'), 0o755);
  return { env: { PATH: `${bin}:${process.env.PATH}`, SUMO_JOB_TAB: '1', HERDR_TAB_ID: 'w9:t9', HERDR_PANE_ID: 'w9:p9' }, asked: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) };
}

test("a watcher that ends before its run does — a job this home does not know, one nobody started, one already over — still closes the tab sumo opened for it", () => {
  const s = sandbox();
  s.routerWillSay('sonnet', 'medium');
  const herdr = fakeHerdr(s);
  // The home the watcher was started on knows no such job: a chat on another home, or one that is gone.
  const unknown = s.sumo(['job', 'watch', '41'], { extraEnv: herdr.env });
  assert.equal(unknown.code, 1);
  assert.deepEqual(herdr.asked(), ['tab close w9:t9']);

  // A job made and never run: the watcher gives up, and its tab goes with it.
  s.addProject('proj');
  assert.equal(s.sumo(['job', 'new', '--project', 'proj', '--title', 'look', '--agent', 'scout'], { input: '## Goal\nLook.\n## Check\nnone\n' }).code, 0);
  const idle = s.sumo(['job', 'watch', '1'], { extraEnv: herdr.env });
  assert.match(idle.err, /j1 has not started/);
  assert.deepEqual(herdr.asked(), ['tab close w9:t9', 'tab close w9:t9']);

  // One already over.
  s.sumo(['job', 'abandon', '1']);
  assert.match(s.sumo(['job', 'watch', '1'], { extraEnv: herdr.env }).out, /j1 is abandoned — nothing is running/);
  assert.equal(herdr.asked().length, 3);

  // A terminal the user opened themselves is theirs: nothing is closed.
  s.sumo(['job', 'watch', '41'], { extraEnv: { ...herdr.env, SUMO_JOB_TAB: '' } });
  assert.equal(herdr.asked().length, 3);
});

test('a close Herdr did not take is asked again; a tab already gone is no matter; a tab made without its pane is closed, not left', () => {
  const calls = [];
  const answers = [{ error: Object.assign(new Error('spawnSync herdr ETIMEDOUT'), { code: 'ETIMEDOUT' }) }, { status: 1, stderr: '{"error":{"code":"busy"}}' }, { status: 0, stdout: '{"result":{"type":"ok"}}' }];
  const busy = (args) => calls.push(args) && answers.shift();
  assert.equal(closeTab(busy, 'w2:t1'), true);
  assert.deepEqual(calls, [['tab', 'close', 'w2:t1'], ['tab', 'close', 'w2:t1'], ['tab', 'close', 'w2:t1']]);

  const gone = [];
  assert.equal(closeTab((args) => gone.push(args) && { status: 1, stderr: '{"error":{"code":"tab_not_found"}}' }, 'w2:t2'), true);
  assert.equal(gone.length, 1, 'gone is closed: not asked again');

  const never = [];
  assert.equal(closeTab((args) => never.push(args) && { status: 1, stderr: 'no server' }, 'w2:t3'), false);
  assert.equal(never.length, 3, 'and not for ever');

  const made = [];
  const herdr = (args) => {
    made.push(args);
    return args[1] === 'create' ? { status: 0, stdout: JSON.stringify({ result: { tab: { tab_id: 'w2:t7' } } }) } : { status: 0, stdout: '{"result":{"type":"ok"}}' };
  };
  assert.throws(() => openWatchTab(herdr, { job: { id: 3, agent: 'scout', title: 'look' }, project: { path: '/tmp' }, env: {} }), /without a pane and tab id/);
  assert.deepEqual(made.at(-1), ['tab', 'close', 'w2:t7']);
});
