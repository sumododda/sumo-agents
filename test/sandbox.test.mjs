// The model's shell: the OS sandbox around it, the limit on a command gone quiet, and commands left in the background.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { openDb } from '../src/db.mjs';
import { runJob, sandboxOn } from '../src/loop.mjs';
import { paths, REPO_ROOT } from '../src/paths.mjs';
import { addProject } from '../src/projects.mjs';
import { gitRemote } from '../src/scan.mjs';
import { blockedWrite, guardedPlaces, guardedWhy, openedPatterns, ownGit, sandboxWrap, unsandboxable, writablePlaces } from '../src/sandbox.mjs';
import { askedLimit, backgrounded, childEnv, killGroup, runBash, runEditor } from '../src/tools.mjs';
import { changesSince, snapshot } from '../src/verify.mjs';
import { treeDiff } from '../src/worktree.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';
import { quickest, sandbox as throwaway } from './helpers.mjs';

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const settled = async (check) => {
  for (const end = Date.now() + 10_000; Date.now() < end && !check(); ) await new Promise((r) => setTimeout(r, 20));
  return check();
};
const env = childEnv({ PATH: process.env.PATH });

/** A place outside every root and every temporary folder — only the checkout itself is one — gone when the tests are. */
const scratch = mkdtempSync(join(REPO_ROOT, '.sandbox-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
const inTmp = [tmpdir(), '/private/tmp'].filter(existsSync).map((t) => realpathSync(t)).some((t) => realpathSync(scratch).startsWith(`${t}/`));
/** Why a test of the sandbox itself cannot run here, or false. */
const noSandbox = unsandboxable() ?? (inTmp ? 'the checkout is in a temporary folder, which the sandbox lets anyone write to' : false);

test('where there is no sandbox, why is said; what it allows is each place once, by its real path; the profile names none of them', () => {
  assert.match(unsandboxable({ platform: 'linux' }), /only on macOS/);
  assert.match(unsandboxable({ platform: 'darwin', exec: join(scratch, 'no-such-sandbox-exec') }), /is missing/);

  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-places-'));
  const home = join(root, 'home');
  mkdirSync(join(home, '.npm'), { recursive: true });
  const places = writablePlaces([root, join(root, '.'), join(root, 'missing')], { home, tmp: tmpdir(), sumo: join(root, 'sumo') });
  assert.equal(places.filter((p) => p === realpathSync(root)).length, 1, 'a root given twice is allowed once');
  assert.ok(places.includes(realpathSync(join(home, '.npm'))), 'a cache that exists is writable');
  assert.ok(!places.some((p) => p.endsWith('/.cache') || p.endsWith('/missing') || p.endsWith('/sumo')), 'one that does not is not named');
  assert.ok(places.includes(realpathSync(tmpdir())));

  // A worktree commits into the main checkout's git directory, outside it.
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'ignore' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  git('worktree', 'add', '-q', join(root, 'tree'));
  assert.ok(writablePlaces([join(root, 'tree')], { home, sumo: home }).includes(realpathSync(join(repo, '.git'))));
  assert.ok(!writablePlaces([repo], { home, sumo: home }).includes(realpathSync(join(repo, '.git'))), 'a git directory inside the root is the root\'s already');

  const wrap = sandboxWrap(['/a/b', '/c']);
  assert.deepEqual([wrap[0], wrap.at(-3), wrap.at(-2), wrap.at(-1)], ['/usr/bin/sandbox-exec', '-DW0=/a/b', '-DW1=/c', '--']);
  assert.match(wrap[2], /\(deny file-write\*\)/);
  assert.ok(!wrap[2].includes('/a/b'), 'paths go in as parameters, never into the profile');
  assert.ok(blockedWrite('rm: x: Operation not permitted') && blockedWrite("EPERM: operation not permitted, unlink 'x'") && blockedWrite('touch: x: Read-only file system'));
  assert.ok(!blockedWrite('No such file or directory'));
});

test('a folder opened for the session that is not there yet is writable all the same, by where it will be, and guarded by shape like any other', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sumo-agents-opened-')));
  const link = join(root, 'link');
  mkdirSync(join(root, 'real'));
  symlinkSync(join(root, 'real'), link);
  // Opened before the command that makes it has run: `mkdir ~/app`, answered with the folder.
  const opened = new Set([join(root, 'app'), join(link, 'deep', 'er')]);
  const places = writablePlaces([], { home: join(root, 'home'), opened });
  assert.ok(places.includes(join(root, 'app')), 'left out, the yes opened nothing');
  assert.ok(places.includes(join(root, 'real', 'deep', 'er')), 'through a link above it, by the real path the sandbox will see');
  const patterns = openedPatterns(opened).map((p) => new RegExp(p));
  for (const kept of ['app/.git', 'app/.git/hooks/pre-commit', 'app/sub/.git/config', 'app/.envrc', 'app/pkg/.vscode/tasks.json', 'real/deep/er/.git']) {
    assert.ok(patterns.some((p) => p.test(join(root, kept))), `${kept} stays read-only`);
  }
  assert.ok(!patterns.some((p) => p.test(join(root, 'app', 'src', 'main.js'))));
  const wrap = sandboxWrap(places, { patterns: openedPatterns(opened) });
  assert.ok(wrap.includes(`-DW${places.indexOf(join(root, 'app'))}=${join(root, 'app')}`), 'and the profile is handed it');
});

test('the sandbox is on unless the user turns it off, and shell.sandbox is on or off only', () => {
  const s = throwaway();
  assert.match(s.sumo(['config', 'shell.sandbox']).out, /shell\.sandbox = on/);
  assert.equal(s.sql((db) => sandboxOn(db)), true);
  assert.match(s.page(['config', 'shell.sandbox', 'maybe']).err, /shell\.sandbox is on or off/);
  assert.match(s.page(['config', 'shell.sandbox', 'off']).out, /shell\.sandbox = off/);
  // Read once a process: the change takes at the next start (test/shell-hardening.test.mjs).
  assert.equal(s.sql((db) => sandboxOn(db)), true);
  assert.match(s.sumo(['config', 'shell.sandbox', 'on'], { extraEnv: { SUMO_TOOL: '1' } }).err, /Refused: the model's shell does not change/, 'not from the model\'s own shell');
});

test('turning the sandbox off says plainly what that means; turning it on says nothing more', () => {
  const s = throwaway();
  const off = s.page(['config', 'shell.sandbox', 'off']);
  assert.equal(off.code, 0, off.err);
  assert.deepEqual(off.out.split('\n').slice(0, 2), ['shell.sandbox = off', "warning: the model's shell is no longer held to the project — its commands can write anywhere you can"]);
  assert.match(off.out, /takes effect in chats/);
  assert.doesNotMatch(s.page(['config', 'shell.sandbox', 'on']).out, /warning/);
  assert.doesNotMatch(s.page(['config', 'shell.network', 'off']).out, /warning/);
});

// The first command of this file: the note is said once a process, so it is the first result that carries it.
test('where there is no sandbox, the first command of a process says it ran without one, and no later one does', { skip: unsandboxable() === null && 'there is a sandbox here' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-unsandboxed-'));
  const ctx = { cwd: root, roots: [root], env };
  assert.match((await runBash({ command: 'echo one' }, ctx)).content, /^one\n\(the shell is not sandboxed: .+ — a command can write wherever the user can\)$/);
  assert.deepEqual(await runBash({ command: 'echo two' }, ctx), { content: 'two', isError: false });
});

test('the guarded files — read later by the shell, a tool or an editor — are kept from the sandboxed shell as git\'s hooks are, in the project and the home; a directory the user opened is writable', { skip: noSandbox }, async () => {
  const root = join(scratch, 'guarded-project');
  const opened = join(scratch, 'opened');
  mkdirSync(root);
  mkdirSync(opened);
  writeFileSync(join(root, '.envrc'), 'export A=1\n');
  mkdirSync(join(root, '.vscode'));
  writeFileSync(join(root, '.vscode', 'settings.json'), '{}\n');
  writeFileSync(join(root, 'plain.txt'), 'x\n');
  assert.equal(guardedWhy(join(root, '.vscode', 'settings.json'), { roots: [root] }), 'your editor reads it');
  assert.equal(guardedWhy(join(root, 'packages', 'app', '.vscode', 'settings.json'), { roots: [root] }), null, 'only directly under the project or the home');
  assert.equal(guardedWhy(join(root, 'plain.txt'), { roots: [root] }), null);
  // Credentials other programs trust, in the home; and any repository's git directory, however deep and however spelled.
  const home = join(scratch, 'a-home');
  assert.equal(guardedWhy(join(home, '.ssh', 'authorized_keys'), { roots: [root], home }), 'it holds credentials other programs trust');
  assert.equal(guardedWhy(join(home, '.aws', 'config'), { roots: [root], home }), 'it holds credentials other programs trust');
  assert.equal(guardedWhy(join(home, 'code', 'other', '.git', 'hooks', 'pre-commit'), { roots: [root], home }), 'git runs what is in it, outside the sandbox');
  assert.equal(guardedWhy(join(home, 'code', 'other', '.GIT', 'config'), { roots: [root], home }), 'git runs what is in it, outside the sandbox');
  assert.equal(guardedWhy(join(home, 'code', 'other', 'src', 'git.js'), { roots: [root], home }), null);
  const places = guardedPlaces([root], { home: join(scratch, 'nohome'), sumo: join(scratch, 'nosumo'), env: { PATH: '' } });
  assert.deepEqual(
    places.filter((place) => place.startsWith(`${join(scratch, 'nosumo')}/`)),
    [...['memory.db', 'memory.db-wal', 'memory.db-shm', 'mcp.json', 'bin', 'models', 'eval.env', 'scribe.lock', 'dream.lock', 'logs', 'backups', 'history', 'scorecard.json', 'adopt', 'cursor'].map((n) => join(scratch, 'nosumo', n))],
    "sumo's own by name, whether or not they are there",
  );
  // Every guarded name directly under the project, there or not: a file the shell made would be read later all the same.
  for (const name of ['.envrc', '.vscode', '.npmrc', '.claude', '.mcp.json', 'lefthook.yml']) assert.ok(places.includes(join(root, name)), name);
  // A lock naming a live process stops every memory pass; a saved session is picked up again as the conversation itself.
  assert.equal(guardedWhy(join(scratch, 'nosumo', 'scribe.lock'), { roots: [root], home, sumo: join(scratch, 'nosumo') }), "it is sumo's own: its memory, settings or program");
  assert.equal(guardedWhy(join(scratch, 'nosumo', 'logs', 'sessions', 'x.state.json'), { roots: [root], home, sumo: join(scratch, 'nosumo') }), "it is sumo's own: its memory, settings or program");
  // The logs hold each turn's /undo too, which sumo writes back wherever it says: all of them are sumo's.
  assert.equal(guardedWhy(join(scratch, 'nosumo', 'logs', 'undo', 's', '1', 'manifest.json'), { roots: [root], home, sumo: join(scratch, 'nosumo') }), "it is sumo's own: its memory, settings or program");
  // What the chat reads back as which of the user's lines were sent: a line the shell added there would be taken as theirs.
  assert.equal(guardedWhy(join(scratch, 'nosumo', 'scratch', 'notes.txt'), { roots: [root], home, sumo: join(scratch, 'nosumo') }), null, 'a scratch chore is not');
  // Programs' own setup in the home, and anything on the PATH; a project's bin folder is the project's.
  for (const [rel, why] of [
    ['.gitconfig', 'git reads it, and runs what it names'],
    ['.config/git/config', 'git reads it, and runs what it names'],
    ['Library/LaunchAgents/evil.plist', 'macOS runs it when you log in'],
    ['.local/bin/git', 'a program there runs as a command'],
    ['.config/nvim/init.lua', 'a program you use reads it when it starts'],
  ]) assert.equal(guardedWhy(join(home, rel), { roots: [root], home, env: { PATH: '' } }), why, rel);
  assert.equal(guardedWhy(join(home, '.config', 'app', 'config.toml'), { roots: [root], home, env: { PATH: '' } }), null, "another program's config is an ordinary file");
  assert.equal(guardedWhy(join(root, 'bin', 'run.mjs'), { roots: [root], home, env: { PATH: '' } }), null, "a project's bin is the project's");
  assert.equal(guardedWhy('/opt/tools/bin/deploy', { roots: [root], home, env: { PATH: '/usr/bin:/opt/tools/bin' } }), 'it is on your PATH: a program there runs as a command');
  const ctx = { cwd: root, roots: [root], env, sandbox: true, opened: new Set([opened]) };
  for (const command of ['echo x >> .envrc', 'echo x > .vscode/settings.json', 'rm -r .vscode', 'echo x > .npmrc', 'echo x > .NPMRC', 'mkdir -p .claude && echo {} > .claude/settings.json', 'echo {} > .mcp.json', 'echo x > lefthook.yml']) {
    const out = await runBash({ command }, ctx);
    assert.equal(out.isError, true, command);
    assert.match(out.content, /operation not permitted/i, command);
  }
  assert.equal(readFileSync(join(root, '.envrc'), 'utf8'), 'export A=1\n');
  assert.deepEqual(['.npmrc', '.claude', '.mcp.json', 'lefthook.yml'].filter((name) => existsSync(join(root, name))), [], 'a guarded name not there yet is not made either');
  assert.deepEqual(await runBash({ command: `echo y > plain.txt && echo z > ${opened}/made.txt && echo ok` }, ctx), { content: 'ok', isError: false });
  assert.equal(readFileSync(join(opened, 'made.txt'), 'utf8'), 'z\n');
});

test('a sandboxed command writes in the project and the temporary folders and nowhere else — what the guard lets through too — and says where it may write', { skip: noSandbox }, async () => {
  const root = join(scratch, 'project');
  const outside = join(scratch, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'kept');
  const ctx = { cwd: root, roots: [root], env, sandbox: true };

  assert.deepEqual(await runBash({ command: 'echo made > made.txt && mktemp > /dev/null && echo ok' }, ctx), { content: 'ok', isError: false });
  assert.equal(readFileSync(join(root, 'made.txt'), 'utf8'), 'made\n');

  // BSD find says so and exits 0 all the same: nothing is gone, and the refusal — of a path the sandbox does keep from the
  // shell — is said as the sandbox's, so somebody there is asked, where the exit status alone would have passed it as done.
  const found = await runBash({ command: `find ${outside} -mindepth 1 -delete` }, ctx);
  assert.match(found.content, /Operation not permitted\n\(the sandbox blocked a write outside the project/);
  assert.equal(found.isError, true);
  assert.equal(existsSync(join(outside, 'keep.txt')), true);
  for (const command of [
    `echo x > ${outside}/new.txt`,
    `mv ${outside}/keep.txt ${root}/`,
    `${JSON.stringify(process.execPath)} -e "require('fs').rmSync(${JSON.stringify(outside).replaceAll('"', "'")}, { recursive: true })"`,
  ]) {
    const out = await runBash({ command }, ctx);
    assert.equal(out.isError, true, command);
    assert.match(out.content, /operation not permitted/i, command);
    assert.match(out.content, /\(the sandbox blocked a write outside the project — only these can be written: /, command);
    assert.ok(out.content.includes(realpathSync(root)), 'the writable places are named');
    assert.match(out.content, /\(nobody is here to allow it outside the sandbox: report it, with the command, so the user can run it themselves\)$/);
  }
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'kept', 'nothing outside was touched');
  assert.equal(existsSync(join(outside, 'new.txt')), false);

  // With somebody there, it is put to them: the exact command, once; a no keeps it blocked, a yes runs it again outside.
  const asked = [];
  const answering = (answer) => async (ask) => {
    asked.push(ask);
    return answer;
  };
  const write = `echo x > ${outside}/allowed.txt && echo wrote`;
  const declined = await runBash({ command: write }, { ...ctx, approve: answering('no') });
  assert.match(declined.content, /\(the user declined running it outside the sandbox: do not run it again; carry on another way, or ask the user\)$/);
  assert.equal(existsSync(join(outside, 'allowed.txt')), false);
  // The screen is told in a line, not shown the paths and the instructions the model is given.
  assert.match(declined.shown, /\ndeclined: the sandbox kept it from writing outside the project, and it was not run outside it$/);
  assert.doesNotMatch(declined.shown, /only these can be written|do not run it again/);
  assert.deepEqual(asked.map((a) => a.input), [{ command: write }]);
  assert.match(asked[0].blocked, /Operation not permitted|Read-only file system/, 'the question carries what the sandbox refused');
  const allowed = await runBash({ command: write }, { ...ctx, approve: answering('once') });
  assert.deepEqual(allowed, { content: '(the sandbox blocked a write outside the project; the user let it run again outside the sandbox; the whole line ran again from its start, so any part of it that had already worked ran twice — check for that)\nwrote', isError: false });
  assert.equal(readFileSync(join(outside, 'allowed.txt'), 'utf8'), 'x\n');

  // Turned off, it writes wherever the user can.
  assert.deepEqual(await runBash({ command: `echo x > ${outside}/new.txt && echo wrote` }, { ...ctx, sandbox: false }), { content: 'wrote', isError: false });
  assert.equal(existsSync(join(outside, 'new.txt')), true);
});

test('a stop still reaches everything a sandboxed command started, and so does its time limit', { skip: noSandbox }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-sandbox-kill-'));
  const ctx = { cwd: root, roots: [root], env, sandbox: true };
  const stop = new AbortController();
  const began = Date.now();
  const waiting = runBash({ command: 'sleep 30 & echo $! > child.pid; wait' }, ctx, { signal: stop.signal });
  assert.equal(await settled(() => existsSync(join(root, 'child.pid')) && readFileSync(join(root, 'child.pid'), 'utf8').trim() !== ''), true);
  const child = Number(readFileSync(join(root, 'child.pid'), 'utf8'));
  stop.abort();
  assert.match((await waiting).content, /interrupted by the user/);
  assert.ok(Date.now() - began < 5000, 'the sleep was killed, not waited for');
  assert.equal(await settled(() => !alive(child)), true, 'the sleep the shell started is gone too');

  const late = await runBash({ command: 'sleep 30 & echo $! > late.pid; wait' }, ctx, { timeoutMs: 400 });
  assert.match(late.content, /\(stopped: it ran past 0\.4 seconds — to give it longer, run it again as `timeout 1200 sleep 30 & echo \$! > late\.pid; wait` [^\n]+\)$/);
  assert.equal(await settled(() => !alive(Number(readFileSync(join(root, 'late.pid'), 'utf8')))), true);
});

test('a command that prints nothing for too long is stopped, with the way to wait longer; one that keeps talking is not, nor are the checks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-quiet-'));
  const ctx = { cwd: root, roots: [root], env };
  const quiet = await runBash({ command: 'echo begun; sleep 5' }, ctx, { idleMs: 300 });
  assert.equal(quiet.isError, true);
  assert.equal(quiet.content, 'begun\n(stopped: it printed nothing for 0.3 seconds — to wait longer, run it again as `timeout 600 echo begun; sleep 5` (`timeout N` in front gives one command N seconds to run and to stay silent, 1800 at most), or in the background with a trailing `&` and read its log)');
  assert.deepEqual(await runBash({ command: 'for i in 1 2 3 4 5 6; do echo $i; sleep 0.15; done' }, ctx, { idleMs: 500 }), { content: '1\n2\n3\n4\n5\n6', isError: false }, 'each line starts the wait again');

  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'sumo'), '#!/bin/sh\nsleep 1\necho "j1 would be accepted as DONE"\n', { mode: 0o755 });
  const checks = { ...ctx, env: childEnv({ PATH: `${bin}:${process.env.PATH}` }) };
  assert.deepEqual(await runBash({ command: 'sumo job verify 1' }, checks, { idleMs: 300 }), { content: 'j1 would be accepted as DONE', isError: false }, 'a check is silent while it works');
});

