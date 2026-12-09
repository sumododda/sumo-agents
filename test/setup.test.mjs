import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '../src/db.mjs';
import { ENTRY } from '../src/paths.mjs';
import { blockedWrite } from '../src/sandbox.mjs';
import { HAS_PTY, sandbox } from './helpers.mjs';

const mode = (file) => statSync(file).mode & 0o777;

test('setup creates a private home, a private database and a launcher that runs', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);

  const run = s.sumo(['setup', '--bin-dir', binDir]);
  assert.equal(run.code, 0, run.err);

  assert.equal(mode(s.home), 0o700);
  assert.equal(mode(join(s.home, 'memory.db')), 0o600);
  assert.equal(readlinkSync(join(binDir, 'sumo')), join(s.home, 'bin', 'sumo'));

  // The launcher must work with nothing helpful on PATH — that is how a script or a sub-agent calls it.
  const viaLauncher = spawnSync(join(binDir, 'sumo'), ['help'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  assert.equal(viaLauncher.status, 0, viaLauncher.stderr);
  assert.match(viaLauncher.stdout, /^sumo — /);
  assert.equal(viaLauncher.stderr, '', 'the experimental-SQLite warning must not leak into hook output');
});

test('setup can be run again without changing anything', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  s.sumo(['setup', '--bin-dir', binDir]);
  s.sumo(['add', 'fact', 'be concise']);

  const again = s.sumo(['setup', '--bin-dir', binDir]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /already linked/);
  assert.match(s.sumo(['search', 'concise']).out, /be concise/);
});

test('setup never overwrites a different command called sumo', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  writeFileSync(join(binDir, 'sumo'), '#!/bin/sh\necho someone else\n', { mode: 0o755 });

  const run = s.sumo(['setup', '--bin-dir', binDir]);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /skipped/);
  assert.equal(lstatSync(join(binDir, 'sumo')).isSymbolicLink(), false);
});

test('setup in another home never takes over a sumo link that runs a home still there; a link to a home that is gone is replaced', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  const otherBin = join(s.root, 'main', '.sumo-agents', 'bin');
  mkdirSync(otherBin, { recursive: true });
  writeFileSync(join(otherBin, 'sumo'), '#!/bin/sh\n', { mode: 0o755 });
  symlinkSync(join(otherBin, 'sumo'), join(binDir, 'sumo'));
  const run = s.sumo(['setup', '--bin-dir', binDir]);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /skipped — it runs the sumo in .*\/main\/\.sumo-agents; to point it here: ln -sf \S+\/home\/bin\/sumo \S+\/bin\/sumo/);
  assert.equal(readlinkSync(join(binDir, 'sumo')), join(otherBin, 'sumo'), 'the main home keeps its command');

  const stale = join(s.root, 'stale');
  mkdirSync(stale);
  symlinkSync(join(s.root, 'gone', '.sumo-agents', 'bin', 'sumo'), join(stale, 'sumo'));
  const relinked = s.sumo(['setup', '--bin-dir', stale]);
  assert.match(relinked.out, /\(linked\)/);
  assert.equal(readlinkSync(join(stale, 'sumo')), join(s.home, 'bin', 'sumo'));
});

