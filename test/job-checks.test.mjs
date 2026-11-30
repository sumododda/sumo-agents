// Which checks judge a job, when they are run again, and whose change they are held against.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ENTRY } from '../src/paths.mjs';
import { scan, verifyCommands } from '../src/scan.mjs';
import { askedLimit } from '../src/tools.mjs';
import { sandbox } from './helpers.mjs';

const TASK = '## Goal\nMake the thing return 2.\n## Check\n`make test` exits 0.\n';
const REPORT = '## Summary\nThe thing returns 2.\n## Files changed\nsrc.js — returns 2\n## Check\n`make test` → ok\n';
const CHECK_ASKED = /is not closed yet — before DONE counts, check the work against the task/;

/** A committed repository of the given files, known to sumo as `proj`. */
function project(s, files) {
  const dir = join(s.root, 'proj');
  const write = (file, text) => {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), text);
    // A script that names its interpreter is one a person runs by its path.
    if (text.startsWith('#!')) chmodSync(join(dir, file), 0o755);
  };
  for (const [file, text] of Object.entries(files)) write(file, text);
  const git = (...args) => spawnSync('git', ['-C', dir, '-c', 'user.email=test@example.com', '-c', 'user.name=test', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  s.sumo(['project', 'add', dir, '--alias', 'proj']);
  return { dir, git, write, read: (file) => readFileSync(join(dir, file), 'utf8') };
}

function begin(files, task = TASK) {
  const s = sandbox();
  s.routerWillSay('sonnet', 'medium');
  const p = project(s, files);
  const made = s.sumo(['job', 'new', '--project', 'proj', '--title', 'return 2'], { input: task });
  assert.equal(made.code, 0, made.err);
  return { s, p };
}

/** A worker's DONE, past the first one's check against the task. */
function done(s, id = '1') {
  const run = () => s.sumo(['job', 'finish', id, '--status', 'DONE'], { input: REPORT });
  const first = run();
  return CHECK_ASKED.test(first.err) ? run() : first;
}

const runsOf = (p) => (existsSync(join(p.dir, 'runs.log')) ? p.read('runs.log').trim().split('\n').length : 0);
const until = async (ok, ms = 5000) => {
  for (let waited = 0; waited < ms; waited += 50) {
    if (ok()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

test('a DONE the checks refused is checked again at the next finish, though nothing git tracks has changed since', () => {
  // The check fails for want of a file git ignores — an installed dependency, a build folder.
  const { s, p } = begin({ Makefile: 'test:\n\t@echo run >> runs.log; test -f dep/ok\n', '.gitignore': 'dep/\nruns.log\n', 'src.js': '1\n' });
  p.write('src.js', '2\n');
  const refused = done(s);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /blocking: `make test` fails/);
  assert.match(refused.err, /every finish runs the checks again .* `verify` runs them without closing/, 'the refusal says what runs the checks again');
  const before = runsOf(p);
  p.write('dep/ok', '');
  const closed = done(s);
  assert.equal(closed.code, 0, closed.err);
  assert.ok(runsOf(p) > before, 'the check was run again, not answered from the verdict that refused');
});

test('a check that writes a file into the project is run once more on the resulting tree, and the files are named; one that never holds still is refused with the files named', () => {
  const { s, p } = begin({ Makefile: 'test:\n\t@echo ok > test-output.log\n', 'src.js': '1\n' });
  p.write('src.js', '2\n');
  const closed = done(s);
  assert.equal(closed.code, 0, closed.err);
  assert.match(readFileSync(join(s.home, 'jobs', '1', 'report.md'), 'utf8'), /note: files changed while the checks ran \(test-output\.log\), so the checks were run once more, on the resulting tree/);

  const never = begin({ Makefile: 'test:\n\t@date +%s%N >> grows.log; echo $$$$ >> grows.log\n', 'src.js': '1\n' });
  never.p.write('src.js', '2\n');
  const refused = done(never.s);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /blocking: files changed while the checks ran, and again when they were run once more: grows\.log/);
});

test('a check that already passed on this very tree is not run again, and the verdict says so; a changed file runs it again', () => {
  const { s, p } = begin({ Makefile: 'test:\n\t@echo run >> runs.log\n', '.gitignore': 'runs.log\n', 'src.js': '1\n' });
  assert.match(s.sumo(['job', 'baseline', '1']).out, /`make test` passes/);
  assert.equal(runsOf(p), 1);
  // Nothing has changed since the baseline passed: the same commit, the same files.
  const same = s.sumo(['job', 'verify', '1']);
  assert.match(same.out, /`make test` passed — not run again: it passed on this same tree at \d\d:\d\d UTC/);
  assert.equal(runsOf(p), 1, 'the suite is not paid for twice on one tree');

  p.write('src.js', '2\n');
  assert.match(s.sumo(['job', 'verify', '1']).out, /^ {2}`make test` passed$/m);
  assert.equal(runsOf(p), 2, 'a changed tree is a new question');
  const closed = done(s);
  assert.equal(closed.code, 0, closed.err);
  assert.equal(runsOf(p), 2, 'and the DONE rests on the verdict just given');
});

test('a check script added, a lockfile of another package manager, or a Makefile with only a build target does not make the checks a job began with "no longer run"', () => {
  const pkg = (scripts) => JSON.stringify({ name: 'd', scripts });
  // The worker adds a `check` gate: the checks that judged the start still judge the end.
  const gate = begin({ 'package.json': pkg({ test: 'echo test >> runs.log', lint: 'true' }), '.gitignore': 'runs.log\n', 'src.js': '1\n' });
  gate.s.sumo(['job', 'baseline', '1']);
  gate.p.write('package.json', pkg({ test: 'echo test >> runs.log', lint: 'true', check: 'npm run lint && npm test' }));
  const withGate = gate.s.sumo(['job', 'verify', '1']);
  assert.match(withGate.out, /^j1 would be accepted as DONE:/, withGate.out);
  assert.match(withGate.out, /`npm test` passed\n {2}`npm run lint` passed/);
  assert.match(withGate.out, /note: `npm run check` was added since this job began/);

  // pnpm-lock.yaml appears: `npm test` and `pnpm test` are one script, and it is run as it was at the start.
  const lock = begin({ 'package.json': pkg({ test: 'true' }), 'src.js': '1\n' });
  lock.s.sumo(['job', 'baseline', '1']);
  lock.p.write('pnpm-lock.yaml', 'lockfileVersion: 9\n');
  const withLock = lock.s.sumo(['job', 'verify', '1']);
  assert.match(withLock.out, /^j1 would be accepted as DONE:\n {2}`npm test` passed/, withLock.out);

  // A Go project gains a Makefile that only builds: `go test` is still its test.
  const go = begin({ 'go.mod': 'module x\n', 'src.js': '1\n' });
  go.p.write('Makefile', 'build:\n\t@true\n');
  const withMake = go.s.sumo(['job', 'verify', '1']);
  assert.doesNotMatch(withMake.out, /no longer run/);
  assert.match(withMake.out, /`go test \.\/\.\.\.`/);

  // One that is really gone is still refused: the script deleted.
  const gone = begin({ 'package.json': pkg({ test: 'true', lint: 'true' }), 'src.js': '1\n' });
  gone.p.write('package.json', pkg({ test: 'true' }));
  assert.match(gone.s.sumo(['job', 'verify', '1']).out, /blocking: checks that were run when this job began are no longer run: `npm run lint`/);
});

test('a document under specs/ or spec/ is not a test: changing one does not block DONE, while code there still does', () => {
  const { s, p } = begin({ Makefile: 'test:\n\t@true\n', 'specs/api.md': '# API\n', 'docs/spec/openapi.yaml': 'a: 1\n', 'spec/cart_spec.rb': '# expects 1\n' });
  p.write('specs/api.md', '# API v2\n');
  p.write('docs/spec/openapi.yaml', 'a: 2\n');
  assert.match(s.sumo(['job', 'verify', '1']).out, /^j1 would be accepted as DONE:/);
  p.write('spec/cart_spec.rb', '# expects 2\n');
  assert.match(s.sumo(['job', 'verify', '1']).out, /blocking: tests that were already here were changed: spec\/cart_spec\.rb/);
});

test("a test file changed only by a commit that landed while no command of the job's ran is neither held against the job nor passed: the DONE is left for the user, with the files and the commits; one the job had a hand in is refused as ever", () => {
  const files = { Makefile: '.PHONY: test\ntest:\n\t@true\n', 'config.yaml': 'a: 1\n', 'test/a.test.js': '// 1\n', 'test/b.test.js': '// 1\n' };
  const { s, p } = begin(files);
  // The job changes one yaml file; meanwhile two test files are committed — by the user, as far as anyone can see.
  p.write('config.yaml', 'a: 2\n');
  p.write('test/a.test.js', '// the user\n');
  p.write('test/b.test.js', '// the user\n');
  p.git('add', 'test');
  p.git('commit', '-q', '-m', 'the user, meanwhile');
  const sha = p.git('rev-parse', '--short', 'HEAD').stdout.trim();
  const verdict = s.sumo(['job', 'verify', '1']);
  assert.match(verdict.out, /^j1 would be REFUSED as DONE:/, 'when a commit landed is not proof of who made it');
  assert.doesNotMatch(verdict.out, /blocking:/);
  assert.match(verdict.out, new RegExp(`unverified: tests that were already here were changed — test/a\\.test\\.js, test/b\\.test\\.js — only by commits that landed while no command of this job's was running: ${sha} "the user, meanwhile"`));
  const left = done(s);
  assert.equal(left.code, 1);
  assert.match(left.err, /j1 cannot be verified — tests that were already here were changed.*To take the work as it stands: sumo job finish 1 --status DONE --accept/s);
  assert.match(left.err, /a job asks the user to accept it — the ask tool/);
  const accepted = s.sumo(['job', 'finish', '1', '--status', 'DONE', '--accept', 'that commit is mine'], { input: REPORT });
  assert.equal(accepted.code, 0, accepted.err);

  // The job then edits one of them itself, on top: refused outright.
  const own = begin(files);
  own.p.write('test/a.test.js', '// the user\n');
  own.p.git('commit', '-q', '-am', 'the user, meanwhile');
  own.p.write('test/a.test.js', '// the job\n');
  assert.match(own.s.sumo(['job', 'verify', '1']).out, /blocking: tests that were already here were changed: test\/a\.test\.js —/);

  // A commit made while the job's shell ran since the last look is the job's own: refused outright.
  const shell = begin(files);
  const head = shell.p.git('rev-parse', 'HEAD').stdout.trim();
  shell.s.sql((db) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('job.1.head', JSON.stringify({ head, shell: true })));
  shell.p.write('test/a.test.js', '// weakened\n');
  shell.p.git('commit', '-q', '-am', 'by the job');
  assert.match(shell.s.sumo(['job', 'verify', '1']).out, /blocking: tests that were already here were changed: test\/a\.test\.js/);
});

test('a project that declares no check is judged by the check its brief names — kept by sumo when the job is made, and said in the verdict', () => {
  const task = '## Goal\nSay v2 in the README.\n## Check\n`sh check.sh` exits 0. Never run `sh publish.sh`.\n';
  const { s, p } = begin({ 'README.md': '# docs\n', 'check.sh': 'grep -q v2 README.md\n', 'publish.sh': 'touch published\n' }, task);
  const state = JSON.parse(readFileSync(join(s.home, 'jobs', '1', 'verify.json'), 'utf8'));
  assert.deepEqual(state.asked, [{ name: 'check', command: 'sh check.sh' }]);
  assert.match(s.sumo(['job', 'baseline', '1']).out, /the brief's own check is the one that judges this job:\n`sh check\.sh` ALREADY FAILS/);

  // The brief on disk is the job's to write: a job that rewrites its own check there is still judged by the one sumo kept.
  const brief = join(s.home, 'jobs', '1', 'brief.md');
  writeFileSync(brief, readFileSync(brief, 'utf8').replace('`sh check.sh`', '`true`'));
  const refused = done(s);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.err, /`sh check\.sh`/);

  p.write('README.md', '# docs v2\n');
  const closed = done(s);
  assert.equal(closed.code, 0, closed.err);
  assert.match(readFileSync(join(s.home, 'jobs', '1', 'report.md'), 'utf8'), /- `sh check\.sh` passed\n- note: this project declares no check command of its own, so the brief's own check was run: `sh check\.sh`/);
  assert.ok(!existsSync(join(p.dir, 'published')), 'a command the brief warns against is not taken for its check');
});

const askedOf = (check) => {
  const { s } = begin({ 'a.txt': 'one\n', 'check.sh': 'true\n', 'src/app.py': '\n', 'README.md': '\n' }, `## Goal\nKeep a.\n## Check\n${check}\n`);
  return JSON.parse(readFileSync(join(s.home, 'jobs', '1', 'verify.json'), 'utf8')).asked.map((c) => c.command);
};

test("a brief's check is read narrowly: the first fenced block, or a command a line opens with — never a word of prose in backticks, a command that proves nothing, or one that destroys", () => {
  assert.deepEqual(askedOf('```sh\ngrep -q one a.txt\n$ sh check.sh\n```\nExpected output:\n```\ntrue\n```'), ['grep -q one a.txt', 'sh check.sh'], 'the first fenced block, and only that');
  assert.deepEqual(askedOf('`sh check.sh` exits 0.'), ['sh check.sh']);
  assert.deepEqual(askedOf('- Run `sh check.sh`; it prints nothing.'), ['sh check.sh']);
  assert.deepEqual(askedOf('`make` exits 0.'), ['make'], 'a runner is a check in one word');
  // Prose, as two reviews wrote it.
  assert.deepEqual(askedOf('the `date` field is ISO; run `sh check.sh`'), [], 'a word in backticks in the middle of a line is not a command');
  assert.deepEqual(askedOf('`README.md` mentions the flag.\n`src/app.py` imports cleanly: `sh check.sh`'), [], 'nor is a file a line opens with');
  assert.deepEqual(askedOf('`test` passes'), []);
  assert.deepEqual(askedOf('`true && sh check.sh` exits 0'), [], 'no part of it may be a command that proves nothing');
  assert.deepEqual(askedOf('`rm -rf build && make` exits 0'), [], 'nor one that destroys');
  assert.deepEqual(askedOf('`git reset --hard && make` exits 0'), [], 'each part passes the guard a model\'s own command would');
  assert.deepEqual(askedOf('`not-a-program-anywhere --x` exits 0'), []);

  // Nothing qualifying is no check: the DONE is left for the user, as before.
  const none = begin({ 'a.txt': 'one\n' }, '## Goal\nKeep a.\n## Check\nRead it over; the `date` is ISO.\n');
  none.p.write('a.txt', 'two\n');
  assert.match(done(none.s).err, /cannot be verified — this project declares no check.*nothing was run/s);
});

test("a brief's check whose exit status is not the check's own is no check: behind a pipe, a `;`, `||` or a lone `&`, with a substitution or a redirect, behind a wrapper, or under a later heading — `2>&1` and `&&` stay", () => {
  // A failing suite behind `| tail` ends as tail does: it judged every job as passing.
  assert.deepEqual(askedOf('```sh\nsh check.sh 2>&1 | tail -20\n```'), [], 'a pipe ends as its last command does');
  assert.deepEqual(askedOf('`sh check.sh | tee out.log` exits 0'), []);
  assert.deepEqual(askedOf('`sh check.sh; grep -q one a.txt` exits 0'), [], 'after a ; the first failure is thrown away');
  assert.deepEqual(askedOf('`sh check.sh || grep -q one a.txt` exits 0'), []);
  assert.deepEqual(askedOf('`sh check.sh & true` exits 0'), [], 'a lone & ends as what follows it does, and `true` hid behind it');
  assert.deepEqual(askedOf('`sh check.sh & rm -rf src` exits 0'), []);
  assert.deepEqual(askedOf('`sh check.sh $(rm -rf src)` exits 0'), [], 'what a substitution runs is read by nobody');
  assert.deepEqual(askedOf('```\nsh check.sh `rm -rf src`\n```'), []);
  assert.deepEqual(askedOf('`sh check.sh > src/app.py` exits 0'), [], 'a check writes over nothing');
  assert.deepEqual(askedOf('`env true ok` exits 0'), [], 'a wrapper in front of a word that proves nothing is that word');
  assert.deepEqual(askedOf('`env rm -rf src` exits 0'), []);
  assert.deepEqual(askedOf('`command true x` exits 0'), []);
  assert.deepEqual(askedOf('`env FOO=1 nice -n 5 echo ok` exits 0'), []);
  assert.deepEqual(askedOf('`sh -c true` exits 0'), [], 'nor a shell handed a command in a string');
  assert.deepEqual(askedOf('none: read it over.\n### Background\n- `git push` was failing last week'), [], 'a heading of any depth ends the section');
  assert.deepEqual(askedOf('none.\n# Appendix\n```\ngrep -q one a.txt\n```'), []);
  // What a brief honestly writes still judges.
  assert.deepEqual(askedOf('`sh check.sh 2>&1` exits 0'), ['sh check.sh 2>&1']);
  assert.deepEqual(askedOf('`grep -q one a.txt && sh check.sh` exits 0'), ['grep -q one a.txt && sh check.sh']);
  assert.deepEqual(askedOf('`env CI=1 sh check.sh` exits 0'), ['env CI=1 sh check.sh']);
  assert.deepEqual(askedOf('`CI=1 sh check.sh` exits 0'), ['CI=1 sh check.sh']);

  // So a job whose suite is red behind a pipe is not closed on the pipe's word: nothing judged it, and the user decides.
  const piped = begin({ 'a.txt': 'one\n', 'check.sh': 'echo "not ok 1 - works"; exit 1\n' }, '## Goal\nKeep a.\n## Check\n```sh\nsh check.sh 2>&1 | tail -5\n```\n');
  piped.p.write('a.txt', 'two\n');
  const refused = done(piped.s);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.err, /cannot be verified — this project declares no check.*nothing was run/s);
});

const scriptsOf = (check) => {
  const { s } = begin({ 'a.txt': 'one\n', 'check.sh': 'true\n', 'scripts/check.sh': '#!/bin/sh\ntrue\n', 'bin/test': '#!/bin/sh\ntrue\n', 'docs/notes.sh': 'true\n', Makefile: 'test: unit\n\t@true\nunit:\n\t@true\n' }, `## Goal\nKeep a.\n## Check\n${check}\n`);
  return JSON.parse(readFileSync(join(s.home, 'jobs', '1', 'verify.json'), 'utf8')).asked.map((c) => c.command);
};

test("a brief's check is read as a person wrote it: a script of the project run by its path is a check in one word, a `#` line in the fence is a comment, a word is the same word in capitals — and a fence that holds prose is no list of commands", () => {
  assert.deepEqual(scriptsOf('`./scripts/check.sh` exits 0'), ['./scripts/check.sh']);
  assert.deepEqual(scriptsOf('`scripts/check.sh` exits 0'), ['scripts/check.sh']);
  assert.deepEqual(scriptsOf('`bin/test` passes'), ['bin/test']);
  assert.deepEqual(scriptsOf('`docs/notes.sh` is the list'), [], 'a file that cannot be run is a file a line opens with');
  assert.deepEqual(scriptsOf('`../outside.sh` exits 0'), [], 'nor one outside the project');
  assert.deepEqual(scriptsOf('`scripts` holds them'), []);
  // A shell comment in the fence is not a heading that ends the section.
  assert.deepEqual(scriptsOf('```sh\nsh check.sh\n# then the units\ngrep -q one a.txt\n```'), ['sh check.sh', 'grep -q one a.txt']);
  assert.deepEqual(scriptsOf('```\n# the whole suite\nsh check.sh\n```\n# Notes\n```\ngrep -q two a.txt\n```'), ['sh check.sh'], 'while a heading after the fence still ends it');
  // The disk runs `TRUE` and `Echo` as `true` and `echo`.
  for (const proves of ['`TRUE x`', '`True ok`', '`Echo ok`', '`ECHO done`', '`Test -n x`', '`Rm -rf dist && sh check.sh`', '`ENV True x`', '`SH -c true`']) assert.deepEqual(scriptsOf(`${proves} exits 0`), [], proves);
  // A shell handed its command in a string, whichever shell, behind whatever leaves it the same command.
  for (const string of ['`ksh -c true`', '`env sh -c true`', '`fish -c true`', '`/bin/sh -c true`', '`nice -n 5 bash -ec true`', '`env FOO=1 zsh -c "sh check.sh"`']) assert.deepEqual(scriptsOf(`${string} exits 0`), [], string);
  // Expected output written under the command is prose: one line of it that is no command, and the block is not a list of checks.
  assert.deepEqual(scriptsOf('```\n$ sh check.sh\nexpect 0 failures\nmake sure it is green\n```'), [], '`expect` is a program, and `make sure` a target');
  assert.deepEqual(scriptsOf('```\nsh check.sh\nok 12 tests\n```'), []);
  assert.deepEqual(scriptsOf('```\nsh check.sh\n\ngrep -q one a.txt   \n```'), ['sh check.sh', 'grep -q one a.txt'], 'blank lines are nothing');
  // What is in quotes is an argument, whatever it holds.
  assert.deepEqual(scriptsOf('`sh check.sh -t "adds (two) numbers"` passes'), ['sh check.sh -t "adds (two) numbers"']);
  assert.deepEqual(scriptsOf("`sh check.sh --grep 'a|b'` passes"), ["sh check.sh --grep 'a|b'"]);
  assert.deepEqual(scriptsOf('`sh check.sh "$(rm -rf src)"` passes'), [], 'but not what the shell would run inside them');
  assert.deepEqual(scriptsOf('```\nsh check.sh # the whole suite\n```'), ['sh check.sh # the whole suite'], 'and a comment after a command is nobody\'s words');
});

test("a brief's check is read once, left to right, as the shell reads it: an apostrophe inside double quotes closes nothing, so the pipe, `||` or `;` after it is still seen — and a line too long to read is no check", () => {
  for (const hides of [
    '`sh check.sh -t "doesn\'t crash" | grep -v "won\'t fix"`',
    '`sh check.sh -t "doesn\'t crash" | tail -20 # don\'t trim`',
    '`sh check.sh -t "isn\'t slow" || grep -q one a.txt "it\'s red"`',
    '`sh check.sh "a\'" || grep -q one a.txt "\'"`',
    '`sh check.sh "it\'s"; grep -q one a.txt "\'"`',
    '`sh check.sh "it\'s" & grep -q one a.txt "\'"`',
    '`sh check.sh "it\'s" > a.txt "\'"`',
    '`sh check.sh "never closed`',
    '`"sh" -c "true"`',
  ]) assert.deepEqual(scriptsOf(`${hides} exits 0`), [], hides);
  assert.deepEqual(scriptsOf('`sh check.sh -t "doesn\'t crash"` passes'), ['sh check.sh -t "doesn\'t crash"']);
  assert.deepEqual(scriptsOf('`sh check.sh --grep \'a|b\' -t "it\'s (fine)" 2>&1` passes'), ['sh check.sh --grep \'a|b\' -t "it\'s (fine)" 2>&1']);
  const began = performance.now();
  assert.deepEqual(scriptsOf(`\`\`\`\n${'sudo '.repeat(2000)}\n${'env '.repeat(2000)}\nsh check.sh ${'x'.repeat(3000)}\n\`\`\``), []);
  assert.ok(performance.now() - began < 5000, `${Math.round(performance.now() - began)} ms to make a job whose brief holds lines nobody could read`);
});

test("a brief's check is the suite's own exit status, not a word about it: `xargs` with nothing to read, `command -v`, `type`, `which`, a PATH of the brief's choosing and `make -i` are no checks — and `timeout N` in front is taken off as the shell tool takes it off", () => {
  for (const passes of [
    '`xargs sh check.sh`',
    '`xargs -n 1 sh check.sh`',
    '`command -v sh check.sh`',
    '`command -V sh`',
    '`builtin command -v sh`',
    '`type sh check`',
    '`hash sh grep`',
    '`which sh grep`',
    '`env -P ./bin sh check.sh`',
    '`PATH=./bin sh check.sh`',
    '`env PATH=./bin sh check.sh`',
    '`make -i test`',
    '`make --ignore-errors test`',
    '`make -n test`',
    '`make -t test`',
    '`wait sh check.sh`',
  ]) assert.deepEqual(scriptsOf(`${passes} exits 0`), [], passes);
  // macOS has no `timeout`: the shell tool takes the prefix off and keeps the limit itself, and a check is read the same way.
  const limited = askedLimit('timeout 300 sh check.sh', process.env.PATH).command;
  assert.deepEqual(scriptsOf('`timeout 300 sh check.sh` exits 0'), [limited]);
  assert.deepEqual(scriptsOf('`timeout 300 true`'), []);
  assert.deepEqual(scriptsOf('`command sh check.sh` exits 0'), ['command sh check.sh']);
  assert.deepEqual(scriptsOf('`nice -n 5 sh check.sh` exits 0'), ['nice -n 5 sh check.sh']);
  assert.deepEqual(scriptsOf('`make test VERBOSE=1` exits 0'), ['make test VERBOSE=1']);
  // A target the project's makefile does not have is not a check this project can run.
  assert.deepEqual(scriptsOf('`make test unit` exits 0'), ['make test unit']);
  assert.deepEqual(scriptsOf('`make e2e` exits 0'), []);
  assert.deepEqual(scriptsOf('`make test e2e` exits 0'), []);
});

test('the check a brief names as its proof is run beside the checks the project declares, and has to pass', () => {
  const files = { Makefile: 'lint:\n\t@true\n', 'check.sh': 'grep -q v2 README.md\n', 'README.md': '# docs\n' };
  const { s, p } = begin(files, '## Goal\nSay v2 in the README.\n## Check\n`sh check.sh` exits 0.\n');
  assert.match(s.sumo(['job', 'baseline', '1']).out, /`make lint` passes[\s\S]*`sh check\.sh` ALREADY FAILS|`sh check\.sh` ALREADY FAILS[\s\S]*`make lint` passes/);
  p.write('notes.txt', 'work that proves nothing\n');
  const refused = done(s);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.err, /blocking: `sh check\.sh` still fails as it did when this job began, and the brief names it as the check that proves this work/);
  p.write('README.md', '# docs v2\n');
  const closed = done(s);
  assert.equal(closed.code, 0, closed.err);
  assert.match(readFileSync(join(s.home, 'jobs', '1', 'report.md'), 'utf8'), /`make lint` passed[\s\S]*`sh check\.sh` passed|`sh check\.sh` passed[\s\S]*`make lint` passed/);
});

test('a check that passed is answered from before only when the verdict it passed in passed whole: after a refusal, a change git cannot see runs everything again', () => {
  const pkg = JSON.stringify({ name: 'd', scripts: { test: 'echo test >> runs.log; test -f dep/ok', lint: 'test -f dep/linted' } });
  const { s, p } = begin({ 'package.json': pkg, '.gitignore': 'dep/\nruns.log\n', 'src.js': '1\n' });
  p.write('dep/ok', '');
  p.write('src.js', '2\n');
  const first = s.sumo(['job', 'verify', '1']);
  assert.match(first.out, /`npm test` passed\n {2}`npm run lint` FAILED/);
  // Only files git ignores change: one mends the lint, one breaks what the test reads.
  p.write('dep/linted', '');
  spawnSync('rm', [join(p.dir, 'dep', 'ok')]);
  const second = s.sumo(['job', 'verify', '1']);
  assert.match(second.out, /^j1 would be REFUSED as DONE:\n {2}`npm test` FAILED/, second.out);
  assert.doesNotMatch(second.out, /not run again/);
  assert.equal(runsOf(p), 2);
});

test('"it already failed" does not close a job that did nothing, nor one whose brief names that check as its proof; a failure that is neither is still only a line to look at', () => {
  const red = { Makefile: 'test:\n\t@test "$$(cat status)" = ok || { echo "FAIL old case"; exit 1; }\nlint:\n\t@true\n', status: 'broken\n', 'src.js': '1\n' };
  // Nothing done at all.
  const idle = begin(red, '## Goal\nTidy src.js.\n## Check\nnone: read it over.\n');
  assert.match(idle.s.sumo(['job', 'baseline', '1']).out, /`make test` ALREADY FAILS/);
  const nothing = done(idle.s);
  assert.equal(nothing.code, 1);
  assert.match(nothing.err, /blocking: `make test` still fails as it did when this job began, and nothing in the project has changed — no work was done/);

  // Work done, but the red check is the one the brief says proves it.
  const named = begin(red, '## Goal\nMake the test pass.\n## Check\n`make test` exits 0.\n');
  named.s.sumo(['job', 'baseline', '1']);
  named.p.write('src.js', '2\n');
  const still = done(named.s);
  assert.equal(still.code, 1);
  assert.match(still.err, /blocking: `make test` still fails as it did when this job began, and the brief names it as the check that proves this work/);
  named.p.write('status', 'ok\n');
  assert.equal(done(named.s).code, 0, 'mended, it closes');

  // Work done on something else, in a project whose suite was red before: not the job's to mend.
  const other = begin(red, '## Goal\nTidy src.js.\n## Check\n`make lint` exits 0.\n');
  other.s.sumo(['job', 'baseline', '1']);
  other.p.write('src.js', '2\n');
  const closed = done(other.s);
  assert.equal(closed.code, 0, closed.err);
  assert.match(closed.out, /look at: `make test` was already failing when this job began/);
});

test('a check that was flaky when the job began is excused no further than one that plainly failed: still failing, it does not close a job that did nothing, nor one whose brief names it as its proof', () => {
  // Red before and after on the same case, with an error line that differs from run to run — a temporary path, a pid — so the baseline calls it flaky.
  const red = { Makefile: 'test:\n\t@test "$$(cat status)" = ok || { echo "FAIL old case"; echo "error: cannot open /tmp/run-$$$$/out.json"; exit 1; }\nlint:\n\t@true\n', status: 'broken\n', 'src.js': '1\n' };
  const idle = begin(red, '## Goal\nTidy src.js.\n## Check\nnone: read it over.\n');
  assert.match(idle.s.sumo(['job', 'baseline', '1']).out, /`make test` is FLAKY/);
  const nothing = done(idle.s);
  assert.equal(nothing.code, 1, nothing.out);
  assert.match(nothing.err, /blocking: `make test` still fails as it did when this job began, and nothing in the project has changed — no work was done/);

  const named = begin(red, '## Goal\nMake the test pass.\n## Check\n`make test` exits 0.\n');
  assert.match(named.s.sumo(['job', 'baseline', '1']).out, /`make test` is FLAKY/);
  named.p.write('src.js', '2\n');
  const still = done(named.s);
  assert.equal(still.code, 1, still.out);
  assert.match(still.err, /blocking: `make test` still fails as it did when this job began, and the brief names it as the check that proves this work/);
  named.p.write('status', 'ok\n');
  assert.equal(done(named.s).code, 0, 'mended, it closes');

  // Work done on something else: a flaky failure that is not the job's to mend is still only a line to look at.
  const other = begin(red, '## Goal\nTidy src.js.\n## Check\n`make lint` exits 0.\n');
  other.s.sumo(['job', 'baseline', '1']);
  other.p.write('src.js', '2\n');
  const closed = done(other.s);
  assert.equal(closed.code, 0, closed.err);
  assert.match(closed.out, /look at: `make test` failed, and it was flaky when this job began/);
});

test('a check red when the job began whose failure reads differently on every run cannot tell a new failure from the old: the DONE is left for the user, not refused for ever', () => {
  // The failing case carries a name that changes each run — a temporary path — so no recorded run names what fails now.
  const red = { Makefile: 'test:\n\t@echo "not ok 1 - writes /tmp/x-$$$$"; exit 1\nlint:\n\t@true\n', 'src.js': '1\n' };
  const other = begin(red, '## Goal\nTidy src.js.\n## Check\n`make lint` exits 0.\n');
  assert.match(other.s.sumo(['job', 'baseline', '1']).out, /`make test` is FLAKY/);
  other.p.write('src.js', '2\n');
  const left = done(other.s);
  assert.equal(left.code, 1, left.out);
  assert.doesNotMatch(left.err, /blocking: `make test`/, 'nothing the job can do would ever lift it');
  assert.match(left.err, /cannot be verified.*`make test` failed, and it failed differently on each run when this job began.*--accept/s);
  // Named by the brief as its proof, or with nothing done, it still has to pass.
  const named = begin(red, '## Goal\nMake the test pass.\n## Check\n`make test` exits 0.\n');
  named.s.sumo(['job', 'baseline', '1']);
  named.p.write('src.js', '2\n');
  assert.match(done(named.s).err, /blocking: `make test` still fails as it did when this job began, and the brief names it/);
});

test('a Swift package, an Elixir, Gradle, Maven, .NET, RSpec or Zig project has its toolchain\'s own test as its check; a project that declares a test keeps its own', () => {
  const at = (files) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sumo-scan-')));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    return dir;
  };
  const checks = (files) => verifyCommands(at(files)).map((c) => c.command);
  assert.deepEqual(checks({ 'Package.swift': '// swift-tools-version:5.9\n' }), ['swift test']);
  assert.match(scan(at({ 'Package.swift': '' })).find((f) => f.key === 'commands').body, /build `swift build` · test `swift test`/);
  assert.deepEqual(checks({ 'mix.exs': '' }), ['mix test']);
  assert.deepEqual(checks({ gradlew: '', 'build.gradle.kts': '' }), ['./gradlew test']);
  assert.deepEqual(checks({ 'pom.xml': '<project/>' }), ['mvn test']);
  assert.deepEqual(checks({ 'App.sln': '' }), ['dotnet test']);
  assert.deepEqual(checks({ Gemfile: "gem 'rspec'\n" }), ['bundle exec rspec']);
  assert.deepEqual(checks({ 'build.zig': 'const t = b.step("test", "Run the tests");\n' }), ['zig build test']);
  assert.deepEqual(checks({ 'build.zig': 'const exe = b.addExecutable(.{});\n' }), [], 'a Zig build with no test step has none');
  assert.deepEqual(checks({ 'build.gradle': '' }), [], 'Gradle without its wrapper is not guessed at');
  assert.deepEqual(checks({ 'Package.swift': '', Makefile: 'test:\n\t@true\n' }), ['make test'], "the project's own test is the one");
  assert.deepEqual(checks({ 'go.mod': 'module x\n', Makefile: 'build:\n\t@true\n' }), ['go test ./...'], 'a Makefile that only builds does not hide the toolchain\'s test');
});