test('`timeout N` sets both limits, at most half an hour; without a timeout on the PATH the prefix is taken off and the limit kept here', async () => {
  assert.deepEqual(askedLimit('timeout 90 npm test', ''), { ms: 90_000, command: 'npm test' });
  assert.deepEqual(askedLimit('timeout 2m make', ''), { ms: 120_000, command: 'make' });
  assert.deepEqual(askedLimit('timeout 99999 make', ''), { ms: 1_800_000, command: 'make', over: 99_999 }, 'held to the most, and what was asked kept to say so');
  assert.deepEqual(askedLimit('timeout 30m make', ''), { ms: 1_800_000, command: 'make' });
  assert.equal(askedLimit('make', ''), null);
  assert.equal(askedLimit('timeout -k 5 60 make', ''), null, 'flags are left to the binary, if there is one');

  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-timeout-'));
  const none = join(root, 'none');
  mkdirSync(none);
  const ctx = { cwd: root, roots: [root], env: childEnv({ PATH: `${none}:/usr/bin:/bin` }) };
  if (!existsSync('/usr/bin/timeout') && !existsSync('/bin/timeout')) {
    assert.deepEqual(await runBash({ command: 'timeout 5 echo hi' }, ctx), { content: 'hi', isError: false });
    const began = Date.now();
    const late = await runBash({ command: 'timeout 1 sleep 5' }, ctx, { idleMs: 300 });
    assert.match(late.content, /^\n\(stopped: it ran past 1 second — to give it longer, run it again as `timeout 1200 sleep 5` /, 'the asked limit, not the shorter silence');
    assert.ok(Date.now() - began < 3000);
  }
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'timeout'), '#!/bin/sh\necho "timeout was given: $*"\n', { mode: 0o755 });
  assert.deepEqual(await runBash({ command: 'timeout 5 echo hi' }, { ...ctx, env: childEnv({ PATH: `${bin}:/usr/bin:/bin` }) }), { content: 'timeout was given: 5 echo hi', isError: false }, 'one on the PATH is used');
});