test('doctor passes after setup and fails once the launcher is broken', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  s.sumo(['setup', '--bin-dir', binDir]);
  const path = { PATH: `${binDir}:${process.env.PATH}` };

  const healthy = s.sumo(['doctor'], { extraEnv: path });
  assert.equal(healthy.code, 0, healthy.out);
  assert.doesNotMatch(healthy.out, /FAIL/);
  assert.match(healthy.out, /^ok {4}code [0-9a-f]{7,} · \d{4}-\d{2}-\d{2} · /, 'the first line says which commit is running, so an update can be checked at a glance');

  writeFileSync(join(s.home, 'bin', 'sumo'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const broken = s.sumo(['doctor'], { extraEnv: path });
  assert.equal(broken.code, 1);
  assert.match(broken.out, /FAIL {2}launcher/);
});

test('doctor says which model sorts work for routing and which files memory: the cheapest that is on, the one picked, and a stored pick no longer in force', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  s.sumo(['setup', '--bin-dir', binDir]);
  const doctor = () => s.sumo(['doctor'], { extraEnv: { PATH: `${binDir}:${process.env.PATH}` } });
  const store = (key, value) => s.sql((db) => db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value));

  assert.match(doctor().out, /^ok {4}route\.model runs on haiku, the cheapest that is on$/m);
  assert.match(doctor().out, /^ok {4}memory\.model runs on haiku, the cheapest that is on$/m);
  // Past its first line, which says the commit this copy runs by its subject — whatever that says.
  assert.doesNotMatch(doctor().out.split('\n').slice(1).join('\n'), /local model|llama/, 'nothing of the local model is checked any more');

  assert.equal(s.page(['config', 'route.model', 'sonnet']).code, 0);
  assert.match(doctor().out, /^ok {4}route\.model runs on sonnet$/m);

  // What an older Sumo stored, and a model switched off since it was picked, read as nothing picked — and are said.
  store('config.memory.model', 'local');
  assert.match(doctor().out, /^ok {4}memory\.model runs on haiku: local, as stored, is gone with the local model, so the cheapest that is on$/m);
  store('models.state', JSON.stringify({ sonnet: { on: false, note: 'turned off 2026-12-01' } }));
  assert.match(doctor().out, /^ok {4}route\.model runs on haiku: sonnet, as stored, is off, so the cheapest that is on$/m);
  store('config.memory.model', 'off');
  assert.match(doctor().out, /^ok {4}memory\.model is off: nothing is filed by itself$/m);

  // With no Claude model on there is none to ask, and that fails the check with the way out.
  store('models.state', JSON.stringify(Object.fromEntries(['haiku', 'sonnet', 'opus', 'fable'].map((m) => [m, { on: false, note: 'turned off 2026-12-01' }]))));
  const none = doctor();
  assert.equal(none.code, 1);
  assert.match(none.out, /^FAIL {2}route\.model runs on no model — no Claude model is on — turn one on under API models, on the settings page \(sumo config\)$/m);
});

test("what an older sumo's local model left is said by setup and doctor and never deleted: its folder with the command that frees it, its server stopped once", async () => {
  const s = sandbox();
  s.sumo(['config']);
  const models = join(s.home, 'models');
  mkdirSync(models, { recursive: true });
  writeFileSync(join(models, 'Qwen3-4B-Q4_K_M.gguf'), 'gguf');
  // A stand-in for the server an older Sumo started, on the port it recorded — and a process that only has its pid's place.
  const standIn = (...words) => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...words], { stdio: 'ignore' });
  const server = standIn('llama-server', '--port', '4242');
  const other = standIn('some-other-program');
  const record = (pid) => s.sql((db) => {
    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('llama.server', ?)`).run(JSON.stringify({ pid, port: 4242, file: 'Qwen3-4B-Q4_K_M.gguf' }));
    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('llama.path', '/opt/homebrew/bin/llama-server')`).run();
  });
  const ended = (child) => new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve(true) : child.once('exit', () => resolve(true))));
  try {
    // A pid that is no llama-server on that port now is somebody else's process: left alone, the record forgotten.
    record(other.pid);
    const first = s.sumo(['setup', '--no-link']);
    assert.equal(first.code, 0, first.err);
    assert.doesNotMatch(first.out, /^stopped/m);
    assert.equal(other.exitCode, null, 'a process that only took the pid is not stopped');
    const escaped = models.replace(/[.*+?^$()|[\]\\]/g, (c) => `\\${c}`);
    assert.match(first.out, new RegExp(`^models {4}${escaped} \\(4\\.0 B\\) is no longer used: Sumo has no local model now — rm -r ${escaped} frees it$`, 'm'));
    assert.equal(existsSync(join(models, 'Qwen3-4B-Q4_K_M.gguf')), true, 'the file is the user\'s to delete');

    record(server.pid);
    const doctor = s.sumo(['doctor']);
    assert.match(doctor.out, new RegExp(`^ok {4}stopped the llama-server an older sumo left running \\(process ${server.pid}\\): Sumo has no local model now$`, 'm'));
    assert.match(doctor.out, new RegExp(`^warn {2}the local model's folder is no longer used \\(4\\.0 B\\) — rm -r ${escaped} frees it$`, 'm'));
    assert.equal(await ended(server), true);
    assert.equal(s.sql((db) => db.prepare(`SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'llama.%'`).get().n), 0, 'what was recorded of it is forgotten');
    assert.doesNotMatch(s.sumo(['doctor']).out, /^ok {4}stopped/m, 'once');

    // Deleted by the user, it is said no more.
    rmSync(models, { recursive: true });
    assert.doesNotMatch(s.sumo(['doctor']).out, /^warn .*no longer used/m);
    assert.doesNotMatch(s.sumo(['setup', '--no-link']).out, /^models {4}\//m);
  } finally {
    server.kill('SIGKILL');
    other.kill('SIGKILL');
  }
});