test('a baseline refused because files changed names them, and the Finder\'s .DS_Store is nobody\'s change', () => {
  const { s, p } = begin({ Makefile: 'test:\n\t@true\n', 'src.js': '1\n' });
  p.write('.DS_Store', 'x');
  mkdirSync(join(p.dir, 'docs'));
  p.write('docs/.DS_Store', 'x');
  assert.match(s.sumo(['job', 'baseline', '1']).out, /^`make test` passes$/m, 'a stray .DS_Store does not count as an edit');
  s.sumo(['job', 'abandon', '1']);

  s.sumo(['job', 'new', '--project', 'proj', '--title', 'again'], { input: TASK });
  p.write('src.js', '2\n');
  p.write('notes.txt', 'x\n');
  assert.match(s.sumo(['job', 'baseline', '2']).out, /no baseline taken: files have already changed since this job began \(src\.js, notes\.txt\), so a baseline now would include your own edits/);
});

test('a check that runs for minutes is said while it runs: `sumo job show` and `sumo job list` name it and how long it has run, and a watched job\'s record gets a line as it starts and as it ends', async () => {
  const { s, p } = begin({ Makefile: 'test:\n\t@touch started; while [ ! -f go ]; do sleep 0.1; done\n', '.gitignore': 'started\ngo\n', 'src.js': '1\n' });
  const live = join(s.home, 'jobs', '1', 'live.log');
  writeFileSync(live, '');
  const run = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, 'job', 'baseline', '1'], { env: { ...process.env, SUMO_AGENTS_HOME: s.home }, stdio: 'ignore' });
  try {
    assert.ok(await until(() => existsSync(join(p.dir, 'started'))), 'the check started');
    assert.match(s.sumo(['job', 'show', '1']).out, /^now: checks: make test \(\d+s\) — baseline$/m);
    assert.match(s.sumo(['job', 'list']).out, /^j1 \[worker·proj·[^\]]+\] return 2 {3}— checks: make test \(\d+s\)$/m);
    assert.match(readFileSync(live, 'utf8'), /^ {2}checks \(baseline\): `make test` …\n$/);
  } finally {
    p.write('go', '');
  }
  await new Promise((r) => run.on('close', r));
  assert.match(readFileSync(live, 'utf8'), /checks \(baseline\): `make test` passed in \d+s\n$/);
  assert.doesNotMatch(s.sumo(['job', 'show', '1']).out, /^now:/m, 'nothing is said once the check is over');
});

