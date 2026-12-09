import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, ftruncateSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { isSecretPath } from './guard.mjs';
import { UsageError } from './memory.mjs';
import { redact, secretShape } from './redact.mjs';
import { guardedIn, ownGit } from './sandbox.mjs';
import { readPlainFile, stillDeclared, verifyCommands } from './scan.mjs';
import { digest, killGroup } from './tools.mjs';

/**
 * A job's work, judged by running things rather than by reading the report.
 *
 * One discipline, kept in one place: whoever did the work does not grade it.
 * The project's own checks are run before the work and after it, so a failure
 * that was already there is never blamed on the job and a new one is never
 * waved through; and the tests that judge a change are not part of the change.
 *
 * Everything degrades rather than blocks when it cannot know: a project that is
 * not in git has no "what changed", a project with no commands has nothing to
 * run, and both are said in the verdict instead of being guessed at.
 */

const DEFAULT_TIMEOUT_MS = 540_000; // under the ten minutes a harness gives one shell command
const OUTPUT_TAIL_LINES = 200;
/** How much of a log's end is read to find those lines: a check can print far more than is ever kept. */
const OUTPUT_TAIL_BYTES = 1024 * 1024;
const MAX_SCANNED_FILE_BYTES = 200_000;

/**
 * Paths whose job is to judge other code. Fixtures beside tests count: editing one can weaken the test that reads it.
 * Under `spec/` or `specs/` only code does: those folders hold written specifications as often as RSpec's — `specs/api.md`,
 * `docs/spec/openapi.yaml` — and a document is not a test.
 */