test('doctor still reports every check when the database cannot be opened', () => {
  const s = sandbox();
  mkdirSync(s.home, { recursive: true });
  writeFileSync(join(s.home, 'memory.db'), 'not a database, only bytes '.repeat(10));

  const run = s.sumo(['doctor'], { extraEnv: { SUMO_AGENTS_MODEL_CMD: '' } });
  assert.equal(run.code, 1, run.err);
  assert.match(run.out, /^FAIL {2}database opens — file is not a database/m, run.err);
  assert.match(run.out, /^FAIL {2}an Anthropic credential \(every call\)/m, 'the checks after the database are still made');
});

test('a home that is a file is one FAIL in doctor with the fix, and every command says the same instead of a raw error', () => {
  const s = sandbox();
  const file = join(s.root, 'afile');
  writeFileSync(file, 'not a folder\n');
  const said = `${file} is a file, not a folder — SUMO_AGENTS_HOME must name a folder`;
  for (const args of [['doctor'], ['doctor', '--fix'], ['doctor', '--report']]) {
    const run = s.sumo(args, { extraEnv: { SUMO_AGENTS_HOME: file } });
    assert.equal(run.err, '', `${args.join(' ')}: no crash`);
    assert.deepEqual(run.out.split('\n').filter((line) => /^(- )?FAIL/.test(line)).map((line) => line.replace(/^- /, '')), [`FAIL  home is a folder — ${said}`]);
  }
  assert.equal(statSync(file).mode & 0o777, 0o644 & ~process.umask(), 'a file there is not sumo\'s to change');
  for (const home of [file, join(file, 'home')]) {
    const run = s.sumo(['search', 'deploy'], { extraEnv: { SUMO_AGENTS_HOME: home } });
    assert.equal(run.code, 1);
    assert.equal(run.err, `sumo: ${said}\n`);
  }
});