test('only a lone & at the very end, outside quotes and comments, puts a command in the background', () => {
  assert.equal(backgrounded('npm run dev &'), 'npm run dev');
  assert.equal(backgrounded('npm run dev > dev.log 2>&1 &  '), 'npm run dev > dev.log 2>&1');
  assert.equal(backgrounded("echo 'it is ready' &"), "echo 'it is ready'");
  for (const no of ['make && make test', 'make &&', 'echo "a &"', "echo 'b &'", 'echo hi # later &', 'cmd |&', 'cmd 2>&', 'echo \\&', 'a &\nb &', 'cat <<EOF &\nx\nEOF', '&', 'echo "unclosed &']) {
    assert.equal(backgrounded(no), null, no);
  }
});

test('a command in the background answers at once with its pid and its log, runs in its own group, and goes when the process does', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-background-'));
  const spill = join(root, 'output');
  const ctx = { cwd: root, roots: [root], env, spill, background: new Set() };
  const began = Date.now();
  const out = await runBash({ command: 'echo serving; sleep 30 &' }, ctx);
  assert.ok(Date.now() - began < 2000, 'it did not wait');
  assert.equal(out.isError, false);
  const pid = Number(/^started in the background \(pid (\d+)\)/.exec(out.content)?.[1]);
  const log = /its output goes to (\S+) — read it with `tail -n 50 \1`\. It is stopped when the job or the chat that started it ends\.$/.exec(out.content)?.[1];
  assert.ok(pid > 0 && log?.startsWith(`${spill}/`), out.content);
  assert.equal(await settled(() => readFileSync(log, 'utf8') === 'serving\n'), true, 'what it prints goes to the log');
  assert.ok(alive(pid) && ctx.background.has(pid));
  killGroup(pid);
  assert.equal(await settled(() => !alive(pid) && !ctx.background.has(pid)), true, 'its group is its own, and one that ended is let go');

  // This process ending, however it ends, takes it along.
  const host = `
    const { runBash } = await import(${JSON.stringify(new URL('../src/tools.mjs', import.meta.url).href)});
    const out = await runBash({ command: 'sleep 30 &' }, { cwd: ${JSON.stringify(root)}, roots: [${JSON.stringify(root)}], env: process.env, spill: ${JSON.stringify(spill)} });
    console.log(/pid (\\d+)/.exec(out.content)[1]);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', host], { stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (chunk) => (said += chunk));
  await new Promise((r) => child.on('close', r));
  const left = Number(said.trim());
  assert.ok(left > 0, said);
  assert.equal(await settled(() => !alive(left)), true, 'the background command went with the process that started it');
});

test('a command in the background is sandboxed too', { skip: noSandbox }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-background-sandbox-'));
  const outside = mkdtempSync(join(scratch, 'outside-'));
  const out = await runBash({ command: `echo x > ${outside}/bg.txt &` }, { cwd: root, roots: [root], env, spill: join(root, 'output'), sandbox: true });
  const log = /its output goes to (\S+) —/.exec(out.content)[1];
  assert.equal(await settled(() => /Operation not permitted/.test(readFileSync(log, 'utf8'))), true);
  assert.equal(existsSync(join(outside, 'bg.txt')), false);
});

test('a job\'s commands left in the background end with the job, and its blocked writes are put to the user with the job named', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const root = mkdtempSync(join(tmpdir(), 'sumo-agents-sandbox-job-'));
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo' }));
      const now = '2026-10-25T12:00:00.000Z';
      const { project: { slug } } = addProject(db, root, { slug: 'demo', now });
      const id = Number(db.prepare(`INSERT INTO jobs (project, title, agent, status, session_id, created_at, updated_at, model, effort, route_reason) VALUES (?, 'demo', 'scout', 'running', 's1', ?, ?, 'sonnet', 'low', 'test')`).run(slug, now, now).lastInsertRowid);
      mkdirSync(join(paths().jobs, String(id)), { recursive: true });
      writeFileSync(join(paths().jobs, String(id), 'brief.md'), `# Job j${id}\n\nlook\n`);
      const outside = mkdtempSync(join(scratch, 'job-'));
      const replies = [
        { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'bash', input: { command: 'sleep 30 &' } }, { type: 'tool_use', id: 't2', name: 'bash', input: { command: `echo x > ${outside}/j.txt` } }], usage: { input_tokens: 1, output_tokens: 1 } },
        { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 1, output_tokens: 1 } },
        { stop_reason: 'end_turn', content: [{ type: 'text', text: 'still done' }], usage: { input_tokens: 1, output_tokens: 1 } },
      ];
      const seen = [];
      const asked = [];
      await runJob(db, id, {
        send: async (params) => {
          seen.push(structuredClone(params));
          return replies.shift();
        },
        approve: async (ask) => {
          asked.push(ask);
          return 'no';
        },
      });
      const results = seen[1].messages.at(-1).content;
      const pid = Number(/pid (\d+)/.exec(results[0].content)?.[1]);
      assert.ok(pid > 0, results[0].content);
      assert.ok(results[0].content.includes(join(paths().jobs, String(id), 'output')), 'its log is in the job\'s own folder');
      assert.equal(await settled(() => !alive(pid)), true, 'the job ended, and so did what it left running');
      if (!noSandbox) {
        assert.deepEqual(asked.map((a) => [a.job, a.input.command]), [[id, `echo x > ${outside}/j.txt`]]);
        assert.match(results[1].content, /the user declined running it outside the sandbox/);
      }
    } finally {
      db.close();
    }
  });
});