test('review findings are counted however the reviewer marks them — bullets, bold numbers, `1)` — a line a finding wraps onto is not one more, and findings no line of which is marked are sent back', () => {
  const { s, p } = begin({ Makefile: 'test:\n\t@true\n', 'src.js': '1\n' });
  p.write('src.js', '2\n');
  assert.equal(done(s).code, 0);
  const review = (findings) => {
    const made = s.sumo(['job', 'new', '--project', 'proj', '--title', 'review', '--agent', 'reviewer', '--reviews', '1'], { input: '## Goal\njudge\n' });
    const id = /created j(\d+)/.exec(made.out)[1];
    const closed = s.sumo(['job', 'finish', id, '--status', 'DONE'], { input: `## Summary\nnot trustworthy\n## Asked vs built\nmissing\n## Findings\n${findings}\n## Minor\nnone\n` });
    return { id, closed, important: s.sql((db) => db.prepare('SELECT important FROM jobs WHERE id = 1').get().important) };
  };
  const four = (mark) => [1, 2, 3, 4].map((n) => `${mark(n)} src.js:${n} — returns the wrong value when x is 0 — add a test`).join('\n');
  assert.equal(review(four((n) => `${n}.`)).important, 4);
  assert.equal(review(four(() => '-')).important, 4);
  assert.equal(review(four((n) => `**${n}.**`)).important, 4);
  assert.equal(review(four((n) => `${n})`)).important, 4);
  assert.equal(review('1. `src.js:1` — wrong\nsrc.js:2 is where it is called from').important, 1, 'a wrapped line that opens with a path is the same finding');
  assert.equal(review('src.js:1 — wrong\nsrc.js:2 — wrong too').important, 2, 'with no marks at all, a line that opens with a place is one');
  assert.equal(review('None.').important, 0);

  const prose = review('The change returns the wrong value when x is 0, and the test for it is missing.');
  assert.equal(prose.closed.code, 1, 'findings that cannot be counted do not close the review as if there were none');
  assert.match(prose.closed.err, /its "## Findings" could not be counted: number each finding/);
  assert.match(s.sumo(['job', 'show', prose.id]).out, /reviewer·proj·(not started|running)/);

  // Four findings, written as bullets: the work can be done again.
  review(four(() => '-'));
  const retried = s.sumo(['job', 'retry', '1']);
  assert.equal(retried.code, 0, retried.err);
});