test('a home sumo may not write is said as that, with the next step, and doctor --fix gives it back to its owner; the model\'s shell keeps the words the sandbox reads', { skip: process.getuid?.() === 0 && 'root writes whatever the modes say' }, () => {
  const s = sandbox();
  assert.equal(s.sumo(['add', 'fact', 'The deploy runs from the main branch only']).code, 0);
  chmodSync(s.home, 0o500);
  try {
    const search = s.sumo(['search', 'deploy']);
    assert.equal(search.code, 1);
    assert.equal(search.err, `sumo: the home ${s.home} is not writable — check its owner and mode, or sumo doctor --fix\n`);
    // The model's shell gets SQLite's own words, which the sandbox reads as a write it blocked, to ask the user about.
    assert.ok(blockedWrite(s.sumo(['search', 'deploy'], { extraEnv: { SUMO_TOOL: '1' } }).err));
    const doctor = s.sumo(['doctor']);
    assert.match(doctor.out, /^FAIL {2}database opens — the home .* is not writable — check its owner and mode, or sumo doctor --fix$/m);
    assert.match(doctor.out, /^FAIL {2}home directory is private \(0700\) — run: sumo doctor --fix$/m);
    assert.match(s.sumo(['doctor', '--fix']).out, /^fixed: made 1 place private$/m);
    assert.equal(mode(s.home), 0o700);
  } finally {
    chmodSync(s.home, 0o700);
  }
  assert.match(s.sumo(['search', 'deploy']).out, /main branch only/);

  // A home that cannot be made at all names the folder in the way.
  const locked = join(s.root, 'locked');
  mkdirSync(locked, { mode: 0o500 });
  const made = s.sumo(['search', 'deploy'], { extraEnv: { SUMO_AGENTS_HOME: join(locked, 'home') } });
  assert.equal(made.err, `sumo: the home ${join(locked, 'home')} cannot be made: ${locked} is not writable — check its owner and mode\n`);
});

test('doctor names the fix that works: doctor --fix for a home others can read, and where this sumo is when another comes first on PATH', () => {
  const s = sandbox();
  assert.equal(s.sumo(['add', 'fact', 'The deploy runs from the main branch only']).code, 0);
  chmodSync(s.home, 0o755);
  assert.match(s.sumo(['doctor']).out, /^FAIL {2}home directory is private \(0700\) — run: sumo doctor --fix$/m);
  s.sumo(['doctor', '--fix']);
  assert.match(s.sumo(['doctor']).out, /^ok {4}home directory is private \(0700\)$/m, 'the fix it named is the one that works');

  const other = join(s.root, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'sumo'), '#!/bin/sh\n', { mode: 0o755 });
  const shadowed = s.sumo(['doctor'], { extraEnv: { PATH: `${other}:${process.env.PATH}` } });
  assert.match(shadowed.out, /^FAIL {2}`sumo` on PATH is this one — run: sumo setup, or put \$SUMO_AGENTS_HOME\/bin first on PATH$/m);
});

test('a block budget that is not a positive whole number is refused, never taken as no limit at all', () => {
  const s = sandbox();
  for (const args of [['prime', '--budget', '8OO'], ['prime', '--budget', '0']]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}`);
    assert.match(run.err, /needs a positive number/);
  }
});

test('config lists its sixteen settings by name, and an old one says what it became instead of being unknown', () => {
  const s = sandbox();
  const listed = s.sumo(['config']).out.trim().split('\n').map((line) => line.split(' = ')[0]);
  assert.deepEqual(listed, [
    'chat.budget', 'chat.effort', 'chat.model', 'chat.notify', 'chat.screen',
    'jobs.advisor', 'jobs.budget', 'jobs.floor', 'jobs.minutes', 'jobs.review',
    'memory.model', 'projects.home', 'route.model', 'route.scorecard', 'shell.network', 'shell.sandbox',
  ]);
  for (const [key, said] of [
    ['chat.plain', /chat\.plain is now chat\.screen — Chat › Screen, plain, on the settings page/],
    ['chat.motion', /chat\.motion is now chat\.screen — Chat › Screen, still, on the settings page/],
    ['model.url', /model\.url is no longer a setting: Sumo has no local model now — Routing › Sorted by and Memory › Filed by, on the settings page/],
    ['model.source', /model\.source is no longer a setting: Sumo has no local model now/],
    ['model.repo', /model\.repo is no longer a setting: Sumo has no local model now/],
    ['model.file', /model\.file is no longer a setting: Sumo has no local model now/],
    ['prime.budget', /prime\.budget is no longer a setting: .*600 tokens/],
    ['scratch.days', /scratch\.days is no longer a setting: .*14 days/],
    ['jobs.escalate', /jobs\.escalate is no longer a setting: .*always retried once/],
    ['guides.auto', /guides\.auto is no longer a setting: .*always rides in/],
  ]) {
    for (const args of [['config', key], ['config', key, 'on']]) {
      const run = s.sumo(args);
      assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}`);
      assert.match(run.err, said);
    }
  }
  assert.equal(s.sql((db) => db.prepare(`SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'config.%'`).get().n), 0, 'nothing was stored under an old name');
});