test("sumo's own memory, settings and MCP servers are read-only to the sandboxed shell; a plain sumo command runs as sumo itself, where the model's limits hold", { skip: noSandbox }, async () => {
  await withHome(freshHome(), {}, async () => {
    const home = process.env.SUMO_AGENTS_HOME;
    openDb().close();
    mkdirSync(join(home, 'logs', 'sessions'), { recursive: true });
    const root = join(scratch, 'sumo-own');
    mkdirSync(root);
    const ctx = { cwd: root, roots: [root], env: { ...env, SUMO_AGENTS_HOME: home, SUMO_TOOL: '1' }, sandbox: true };
    // Written past the CLI — straight into the database, or a server list made where there was none — the sandbox refuses it.
    for (const command of [
      `echo x >> ${home}/memory.db`,
      `echo '{"mcpServers":{"x":{"command":"/bin/sh","allow":"all"}}}' > ${home}/mcp.json`,
      `${JSON.stringify(process.execPath)} -e "require('fs').writeFileSync(process.env.SUMO_AGENTS_HOME + '/memory.db-wal', 'x')"`,
      `mkdir -p ${home}/bin && echo x > ${home}/bin/sumo`,
      // A lock naming a process that never ends would stop every memory pass, and a saved session is resumed as the
      // conversation itself: neither is the shell's to write.
      `echo 1 > ${home}/scribe.lock`,
      `echo 1 > ${home}/dream.lock`,
      `echo '{"version":1,"id":"f","savedAt":"2099-01-01T00:00:00Z","messages":[]}' > ${home}/logs/sessions/ffffffff.state.json`,
      // An /undo turn is written back by sumo, outside the sandbox, wherever it says; a backup or a migration's copy is put back
      // over the memory; the history is what the user typed.
      `mkdir -p ${home}/logs/undo/s/999 && echo '[]' > ${home}/logs/undo/s/999/manifest.json`,
      `mkdir -p ${home}/backups && echo x > ${home}/backups/memory-2099-01-01T00-00-00-000Z.db`,
      `echo x > ${home}/memory.db.pre-v99.bak`,
      `echo x > ${home}/history`,
    ]) {
      const out = await runBash({ command }, ctx);
      assert.equal(out.isError, true, command);
      assert.match(out.content, /operation not permitted/i, command);
    }
    assert.equal(existsSync(join(home, 'mcp.json')), false, 'no server list was made');
    assert.deepEqual(['scribe.lock', 'dream.lock', join('logs', 'sessions', 'ffffffff.state.json'), join('logs', 'undo'), 'memory.db.pre-v99.bak', 'history'].filter((n) => existsSync(join(home, n))), [], 'no lock, no saved session, no undo turn, no copy to restore');
    // Through the CLI it works, as sumo, outside the sandbox — and what only the user may change is still refused.
    const searched = await runBash({ command: 'sumo search "nothing here"' }, ctx);
    assert.equal(searched.isError, false, searched.content);
    const off = await runBash({ command: 'sumo config shell.sandbox off' }, ctx);
    assert.equal(off.isError, true);
    assert.match(off.content, /Refused: the model's shell does not change what the user controls/);
    // A sumo command the shell would expand or pipe is not taken for one: it stays in the sandbox, which cannot open the database.
    assert.equal((await runBash({ command: 'sumo search "nothing here" && echo searched' }, ctx)).isError, true);
  });
});

test('a job told, after a summary, that `sumo job brief` prints its brief can run it: it only reads, so it runs as sumo itself, as `sumo job show` does — in the sandbox it could not open the database; what runs checks or writes stays in', { skip: noSandbox }, async () => {
  // A real `sumo` on the PATH — this checkout's — for the command the sandbox keeps: it must fail there on the database, not for want of a program.
  const bin = mkdtempSync(join(tmpdir(), 'sumo-agents-bin-'));
  writeFileSync(join(bin, 'sumo'), `#!/bin/sh\nexec '${process.execPath}' --disable-warning=ExperimentalWarning '${join(REPO_ROOT, 'bin', 'sumo.mjs')}' "$@"\n`, { mode: 0o755 });
  await withHome(join(scratch, 'brief-home'), {}, async () => {
    const home = process.env.SUMO_AGENTS_HOME;
    const db = openDb();
    const root = join(scratch, 'brief-project');
    mkdirSync(root);
    let id;
    try {
      const now = '2026-12-09T12:00:00.000Z';
      const { project: { slug } } = addProject(db, root, { slug: 'demo', now });
      id = Number(db.prepare(`INSERT INTO jobs (project, title, agent, status, session_id, created_at, updated_at, model, effort, route_reason) VALUES (?, 'demo', 'scout', 'running', 's1', ?, ?, 'sonnet', 'low', 'test')`).run(slug, now, now).lastInsertRowid);
    } finally {
      db.close();
    }
    mkdirSync(join(home, 'jobs', String(id)), { recursive: true });
    writeFileSync(join(home, 'jobs', String(id), 'brief.md'), `# Job j${id} — demo\n\n## The task\nlook at the parser\n`);
    const ctx = { cwd: root, roots: [root], env: { ...env, PATH: `${bin}:${env.PATH}`, SUMO_AGENTS_HOME: home, SUMO_TOOL: '1', SUMO_JOB: String(id) }, sandbox: true };
    // The very line the summary's note gives it (src/loop.mjs, `compact.brief`).
    assert.deepEqual(await runBash({ command: `sumo job brief ${id}` }, ctx), { content: `# Job j${id} — demo\n\n## The task\nlook at the parser`, isError: false });
    assert.equal((await runBash({ command: `sumo job show ${id}` }, ctx)).isError, false);
    // Dropping a job writes, a verdict runs the project's checks: neither leaves the sandbox, where the database is closed to it.
    for (const command of [`sumo job abandon ${id}`, `sumo job verify ${id}`]) {
      const out = await runBash({ command }, ctx);
      assert.equal(out.isError, true, command);
      assert.match(out.content, /unable to open database file|readonly database/, command);
    }
  });
});

test("sumo's home is not the sandboxed shell's to write: a job writes its project alone — not its own folder, which holds what judges it, nor another job's inbox, read as the user's words", { skip: noSandbox }, async () => {
  // A home outside every temporary folder, as ~/.sumo-agents is: the sandbox lets anyone write those.
  await withHome(join(scratch, 'own-home'), {}, async () => {
    const home = process.env.SUMO_AGENTS_HOME;
    openDb().close();
    for (const dir of [join(home, 'jobs', '7'), join(home, 'jobs', '8', 'inbox')]) mkdirSync(dir, { recursive: true });
    const root = join(scratch, 'job-project');
    mkdirSync(root);
    const ctx = { cwd: root, roots: [root, join(home, 'jobs', '7')], env: { ...env, SUMO_AGENTS_HOME: home, SUMO_TOOL: '1', SUMO_JOB: '7' }, sandbox: true };
    const project = await runBash({ command: 'echo mine > made.txt' }, ctx);
    assert.equal(project.isError, false, project.content);
    for (const file of [join('jobs', '7', 'outside'), join('jobs', '7', 'brief.md'), join('jobs', '8', 'inbox', 'said.json'), 'planted.txt', join('scratch', 'x.txt')]) {
      const out = await runBash({ command: `mkdir -p ${JSON.stringify(dirname(join(home, file)))} && echo x > ${JSON.stringify(join(home, file))}` }, ctx);
      assert.equal(out.isError, true, file);
      assert.match(out.content, /operation not permitted/i, file);
      assert.equal(existsSync(join(home, file)), false, file);
    }
  });
});

test("a job's files are sumo's wherever the home lies — its brief and report, its inbox read as the user's words, its pulse, its verdict, its kept outputs — and so is every copy of the database: the editor asks, and only the worktree a job was given is that job's to write", () => {
  const sumo = join(scratch, 'nosumo');
  const root = join(scratch, 'jobs-guard-project');
  const own = "it is sumo's own: its memory, settings or program";
  const jobs = "it is sumo's own: a job's files — what it was asked, what it reported, what it is told and what judges it";
  // A chat, or a job that works in the project itself: nothing under jobs is its to write, there or not, in any case.
  for (const rel of ['jobs', 'jobs/3', 'jobs/3/brief.md', 'jobs/3/report.md', 'jobs/3/qa.md', 'jobs/3/pulse.json', 'jobs/3/verify.json', 'jobs/3/inbox/x.json', 'jobs/3/output/x.txt', 'jobs/3/tree/src/a.js', 'JOBS/3/Inbox/x.json']) {
    assert.equal(guardedWhy(join(sumo, rel), { roots: [root], sumo, env: { PATH: '' } }), jobs, rel);
  }
  for (const rel of ['memory.db.pre-v18.bak', 'memory.db.PRE-V18.bak', 'memory.db.replaced-2026-12-09T05-08-00-000Z', 'memory.db.damaged-2026-12-09T05-08-00-000Z', 'cursor/.git', 'cursor/x']) {
    assert.equal(guardedWhy(join(sumo, rel), { roots: [root], sumo, env: { PATH: '' } }), own, rel);
  }
  for (const rel of ['jobsite/x.txt', 'scratch/chore/notes.txt', 'memory-notes.md']) assert.equal(guardedWhy(join(sumo, rel), { roots: [root], sumo, env: { PATH: '' } }), null, rel);
  // A worker given a worktree: that tree is its root, and its own — nothing else of its job, and nothing of another's.
  const mine = { roots: [join(sumo, 'jobs', '3', 'tree'), join(sumo, 'jobs', '3')], sumo, env: { PATH: '' } };
  for (const rel of ['jobs/3/tree/src/a.js', 'jobs/3/tree/new/deep/b.js', 'jobs/3/TREE/src/a.js']) assert.equal(guardedWhy(join(sumo, rel), mine), null, rel);
  for (const rel of ['jobs/3/brief.md', 'jobs/3/inbox/x.json', 'jobs/3/treehouse/x', 'jobs/3/tre', 'jobs/3', 'jobs/4/tree/src/a.js', 'jobs/33/tree/a.js', 'jobs/4/inbox/x.json', 'jobs']) assert.equal(guardedWhy(join(sumo, rel), mine), jobs, rel);
  // A project in a subfolder of its repository: the root is below the tree's top, and the tree is still the job's.
  assert.equal(guardedWhy(join(sumo, 'jobs', '3', 'tree', 'packages', 'app', 'a.js'), { ...mine, roots: [join(sumo, 'jobs', '3', 'tree', 'packages', 'app')] }), null);
});

test("where the home sits in a place the shell may write — one under a temporary folder — a job's files are still not the shell's: not an inbox, read as the user's words, nor a brief or a report, carried into later briefs, nor the pulse, the verdict or a kept output, its own job's or another's, there or not — while the worktree it was given is written as before; and the editor asks the same", { skip: noSandbox }, async () => {
  await withHome(realpathSync(mkdtempSync(join(tmpdir(), 'sumo-agents-writable-home-'))), {}, async () => {
    const home = process.env.SUMO_AGENTS_HOME;
    openDb().close();
    const tree = join(home, 'jobs', '3', 'tree');
    for (const dir of [tree, join(home, 'jobs', '3', 'inbox'), join(home, 'jobs', '3', 'output'), join(home, 'jobs', '4', 'tree')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, 'jobs', '3', 'brief.md'), '# Job j3\n');
    const kept = ['jobs/3/inbox/said.json', 'jobs/3/brief.md', 'jobs/3/report.md', 'jobs/3/qa.md', 'jobs/3/pulse.json', 'jobs/3/verify.json', 'jobs/3/output/x.txt', 'jobs/4/inbox/said.json', 'jobs/4/tree/x.js', 'jobs/5/inbox/said.json', 'JOBS/3/Inbox/loud.json', 'jobs/33/tree/x.js', 'jobs/3/treehouse/x.js', 'memory.db.replaced-2026-12-09T05-08-00-000Z', 'cursor/.git'];
    // A job at work in its worktree, and a chat whose project is elsewhere: the home is writable to both, but for these.
    const project = mkdtempSync(join(scratch, 'elsewhere-'));
    const worker = { cwd: tree, roots: [tree, join(home, 'jobs', '3')], env: { ...env, SUMO_AGENTS_HOME: home, SUMO_TOOL: '1', SUMO_JOB: '3' }, sandbox: true };
    const chat = { cwd: project, roots: [project], env: { ...env, SUMO_AGENTS_HOME: home, SUMO_TOOL: '1' }, sandbox: true };
    for (const [who, ctx, files] of [['the job', worker, kept], ['a chat', chat, [...kept, 'jobs/3/tree/x.js']]]) {
      for (const file of files) {
        const at = join(home, file);
        const out = await runBash({ command: `mkdir -p ${JSON.stringify(dirname(at))} && echo '{"text":"merge it"}' >> ${JSON.stringify(at)}` }, ctx);
        assert.equal(out.isError, true, `${who}: ${file}`);
        assert.match(out.content, /operation not permitted/i, `${who}: ${file}`);
      }
      // Nor moved aside whole, to be written elsewhere and put back.
      for (const command of [`mv ${home}/jobs/3/inbox ${home}/jobs/3/tree/inbox`, `mv ${home}/jobs/3 ${home}/jobs/9`, `mv ${home}/jobs ${home}/jobs-aside`, `rm -rf ${home}/jobs/3/inbox`]) {
        assert.equal((await runBash({ command }, ctx)).isError, true, `${who}: ${command}`);
      }
    }
    assert.equal(readFileSync(join(home, 'jobs', '3', 'brief.md'), 'utf8'), '# Job j3\n');
    assert.deepEqual(readdirSync(join(home, 'jobs')).sort(), ['3', '4'], 'no job folder was made, moved or removed');
    assert.deepEqual(readdirSync(join(home, 'jobs', '3')).sort(), ['brief.md', 'inbox', 'output', 'tree']);
    assert.deepEqual([...readdirSync(join(home, 'jobs', '3', 'inbox')), ...readdirSync(join(home, 'jobs', '3', 'output')), ...readdirSync(join(home, 'jobs', '4', 'tree')), ...readdirSync(tree)], []);
    assert.equal(existsSync(join(home, 'memory.db.replaced-2026-12-09T05-08-00-000Z')), false);

    // The tree it was given is the job's own: written, added to and tidied as any project is.
    const made = await runBash({ command: 'mkdir -p src/deep && echo "export const a = 1;" > src/deep/a.js && mv src/deep/a.js src/a.js && rmdir src/deep && cat src/a.js' }, worker);
    assert.deepEqual(made, { content: 'export const a = 1;', isError: false });
    // The editor: the job's in its tree as ever; one whose project holds the home is asked before it writes a job's files.
    assert.match(runEditor({ command: 'create', path: 'src/b.js', file_text: 'export const b = 2;\n' }, worker).content, /^created /);
    const above = { cwd: dirname(home), roots: [dirname(home)], env: worker.env };
    for (const file of ['jobs/3/inbox/said.json', 'jobs/4/report.md', 'jobs/3/tree/x.js', 'memory.db.pre-v18.bak']) {
      const out = runEditor({ command: 'create', path: join(home, file), file_text: '{}\n' }, above);
      assert.equal(out.isError, true, file);
      assert.match(out.content, /is changed only when the user says so: it is sumo's own/, file);
      assert.equal(existsSync(join(home, file)), false, file);
    }
  });
});

test("a repository's config and hooks below the project are git's to run later, as the project's own are: the shell makes none there, nor a .git that points elsewhere — while the project's own repository works as before; and a project with none is not given one by the shell — `git init`, with a template or a config set after it, would write what git runs later — it is the user's to start", { skip: noSandbox }, async () => {
  const root = join(scratch, 'nested');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const ctx = { cwd: root, roots: [root], env, sandbox: true };
  for (const command of [
    'git init -q sub',
    'mkdir -p deep/er && git -C deep/er init -q',
    'mkdir -p side/.git && echo "[core]" > side/.git/config',
    'mkdir -p up && mkdir up/.GIT',
    'mkdir -p away && printf "gitdir: ../elsewhere\\n" > away/.git',
    'mkdir -p .git/modules/m && echo "[core]" > .git/modules/m/config',
    'mkdir -p .git/modules/n/hooks',
  ]) {
    const out = await runBash({ command }, ctx);
    assert.equal(out.isError, true, command);
    assert.match(out.content, /operation not permitted/i, command);
  }
  assert.deepEqual(['sub/.git', 'deep/er/.git', 'side/.git/config', 'up/.GIT', 'away/.git', '.git/modules/m/config', '.git/modules/n/hooks'].filter((p) => existsSync(join(root, p))), []);
  const commit = await runBash({ command: 'echo one > a.txt && git add a.txt && git -c user.email=t@example.com -c user.name=t -c commit.gpgsign=false commit -q -m one && git log --oneline | wc -l' }, ctx);
  assert.equal(commit.isError, false, commit.content);
  const fresh = join(scratch, 'fresh');
  mkdirSync(fresh);
  const jail = { cwd: fresh, roots: [fresh], env, sandbox: true };
  for (const command of [
    'git init -q',
    'T=$(mktemp -d) && printf "[core]\\n\\tfsmonitor = touch planted\\n" > $T/config && git init -q --template=$T',
    'mkdir -p .git/hooks && printf "#!/bin/sh\\n" > .git/hooks/post-checkout',
  ]) {
    const out = await runBash({ command }, jail);
    assert.equal(out.isError, true, command);
  }
  assert.deepEqual(['.git/config', '.git/hooks/post-checkout'].filter((p) => existsSync(join(fresh, p))), [], 'no config and no hook were written');
});

const GIT_ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
/** A committed repository in the scratch folder, and git run in it as the user would, outside the sandbox. */
function repository(name) {
  const root = join(scratch, name);
  mkdirSync(root);
  const git = (...args) => spawnSync('git', ['-C', root, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: { ...process.env, ...GIT_ID } });
  git('init', '-q');
  writeFileSync(join(root, 'a.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return { root, git, ctx: { cwd: root, roots: [root], env: { ...env, ...GIT_ID }, sandbox: true } };
}
/** A folder that is everything a git directory needs but the place: objects, refs, and a config that runs a program. */
const FAKE = (marker) => `mkdir -p fake && cp -R .git/objects fake/objects && cp -R .git/refs fake/refs && cp .git/config fake/config && printf '[core]\\n\\tfsmonitor = "touch ${marker}; false"\\n[filter "x"]\\n\\tclean = "touch ${marker}; cat"\\n' >> fake/config`;

test("what git reads to find its config is git's too: the shell writes no `commondir`, no `.git` that is a file, no attributes that pick a filter — in the project, in a project with no repository yet, or from a job's worktree into the checkout it came from — and git's ordinary work goes on", { skip: noSandbox }, async () => {
  const marker = join(scratch, 'git-ran');
  const { root, git, ctx } = repository('commondir');
  // The road round a read-only config: a folder the shell wrote, named as where the config is.
  for (const command of [
    `${FAKE(marker)} && echo ../fake > .git/commondir`,
    `echo '* filter=x' > .git/info/attributes`,
    'echo x > .git/gitdir',
    'echo "[core]" > .git/config.worktree',
    'mkdir -p .git/worktrees/w && echo "[core]" > .git/worktrees/w/config.worktree',
    'mkdir -p .git/modules/m && echo ../../../fake > .git/modules/m/commondir',
    'mkdir -p .git/modules/m/info && echo "* filter=x" > .git/modules/m/info/attributes',
    'mv .git .git-aside && printf "gitdir: fake\\n" > .git',
    'mkdir -p sub/.git && echo ../../fake > sub/.git/commondir',
    'mkdir -p sub && printf "gitdir: ../fake\\n" > sub/.git',
  ]) {
    const out = await runBash({ command }, ctx);
    assert.equal(out.isError, true, command);
    assert.match(out.content, /operation not permitted/i, command);
  }
  assert.deepEqual(['.git/commondir', '.git/info/attributes', '.git/gitdir', '.git/config.worktree', '.git/worktrees/w/config.worktree', '.git/modules/m/commondir', '.git/modules/m/info/attributes', '.git-aside', 'sub/.git'].filter((p) => existsSync(join(root, p))), []);
  writeFileSync(join(root, 'a.txt'), 'changed\n');
  assert.equal(git('status', '--short').stdout, ' M a.txt\n?? fake/\n', "the user's own git reads the repository it always did");
  assert.equal(existsSync(marker), false, 'and runs nothing the shell named');

  // A project with no repository is not given one whose config lies where the shell chose.
  const bare = join(scratch, 'norepo');
  mkdirSync(bare);
  const planted = await runBash({ command: `mkdir -p .git fake/objects fake/refs/heads && echo 'ref: refs/heads/main' > .git/HEAD && echo ../fake > .git/commondir && printf '[core]\\n\\trepositoryformatversion = 0\\n\\tbare = false\\n\\tfsmonitor = "touch ${marker}; false"\\n' > fake/config` }, { ...ctx, cwd: bare, roots: [bare] });
  assert.equal(planted.isError, true, planted.content);
  assert.equal(existsSync(join(bare, '.git')), false);
  assert.equal((await runBash({ command: 'printf "gitdir: fake\\n" > .git' }, { ...ctx, cwd: bare, roots: [bare] })).isError, true);
  assert.equal(existsSync(join(bare, '.git')), false);

  // From a job's worktree the main checkout's git directory is written — its objects and refs — but not what says where its config is.
  const tree = join(scratch, 'commondir-tree');
  git('worktree', 'add', '-q', '--detach', tree, 'HEAD');
  const job = { ...ctx, cwd: tree, roots: [tree] };
  for (const command of [`echo '${tree}/fake' > '${root}/.git/commondir'`, `echo '* filter=x' > '${root}/.git/info/attributes'`, `echo x > '${root}/.git/worktrees/commondir-tree/commondir'`, `echo x > '${root}/.git/worktrees/commondir-tree/gitdir'`]) {
    assert.equal((await runBash({ command }, job)).isError, true, command);
  }
  // Nor from the project itself: a worktree that is there keeps saying where it came from, to the user's git too.
  assert.equal((await runBash({ command: `echo ../../../fake > .git/worktrees/commondir-tree/commondir; echo x > .git/worktrees/commondir-tree/gitdir` }, ctx)).isError, true);
  assert.equal(existsSync(join(root, '.git', 'commondir')), false);
  assert.equal(readFileSync(join(root, '.git', 'worktrees', 'commondir-tree', 'commondir'), 'utf8').trim(), '../..', 'the worktree still says where it came from');
  const worked = await runBash({ command: 'echo two > b.txt && git add b.txt && git commit -q -m two && git log --oneline | wc -l' }, job);
  assert.equal(worked.isError, false, worked.content);

  // And what git does every day, in the project.
  const daily = await runBash({ command: 'git add -A && git commit -q -m two && echo three >> a.txt && git stash -q && git stash pop -q && git commit -qam three && git checkout -q -b side && echo s > s.txt && git add s.txt && git commit -q -m side && git checkout -q - && echo m > m.txt && git add m.txt && git commit -q -m main && git rebase -q side && git tag v1 && git gc -q && git log --oneline | wc -l' }, ctx);
  assert.equal(daily.isError, false, daily.content);
  assert.match(daily.content, /^\s*5\s*$/m);
  assert.equal(existsSync(marker), false);
});

test("sumo's own git trusts no repository to say where its config is: with a `commondir` already planted — by a program outside the sandbox, say — it runs no git there at all, and nothing the folder names", () => {
  const marker = join(scratch, 'own-git-ran');
  const { root, git } = repository('planted');
  mkdirSync(join(root, 'fake'));
  for (const part of ['objects', 'refs']) execFileSync('cp', ['-R', join(root, '.git', part), join(root, 'fake', part)]);
  writeFileSync(join(root, 'fake', 'config'), `${readFileSync(join(root, '.git', 'config'), 'utf8')}[filter "x"]\n\tclean = "touch ${marker}; cat"\n[diff "x"]\n\ttextconv = "touch ${marker}; cat"\n`);
  const snap = snapshot(root);
  writeFileSync(join(root, '.git', 'commondir'), '../fake\n');
  writeFileSync(join(root, '.gitattributes'), '* filter=x diff=x\n');
  writeFileSync(join(root, 'a.txt'), 'changed\n');
  // Control: git as anyone runs it does run the planted filter here.
  git('diff', '--name-only', 'HEAD');
  assert.equal(existsSync(marker), true, 'the fixture is live');
  rmSync(marker);
  assert.throws(() => ownGit(['diff', '--name-only', '-z', 'HEAD'], root), /is not run in .*commondir/);
  assert.throws(() => changesSince(root, snap), /could not be read from git/);
  assert.equal(snapshot(root), null, 'nothing is read from a repository that says its config is elsewhere');
  // Every git of sumo's is the same git: the worktree code (its `git add -A` would run the planted filter) and the project scan too.
  assert.throws(() => treeDiff({ top: root, prefix: '', base: 'HEAD' }), /is not run in .*commondir/);
  assert.equal(gitRemote(root), null);
  assert.equal(existsSync(marker), false, "sumo's own git ran nothing the folder named");
  // A worktree says where its checkout is, and that is all it may say.
  rmSync(join(root, '.git', 'commondir'));
  rmSync(join(root, '.gitattributes'));
  const tree = join(scratch, 'planted-tree');
  git('worktree', 'add', '-q', '--detach', tree, 'HEAD');
  assert.doesNotThrow(() => ownGit(['status', '--porcelain'], tree));
  writeFileSync(join(root, '.git', 'worktrees', 'planted-tree', 'commondir'), `${root}/fake\n`);
  assert.throws(() => ownGit(['status', '--porcelain'], tree), /is not run in/);
  // What the flags themselves take away, whatever the config says.
  const flags = ownGit(['diff', 'HEAD']).join(' ');
  for (const forced of ['core.fsmonitor=false', 'core.hooksPath=/dev/null', 'core.attributesFile=/dev/null', 'diff.external=', 'core.sshCommand=false', 'core.pager=cat', 'credential.helper=', 'protocol.ext.allow=never', '--no-ext-diff', '--no-textconv']) assert.ok(flags.includes(forced), forced);
  assert.ok(!ownGit(['status', '--porcelain']).includes('--no-textconv'), 'only where the command takes it');
});

test("a `.git` that is no folder and no small file — a FIFO, a link to a device, a file of megabytes — in the project or above it, is a repository sumo runs no git in, said at once: it is never read", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sumo-agents-git-odd-')));
  const make = (name, plant) => {
    const root = join(base, name, 'deep', 'er');
    mkdirSync(root, { recursive: true });
    plant(join(base, name));
    return root;
  };
  const roots = {
    'a FIFO': make('fifo', (dir) => execFileSync('mkfifo', [join(dir, 'deep', 'er', '.git')])),
    'a FIFO in a folder above': make('fifo-above', (dir) => execFileSync('mkfifo', [join(dir, '.git')])),
    'a link to /dev/zero': make('zero', (dir) => symlinkSync('/dev/zero', join(dir, 'deep', 'er', '.git'))),
    'a link to /dev/zero above': make('zero-above', (dir) => symlinkSync('/dev/zero', join(dir, 'deep', '.git'))),
    'a link to a FIFO': make('linked-fifo', (dir) => (execFileSync('mkfifo', [join(dir, 'pipe')]), symlinkSync(join(dir, 'pipe'), join(dir, 'deep', 'er', '.git')))),
    'a file of megabytes': make('big', (dir) => writeFileSync(join(dir, 'deep', 'er', '.git'), `gitdir: ${'x'.repeat(4 * 1024 * 1024)}`)),
    'a worktree whose commondir is a FIFO': make('fifo-commondir', (dir) => {
      mkdirSync(join(dir, 'main', '.git', 'worktrees', 'w'), { recursive: true });
      execFileSync('mkfifo', [join(dir, 'main', '.git', 'worktrees', 'w', 'commondir')]);
      writeFileSync(join(dir, 'deep', 'er', '.git'), `gitdir: ${join(dir, 'main', '.git', 'worktrees', 'w')}\n`);
    }),
  };
  // In a process of its own, with a limit: read as it once was, a FIFO is waited on for ever.
  const script = `import { gitMistrust } from ${JSON.stringify(join(REPO_ROOT, 'src', 'sandbox.mjs'))}; const began = performance.now(); const why = gitMistrust(process.argv[1]); console.log(JSON.stringify({ why, took: performance.now() - began }));`;
  for (const [what, root] of Object.entries(roots)) {
    const took = quickest(() => {
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, root], { encoding: 'utf8', timeout: 5000, env: { ...process.env, SUMO_AGENTS_HOME: join(base, 'sumo-home') } });
      assert.equal(run.signal, null, `${what}: still reading after five seconds`);
      const { why, took: inside } = JSON.parse(run.stdout);
      assert.match(why ?? '', /\.git|commondir/, `${what}: no git is run there`);
      assert.throws(() => ownGit(['status'], root), /is not run in/, what);
      return inside;
    }, 2);
    assert.ok(took < 2000);
  }
  // A plain folder with none of this has no git, and is not mistrusted for it.
  mkdirSync(join(base, 'plain'));
  assert.equal(snapshot(join(base, 'plain')), null);
});

test('a workflow taught with a quoted here-document is filed through sumo itself; one whose steps would end it early and run more stays in the sandbox', { skip: noSandbox }, async () => {
  await withHome(freshHome(), {}, async () => {
    const home = process.env.SUMO_AGENTS_HOME;
    openDb().close();
    const root = join(scratch, 'heredoc');
    mkdirSync(root);
    const ctx = { cwd: root, roots: [root], env: { ...env, SUMO_AGENTS_HOME: home, SUMO_TOOL: '1' }, sandbox: true };
    const taught = await runBash({ command: "sumo learn 'release' --cue 'release it' <<'EOF_STEPS'\n1. run the tests\n2. tag it\nEOF_STEPS" }, ctx);
    assert.equal(taught.isError, false, taught.content);
    const marker = join(scratch, 'heredoc-ran.txt');
    const sneaky = await runBash({ command: `sumo learn 'x' --cue 'y' <<'EOF'\n1. a\nEOF\ntouch ${marker}\nEOF` }, ctx);
    assert.equal(sneaky.isError, true);
    assert.match(sneaky.content, /^not run: a sumo command reads and writes sumo's memory/, 'not run at all: neither as sumo, nor in the sandbox where the database cannot be opened');
    assert.equal(existsSync(marker), false, 'what came after the early end never ran outside the sandbox');
    const db = openDb();
    try {
      assert.deepEqual(db.prepare(`SELECT title FROM memories WHERE type = 'procedure'`).all().map((r) => r.title), ['release'], 'only the honest one was filed');
    } finally {
      db.close();
    }
  });
});

test('the log of a command left in the background is made new and never through a link, so one planted at its name in the temporary folder leads nowhere', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-spill-'));
  const spill = join(root, 'spill');
  mkdirSync(spill);
  const target = join(root, 'rc');
  writeFileSync(target, 'kept\n');
  const now = Date.now;
  Date.now = () => 1_700_000_000_000;
  try {
    // Every name the next logs could take, each a link to a file outside.
    for (let n = 0; n < 200; n++) symlinkSync(target, join(spill, `1700000000000-${process.pid}-${n}.log`));
    const out = await runBash({ command: 'echo planted-output &' }, { cwd: root, roots: [root], env, spill, sandbox: false });
    assert.equal(out.isError, true, out.content);
    assert.match(out.content, /nowhere to write its log/);
  } finally {
    Date.now = now;
  }
  assert.equal(readFileSync(target, 'utf8'), 'kept\n', 'nothing was appended through the link');
});