const TEST_PATH =
  /(^|\/)(tests?|__tests__)\/|(^|\/)specs?\/.*\.(?:[cm]?[jt]sx?|rb|py|go|rs|java|kt|kts|scala|swift|cs|fs|php|exs?|clj[sc]?|coffee|lua|dart|groovy|feature)$|[._](test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$/i;

/**
 * The settings of a checker — the type checker, the linter, the test runner. Changing one can loosen what judges the
 * change (`"strict": false`, a test path ignored) as surely as editing a test can. Flagged for a person, not blocking:
 * a new path alias or a new lint rule are honest reasons to touch one.
 */
const CHECKER_CONFIG =
  /(^|\/)(tsconfig[^/]*\.json|jsconfig\.json|\.eslintrc[^/]*|eslint\.config\.[cm]?[jt]s|(jest|vitest|karma|playwright)\.config\.[cm]?[jt]s|pytest\.ini|tox\.ini|setup\.cfg|conftest\.py|\.flake8|mypy\.ini|ruff\.toml|\.golangci\.ya?ml|phpunit\.xml(\.dist)?|\.rubocop\.yml)$/;

/** Ways of telling a checker to look away. Reported, never blocking: each has honest uses, and a person should see them. */
const LOOKS_AWAY =
  /eslint-disable|@ts-ignore|@ts-nocheck|@ts-expect-error|#\s*noqa|#\s*type:\s*ignore|pylint:\s*disable|\/\/\s*nolint|#\[ignore\]|\b(?:it|test|describe)\.(?:skip|only)\b|\bx(?:it|describe)\(|@pytest\.mark\.skip|@unittest\.skip|\bt\.Skip\(|@Disabled\b|@Ignore\b/;

function git(root, args) {
  try {
    return execFileSync('git', ['-C', root, '-c', 'core.quotePath=false', ...ownGit(args, root)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

/** A diff as git itself writes it, whatever the user has configured: no external tool, no colour, the usual prefixes — it is parsed, hashed and handed to a reviewer. */
export const DIFF = ['diff', '--no-ext-diff', '--no-color', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];

const lines = (text) => (text ?? '').split('\n').filter(Boolean);

/** The project's files, as a pathspec — without the Finder's own `.DS_Store`, which appears beside any folder that is opened and is nobody's change. */
const SCOPE = ['--', '.', ':(exclude,glob)**/.DS_Store'];

/** A repository with at least one commit — the least there must be for "what changed" to mean anything. */
export const hasCommit = (root) => Boolean(git(root, ['rev-parse', 'HEAD'])?.trim());

/**
 * Whether the recorded start can still be compared against. Nothing points at
 * a snapshot commit, so git may collect it from a job left open for weeks —
 * and a diff against a missing commit looks exactly like "nothing changed".
 */
/** The content hash of each file that is there, asked of git in one call; a file that is gone has none. */
function hashesOf(root, files) {
  // An untracked repository inside the project is listed as `dir/`: it has no content hash, and asking for one fails the call for every file.
  const there = files.filter((f) => !f.endsWith('/') && existsSync(join(root, f)));
  if (there.length === 0) return new Map();
  try {
    const out = execFileSync('git', ['-C', root, ...ownGit(['hash-object', '--stdin-paths'], root)], { input: `${there.join('\n')}\n`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    return new Map(out.split('\n').slice(0, there.length).map((hash, i) => [there[i], hash]));
  } catch {
    // One path git will not hash (a directory, an odd name) must not hide the others: they are asked one at a time.
    return new Map(there.map((f) => [f, git(root, ['hash-object', '--', f])?.trim()]).filter(([, hash]) => hash));
  }
}

export const stillThere = (root, snap) => git(root, ['cat-file', '-e', `${snap.base}^{commit}`]) !== null;

/**
 * Where the work starts from. `git stash create` writes the tree as it is —
 * uncommitted edits included — into a commit nobody points at, touching neither
 * the index nor the files, so "what this job changed" never includes what the
 * user had already changed.
 */
export function snapshot(root) {
  const head = git(root, ['rev-parse', 'HEAD'])?.trim();
  if (!head) return null; // not a repository, or one with no commit to compare against
  const stashed = git(root, ['stash', 'create'])?.trim();
  const dirty = lines(git(root, ['status', '--porcelain', ...SCOPE])).some((l) => !l.startsWith('??'));
  const untracked = lines(git(root, ['ls-files', '--others', '--exclude-standard', ...SCOPE]));
  const snap = {
    base: stashed || head,
    // The commit the branch stood at: what is committed on top of it later may be someone else's (`notTheJobs`).
    head,
    // A dirty tree that could not be captured (no git identity, say) leaves earlier edits mixed into the job's.
    mixed: dirty && !stashed,
    untracked,
    // git says nothing about a file it does not track, so what each one held is written down here.
    hashes: Object.fromEntries(hashesOf(root, untracked)),
  };
  // The tree before any work, so "has anything changed yet?" is a comparison and not a guess.
  return { ...snap, fingerprint: changesSince(root, snap).fingerprint };
}

/** What differs from the snapshot now, and a fingerprint of it, so a verdict can be tied to the exact tree it judged. */
export function changesSince(root, snap) {
  // A diff git could not give — the start is gone, or the diff is too large to read — is not "nothing changed".
  const diff = git(root, [...DIFF, snap.base, ...SCOPE]);
  if (diff === null) throw new UsageError(`what changed in ${root} since ${snap.base.slice(0, 12)} could not be read from git — the recorded start is gone, or the diff is too large`);
  const tracked = lines(git(root, [...DIFF, '--name-status', snap.base, ...SCOPE])).map((l) => {
    const [status, ...paths] = l.split('\t');
    return { status: status[0], path: paths[0], to: paths[1] ?? null };
  });
  const before = new Set(snap.untracked);
  const created = lines(git(root, ['ls-files', '--others', '--exclude-standard', ...SCOPE])).filter((f) => !before.has(f));
  // A file that was there before the work but never added to git: its content is compared with what was written down, since git will not.
  // A start recorded before `.DS_Store` was left out may hold one: it is passed over here too.
  const was = Object.entries(snap.hashes ?? {}).filter(([file]) => !/(^|\/)\.DS_Store$/.test(file));
  const now = hashesOf(root, [...created, ...was.map(([file]) => file)]);
  const outside = was.filter(([file, hash]) => now.get(file) !== hash).map(([file]) => ({ status: now.has(file) ? 'M' : 'D', path: file, to: null, untracked: true }));
  const hash = createHash('sha256').update(diff);
  for (const file of [...created, ...outside.map((c) => c.path)]) hash.update(`\0${file}:${now.get(file) ?? ''}`);
  return { tracked: [...tracked, ...outside], created, fingerprint: hash.digest('hex') };
}

/** A look at the tree: what differs from the snapshot, and each such file's content hash now (`state`; `gone` for one that is no longer there), to compare with a later look. */
function lookAt(root, snap) {
  const changes = changesSince(root, snap);
  // Tracked paths are given from the top of the repository; hashed from there, whatever folder of it the project is.
  const top = git(root, ['rev-parse', '--show-toplevel'])?.trim() || root;
  const tracked = changes.tracked.filter((c) => !c.untracked).map((c) => c.to ?? c.path);
  const untracked = [...changes.created, ...changes.tracked.filter((c) => c.untracked).map((c) => c.path)];
  const hashed = new Map([...hashesOf(top, tracked), ...hashesOf(root, untracked)]);
  return { ...changes, state: new Map([...tracked, ...untracked].map((f) => [f, hashed.get(f) ?? 'gone'])) };
}

/** The files that differ between two looks at the tree, by name: changed, appeared, or back as they began in between. */
const movedBetween = (earlier, later) => [...new Set([...earlier.state.keys(), ...later.state.keys()])].filter((f) => earlier.state.get(f) !== later.state.get(f)).sort();

/** The commit a tree stands at and the fingerprint of what differs from the job's start: two runs of a check on the same of both judged the same files. */
function treeKey(root, fingerprint) {
  const head = git(root, ['rev-parse', 'HEAD'])?.trim();
  return head && fingerprint ? `${head}:${fingerprint}` : null;
}

/** The commits from one commit up to HEAD, newest first; none when HEAD does not descend from it, or when they are more than anyone commits beside a job. */
const COMMITS_MAX = 200;
export function commitsSince(root, from) {
  if (!from || git(root, ['merge-base', '--is-ancestor', from, 'HEAD']) === null) return [];
  const found = lines(git(root, ['rev-list', `--max-count=${COMMITS_MAX + 1}`, `${from}..HEAD`]));
  return found.length > COMMITS_MAX ? [] : found;
}

/** How many changed files are asked about, one git call each, before the rest are simply taken as the job's. */
const OTHERS_PATHS_MAX = 300;

/**
 * The changed files that are not the job's doing: every commit that touched one since the job began is one somebody
 * else made (`others` — commits seen to land while no command of the job's was running), and the file is as its last
 * commit left it. A file the job has a hand in as well — an edit on top, a commit of its own, or a change its own calls
 * were seen to make before somebody committed it (`mine`; `*` when that could not be told) — stays the job's, whole.
 * This is evidence, never proof: the job's shell can write the repository, and what it leaves running can commit later.
 * Nothing is passed on it — it only decides whether a changed test, a secret file or an added key is refused outright or put to the user (`verify`).
 */
function notTheJobs(root, snap, others, mine, changes) {
  const theirs = new Set(others);
  const own = new Set(mine);
  if (!snap.head || theirs.size === 0 || own.has('*') || !commitsSince(root, snap.head).some((sha) => theirs.has(sha))) return new Set();
  const found = new Set();
  for (const c of changes.tracked.filter((t) => !t.untracked && !own.has(t.path) && !own.has(t.to)).slice(0, OTHERS_PATHS_MAX)) {
    const names = [c.path, c.to].filter(Boolean).map((p) => `:(top,literal)${p}`);
    const touched = lines(git(root, ['rev-list', `${snap.head}..HEAD`, '--', ...names]));
    if (touched.length === 0 || !touched.every((sha) => theirs.has(sha))) continue;
    if (git(root, ['diff', '--quiet', 'HEAD', '--', ...names]) === null) continue;
    found.add(c.path);
  }
  return found;
}

function timeoutMs() {
  const asked = Number(process.env.SUMO_AGENTS_CHECK_TIMEOUT_MS);
  return Number.isFinite(asked) && asked > 0 ? asked : DEFAULT_TIMEOUT_MS;
}

/** The last lines of a check's log, read from its end rather than whole. */
function checkOutput(fd, failed) {
  const size = fstatSync(fd).size;
  const start = Math.max(0, size - OUTPUT_TAIL_BYTES);
  const bytes = Buffer.alloc(size - start);
  const lines = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, start)).toString('utf8').trimEnd().split('\n');
  // Read from inside a line, the first piece is half of one.
  if (start > 0 && lines.length > 1) lines.shift();
  const failures = (failed && start === 0 && namedFailures(lines)) || [];
  return { output: lines.slice(-OUTPUT_TAIL_LINES).join('\n'), failures };
}

/** The sandbox a job's process hands down for its checks: the wrap's words, or null — none given, or one that is not a list of words. */
function checksWrapOf(env) {
  try {
    const wrap = JSON.parse(env.SUMO_CHECKS_WRAP ?? 'null');
    return Array.isArray(wrap) && wrap.length > 0 && wrap.every((w) => typeof w === 'string') ? wrap : null;
  } catch {
    return null;
  }
}

/** What a run of the checks is called where a person reads it. */
const PHASE = { baseline: 'baseline', verify: 'verify', again: 'run again' };
const tookSaid = (ms) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}m${String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')}s` : `${Math.max(1, Math.round(ms / 1000))}s`);

/** Where the check a job is running right now is written down, for whoever watches the job (`activityOf`, src/jobs.mjs). */
export const activityFile = (dir) => join(dir, 'activity.json');

/**
 * A check can run for minutes with nothing said, in a process that is waiting on it: what runs, and since when, is written
 * into the job's folder before it starts and taken away when it ends, and a line each way goes into the record a watcher
 * follows (`live.log`), where there is one. For the screen only — nothing reads it back as fact. Never a reason to fail a check.
 */
function saidWhile(dir, prefix, command, run) {
  const live = join(dir, 'live.log');
  const say = (text) => {
    try {
      // Opened without making it, and written through that one descriptor: looked for first and then appended to by name,
      // the file written could be another than the one seen.
      const fd = openSync(live, constants.O_WRONLY | constants.O_APPEND);
      try {
        writeSync(fd, redact(text).text);
      } finally {
        closeSync(fd);
      }
    } catch {
      // Nobody is told; the check runs all the same.
    }
  };
  try {
    writeFileSync(activityFile(dir), `${JSON.stringify({ phase: PHASE[prefix] ?? prefix, command, since: new Date().toISOString(), pid: process.pid })}\n`, { mode: 0o600 });
  } catch {
    // As above.
  }
  say(`  checks (${PHASE[prefix] ?? prefix}): \`${command}\` …\n`);
  try {
    const result = run();
    say(`  checks (${PHASE[prefix] ?? prefix}): \`${command}\` ${result.ok ? 'passed' : result.timedOut ? 'ran past its time limit' : 'failed'} in ${tookSaid(result.ms)}\n`);
    return result;
  } finally {
    rmSync(activityFile(dir), { force: true });
  }
}

/** Runs each command where the project lives and keeps the end of what it printed, which is where runners put the failures. */
function runChecks(root, commands, dir, prefix) {
  const named = new Map();
  return commands.map(({ name, command }) => saidWhile(dir, prefix, command, () => {
    const started = Date.now();
    // In a group of its own, the time limit reaches everything the check started. That takes it out of this process's group,
    // which is what a stop kills — so a watcher in the check's group ends it once this process is gone.
    const watcher = `(while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; kill -9 0) </dev/null >/dev/null 2>&1 &\n`;
    // Two checks of one name each keep their own output.
    const nth = (named.get(name) ?? 0) + 1;
    named.set(name, nth);
    const file = join(dir, `${prefix}-${name}${nth > 1 ? `-${nth}` : ''}.txt`);
    // Printed into the file, not a pipe: a pipe stays open while anything the check left running holds it, and would be waited on to the time limit.
    // Its end is read and written back through the same descriptor, so the file kept is the file the check printed into.
    const into = openSync(file, 'w+', 0o600);
    try {
      // A job's checks run the project's code, perhaps tests the model wrote: in the sandbox its shell is in, handed down by the
      // job's own process (SUMO_CHECKS_WRAP), while this process — which records the verdict in sumo's memory — stays outside it.
      const wrap = checksWrapOf(process.env);
      const script = `${watcher}${command}`;
      const run = wrap
        ? spawnSync(wrap[0], [...wrap.slice(1), '/bin/sh', '-c', script], { cwd: root, detached: true, stdio: ['ignore', into, into], timeout: timeoutMs(), killSignal: 'SIGKILL' })
        : spawnSync(script, { cwd: root, shell: true, detached: true, stdio: ['ignore', into, into], timeout: timeoutMs(), killSignal: 'SIGKILL' });
      const timedOut = run.error?.code === 'ETIMEDOUT';
      // Whatever it left running goes with it, so nothing writes to the file once it is read.
      killGroup(run.pid);
      const { output, failures } = checkOutput(into, run.status !== 0);
      ftruncateSync(into);
      writeSync(into, `$ ${command}\n${output}\n${timedOut ? '\n(stopped: it ran past the time limit)\n' : ''}`, 0);
      return { name, command, ok: run.status === 0, failures, status: run.status, timedOut, ms: Date.now() - started, file };
    } finally {
      closeSync(into);
    }
  }));
}

/** A line of a check's log that names a failure: runners print the failing test, or the error, on it. */
const FAILURE_LINE = /\b(?:fail(?:s|ed|ing|ures?)?|errors?|not ok)\b|[✗✕✖]/i;
/** A time a runner prints, which differs from one run to the next when nothing else does. */
const TIMING = /\b\d+(?:\.\d+)?\s?m?s\b/g;

/** How long a named case took, after its name — `(0.84ms)`, `(5.1 s)`, vitest's bare `50ms`: it differs from one run to the next. */
const CASE_TIME = /\s*(?:\(\d+(?:\.\d+)?\s?m?s\)|\s\d+(?:\.\d+)?\s?m?s)$/;
const countOf = (line, pattern) => Number(pattern.exec(line)?.[1] ?? 0);
/** A runner's own count of what failed — a line that is never a name — and how many it says. */
const COUNTS = [
  // pytest: `==== 1 failed, 2 passed, 1 error in 0.02s ====`, bare under -q.
  [/^=*\s*\d+ (?:failed|passed|errors?|skipped|deselected|xfailed|xpassed|warnings?|rerun)\b.* in \d+(?:\.\d+)?s\b/, (l) => countOf(l, /(\d+) failed/) + countOf(l, /(\d+) errors?\b/)],
  // unittest: `FAILED (failures=1, errors=1)`.
  [/^FAILED \(\w+=\d+(?:, \w+=\d+)*\)$/, (l) => countOf(l, /\bfailures=(\d+)/) + countOf(l, /\berrors=(\d+)/)],
  // jest `Tests:  1 failed, 1 passed`, vitest `Tests  1 failed | 1 passed`; node:test's spec and TAP; cargo, a line a target; mocha.
  [/^Tests:?\s+\d+ failed\b/, (l) => countOf(l, /(\d+) failed/)],
  [/^(?:ℹ|#) fail \d+$/, (l) => countOf(l, /(\d+)/)],
  [/^test result: FAILED\./, (l) => countOf(l, /(\d+) failed/)],
  [/^\d+ failing$/, (l) => countOf(l, /(\d+)/)],
];

/**
 * The cases a check's runner says failed, each under the file, target or package it printed it under — two tests called
 * `works` in two files are two cases — or null when they cannot be compared: fewer named than the runner's own count, or
 * a run it stopped before the rest of the suite ran, which hides whatever it never reached. A count is never a name.
 */
function namedFailures(lines) {
  const names = [];
  let total = null;
  // Where the cases that follow were printed: a cargo target, node's `test at <file>`. Go's are placed by the `FAIL<tab><package>`
  // line that ends their package; node's spec reporter lists its failures again under their files, and that list names them.
  let where = '';
  let unplaced = [];
  let listed = [];
  let summary = false;
  let tap = null;
  let rerun = false;
  let everyTarget = false;
  for (const raw of lines) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (/^!+ stopping after \d+ failures? !+$|^Interrupted: /.test(line)) return null;
    if (/^error: test failed, to rerun pass\b/.test(line)) rerun = true;
    if (/^error: \d+ targets? failed:$/.test(line)) everyTarget = true;
    const count = COUNTS.find(([pattern]) => pattern.test(line));
    if (count) {
      total = (total ?? 0) + count[1](line);
      continue;
    }
    let m;
    if ((m = /^Running (?:unittests )?(\S+)/.exec(line) ?? /^(Doc-tests \S+)/.exec(line) ?? /^test at (.+?)(?::\d+)*$/.exec(line))) where = m[1];
    else if ((m = /^location: '(.+?)(?::\d+)*'$/.exec(line))) {
      if (tap !== null) names[tap] = `${m[1]} ${names[tap]}`;
      tap = null;
    } else if (/^✖ failing tests:$/.test(line)) [summary, listed] = [true, []];
    else if ((m = /^--- FAIL: (.+)$/.exec(line))) unplaced.push(m[1].replace(CASE_TIME, ''));
    else if ((m = /^FAIL\t(\S+)(?:\t\S+)?(?: (\[[^\]]+\]))?$/.exec(line))) {
      names.push(...unplaced.map((name) => `${m[1]} ${name}`), [m[1], m[2]].filter(Boolean).join(' '));
      unplaced = [];
    } else if ((m = /^(FAILED|ERROR) (\S+\.py\b.*?)(?: - .*)?$/.exec(line) ?? /^(FAIL|ERROR): (.+)$/.exec(line))) names.push(`${m[1]} ${m[2]}`);
    else if ((m = /^test (.+?) \.\.\. FAILED$/.exec(line))) names.push(`${where} ${m[1]}`.trim());
    else if ((m = /^not ok(?: \d+)? - (.+)$/.exec(line))) tap = names.push(m[1].replace(CASE_TIME, '')) - 1;
    else if ((m = /^(✖|[✗✕×●]|FAIL|FAILED) +(.+)$/.exec(line))) {
      const name = m[2].replace(CASE_TIME, '').trim();
      if (!name || /^\(?\w+=\d+(?:,\s*\w+=\d+)*\)?$|^\d+ (?:failed|failing|errors?|tests?)\b/.test(name)) continue;
      if (m[1] !== '✖') names.push(name);
      else if (summary) names.push(`${where} ${name}`.trim());
      else listed.push(name);
    }
  }
  if (rerun && !everyTarget) return null;
  names.push(...unplaced, ...listed);
  if (total !== null && names.length < total) return null;
  return names.map(digest);
}

/** A new failure must not be forgiven just because the same command was red before. Count duplicate case names as well. */
function explainedBy(current, previous) {
  if (!previous?.failures?.length || !current.failures.length || current.timedOut || previous.timedOut || previous.status !== current.status) return false;
  const counts = new Map();
  for (const name of previous.failures) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const name of current.failures) {
    if (!counts.get(name)) return false;
    counts.set(name, counts.get(name) - 1);
  }
  return true;
}

/** How a run of a check ended: its exit status and the lines that name a failure, without their times. Two runs that agree on it failed the same way. */
const endedAs = (run) =>
  `${run.status}\n${[...new Set(readFileSync(run.file, 'utf8').split('\n').filter((l) => FAILURE_LINE.test(l)).map((l) => l.replace(TIMING, '').trim()))].sort().join('\n')}`;

/**
 * The checks that failed, run once more, each beside the run it repeats — its log too, `<log>-again.txt`. One that ran past
 * its time limit is not run again: that would take as long once more, past the ten minutes a harness gives the command that asked for it.
 */
function runAgain(root, failed, dir) {
  const again = failed.filter((c) => !c.timedOut);
  const runs = runChecks(root, again, dir, 'again');
  return new Map(
    again.map((c, i) => {
      const file = c.file.replace(/\.txt$/, '-again.txt');
      renameSync(runs[i].file, file);
      return [c, { ...runs[i], file }];
    }),
  );
}

/**
 * The checks as they stand before the work. Refused once the tree has moved:
 * a baseline taken after the first edit would call the job's own breakage
 * "already there", which is the one thing it exists to prevent. A check that
 * fails is run once more, and two runs that disagree — on the exit status, or
 * on what they say failed — record it as flaky, with the second run's log.
 */
export function takeBaseline(root, snap, dir, { declared, asked } = {}) {
  if (snap && !stillThere(root, snap)) return { refused: 'the recorded start of this job is no longer in the repository, so there is no telling what has changed since' };
  const now = snap ? changesSince(root, snap) : null;
  if (now && now.fingerprint !== snap.fingerprint) {
    const names = [...now.tracked.map((c) => c.to ?? c.path), ...now.created];
    return { refused: `files have already changed since this job began${names.length > 0 ? ` (${some(names)})` : ''}, so a baseline now would include your own edits` };
  }
  const plan = checksFor(root, { declared, asked });
  const checks = runChecks(root, plan.commands, dir, 'baseline');
  const again = runAgain(root, checks.filter((c) => !c.ok), dir);
  return {
    // The tree these ran on, so a check that passed here is not run again on the very same files (`verify`).
    tree: now && changesSince(root, snap).fingerprint === snap.fingerprint ? treeKey(root, snap.fingerprint) : null,
    // Said of a project that declares none: beside its own checks, the brief's is one more line of the baseline.
    brief: plan.brief.length > 0 && plan.commands.length === plan.brief.length,
    checks: checks.map((check) => {
      const repeat = again.get(check);
      if (!repeat || endedAs(repeat) === endedAs(check)) return check;
      const { status, failures, timedOut } = repeat;
      return { ...check, flaky: true, again: repeat.file, repeat: { status, failures, timedOut } };
    }),
  };
}

/**
 * The checks that judge a job. Those it began with (`declared`, or the baseline's) stay, each for as long as the project
 * still declares it — a script by its name under whatever package manager, a toolchain's own command while its marker
 * file is there — beside what the job has added since; `gone` are the ones nothing declares any more, `rewritten` the
 * ones that run something else now. A `check` gate that appears beside the checks a job began with is `setAside`: those
 * judged the start, so they judge the end, and the suite is not paid for twice. The check the brief names as its proof
 * (`asked`, kept by sumo when the job was made) is run too, whatever the project declares: beside its checks when it is
 * not already one of them, alone when it declares none — it is what the work was asked to make pass (`brief`).
 */
function checksFor(root, { declared, baseline, asked }) {
  const started = declared ?? baseline ?? [];
  const named = asked ?? [];
  if (started.length === 0) {
    return { commands: [...named, ...verifyCommands(root).filter((c) => !named.some((b) => b.command === c.command))], gone: [], rewritten: [], setAside: [], brief: named };
  }
  const { kept, gone, added } = stillDeclared(root, started);
  const setAside = kept.length > 0 ? added.filter((c) => c.name === 'check') : [];
  const commands = [...kept, ...added.filter((c) => !setAside.includes(c))];
  const beside = named.filter((b) => ![...commands, ...setAside, ...gone].some((c) => c.command === b.command));
  return { commands: [...commands, ...beside], gone, rewritten: kept.filter((c) => c.definition !== undefined && c.now !== c.definition), setAside, brief: beside };
}

/**
 * Every line the job added, read once: a checker told to look away is flagged
 * for a person; a credential shape only a real key has blocks; an assignment
 * to password= or a long random string is flagged, since a fixture has those too.
 */
function scanAdded(root, snap, changes) {
  const found = { away: [], key: [], maybe: [] };
  const look = (where, l) => {
    if (LOOKS_AWAY.test(l)) found.away.push(where);
    const shape = secretShape(l);
    if (shape) found[shape].push(where);
  };
  let file = null;
  let at = 0;
  for (const l of (git(root, [...DIFF, '-U0', snap.base, ...SCOPE]) ?? '').split('\n')) {
    if (l.startsWith('+++ ')) file = l.slice(6);
    else if (l.startsWith('@@')) at = Number(/\+(\d+)/.exec(l)?.[1] ?? 0) - 1;
    else if (l.startsWith('+')) look(`${file}:${++at}`, l);
  }
  // A new file is read whole, and so is one that git never tracked: there is no diff to take its added lines from.
  for (const created of [...changes.created, ...changes.tracked.filter((c) => c.untracked && c.status === 'M').map((c) => c.path)]) {
    try {
      const text = readPlainFile(join(root, created), MAX_SCANNED_FILE_BYTES);
      if (text === null) continue;
      text.split('\n').forEach((l, i) => look(`${created}:${i + 1}`, l));
    } catch {
      // unreadable or binary: nothing to say about it
    }
  }
  return found;
}

const some = (list) => `${list.slice(0, 8).join(', ')}${list.length > 8 ? ` and ${list.length - 8} more` : ''}`;

/**
 * The verdict. `blocking` is what stops a job being called done; `flags` are
 * for a person to look at; `notes` say what could not be known. `inconclusive` is what
 * could not be judged here, each line with its kind in `kinds`: `no-check` (nothing to run),
 * `others-tests`, `others-secret`, `others-key` (changed only by commits that landed while no command of the
 * job's ran), `uncompared` (a red check whose failures could not be told from the old ones), `unseen-work`
 * (nothing git tracks changed, yet the job acted). `verifyJob` (src/jobs.mjs) adds `shared-source`. A verdict recorded
 * before kinds were kept has none, and is of no kind.
 */
export function verify(root, { snap, baseline, testsMayChange, declared, asked, others = [], mine = [], green = [], acts = 0 }, dir, now = new Date().toISOString()) {
  const blocking = [];
  const flags = [];
  const notes = [];
  const inconclusive = [];
  // Why each line of `inconclusive` could not be judged, by kind and in the same order.
  const kinds = [];
  const unsure = (kind, reason) => {
    inconclusive.push(reason);
    kinds.push(kind);
  };
  const comparable = Boolean(snap && stillThere(root, snap));

  // The checks that judged the start judge the end: one no longer run, or rewritten, is not part of the change.
  const plan = checksFor(root, { declared, baseline, asked });
  const named = (list) => list.map((c) => `\`${c.command}\``).join(', ');
  if (plan.gone.length > 0) blocking.push(`checks that were run when this job began are no longer run: ${named(plan.gone)} — they judge this change and are not part of it`);
  if (plan.rewritten.length > 0 && !testsMayChange) {
    blocking.push(`checks that were already here were changed: ${named(plan.rewritten)} — they judge this change and are not part of it. If one is genuinely wrong, say why with the ask tool`);
  }
  if (plan.brief.length > 0) notes.push(plan.commands.length > plan.brief.length ? `the brief names ${named(plan.brief)} as the check that proves this work, so it was run beside the project's own` : `this project declares no check command of its own, so the brief's own check was run: ${named(plan.brief)}`);
  if (plan.setAside.length > 0) notes.push(`${named(plan.setAside)} was added since this job began; the checks it began with judged the start, so they judge the end, and it was not run beside them`);

  // By command, not name: `cargo test` and `pytest` are both "test", and each has a start of its own.
  const before = new Map((baseline ?? []).map((c) => [c.command, c]));
  /** One run of the checks over the tree as it stands: what each came to, and how the tree looked before and after. */
  const judge = () => {
    const found = { blocking: [], flags: [], uncompared: new Map(), stillRed: new Set() };
    const earlier = comparable ? lookAt(root, snap) : null;
    const tree = earlier && treeKey(root, earlier.fingerprint);
    // A check that passed on this very tree — the same commit, the same files — is not run again: its answer stands.
    const passed = new Map(tree ? green.filter((g) => g.tree === tree).map((g) => [g.command, g]) : []);
    const ran = runChecks(root, plan.commands.filter((c) => !passed.has(c.command)), dir, 'verify');
    const results = plan.commands.map((c) => (passed.has(c.command) ? { name: c.name, command: c.command, ok: true, failures: [], status: 0, timedOut: false, file: passed.get(c.command).file, reused: passed.get(c.command).at } : ran.shift()));
    // One that passed when the job began and fails now is run once more before it is held against the job: passing then, it is flaky.
    // A baseline failure can explain only failures actually observed in its recorded runs.
    const again = runAgain(root, results.filter((c) => !c.ok && before.get(c.command)?.ok), dir);
    const checks = results.map((c) => {
      const was = before.get(c.command);
      let state = c.ok ? 'pass' : 'fail';
      if (!c.ok && again.get(c)?.ok) state = 'flaky';
      if (!c.ok && was && !was.ok && (explainedBy(c, was) || explainedBy(c, was.repeat))) {
        state = was.flaky ? 'flaky' : 'already-failing';
        // Called flaky because its two failing runs at the start printed different lines, and failing now as it did then: it
        // has never passed, so it is excused no further than `already-failing` is. One that passed when run again then is flaky indeed.
        if (!was.flaky || was.repeat?.status !== 0) found.stillRed.add(c.command);
      }
      if (state === 'flaky') {
        found.flags.push(
          was.flaky
            ? `\`${c.command}\` failed, and it was flaky when this job began — DONE is not refused on it; compare ${was.file} with ${c.file}`
            : `\`${c.command}\` failed, then passed when run again — flaky, so DONE is not refused on it; read ${c.file}`,
        );
      }
      if (state === 'fail' && was && !was.ok && !c.timedOut && (!c.failures.length || !was.failures?.length)) {
        state = 'inconclusive';
        found.uncompared.set(c.command, `\`${c.command}\` failed, but its failing cases could not be compared; see ${was.file} and ${c.file}`);
      }
      // Red twice when the job began, and differently each time: its failures name nothing that holds from one run to the
      // next, so one that neither run explains is not known to be new. Refused outright, no change could ever lift it.
      if (state === 'fail' && was?.flaky && was.repeat && was.repeat.status !== 0 && !c.timedOut) {
        state = 'inconclusive';
        found.uncompared.set(c.command, `\`${c.command}\` failed, and it failed differently on each run when this job began, so a new failure cannot be told from the old; see ${was.file}, ${was.again} and ${c.file}`);
      }
      if (state === 'fail') {
        const why = c.timedOut ? 'ran past the time limit' : 'fails';
        found.blocking.push(
          was && !was.ok
            ? `\`${c.command}\` ${why} with a new failure or one the baseline cannot identify; compare ${was.file} with ${c.file}`
            : was
            ? `\`${c.command}\` ${why}, and it passed when this job began — read ${c.file}`
            : `\`${c.command}\` ${why}, and no baseline was taken before the work, so the failure counts as this job's — read ${c.file}`,
        );
      }
      // A check that already failed cannot tell a new failure from the old one, so a person looks.
      if (state === 'already-failing') found.flags.push(`\`${c.command}\` was already failing when this job began; compare ${was.file} with ${c.file} to see nothing new broke`);
      return { name: c.name, command: c.command, state, file: c.file, ...(c.reused ? { reused: c.reused } : {}) };
    });
    const later = comparable ? lookAt(root, snap) : null;
    const moved = earlier && later && earlier.fingerprint !== later.fingerprint ? movedBetween(earlier, later) : null;
    return { ...found, checks, later, moved, tree: moved === null ? tree : null };
  };

  let run = judge();
  // Files that moved while the checks ran were not what the checks judged: they are run once more, on the tree as it now stands.
  if (run.moved) {
    const first = run.moved;
    run = judge();
    if (run.moved) {
      blocking.push(`files changed while the checks ran, and again when they were run once more: ${some(run.moved) || 'which could not be told'} — a check that writes into the project leaves no tree to judge; have it write somewhere git ignores, then verify again`);
    } else {
      notes.push(`files changed while the checks ran (${some(first) || 'which could not be told'}), so the checks were run once more, on the resulting tree — this verdict is that second run's`);
    }
  }
  blocking.push(...run.blocking);
  flags.push(...run.flags);
  const { checks } = run;
  // "It already failed" excuses a failure that is not the job's to mend — never the one it was asked to mend, and never a job
  // that did nothing: a check red before the work and red after it refuses DONE when the brief names it as the check that
  // proves the work, or when nothing in the tree has changed — whether or not its failures could be compared by name: with
  // nothing changed there is nothing to compare, and the check the brief names has to pass, not fail the same way. One the
  // baseline found flaky is no different while it has not passed: an error line that differs from run to run (a temporary
  // path, a pid) is all it takes to be called flaky, and that once closed a job that had done nothing.
  const idle = comparable && run.later.tracked.length + run.later.created.length === 0;
  const proves = new Set((asked ?? []).map((c) => c.command));
  for (const c of checks.filter((each) => each.state === 'already-failing' || each.state === 'inconclusive' || (each.state === 'flaky' && run.stillRed.has(each.command)))) {
    if (!proves.has(c.command) && !idle) {
      if (c.state === 'inconclusive') unsure('uncompared', run.uncompared.get(c.command));
      continue;
    }
    if (proves.has(c.command)) blocking.push(`\`${c.command}\` still fails as it did when this job began, and the brief names it as the check that proves this work — it has to pass; read ${c.file}. If it cannot pass for a reason that is not this task's, say so with the ask tool`);
    // Nothing git tracks changed, yet the job ran commands or made edits: what it did may lie where git does not look — an
    // installed dependency, a build folder — and "no work was done" would be said of work nobody here can see. The user decides.
    else if (idle && (acts > 0 || mine.length > 0)) unsure('unseen-work', `\`${c.command}\` still fails as it did when this job began, and nothing git tracks has changed — but this job ran commands or made edits, and work in files git ignores cannot be seen from here; read ${c.file}`);
    else if (idle) blocking.push(`\`${c.command}\` still fails as it did when this job began, and nothing in the project has changed — no work was done; read ${c.file}`);
  }
  if (checks.length === 0) unsure('no-check', 'this project declares no check, test, lint or typecheck command, and the brief names none that can be run — nothing was run');

  let fingerprint = null;
  const commits = [];
  if (snap && !comparable) {
    notes.push('the recorded start of this job is no longer in the repository — what changed, and whether existing tests were touched, could not be checked');
  } else if (snap) {
    const changes = run.later;
    fingerprint = changes.fingerprint;
    if (snap.mixed) notes.push('the tree had uncommitted edits that could not be set aside when this job began; "what changed" may include them');
    const judges = changes.tracked.filter((c) => c.status !== 'A' && TEST_PATH.test(c.path)).map((c) => c.path);
    // What judges the change, or must never be in it — a test already here, a secret file, a key — changed only by commits
    // that landed while no command of the job's ran may be somebody else's work beside it, or the job's own, made by something
    // its shell left running: when a commit landed proves nothing about who made it. So such a DONE is neither refused for
    // good nor taken: it is left for the user, with the files and the commits to look at. Nothing is passed over on it.
    let apart = null;
    const onlyTheirs = (files) => files.length > 0 && files.every((f) => (apart ??= notTheJobs(root, snap, others, mine, changes)).has(f));
    const shasOn = (files) => [...new Set(files.flatMap((f) => lines(git(root, ['rev-list', `${snap.head}..HEAD`, '--', `:(top,literal)${f}`]))))];
    const commitsOn = (files) => shasOn(files).map((sha) => git(root, ['log', '-1', '--format=%h "%s"', sha])?.trim() || sha.slice(0, 7));
    const forTheUser = (what, files) => `${what} only by commits that landed while no command of this job's was running: ${commitsOn(files).join(', ')}. If those commits are the user's own, the change is not this job's; that cannot be told from here, so the user decides`;
    if (judges.length > 0 && !testsMayChange && onlyTheirs(judges)) {
      unsure('others-tests', forTheUser(`tests that were already here were changed — ${judges.join(', ')} —`, judges));
      // Which commits those were, whole: whoever takes this DONE on them has to show each was nobody's here (`acceptInconclusive`, src/jobs.mjs).
      commits.push(...shasOn(judges));
    } else if (judges.length > 0 && !testsMayChange) {
      blocking.push(`tests that were already here were changed: ${judges.join(', ')} — they judge this change and are not part of it. If one is genuinely wrong, say why with the ask tool`);
    }
    const secretFiles = [...changes.tracked.filter((c) => c.status !== 'D').map((c) => c.to ?? c.path), ...changes.created].filter(isSecretPath);
    if (onlyTheirs(secretFiles)) unsure('others-secret', forTheUser(`a secret file was added or changed — ${some(secretFiles)} —`, secretFiles));
    else if (secretFiles.length > 0) blocking.push(`a secret file was added or changed: ${some(secretFiles)} — it belongs in the environment, never in the change`);
    const added = scanAdded(root, snap, changes);
    const keyFiles = [...new Set(added.key.map((where) => where.slice(0, where.lastIndexOf(':'))))];
    if (onlyTheirs(keyFiles)) unsure('others-key', forTheUser(`a key, token or private key was added — ${some(added.key)} —`, keyFiles));
    else if (added.key.length > 0) blocking.push(`a key, token or private key was added: ${some(added.key)} — remove it and read it from the environment`);
    // What is changed only when the user says so, in a project as anywhere: said with the verdict, and asked about when a
    // worktree's change is brought back (`applyTree`, src/jobs.mjs).
    const held = [...changes.tracked.map((c) => c.to ?? c.path), ...changes.created].filter((path) => guardedIn(path) !== null).sort();
    if (held.length > 0) flags.push(`the change holds files that are changed only when you say so: ${some(held)}`);
    if (added.away.length > 0) flags.push(`added lines tell a checker to look away (skip, ignore, disable): ${some(added.away)}`);
    const settings = changes.tracked.filter((c) => c.status !== 'A' && CHECKER_CONFIG.test(c.path)).map((c) => c.path);
    if (settings.length > 0) flags.push(`a checker's settings were changed: ${some(settings)} — see that nothing it checked was loosened`);
    if (added.maybe.length > 0) flags.push(`added lines look like credentials (password=, token=, or a long random string): ${some(added.maybe)}`);
  } else {
    notes.push('not a git repository — what changed, and whether existing tests were touched, could not be checked');
  }

  // `tree` is the commit and files the checks judged, when they held still: a check that passed there need not be run there again.
  return { version: 2, at: now, ok: blocking.length === 0 && inconclusive.length === 0, fingerprint, tree: run.tree, checks, blocking, inconclusive, kinds, commits, flags, notes };
}

/** git's own summary of what changed in tracked files since the snapshot: a line a file, at most `count` of them, then its totals. Empty when git cannot say. */
export const diffStat = (root, snap, count) => git(root, [...DIFF, '--stat', `--stat-count=${count}`, snap.base, ...SCOPE])?.trimEnd() ?? '';

/** The whole change as one file — what a reviewer reads instead of re-deriving it with git. */
export function writeChanges(root, snap, file) {
  if (!stillThere(root, snap)) throw new UsageError(`the recorded start of that work (${snap.base.slice(0, 12)}) is no longer in the repository — there is no change to hand over`);
  const changes = changesSince(root, snap);
  const outside = changes.tracked.filter((c) => c.untracked);
  const parts = [
    `# Changes since ${snap.base.slice(0, 12)} in ${root}`,
    snap.mixed ? '\n(uncommitted edits that were already there when the work began may be mixed in)' : '',
    '\n## Files',
    git(root, [...DIFF, '--stat', snap.base, ...SCOPE])?.trimEnd() || '(no tracked file changed)',
    ...changes.created.map((f) => ` new file: ${f}`),
    ...outside.map((c) => ` ${c.status === 'D' ? 'removed' : 'changed'} (it was never in git): ${c.path}`),
    '\n## Diff',
    git(root, [...DIFF, '-U10', snap.base, ...SCOPE])?.trimEnd() ?? '',
  ];
  // What git never tracked has no earlier side to show: a new file, and one changed outside git, are given whole.
  for (const created of [...changes.created, ...outside.filter((c) => c.status === 'M').map((c) => c.path)]) {
    // `--no-index` exits 1 when the files differ, which is every time; the diff is on stdout either way.
    const run = spawnSync('git', ['-C', root, '-c', 'core.quotePath=false', ...ownGit([...DIFF, '--no-index', '--', '/dev/null', created])], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    parts.push(run.stdout?.trimEnd() ?? '');
  }
  writeFileSync(file, `${parts.filter(Boolean).join('\n')}\n`, { mode: 0o600 });
  return { file, files: changes.tracked.length + changes.created.length };
}

/** One line per check, for a status line or a report. */
export function verdictLines(verdict) {
  const words = { pass: 'passed', fail: 'FAILED', 'already-failing': 'was already failing', flaky: 'was flaky', inconclusive: 'was inconclusive' };
  return [
    ...verdict.checks.map((c) => `\`${c.command}\` ${words[c.state]}${c.reused ? ` — not run again: it passed on this same tree at ${String(c.reused).slice(11, 16)} UTC` : ''}`),
    ...(verdict.inconclusive ?? []).map((reason) => `unverified: ${reason}`),
    ...verdict.blocking.map((b) => `blocking: ${b}`),
    ...verdict.flags.map((f) => `look at: ${f}`),
    ...verdict.notes.map((n) => `note: ${n}`),
  ];
}