test('the schema is migrated once and recorded', () => {
  const s = sandbox();
  s.sumo(['config']);
  s.sumo(['config']);
  assert.equal(s.sql((db) => db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
});

test('where new projects are made is a directory that is there, and the advisor is on or off', () => {
  const s = sandbox();
  assert.match(s.sumo(['config', 'projects.home']).out, /projects\.home = ~$/m);
  mkdirSync(join(s.root, 'code'));
  assert.match(s.page(['config', 'projects.home', join(s.root, 'code')]).out, /projects\.home = .*code$/m);
  const missing = s.page(['config', 'projects.home', join(s.root, 'nowhere')]);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /is not a directory/);
  assert.match(s.sumo(['config', 'projects.home']).out, /code$/m, 'a refused value is not stored');


  assert.match(s.sumo(['config', 'jobs.advisor']).out, /jobs\.advisor = off/);
  assert.match(s.page(['config', 'jobs.advisor', 'on']).out, /jobs\.advisor = on/);
  assert.match(s.page(['config', 'jobs.advisor', 'opus']).err, /jobs\.advisor is on or off/);
});

test('config reads defaults, stores changes and rejects names it does not know', () => {
  const s = sandbox();
  assert.match(s.sumo(['config', 'memory.model']).out, /memory\.model = cheapest/);
  assert.match(s.page(['config', 'memory.model', 'sonnet']).out, /memory\.model = sonnet/);
  assert.match(s.sumo(['config']).out, /memory\.model = sonnet/);

  const typo = s.page(['config', 'memory.modle', 'sonnet']);
  assert.equal(typo.code, 2);
  assert.match(typo.err, /unknown setting/);
});

test('the model that sorts for routing and the one that files memory are picked from the models that are on and can take the question; what is stored and no longer can reads as cheapest', () => {
  const s = sandbox();
  const store = (key, value) => s.sql((db) => db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value));
  assert.match(s.sumo(['config', 'route.model']).out, /^route\.model = cheapest$/m);
  for (const [args, message] of [
    [['config', 'route.model', 'gpt'], /no such model "gpt" — one of: cheapest, haiku, /],
    [['config', 'route.model', 'off'], /no such model "off" — one of: cheapest, haiku, /],
    [['config', 'route.model', 'local'], /no such model "local"/],
    [['config', 'memory.model', 'local'], /no such model "local" — one of: cheapest, off, haiku, /],
    [['config', 'memory.model', 'composer'], /composer runs through Cursor, which holds an answer to no schema: the model that files memory is one of Claude's — one of: cheapest, off, haiku, sonnet, opus, fable$/m],
    [['config', 'route.model', 'grok'], /grok runs through Cursor, which holds an answer to no schema: the model that sorts work for routing is one of Claude's/],
    [['config', 'route.scorecard', 'maybe'], /route\.scorecard is on or off/],
  ]) {
    const run = s.page(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}`);
    assert.match(run.err, message);
  }
  assert.match(s.page(['config', 'route.model', 'opus']).out, /^route\.model = opus$/m);
  assert.match(s.page(['config', 'route.model', 'cheapest']).out, /^route\.model = cheapest$/m);
  assert.match(s.page(['config', 'memory.model', 'off']).out, /^memory\.model = off$/m);
  assert.match(s.page(['config', 'route.scorecard', 'off']).out, /^route\.scorecard = off$/m);

  // A model that is off is not picked; one picked and then switched off, and the `local` of before, read as cheapest.
  store('models.state', JSON.stringify({ sonnet: { on: false, note: 'turned off 2026-12-01' } }));
  assert.match(s.page(['config', 'route.model', 'sonnet']).err, /sonnet is off — turn it on under API models/);
  store('config.route.model', 'sonnet');
  store('config.memory.model', 'local');
  assert.match(s.sumo(['config']).out, /^memory\.model = cheapest\n(?:.*\n)*route\.model = cheapest$/m);
});

test('doctor wants an Anthropic credential, which every model call needs, unless a stand-in answers for them', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  s.sumo(['setup', '--bin-dir', binDir]);
  // A key makes doctor count the prompt with the API: here the API is a port nothing listens on, so nothing leaves the machine.
  const env = { PATH: `${binDir}:${process.env.PATH}`, ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' };

  // The sandbox sets SUMO_AGENTS_MODEL_CMD, so no key is needed and none is asked for.
  assert.match(s.sumo(['doctor'], { extraEnv: env }).out, /^ok {4}an Anthropic credential/m);

  const real = s.sumo(['doctor'], { extraEnv: { ...env, SUMO_AGENTS_MODEL_CMD: '', ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '' } });
  assert.match(real.out, /^FAIL {2}an Anthropic credential \(every call\) — export ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN$/m, real.out);

  const keyed = s.sumo(['doctor'], { extraEnv: { ...env, SUMO_AGENTS_MODEL_CMD: '', ANTHROPIC_API_KEY: 'sk-ant-test' } });
  assert.match(keyed.out, /^ok {4}an Anthropic credential/m, keyed.out);
  assert.match(keyed.out, /^warn {2}prompt: not counted — /m, 'an API that cannot be reached is said, and fails nothing');
});

test('doctor accepts a Claude Code OAuth token, including one mistakenly exported as an API key', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  s.sumo(['setup', '--bin-dir', binDir, '--no-model']);
  // Doctor counts the prompt with any credential: the API here is a port nothing listens on, so nothing leaves the machine.
  const env = { PATH: `${binDir}:${process.env.PATH}`, SUMO_AGENTS_MODEL_CMD: '', ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' };

  const named = s.sumo(['doctor'], { extraEnv: { ...env, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-named' } });
  assert.match(named.out, /^ok {4}an Anthropic credential/m, named.out);

  const misplaced = s.sumo(['doctor'], { extraEnv: { ...env, ANTHROPIC_API_KEY: 'sk-ant-oat-misplaced', CLAUDE_CODE_OAUTH_TOKEN: '' } });
  assert.match(misplaced.out, /^ok {4}an Anthropic credential/m, misplaced.out);
});

test('a home given as a relative path is pinned as an absolute one, so the linked command works from anywhere', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, 'setup', '--bin-dir', binDir, '--no-model'], {
    cwd: s.root,
    env: { ...process.env, SUMO_AGENTS_HOME: 'home' },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(realpathSync(join(binDir, 'sumo')), realpathSync(join(s.home, 'bin', 'sumo')), 'the link must not dangle');
});

test('a directory that shares a command name on PATH is not that command', () => {
  const s = sandbox();
  const fakeBin = join(s.root, 'fake-bin');
  mkdirSync(join(fakeBin, 'herdr'), { recursive: true });
  s.sumo(['setup', '--no-link']);
  const run = s.sumo(['doctor'], { extraEnv: { PATH: `${fakeBin}:/usr/bin:/bin` } });
  assert.match(run.out, /^warn {2}herdr on PATH \(optional/m, run.out);
});

test('config refuses an effort the API does not take and a floor that is no model', async () => {
  const s = sandbox();
  for (const [args, message] of [
    [['config', 'chat.effort', 'banana'], /no such effort "banana"/],
    [['config', 'chat.notify', 'maybe'], /chat\.notify is on or off/],
    [['config', 'chat.screen', 'slow'], /chat\.screen is full, still or plain/],
    [['config', 'jobs.floor', 'gpt'], /jobs\.floor is one of haiku, composer, grok, sonnet, opus, fable: the smallest model a job may run on/],
  ]) {
    const run = s.page(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}`);
    assert.match(run.err, message);
  }
  assert.match(s.page(['config', 'chat.effort', 'xhigh']).out, /chat\.effort = xhigh/);
  assert.match(s.sumo(['config', 'chat.notify']).out, /chat\.notify = on/, 'the bell is on until it is turned off');
  assert.match(s.page(['config', 'chat.notify', 'off']).out, /chat\.notify = off/);
  assert.match(s.sumo(['config', 'chat.screen']).out, /chat\.screen = full/, 'the working line moves, in frames, until told otherwise');
  assert.match(s.page(['config', 'chat.screen', 'still']).out, /chat\.screen = still/);
  assert.match(s.page(['config', 'chat.screen', 'plain']).out, /chat\.screen = plain/);
  assert.match(s.page(['config', 'jobs.floor', 'opus']).out, /jobs\.floor = opus/);
  const { CHAT_EFFORTS } = await import('../src/setup.mjs');
  const { EFFORTS } = await import('../src/route.mjs');
  assert.deepEqual(CHAT_EFFORTS, EFFORTS);
});

test('doctor only warns without herdr: a job runs without it, only its tab is not opened', () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  s.sumo(['setup', '--bin-dir', binDir]);
  const run = s.sumo(['doctor'], { extraEnv: { PATH: `${binDir}:/usr/bin:/bin` } });
  assert.match(run.out, /^warn {2}herdr on PATH \(optional/m, run.out);
  assert.doesNotMatch(run.out, /FAIL {2}herdr/);
});

test('setup says what it skipped and what to run next; a flag of the local model is taken and does nothing, or says it is gone', () => {
  const s = sandbox();
  const run = s.sumo(['setup', '--no-model', '--no-link']);
  assert.equal(run.code, 0, run.err);
  assert.doesNotMatch(run.out, /^model /m, 'there is no model to fetch or to skip');
  assert.match(run.out, /^scorecard none written — the next chat has the strongest Claude model on write it, in the background, or now: sumo scorecard write; until then routing goes by its rule$/m);
  assert.match(run.out, /^command {3}not linked \(--no-link\)/m);
  assert.match(run.out, /^next {6}sumo doctor$/m);
  assert.equal(existsSync(join(s.home, 'models')), false, 'no folder is made for models');

  const source = s.sumo(['setup', '--no-link', '--model-source', 'https://example.com']);
  assert.equal(source.code, 2);
  assert.equal(source.err, 'sumo: --model-source is no longer taken: Sumo has no local model now, and setup downloads nothing\n');
});

test('uninstall asks first, keeps a copy of the memory beside the home, stops a llama-server an older sumo left, removes its links and what it made — and nothing else', async () => {
  const s = sandbox();
  const binDir = join(s.root, 'bin');
  mkdirSync(binDir);
  s.sumo(['setup', '--bin-dir', binDir]);
  s.sumo(['add', 'fact', 'kept across installs']);
  writeFileSync(join(s.home, 'eval.env'), 'MINE=1\n');
  mkdirSync(join(s.home, 'models'), { recursive: true });
  // A stand-in for the server an older Sumo's local model ran on: a process whose command line names this home's models.
  const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'llama-server', '--models-dir', join(s.home, 'models')], { stdio: 'ignore' });
  const path = { PATH: `${binDir}${delimiter}${process.env.PATH}` };
  let copy;
  try {
    const unasked = s.sumo(['uninstall'], { extraEnv: path });
    assert.equal(unasked.code, 2);
    assert.match(unasked.err, /removing sumo cannot be undone, so it asks first — run it in a terminal, or add --yes/);
    assert.equal(existsSync(join(s.home, 'memory.db')), true, 'nothing was removed');
    assert.equal(s.sumo(['uninstall', '--yes'], { extraEnv: { ...path, SUMO_TOOL: '1' } }).code, 1, "the model's shell may not");

    const gone = s.sumo(['uninstall', '--yes'], { extraEnv: path });
    assert.equal(gone.code, 0, gone.err);
    copy = /kept your memory: (\S+\.db)/.exec(gone.out)?.[1];
    assert.ok(copy && copy.startsWith(s.root), gone.out);
    assert.match(gone.out, /stopped the llama-server an older sumo left running/);
    assert.match(gone.out, new RegExp(`removed the sumo link at ${join(binDir, 'sumo').replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`)}`));
    assert.match(gone.out, /left in place, not sumo's: eval\.env/);
    assert.match(gone.out, /last: npm uninstall -g sumo-agents/);
    assert.deepEqual(readdirSync(s.home), ['eval.env'], 'only what sumo did not make is left');
    assert.equal(existsSync(join(binDir, 'sumo')), false);
    await new Promise((resolve) => (server.exitCode !== null || server.signalCode !== null ? resolve() : server.once('exit', resolve)));
  } finally {
    server.kill('SIGKILL');
  }

  // The copy is a database a reinstall can take back.
  const again = sandbox();
  again.sumo(['config']);
  assert.equal(again.sumo(['backup', 'restore', copy, '--yes']).code, 0);
  assert.match(again.sumo(['search', 'installs']).out, /kept across installs/);
});

test('uninstall leaves no home behind for what a chat writes there unasked: the scorecard routing reads, one a write that died left half-made, the memory passes\' locks and the folder Cursor\'s agents run in are sumo\'s, and go with the rest', () => {
  const s = sandbox();
  s.sumo(['config']);
  for (const name of ['scorecard.json', 'scorecard.json.0b5c6f0e-3a51-4c58-9d0b-0a4a3c1f7e11.tmp', 'scribe.lock', 'dream.lock']) writeFileSync(join(s.home, name), '{}\n');
  mkdirSync(join(s.home, 'cursor'));
  writeFileSync(join(s.home, 'cursor', '.git'), 'gitdir: /dev/null/none\n');
  // A file of the user's whose name only looks like one of them stays, and so the home does.
  writeFileSync(join(s.home, 'scorecard.json.mine'), '{}\n');
  const kept = s.sumo(['uninstall', '--yes', '--discard-memory']);
  assert.equal(kept.code, 0, kept.err);
  assert.match(kept.out, /left in place, not sumo's: scorecard\.json\.mine$/m);
  assert.deepEqual(readdirSync(s.home), ['scorecard.json.mine']);

  rmSync(join(s.home, 'scorecard.json.mine'));
  s.sumo(['config']);
  for (const name of ['scorecard.json', 'scribe.lock', 'dream.lock']) writeFileSync(join(s.home, name), '{}\n');
  const gone = s.sumo(['uninstall', '--yes', '--discard-memory']);
  assert.equal(gone.code, 0, gone.err);
  assert.doesNotMatch(gone.out, /left in place/);
  assert.equal(existsSync(s.home), false, 'nothing of it is left, so the folder is gone too');
});

test('uninstall never removes a home that is your own home folder, or above it', () => {
  const s = sandbox();
  for (const home of [homedir(), dirname(homedir()), '/']) {
    const run = s.sumo(['uninstall', '--yes'], { extraEnv: { SUMO_AGENTS_HOME: home } });
    assert.equal(run.code, 1, home);
    assert.match(run.err, /is your home folder, or above it — sumo uninstall removes only a folder of its own/);
  }
});

test('at a terminal, uninstall shows what it will remove and goes ahead only when uninstall is typed', { skip: !HAS_PTY && 'no python3 pty here' }, () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'still here']);
  const declined = s.typed(['uninstall'], 'yes', ':');
  assert.match(declined.out, /^sumo uninstall removes:\n {2}from \S+: .*memory\.db/m);
  assert.match(declined.out, /Your memory is copied first, beside it, to /);
  assert.match(declined.out, /sumo: nothing was removed — the answer was not uninstall/);
  assert.equal(declined.code, 1);
  assert.match(s.sumo(['search', 'here']).out, /still here/);
});
