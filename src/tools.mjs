import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { CREDENTIAL_NAMES } from './auth.mjs';
import { COMMAND_MAX, guardAsk, guardCommand, guardPath, judgedText } from './guard.mjs';
import { paths, SELF } from './paths.mjs';
import { MAX_IMAGE_BYTES, MAX_PICTURE_SIDE, pictureOf } from './images.mjs';
import { readPlainFile } from './scan.mjs';
import { redact, redactLong } from './redact.mjs';
import { blockedWrite, closedPlaces, gitMistrust, guardedPlaces, guardedWhy, HOME_KEPT, openedPatterns, openedWhy, ownGit, pinOpened, readOnlyPatterns, readOnlyPlaces, sandboxWrap, unsandboxable, writablePlaces } from './sandbox.mjs';

/**
 * The two tools a job gets, and the policy every call passes through before it
 * runs: command guards, the editor's path jail, output caps, and redaction.
 * Shell commands read what the user can; on macOS they write only where the sandbox lets them, and command guards match known patterns.
 */

/** Anthropic-defined, schema-less on the wire: the API knows their shape, so no schema is sent. */
export const BASH_TOOL = { type: 'bash_20250124', name: 'bash' };
export const EDITOR_TOOL = { type: 'text_editor_20250728', name: 'str_replace_based_edit_tool' };

/** What Sumo's two Anthropic-defined tools take, written out for a model that was never told: the bash and editor schemas. */
const BASH_SCHEMA = {
  description:
    'Run a shell command in the project folder and get what it printed. Every command runs in a fresh shell. ' +
    'A command gets 9 minutes, 2 of them silent: `timeout N` in front (seconds, 1800 at most) gives one command longer to run and to be silent; a trailing `&` runs it in the background, with a log.',
  inputSchema: { type: 'object', properties: { command: { type: 'string' }, restart: { type: 'boolean' } } },
};
const EDITOR_SCHEMA = {
  description:
    'View or change a file. view: a file with its line numbers (view_range [first, last] for part of it) or a folder\'s files. create: a new file ' +
    'of file_text. str_replace: replace old_str, which must occur exactly once, with new_str. insert: new_str after line insert_line (0 for the top).',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', enum: ['view', 'create', 'str_replace', 'insert'] },
      path: { type: 'string' },
      file_text: { type: 'string' },
      old_str: { type: 'string' },
      new_str: { type: 'string' },
      insert_line: { type: 'integer' },
      view_range: { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2 },
    },
    required: ['command', 'path'],
  },
};

/** The request's tools as function-calling providers take them, by name: Sumo's own with their schemas; the API's server tools (search, the tool finder, the advisor) are left out. */
export function functionToolSchemas(params) {
  const wanted = {};
  for (const tool of params.tools ?? []) {
    if (tool.name === BASH_TOOL.name) wanted[tool.name] = BASH_SCHEMA;
    else if (tool.name === EDITOR_TOOL.name) wanted[tool.name] = EDITOR_SCHEMA;
    else if (tool.input_schema) wanted[tool.name] = { description: tool.description ?? '', inputSchema: tool.input_schema };
  }
  return wanted;
}


/** The chat's own: hands a piece of work to a sub-agent with a fresh context. Its report is the call's answer, or — in the background — comes later. Several in one reply run at once. */
export const DELEGATE_TOOL = {
  name: 'delegate',
  description:
    'Hand a piece of work to a sub-agent with a fresh context: scout looks — at the code or on the web (no edits), worker builds, reviewer judges a change it did not write. ' +
    'It runs on its own route. Its report is this call\'s result — or, when the result says the job is running in the background, it reaches you later ' +
    'as an automated event. Several calls in one reply run at the same time; one worker per project at a time. ' +
    'Work that needs another job\'s result first: `after` — the job is made now and queued, code starts it when every job it names has closed DONE, ' +
    'with their reports in its brief; if one fails or is stopped it is closed as not started and you are told. ' +
    'To continue an open job instead (one from an earlier session, or one left queued), give only `job`; a failed one named so is tried again, a step up.',
  input_schema: {
    type: 'object',
    properties: {
      agent: { type: 'string', enum: ['scout', 'worker', 'reviewer'] },
      project: { type: 'string', description: 'the project slug' },
      title: { type: 'string', description: 'a few words' },
      task: { type: 'string', description: 'the brief, a contract: ## Goal, ## Non-goals, ## Must not change, ## Check (the command that proves it, or why none), ## Report' },
      guide: { type: 'string', enum: ['fix', 'feature', 'none'], description: 'carry guides/<guide>.md into the brief; unsaid, a worker gets the one its title and goal ask for, if any' },
      reviews: { type: 'integer', description: 'reviewer only: the worker job whose change to judge; without it, the uncommitted change' },
      tests_may_change: { type: 'boolean', description: 'worker only: existing tests may be edited' },
      attempts: { type: 'integer', description: 'worker only, for a hard task: 2 or 3 attempts in worktrees of their own, the best verified one kept; costs that many times as much' },
      model: { type: 'string', description: 'only when the user named a model for this job, as `sumo models` lists it (haiku, sonnet, opus…); unsaid, the router picks' },
      effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'with `model` only: the effort the user named' },
      key: { type: 'string', description: 'a short name for this job, so a later call — in this reply or after — can name it in `after`' },
      after: { type: 'array', items: { type: 'string' }, description: 'the jobs this one waits for: job numbers ("12") or keys given earlier' },
      job: { type: 'integer', description: 'continue this open job, or retry this failed one; nothing else is given' },
    },
  },
};

/** The chat's own: what it does with the jobs it has handed off — see where they stand, stop one, tell one something, answer one's question, take a DONE that could not be verified. */
export const JOB_TOOL = {
  name: 'job',
  description:
    'Direct the jobs you delegated. `status`: every open job — at work (on a request, a command, a check, or waiting on the user), stalled, waiting on a question, queued, stopped — with since when, and its meter: requests, cost and minutes against its limits. ' +
    '`stop`: end a job at work where it is; it can be picked up again from its notes (`delegate` with `job`). ' +
    '`tell`: a line a running job reads with its next request. ' +
    '`answer`: answer a job\'s waiting question and resume it. Answer yourself only when memory or the code settles it — you looked: `sumo search`, the repository; ' +
    'what is the user\'s to decide goes to them first with `ask`, and their answer is passed on with `from_user`. ' +
    '`accept`: close as DONE a worker whose DONE could not be verified, for two reasons only — `no_check`: the project has no check at all; ' +
    '`others_commits`: the only thing in the way is somebody else\'s commits that changed tests during the run — with your `evidence`: what you ran or read. ' +
    'A check that failed or could not be compared, or tests the job itself changed, is never yours to accept: that is the user\'s. ' +
    '`abandon`: close for good an open job that is not at work — not worth finishing; what was queued behind it is closed as not started.',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['status', 'stop', 'tell', 'answer', 'accept', 'abandon'] },
      job: { type: 'integer', description: 'the job; not needed for status' },
      text: { type: 'string', description: 'tell: the line. answer: the answer, whole' },
      from_user: { type: 'boolean', description: 'answer only: the answer is the user\'s own, from `ask` or their message — not yours' },
      kind: { type: 'string', enum: ['no_check', 'others_commits'], description: 'accept only' },
      evidence: { type: 'string', description: 'accept only: a sentence — the commit\'s author and time from git, or the commands you ran yourself and their result' },
    },
    required: ['action'],
  },
};

/** The chat's own: a question only the user can answer, put to them with options to pick from; the pick, or what they typed instead, is the call's answer. */
export const ASK_TOOL = {
  name: 'ask',
  description:
    'Put a question to the user and wait for the answer. Use it before building, when the request leaves open what to build — scope, behaviour, ' +
    'which approach — and neither memory nor the code settles it; never for what you can look up, or decide and cheaply undo. ' +
    'Give 2–4 options, the one you would pick first; the user picks one, or types an answer of their own. ' +
    'One question a call; several calls in one reply are put one after another.',
  input_schema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'the whole question: the user sees this and the options, nothing else' },
      options: {
        type: 'array',
        items: {
          type: 'object',
          properties: { label: { type: 'string', description: 'a few words' }, detail: { type: 'string', description: 'what choosing it means, in a line' } },
          required: ['label'],
        },
      },
    },
    required: ['question', 'options'],
  },
};

const OUTPUT_CAP_CHARS = 16_000;
const VIEW_CAP_LINES = 400;
const COMMAND_TIMEOUT_MS = 540_000; // the same nine minutes a check gets
/** How long the model's command may print nothing: one waiting on a prompt or a hung server gives the turn back in two minutes, not nine. */
const IDLE_TIMEOUT_MS = 120_000;
/** The most a `timeout N` in front of a command can ask for. */
const ASKED_MAX_S = 1800;
const MAX_BUFFER_CHARS = 64 * 1024 * 1024;
/** What is held of a command's output at each end: more than any cap keeps, so the cut is always made by the cap, never here. */
const KEPT_EACH_END = 64 * 1024;
/**
 * What is held of a command's output from its start, for the file it is kept in: the whole of nearly every output — a
 * test run prints a few hundred KB — and still quick to take the secrets out of, a piece at a time (`redactLong`): 8 MB
 * of a test runner's lines in about a fifth of a second, and the worst 8 MB there is — key headers with no end, one
 * unbroken token — in well under a second each (measured Dec 9 2026; test/redact-bounds.test.mjs holds them under a
 * bound). Past it the file has this much and the end.
 */
const KEPT_WHOLE = 8 * 1024 * 1024;

/** A stream's first `headMax` and last `tailMax` characters, and how many fell between them — never the whole flood. */
function keeper(headMax = KEPT_EACH_END, tailMax = KEPT_EACH_END) {
  let head = '';
  let tail = '';
  let total = 0;
  return {
    push(chunk) {
      total += chunk.length;
      const room = headMax - head.length;
      if (room > 0) {
        head += chunk.slice(0, room);
        chunk = chunk.slice(room);
      }
      if (chunk) tail = (tail + chunk).slice(-tailMax);
    },
    get text() {
      return head + tail;
    },
    get omitted() {
      return total - head.length - tail.length;
    },
    /** The two ends apart, for whoever has to say where the gap is. */
    get parts() {
      return { head, tail, omitted: total - head.length - tail.length };
    },
  };
}

/** The shell a command runs in: bash, which the tool is named for, where there is one. */
const SHELL = existsSync('/bin/bash') ? '/bin/bash' : true;
/**
 * What is spawned for a command: the shell, or — under a wrapper, the sandbox — the wrapper, which execs into bash in
 * place, so the pid and its process group are the shell's. The sandbox is only on macOS, where there is always a /bin/bash.
 */
function spawnShell(command, wrap, options) {
  return wrap ? spawn(wrap[0], [...wrap.slice(1), '/bin/bash', '-c', command], options) : spawn(command, { ...options, shell: SHELL });
}
/** Why a command never started: the reason, and a directory that is gone is the usual one. */
const unstartedWhy = (cause, cwd) => `the command could not be started: ${cause.message}${cwd && !existsSync(cwd) ? ` — ${cwd} does not exist` : ''}`;
/** How long the pipes are drained once the shell has gone, for output already on its way. */
const DRAIN_MS = 200;
/** `sumo job baseline|verify|finish` run the project's checks, each under its own limit. */
const OWN_LIMITS = /^\s*sumo\s+job\s+(baseline|verify|finish)\b/;

/** The process groups of the commands still running: when this process is told to go, they go first. */
const live = new Set();
let watching = false;
export const killGroup = (pid) => {
  // A spawn that failed reports pid 0, and -0 is 0: the caller's own group.
  if (!(pid > 0)) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Nothing left to kill.
  }
};
/** A child of this process whose whole group goes when this process does: a command's, or an MCP server's. */
export function trackGroup(pid) {
  live.add(pid);
  if (watching) return;
  watching = true;
  process.on('exit', () => {
    for (const group of live) killGroup(group);
  });
  // A terminal closed, or a kill: leave as the signal would, after the commands — exit runs the line above.
  process.on('SIGHUP', () => process.exit(129));
  process.on('SIGTERM', () => process.exit(143));
  // Ctrl-C too, which a group of its own never hears — unless this process already answers Ctrl-C itself (a job run
  // stops the job and says how it ended). The chat's screen is unchanged: in raw mode Ctrl-C is a key, not a signal.
  if (process.listenerCount('SIGINT') === 0) process.on('SIGINT', () => process.exit(130));
}

/** What a command's output ends with when the user stopped it. */
export const INTERRUPTED = 'stopped: interrupted by the user';

/**
 * The environment a tool's child process gets: the user's own, without Sumo's credential. The tokens the user exported
 * are theirs to use — a smoke test needs one — while the guard refuses printing the lot, and a secret printed is redacted.
 */
export function childEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !CREDENTIAL_NAMES.includes(name)));
}

/** What keeps git and ssh from waiting on somebody at a keyboard: no password asked, no editor, no pager, ssh in batch mode. */
const NO_PROMPTS = { GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_PAGER: 'cat', PAGER: 'cat', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };

/** Whether git's config where a command runs names an ssh command of its own, asked of git once for each directory. */
const sshCommands = new Map();
function hasSshCommand(cwd, env) {
  if (!sshCommands.has(cwd)) {
    const asked = gitMistrust(cwd) ? { status: 1, stdout: '' } : spawnSync('git', ownGit(['config', '--get', 'core.sshCommand']), { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: PARSE_TIMEOUT_MS });
    sshCommands.set(cwd, asked.status === 0 && asked.stdout.trim() !== '');
  }
  return sshCommands.get(cwd);
}

/**
 * The environment of a command of the model's, which nobody answers — its stdin is closed — so it never waits on a
 * prompt: each of NO_PROMPTS where the environment has not set it already. An ssh command of the user's own, in the
 * environment or in git's config, is theirs: it stands, and is not replaced by one in batch mode.
 */
function unprompted(env, cwd) {
  const ownSsh = env.GIT_SSH !== undefined || env.GIT_SSH_COMMAND !== undefined || hasSshCommand(cwd, env);
  const { GIT_SSH_COMMAND, ...rest } = NO_PROMPTS;
  return { ...rest, ...(ownSsh ? {} : { GIT_SSH_COMMAND }), ...env };
}

/**
 * Keeps both ends of a long output. The head says what ran and the tail is
 * where runners put the failures; the middle is the part worth losing, and the
 * marker says how much went and how to get a narrower answer.
 */
export function cap(text, max = OUTPUT_CAP_CHARS, omitted = 0) {
  if (text.length <= max && omitted === 0) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n${cutMark(text.length - 2 * half + omitted)}\n${text.slice(-half)}`;
}

/** A kept output as it is named: its path and how many lines it has, so a range of it can be asked for. */
const fileSaid = (kept) => `${kept.file} (${kept.lines} line${kept.lines === 1 ? '' : 's'}${kept.unkept > 0 ? `; ${kept.unkept} characters between them were not kept` : ''})`;
/** Said when keeping an output took others away: a path the model was told earlier may be gone. */
const roomSaid = (kept) => (kept.removed > 0 ? `; the ${kept.removed} oldest saved output${kept.removed === 1 ? ' here was' : 's here were'} removed to make room` : '');

/**
 * The cut, and the way to what was cut: the file holding the output when there is one (`kept`, from `keepOutput`) —
 * to be searched or read in part, not printed again by a second run — else a narrower command.
 */
const cutMark = (cut, kept = null) =>
  `[cut ${cut} characters from the middle — ${
    kept
      ? `${kept.unkept > 0 ? `the first ${kept.first >= 1024 * 1024 ? `${kept.first / 1024 / 1024} MB` : `${kept.first / 1024} KB`} and the last ${KEPT_EACH_END / 1024} KB of the output are` : 'the whole output is'} in ${fileSaid(kept)}: grep it or read a range of it (sed -n '1,80p'), never run the command again for it${roomSaid(kept)}`
      : 'narrow the command: tail, grep, or a line range'
  }]`;

/**
 * cap(), with the secrets taken out of what survives it. They are looked for before the cut, in a margin around each
 * end that is kept, so a key the cut would split is still whole when it is found — and what is shown of a flood is
 * never scanned whole. What is kept of it in a file is, a bounded piece at a time (`keepOutput`); `kept` is that file,
 * when the whole of it went somewhere.
 */
export function capRedacted(text, max = OUTPUT_CAP_CHARS, omitted = 0, kept = null) {
  // Capped after redacting too: what redaction adds — a marker for each hidden character — counts against the cap.
  if (text.length <= max && omitted === 0) {
    const out = redact(text).text;
    return out.length <= max ? out : cap(out, max);
  }
  return cutBetween(text, text, text.length - 2 * Math.floor(max / 2) + omitted, max, kept);
}

/** The start of `head` and the end of `tail`, half the cap each and without their secrets, and the cut between them said. */
function cutBetween(head, tail, cut, max, kept) {
  const half = Math.floor(max / 2);
  return `${redact(head.slice(0, half + max)).text.slice(0, half)}\n${cutMark(cut, kept)}\n${redact(tail.slice(-(half + max))).text.slice(-half)}`;
}

/** The longest a line of output or of a viewed file is shown whole: a minified bundle or a line of JSON past it is its start, and how much was cut. */
const LINE_CAP_CHARS = 2_000;

/** A line no longer than LINE_CAP_CHARS. Its secrets go before the cut, which could otherwise leave the start of one that is no longer recognised. */
function cutLine(line) {
  if (line.length <= LINE_CAP_CHARS) return line;
  const clean = redact(line).text;
  return clean.length <= LINE_CAP_CHARS ? clean : `${clean.slice(0, LINE_CAP_CHARS)}[… ${clean.length - LINE_CAP_CHARS} chars cut]`;
}

/** A line a progress bar rewrote in place with carriage returns, as it was left: its last state that is not blank. One ending in \r\n keeps its ending. */
function lastState(line) {
  const end = line.endsWith('\r') ? '\r' : '';
  const body = end ? line.slice(0, -1) : line;
  return body.includes('\r') ? `${body.split('\r').findLast((state) => state.trim() !== '') ?? ''}${end}` : line;
}

/**
 * What the model is shown of a command's output, before the cap, so the cap keeps more of what was said: each line a
 * progress bar rewrote as it was left, a run of three or more of the same line as the line and how many more there
 * were — where that is shorter — and a line too long to read cut to its start. `cut` counts the lines cut short: what
 * they held is in the spill file only.
 */
export function tidy(output) {
  const lines = output.split('\n').map(lastState);
  const shown = [];
  let cut = 0;
  for (let i = 0; i < lines.length; ) {
    let end = i + 1;
    while (end < lines.length && lines[end] === lines[i]) end++;
    const fold = `[… the same line ${end - i - 1} more times]`;
    const folded = end - i >= 3 && fold.length < (end - i - 1) * (lines[i].length + 1);
    const times = folded ? 1 : end - i;
    if (lines[i].length > LINE_CAP_CHARS) cut += times;
    shown.push(...Array(times).fill(cutLine(lines[i])), ...(folded ? [fold] : []));
    i = end;
  }
  return { text: shown.join('\n'), cut };
}

/**
 * A command's output as the model is shown it: tidied, then capped, the cut said and the way to what was cut — `kept`,
 * the spill file, when there is one. Of a flood only the two ends were held: each is tidied on its own, and the cut
 * between them stays where it was. `cut` counts the lines cut short; `capped` is whether the cap cuts too.
 */
function shownOf(output, omitted) {
  const ends = omitted > 0 ? [tidy(output.slice(0, KEPT_EACH_END)), tidy(output.slice(KEPT_EACH_END))] : [tidy(output)];
  const capped = omitted > 0 || ends[0].text.length > OUTPUT_CAP_CHARS;
  const show = (kept) => {
    if (ends.length === 1) return capRedacted(ends[0].text, OUTPUT_CAP_CHARS, 0, kept) + (kept && !capped ? `\n[a line cut short is whole in ${fileSaid(kept)}${roomSaid(kept)}]` : '');
    const [head, tail] = ends.map((end) => end.text);
    const half = Math.floor(OUTPUT_CAP_CHARS / 2);
    return cutBetween(head, tail, Math.max(0, head.length - half) + omitted + Math.max(0, tail.length - half), OUTPUT_CAP_CHARS, kept);
  };
  return { cut: ends.reduce((n, end) => n + end.cut, 0), capped, show };
}

/** How long a saved output is kept: long enough to be read back by a run picked up tomorrow, not a disk full of old logs. */
const SPILL_KEEP_MS = 7 * 24 * 3_600_000;
/** How many saved outputs a folder holds: every cut a long job or a day's chat is likely to look back at, and a folder still listed at a glance. */
const SAVED_MAX_FILES = 40;
/** And how much they may take together: eight of the largest (`KEPT_WHOLE`), so a job that floods on every command does not fill the disk. */
const SAVED_MAX_BYTES = 64 * 1024 * 1024;
let spilled = 0;

/** A folder that is a folder: not a link to one, which would have sumo — outside the sandbox — list and remove files wherever it leads. */
const realFolder = (dir) => {
  try {
    return lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Room made in a folder of saved outputs for one more of `size` bytes: whatever is a week old goes, a background
 * command's log too; then the oldest saved outputs (`.txt` — never a log, which may still be being written) until the
 * folder is within its count and its size. Another sumo may be tidying the same folder: each file is looked at and
 * removed on its own, and one that is gone or will not go is passed over. Returns how many this call removed to make
 * room — the ones it removed itself, not the week-old ones. `size` null only takes away what is a week old.
 */
function makeRoom(dir, size) {
  const saved = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      const { mtimeMs, size: bytes } = lstatSync(path);
      if (Date.now() - mtimeMs > SPILL_KEEP_MS) rmSync(path, { force: true });
      else if (name.endsWith('.txt')) saved.push({ path, mtimeMs, bytes });
    } catch {
      // Gone since it was listed, or not to be removed: not this output's loss.
    }
  }
  if (size === null) return 0;
  saved.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.path < b.path ? -1 : 1));
  let count = saved.length;
  let bytes = saved.reduce((sum, file) => sum + file.bytes, 0);
  let removed = 0;
  for (const file of saved) {
    if (count < SAVED_MAX_FILES && bytes + size <= SAVED_MAX_BYTES) break;
    try {
      rmSync(file.path);
      removed++;
    } catch (cause) {
      // Still there: it keeps its place in the count. Removed by someone else: it has left it.
      if (cause.code !== 'ENOENT') continue;
    }
    count--;
    bytes -= file.bytes;
  }
  return removed;
}

/** The homes whose kept outputs this process has already swept. */
const swept = new Set();

/**
 * Every folder of kept outputs under sumo's home — the chat's (`logs/output`) and each job's (`jobs/<id>/output`) —
 * rid of what is a week old, once a process, when it first learns where outputs go (`contextFor`, src/loop.mjs: a
 * chat's first turn, a job's run). A folder is otherwise tidied only when it gets another output, and a job that has closed
 * never gets one: its outputs would stay for good. A folder left empty goes too. Never a reason to fail what called it.
 */
export function sweepKept() {
  const { home, logs, jobs } = paths();
  if (swept.has(home)) return;
  swept.add(home);
  let ids = [];
  try {
    ids = readdirSync(jobs);
  } catch {
    // No job has been made here yet.
  }
  for (const dir of [join(logs, 'output'), ...ids.map((id) => join(jobs, id, 'output'))]) {
    if (!realFolder(dir)) continue;
    try {
      makeRoom(dir, null);
      // Only when nothing is left in it: a folder with anything in it stays (ENOTEMPTY).
      rmdirSync(dir);
    } catch {
      // Still in use, or not to be listed: the next process looks again.
    }
  }
}

/**
 * An output too long to show, written whole where the model can search it or read a range of it instead of running
 * the command again: the job's folder, or the logs — places the sandboxed shell reads and cannot write, and files sumo
 * never reads back. `whole` is the output as `runCommand` held it: all of it, or past `KEPT_WHOLE` its start and its
 * end, and then the file says how much was between them. Without its secrets, like everything that leaves a command —
 * taken out a bounded piece at a time (`redactLong`), since this runs on the thread the chat runs on; for its owner
 * alone; made new, never through a link at its name, in a folder that is a folder and not a link to one; the folder
 * kept within its bounds (`makeRoom`). Returns the file, the lines in it, what was not kept and how many older files
 * went — or null with nowhere to write it, and the cut then says to narrow the command.
 */
function keepOutput(dir, { head, tail, omitted }) {
  try {
    const text = redactLong(`${head}${omitted > 0 ? `\n[… ${omitted} characters between here and the end were not kept …]\n` : ''}${tail}`.trimEnd()).text.toWellFormed();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!realFolder(dir)) return null;
    const removed = makeRoom(dir, Buffer.byteLength(text));
    const file = join(dir, `${Date.now()}-${process.pid}-${spilled++}.txt`);
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    return { file, lines: text.split('\n').length, first: head.length, unkept: omitted, removed };
  } catch {
    return null;
  }
}

/**
 * capRedacted(), for a text that has a folder at hand (`dir`): when the cap cuts it, the whole of it is kept there
 * and the cut names the file. `whole` is a command's output as `runCommand` held it for this, where `text` is only
 * the ends of one (`omitted` > 0). With no folder, or nowhere to write, it is capRedacted() and nothing else.
 */
export function capKept(text, { dir = null, omitted = 0, whole = null } = {}) {
  const from = whole ?? (omitted === 0 ? { head: text, tail: '', omitted: 0 } : null);
  const cut = text.length > OUTPUT_CAP_CHARS || omitted > 0;
  return capRedacted(text, OUTPUT_CAP_CHARS, omitted, dir && from && cut ? keepOutput(dir, from) : null);
}

/**
 * The real path of the deepest ancestor that exists, so a symlink cannot point a new file outside the jail. A link
 * whose target does not exist yet is judged by where it points, not by the directory it sits in.
 */
function realAncestor(path, hops = 0) {
  let probe = path;
  while (!existsSync(probe)) {
    if (hops < 40 && isLink(probe)) return realAncestor(resolve(dirname(probe), readlinkSync(probe)), hops + 1);
    const up = dirname(probe);
    if (up === probe) return probe;
    probe = up;
  }
  return realpathSync.native(probe);
}

const isLink = (path) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/** An absolute path under one of the roots, or an Error saying which it is outside of. */
export function jailed(path, { cwd, roots }) {
  if (typeof path !== 'string' || !path) throw new Error('a path is required');
  // resolve() also tidies an absolute path: a .. after a directory that does not exist yet must not climb past the check.
  const absolute = resolve(cwd, path);
  const real = realAncestor(absolute);
  const allowed = roots.map((r) => realpathSync.native(r)).some((r) => real === r || real.startsWith(`${r}/`));
  if (!allowed) throw new Error(`${path} is outside the project (${roots[0]}) — work only inside it`);
  return absolute;
}

/** What goes back to the model: without secrets, and well-formed — a cut that fell inside an emoji must not leave half of it in every later request. */
const result = (content, isError = false) => ({ content: redact(String(content)).text.toWellFormed(), isError });

/**
 * Runs a shell command beside the process, not in front of it, so the screen
 * keeps drawing while it runs. It ends when the shell does, when `signal`
 * says stop, or when `timeoutMs` is up — whichever is first. The command
 * always gets a process group of its own, so a stop or the time limit reaches
 * everything it started, and so does this process being told to go. A child
 * left in the background does not hold the call: once the shell has gone, the
 * output already on its way is drained and the command is over. `onOutput` is
 * handed each piece as it is printed, for a screen that shows the work.
 * `idleMs` stops a command that has printed nothing for that long; `wrap` is
 * what the shell runs under — the sandbox. `output` is the two ends of what it
 * printed and `omitted` what fell between them; `whole` is the same output as
 * far as it is held for a file (`keepOutput`), its two ends apart.
 */
export function runCommand(command, { cwd, env, signal = null, timeoutMs = null, idleMs = null, onOutput = null, wrap = null }) {
  return new Promise((resolve) => {
    const child = spawnShell(command, wrap, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    if (child.pid) trackGroup(child.pid);
    let drain = null;
    // Each stream, and both together in the order they came, so an error stays beside the step that printed it.
    // And both together once more, nearly whole, for the file a long output is kept in.
    const kept = { stdout: keeper(), stderr: keeper(), output: keeper(), whole: keeper(KEPT_WHOLE) };
    let size = 0;
    let stopped = null;
    let unstarted = null;
    let settled = false;
    const interrupt = () => kill('interrupted');
    const timer = timeoutMs === null ? null : setTimeout(() => kill('timeout'), timeoutMs);
    // The silence is counted again from every piece of output.
    let idle = null;
    const heard = () => {
      if (idleMs === null) return;
      clearTimeout(idle);
      idle = setTimeout(() => kill('idle'), idleMs);
    };
    heard();
    const settle = (status, killedBy) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(idle);
      clearTimeout(drain);
      signal?.removeEventListener('abort', interrupt);
      live.delete(child.pid);
      resolve({ stdout: kept.stdout.text, stderr: kept.stderr.text, output: kept.output.text, omitted: kept.output.omitted, whole: kept.whole.parts, status, signal: killedBy, stopped, error: unstarted });
    };
    // What was stopped is not waited for: a child left in the background can hold the pipes open long after the shell is gone.
    const release = (status, killedBy) => {
      child.stdout.destroy();
      child.stderr.destroy();
      settle(status, killedBy);
    };
    function kill(why) {
      stopped ??= why;
      killGroup(child.pid);
      if (child.exitCode !== null || child.signalCode !== null) release(child.exitCode, child.signalCode);
    }
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8');
      child[name].on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BUFFER_CHARS) kill('overflow');
        else {
          heard();
          kept[name].push(chunk);
          kept.output.push(chunk);
          kept.whole.push(chunk);
          onOutput?.(chunk);
        }
      });
    }
    child.on('error', (cause) => {
      // Never started, so there is no output and no exit to report: the reason is the answer, and a directory that is gone is the usual one.
      unstarted = unstartedWhy(cause, cwd);
      settle(null, null);
    });
    child.on('close', settle);
    child.on('exit', (status, killedBy) => {
      // The shell is gone: what is still draining is not a silence to stop.
      clearTimeout(idle);
      if (stopped) release(status, killedBy);
      else drain = setTimeout(() => release(status, killedBy), DRAIN_MS);
    });
    if (signal?.aborted) interrupt();
    else signal?.addEventListener('abort', interrupt, { once: true });
  });
}

/** Said once in a process whose shell cannot be sandboxed: with the first result that would have been. */
let toldUnsandboxed = false;

/**
 * The sandbox a command of the model's runs under: on unless the context turns it off (`sandbox: false`, from the
 * user's `shell.sandbox off`), where there is one, and with the network past this machine closed when the context says
 * so (`network: false`, from `shell.network off`). `wrap` is null when it runs without; `note` says why, the first time.
 */
function jailOf(ctx) {
  if (ctx.sandbox === false) return { wrap: null, writable: [], readOnly: [], note: '' };
  const why = unsandboxable();
  if (why) {
    const note = toldUnsandboxed ? '' : `\n(the shell is not sandboxed: ${why} — a command can write wherever the user can)`;
    toldUnsandboxed = true;
    return { wrap: null, writable: [], readOnly: [], note };
  }
  // Every root can be read; only the project (the first) is written, as the editor writes it — a job's own folder holds what judges it.
  // What the user opened, pinned to what it was then: a place that has since become a link, or lies below one, is closed here.
  const before = [...(ctx.opened ?? [])];
  const fixed = pinOpened(ctx.opened ?? []);
  const closed = before.filter((place) => ctx.opened instanceof Set && !ctx.opened.has(place));
  const writable = writablePlaces(ctx.roots.slice(0, 1), { opened: ctx.opened ?? [] });
  // A place the shell could write that is no longer the folder it was — the project, a cache, the temporary folder — is closed too.
  const gone = closedPlaces();
  const note =
    (closed.length > 0 ? `\n(${closed.join(', ')} ${closed.length === 1 ? 'is' : 'are'} no longer what the user opened for this session — replaced by a link, or below one — and closed again: a write there is asked about afresh)` : '') +
    (gone.length > 0 ? `\n(${gone.join(', ')} is no longer the folder it was when this session began — replaced by a link, or below one — and is closed: nothing is written there for the rest of the session. Tell the user)` : '');
  const readOnly = [...new Set([...readOnlyPlaces(ctx.roots), ...guardedPlaces(ctx.roots)])];
  const offline = ctx.network === false;
  return { wrap: sandboxWrap(writable, { readOnly, patterns: [...readOnlyPatterns(ctx.roots), ...openedPatterns(ctx.opened ?? [])], network: !offline, fixed, rooted: writable.filter((place) => !fixed.includes(place)) }), writable, readOnly, offline, note };
}

/** What a job's own tools run the project's checks under: the sandbox its shell is in, or nothing where the shell has none. */
export const checksWrap = (ctx) => (ctx.sandbox === false || unsandboxable() ? null : jailOf(ctx).wrap);

/** `timeout <N> ` in front of a command, N in seconds or with a unit, in its plainest spelling only: flags are the binary's business. */
const ASKED = /^\s*timeout\s+(\d+)([smh]?)\s+(?=\S)/;
const UNIT_S = { '': 1, s: 1, m: 60, h: 3600 };

/**
 * The limit a command asks for with `timeout N` in front, at most half an hour: both how long it may run and how long
 * it may be silent. macOS has no `timeout`: without one on the PATH the prefix is taken off, and the limit is kept here
 * alone. Null for a command that asks for nothing. `over` is the seconds asked, when they were more than a command gets
 * and the limit is not what was asked.
 */
export function askedLimit(command, path) {
  const asked = ASKED.exec(command);
  if (!asked) return null;
  const wanted = Number(asked[1]) * UNIT_S[asked[2]] || ASKED_MAX_S;
  const seconds = Math.min(wanted, ASKED_MAX_S);
  return { ms: seconds * 1000, command: onPath('timeout', path) ? command : command.slice(asked[0].length), ...(wanted > ASKED_MAX_S ? { over: wanted } : {}) };
}

/** Whether a program is on a PATH, looked for once for each PATH. */
const found = new Map();
function onPath(name, path = '') {
  const key = `${name}\0${path}`;
  if (!found.has(key)) {
    const runnable = (file) => {
      try {
        accessSync(file, constants.X_OK);
        return statSync(file).isFile();
      } catch {
        return false;
      }
    };
    found.set(key, path.split(delimiter).some((dir) => dir && runnable(join(dir, name))));
  }
  return found.get(key);
}

/**
 * The command without its last `&`, when it ends in one that stands alone — not `&&`, `|&` or `>&`, and not quoted,
 * escaped or in a comment: the model asking for it to run in the background. Read conservatively — one line, no
 * here-document — so a command that only might mean it runs as it always has. Null otherwise.
 */
export function backgrounded(command) {
  const text = command.trimEnd();
  if (!text.endsWith('&') || text.includes('\n') || text.includes('<<')) return null;
  let quote = null;
  for (let i = 0; i < text.length - 1; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"') i++;
    } else if (c === '\\') i++;
    else if (c === "'" || c === '"') quote = c;
    // A comment runs to the end of the line, and the & with it.
    else if (c === '#' && (i === 0 || /[\s;&|(]/.test(text[i - 1]))) return null;
  }
  const rest = text.slice(0, -1);
  return quote || /[&|<>\\]$/.test(rest) || !rest.trim() ? null : rest.trimEnd();
}

/**
 * A command left to run in the background: in a process group of its own, under the same sandbox, its output to a log
 * beside the outputs kept for reading, and the call answered at once. Its group goes when this process does, and with
 * the job that started it (`ctx.background`); a `timeout N` it asked for still stops it.
 */
async function runInBackground(command, ctx, { env, jail }) {
  const asked = askedLimit(command, env.PATH);
  const dir = ctx.spill ?? tmpdir();
  let log;
  let fd;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    log = join(dir, `${Date.now()}-${process.pid}-${spilled++}.log`);
    // Made new, never through a link: the folder may be the temporary one, which the sandboxed shell writes too, and a
    // link it planted at this name would have sumo — outside the sandbox — append the command's output wherever it leads.
    fd = openSync(log, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  } catch (cause) {
    return result(`the command could not be started in the background: there is nowhere to write its log (${cause.message})`, true);
  }
  let child;
  try {
    child = spawnShell(asked?.command ?? command, jail.wrap, { cwd: ctx.cwd, env, stdio: ['ignore', fd, fd], detached: true });
  } finally {
    closeSync(fd);
  }
  const unstarted = await new Promise((resolve) => {
    child.once('spawn', () => resolve(null));
    child.once('error', resolve);
  });
  if (unstarted) return result(unstartedWhy(unstarted, ctx.cwd), true);
  const { pid } = child;
  trackGroup(pid);
  ctx.background?.add(pid);
  const timer = asked ? setTimeout(() => killGroup(pid), asked.ms).unref() : null;
  child.on('exit', () => {
    clearTimeout(timer);
    live.delete(pid);
    ctx.background?.delete(pid);
  });
  // Nothing here waits on it: it runs until it ends, is stopped, or what started it goes.
  child.unref();
  return result(`started in the background (pid ${pid}); its output goes to ${log} — read it with \`tail -n 50 ${log}\`. It is stopped when the job or the chat that started it ends.${jail.note}`);
}

/**
 * The sumo commands the model's shell runs as sumo itself, outside the sandbox — the sandbox keeps sumo's memory,
 * settings and MCP servers read-only, so from inside it they could not be read or written at all. The CLI refuses there
 * what only the user does (settings, MCP servers, models), and a job's shell what only the chat does. Never routed:
 * what installs or starts things — setup, a job's run, the chat.
 */
const SUMO_ROUTED = new Set(['search', 'add', 'learn', 'show', 'history', 'gate', 'supersede', 'forget', 'confirm', 'reject', 'prime', 'memory', 'project', 'cost', 'config', 'mcp', 'models', 'route', 'export', 'doctor', 'job', 'help', 'version', '--version', '-v', '--help', '-h']);
/** Of a job's commands, only those that read — a brief shows no more than `show` and the memory commands do: verify and finish run the project's checks, which belong in the sandbox. */
const ROUTED_JOB = new Set(['show', 'list', 'stats', 'brief']);

/**
 * A command's words when it is plain words alone — quoted or not — with nothing the shell would expand, redirect, pipe,
 * glob or run besides; null for anything else. Only such a command is what it looks like before the shell reads it.
 */
function shellWords(text) {
  const words = [];
  let word = null;
  let quote = null;
  for (const c of String(text).trim()) {
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if ('$`\\'.includes(c)) return null;
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= '';
    } else if (c === ' ' || c === '\t') {
      if (word !== null) words.push(word);
      word = null;
    } else if (/[;&|<>$`(){}*?[\]~!#\\\n\r]/.test(c)) {
      return null;
    } else word = (word ?? '') + c;
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  return words;
}

const quoted = (w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`);

/**
 * A command whose first line ends by opening a here-document with a quoted delimiter, and whose last line is that
 * delimiter: `[whole, head, quote, delimiter, body]`, or null. Found by where the lines are, not by a pattern that
 * looks for `<<` from every space of a long line.
 */
function hereDocument(text) {
  const first = text.indexOf('\n');
  const at = first === -1 ? -1 : text.lastIndexOf('<<', first);
  const opened = at === -1 ? null : /^<<-?\s*(['"])([A-Za-z_]\w*)\1[ \t]*$/.exec(text.slice(at, first));
  const last = text.lastIndexOf('\n');
  if (!opened || last <= first || text.slice(last + 1).trimEnd() !== opened[2]) return null;
  return [text, text.slice(0, at).trimEnd(), opened[1], opened[2], text.slice(first + 1, last)];
}

/** A plain `sumo …` command, spelled to run this very sumo by its path; null for any other command. */
function sumoCall(command, { stdin = true } = {}) {
  // `sumo learn` reads its steps on stdin, written as a here-document: taken as it is when its delimiter is quoted (nothing
  // in it expands) and no line inside it ends it early — bash would run what came after that line, outside the sandbox.
  const heredoc = stdin ? hereDocument(String(command).trim()) : null;
  const words = shellWords(heredoc ? heredoc[1] : command);
  if (!words || words[0] !== 'sumo' || !SUMO_ROUTED.has(words[1] ?? 'help')) return null;
  if (words[1] === 'job' && !ROUTED_JOB.has(words[2])) return null;
  const call = [...SELF, ...words.slice(1)].map(quoted).join(' ');
  if (!heredoc) return call;
  const [, , , end, body] = heredoc;
  if (words[1] !== 'learn' || body.split('\n').some((line) => line.replace(/^\t+/, '').replace(/\r$/, '') === end)) return null;
  return `${call} <<'${end}'\n${body}\n${end}`;
}

/** A command line split where `&&` or `;` joins its parts, outside any quote: the parts and the joiners between them; null when a quote is left open. */
function sequenced(command) {
  const parts = [''];
  const joins = [];
  let quote = null;
  const text = String(command);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === ';' || (c === '&' && text[i + 1] === '&')) {
      joins.push(c === ';' ? ';' : '&&');
      parts.push('');
      if (c === '&') i++;
      continue;
    }
    parts[parts.length - 1] += c;
  }
  return quote ? null : { parts, joins };
}

/**
 * The whole line as sumo itself would run it, when it is sumo commands alone: one, or several joined by `&&` or `;`,
 * each plain words, with a `2>&1` after one dropped (both streams are read anyway). Null for anything else. A chain is
 * what a model writes — `sumo add … && sumo search …` — and inside the sandbox every part of it failed on a database
 * it could not write ("attempt to write a readonly database": the owner's chats, Nov 20 and 25 2026, a fact lost). One
 * command with `2>&1` after it or a `;` at its end is the same command, and was refused as if it were among others.
 */
function sumoLine(command) {
  const whole = sumoCall(command);
  if (whole) return whole;
  const split = sequenced(command);
  if (!split) return null;
  // A `;` that ends the line joins nothing.
  if (split.parts.length > 1 && split.joins.at(-1) === ';' && !split.parts.at(-1).trim()) [split.parts, split.joins].forEach((list) => list.pop());
  // Each part plain words — a text in quotes may run over several lines — and none with a here-document: among several
  // commands, where one ends is not left to the shell.
  const calls = split.parts.map((part) => sumoCall(part.replace(/\s2>&1\s*$/, ' '), { stdin: false }));
  if (calls.some((call) => !call)) return null;
  return calls.map((call, i) => (i === 0 ? call : `${split.joins[i - 1]} ${call}`)).join(' ');
}

/**
 * A sumo command that would run as sumo itself, standing in a line that is more than sumo commands — piped, after a
 * `cd`, with something the shell expands. The line would run in the sandbox, where sumo cannot write its memory: it
 * is not run, and the model is told how to spell it. What is inside quotes is another command's words, not a command.
 */
function sumoAmongOthers(command) {
  // Past what is judged at all, nothing is looked for: the guard has put it to the user.
  if (String(command).length > COMMAND_MAX) return false;
  // Not commands: the lines of a here-document, unless a shell is handed them (`judgedText`, which finds where one ends by
  // reading lines); what is in quotes; a comment. Lines of nothing are one line: a pattern that looks past them from each
  // of fifty thousand took seconds.
  const bare = judgedText(command)
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''")
    .replace(/(^|\s)#[^\n]*/g, '$1')
    .split('\n')
    .map((line) => line.trim().replace(/[ \t]+/g, ' '))
    .filter(Boolean)
    .join('\n');
  // Given a home of its own on the line (`SUMO_AGENTS_HOME=$(mktemp -d) sumo …`, the way sumo's own code is tried out), it is
  // not this memory it reads and writes: it runs in the sandbox as any command does — never as sumo, which `sumoLine` decides.
  if (/(?:^|[\s;&|(])SUMO_AGENTS_HOME=/.test(bare)) return false;
  // `then`, `do` and `else` open a command only where a command could stand, not as a word of another's; a `)` closes a
  // substitution or a subshell and opens nothing.
  for (const [, sub, next] of bare.matchAll(/(?:^|[;&|({}\n])\s*(?:(?:then|do|else)\s+)?sumo[ \t]+([\w-]+)(?:[ \t]+([\w-]+))?/g)) {
    if (SUMO_ROUTED.has(sub) && (sub !== 'job' || ROUTED_JOB.has(next))) return true;
  }
  return false;
}
const SUMO_ALONE = "not run: a sumo command reads and writes sumo's memory, which the sandbox keeps the shell from, so it runs only on a line of its own — plain words, or several sumo commands joined by && or ;. No pipe, redirect, cd, $, backtick, ~, ?, !, # or * on that line: put the text in single quotes, give a path whole, and leave out head/tail/grep (the output is short). Run it again that way.";

/** A limit as it is said: in minutes when it is whole minutes, else in seconds. */
const span = (ms) => (ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} minute${ms === 60_000 ? '' : 's'}` : `${ms / 1000} second${ms === 1000 ? '' : 's'}`);

/** The longest command said back whole in the line that runs it again; a longer one, or one of several lines, is told what to put in front of it. */
const RERUN_SHOWN_CHARS = 200;
/** The least a stopped command is told to ask for: after the nine minutes ran out, and after two of silence. */
const ASK_AT_LEAST_S = { timeout: 1200, idle: 600 };
const BEHIND = 'in the background with a trailing `&` and read its log';

/**
 * What a command stopped at a limit is told — `why` is `timeout` (it ran past `ms`) or `idle` (it printed nothing for
 * `ms`): the line that runs this very command again with a longer limit — twice the one it had, never under
 * `ASK_AT_LEAST_S` nor over the most, in place of a `timeout N` it already had — what `timeout N` means, and the
 * background way. One stopped at the most a command gets is told only the background way.
 */
export function stoppedSaid(why, ms, command) {
  if (why === 'timeout' && ms >= ASKED_MAX_S * 1000) return `(stopped: it ran past ${span(ms)}, the most a command gets — run it ${BEHIND})`;
  const longer = Math.min(Math.max(Math.ceil((2 * ms) / 1000), ASK_AT_LEAST_S[why]), ASKED_MAX_S);
  const given = command.trim();
  const bare = given.replace(ASKED, '');
  const again =
    bare.length <= RERUN_SHOWN_CHARS && !bare.includes('\n') ? `run it again as \`timeout ${longer} ${bare}\`` : `run it again with \`timeout ${longer} \` in front of it${bare === given ? '' : ', in place of the limit it has'}`;
  return `(stopped: ${why === 'idle' ? `it printed nothing for ${span(ms)} — to wait longer` : `it ran past ${span(ms)} — to give it longer`}, ${again} (\`timeout N\` in front gives one command N seconds to run and to stay silent, ${ASKED_MAX_S} at most), or ${BEHIND})`;
}

/**
 * A shell command, in the project directory, without the secrets, refused when the guard says so, and in the sandbox
 * where there is one. It is stopped when it runs past its limit or prints nothing for two minutes — a `timeout N` in
 * front sets both — and one ending in a lone `&` is left running in the background, with a log.
 */
export async function runBash({ command, restart }, ctx, { signal = null, timeoutMs = COMMAND_TIMEOUT_MS, idleMs = IDLE_TIMEOUT_MS, onOutput = null } = {}) {
  // The tool is specified as one session the model may restart; here every call is its own shell, so there is nothing to restart.
  if (restart) return result('Bash session restarted: every command already runs in a fresh shell, in the project directory');
  if (typeof command !== 'string' || !command.trim()) return result('bash needs a command', true);
  const refused = ctx.allowed === command ? null : guardCommand(command, { cwd: ctx.cwd });
  if (refused) return guarded(command, refused, ctx, { signal, timeoutMs, idleMs, onOutput });
  const env = unprompted(childEnv(ctx.env ?? process.env), ctx.cwd);
  let jail = jailOf(ctx);
  // sumo's own files are read-only to the sandbox: a plain sumo command runs as sumo itself, outside it, where the CLI's own
  // rules decide what the model may change — never the settings, the MCP servers or the models.
  const asSumo = jail.wrap ? sumoLine(command) : null;
  if (asSumo) {
    command = asSumo;
    jail = { ...jail, wrap: null, note: '' };
  } else if (jail.wrap && sumoAmongOthers(command)) return result(SUMO_ALONE, true);
  const behind = backgrounded(command);
  if (behind !== null) return runInBackground(behind, ctx, { env, jail });
  // The commands that run the project's checks give each check its own limit; one limit over all of them would cut a verdict off half-way.
  // A check may work for minutes without a word, so they are not held to a silence either.
  const own = OWN_LIMITS.test(command);
  const asked = own ? null : askedLimit(command, env.PATH);
  const limit = own ? null : (asked?.ms ?? timeoutMs);
  // A silence as long as the whole limit can never come first: a command that asked for its limit has only the one.
  const quiet = own || asked ? null : idleMs;
  const run = await runCommand(asked?.command ?? command, { cwd: ctx.cwd, env, signal, timeoutMs: limit, idleMs: quiet, onOutput, wrap: jail.wrap });
  if (run.error) return result(run.error + jail.note, true);
  const failed = run.stopped !== null || run.status !== 0;
  const output = run.output.trimEnd();
  const tail =
    // A sumo command runs as sumo only on a line of its own: with a `timeout` in front it would not, so it is not told to.
    run.stopped === 'timeout' ? `\n${asSumo ? `(stopped: it ran past ${span(limit)})` : stoppedSaid('timeout', limit, command)}`
    : run.stopped === 'idle' ? `\n${stoppedSaid('idle', quiet, command)}`
    : run.stopped === 'interrupted' ? `\n(${INTERRUPTED})`
    : run.stopped === 'overflow' ? `\n(stopped: it printed more than ${MAX_BUFFER_CHARS / 1024 / 1024} MB — narrow the command: tail, grep, or a line range)`
    : failed ? `\n(exit ${run.status ?? run.signal})` : '';
  // A model that asked for an hour must not think it got one.
  const clamped = asked?.over ? `\n(the ${asked.over} seconds asked were held to ${ASKED_MAX_S}, the most a command gets)` : '';
  // Output the model is shown only the ends of, or with a line cut short, is kept as it was printed — the whole of it,
  // as far as it was held — where it can search it or read a range of it.
  const tidied = shownOf(output, run.omitted);
  const kept = ctx.spill && (tidied.capped || tidied.cut > 0) ? keepOutput(ctx.spill, run.whole) : null;
  const shown = tidied.show(kept) + clamped + tail;
  // A refusal is the sandbox's when the command failed on one — or when it ended well only because a pipe, a `;` or an
  // `|| true` hid the failure, and what was refused is a path the sandbox does keep from the shell.
  if (jail.wrap && run.stopped === null && blockedWrite(output) && (run.status !== 0 || deniedPlace(output, command, ctx, jail))) return blocked(command, shown, ctx, jail, { signal, timeoutMs, idleMs, onOutput });
  const held = asSumo ? await heldForUser(shown, ctx, env, signal) : null;
  if (held) return result(shown + held.said, held.failed);
  return result(shown + changedBy(ctx) + jail.note, failed);
}

/**
 * A command the guard holds back because it destroys something — a tree, uncommitted work, a branch, a table — put to
 * whoever is there as what it is: the command, why it was held, yes or no for this one run. It then runs as any command
 * does, in the sandbox. With nobody there it is refused, as before, with how the user runs it themselves; and what would
 * show a secret to the model is refused whoever is there.
 */
async function guarded(command, refused, ctx, options) {
  const why = ctx.approve ? guardAsk(command, { cwd: ctx.cwd }) : null;
  if (!why) return result(refused, true);
  const { signal } = options;
  const stopped = new Promise((resolve) => signal?.addEventListener('abort', () => resolve('no'), { once: true }));
  const answer = signal?.aborted ? 'no' : await Promise.race([ctx.approve({ name: BASH_TOOL.name, server: 'bash', tool: 'a command that destroys', input: { command }, danger: why, signal }), stopped]);
  if (answer !== 'once') {
    return { ...result(`Not run: ${why}. The user was asked and declined: do not run it again; carry on another way, or ask the user${saidWhy(answer)}`, true), shown: declinedShown(`${why} — not run`, answer) };
  }
  const again = await runBash({ command }, { ...ctx, allowed: command }, options);
  return { ...again, content: `(held back: ${why}; the user allowed this one run)\n${again.content}` };
}

/** The line `sumo add` and `sumo learn` end on when what was saved is held for the user, and the two refusals `sumo confirm` gives the model's shell. */
const HELD_LINE = /^held as unconfirmed: .* sumo confirm m(\d+), or sumo reject m\1$/m;
const CONFIRM_REFUSED = /\bm(\d+) (?:waits for the user's yes, and they have not said it|came from a conversation that read the web or an MCP server: only the user confirms it)/;

/**
 * A memory held for the user, asked about on the screen at the moment it is held: the memory whole, as the database
 * holds it, to keep or not. A yes is the user's own confirmation, made as theirs; a no rejects it. Before this the model
 * was told to have the user type `sumo confirm m12` in a terminal, and said so ("it asks me to manually run commands
 * to approve": the owner, Nov 29 2026). Null where nobody can be asked, in a job, or when nothing is held: the command's
 * own words stand. A turn stopped at the question leaves the memory held.
 */
async function heldForUser(shown, ctx, env, signal) {
  if (!ctx.approve || env.SUMO_JOB) return null;
  const id = (HELD_LINE.exec(shown) ?? CONFIRM_REFUSED.exec(shown))?.[1];
  // As the user: without the marks of the model's shell, since the answer is theirs.
  const own = Object.fromEntries(Object.entries(env).filter(([name]) => name !== 'SUMO_TOOL' && name !== 'SUMO_JOB'));
  const sumo = (...words) => runCommand([...SELF, ...words].map(quoted).join(' '), { cwd: ctx.cwd, env: own, timeoutMs: 30_000 });
  if (!id) return retiredForUser(shown, ctx, sumo, signal);
  let memory;
  let waitsToReplace;
  try {
    ({ memory, waitsToReplace } = JSON.parse((await sumo('show', `m${id}`, '--json')).stdout));
  } catch {
    return null;
  }
  if (memory?.state !== 'unconfirmed') return null;
  if (waitsToReplace) return replacesForUser(id, memory, waitsToReplace, ctx, sumo, signal);
  // One the pass filed is shown with the words of the user's it was drawn from: the sentence is a model's, the quote is theirs.
  const from =
    memory.held_for === 'outside' ? 'filed from a conversation that read the web or an MCP server'
    : memory.source_quote ? `filed from what you said: "${memory.source_quote}"${memory.held_for === 'full' ? ' — its scope is full of your own: a yes needs one of those let go first' : ''}`
    : 'the model saved it; it is not shown to be your words';
  const text = [memory.title, memory.body].filter(Boolean).join('\n');
  const stopped = new Promise((resolve) => signal?.addEventListener('abort', () => resolve(null), { once: true }));
  const answer = signal?.aborted ? null : await Promise.race([ctx.approve({ name: BASH_TOOL.name, server: 'memory', tool: 'keep', input: {}, memory: { id: Number(id), type: memory.type, text, from }, signal }), stopped]);
  if (answer === null || signal?.aborted) return null;
  const done = await sumo(answer === 'once' ? 'confirm' : 'reject', `m${id}`);
  if (done.status !== 0) return { said: `\n(the user was asked on the screen and said ${answer === 'once' ? 'yes' : 'no'}, but it could not be recorded: ${done.output.trim().slice(0, 300)})`, failed: true };
  return answer === 'once'
    ? { said: `\n(the user was asked on the screen and said yes: m${id} is confirmed — nothing more to do)`, failed: false }
    : { said: `\n(the user was asked on the screen and said no: m${id} is rejected — do not save it again)${saidWhy(answer)}`, failed: false };
}

/**
 * A held memory that waits to take the place of another once the user says yes (`sumo add … --supersedes m7` from the
 * model's shell): asked about as that — the memory that would be replaced and what would replace it, both, in the shape
 * the screen draws for "Replace this memory?". Shown only the new text, a yes retired a memory of the user's own that
 * they never saw (an independent review, Nov 29 2026: "never push to main without asking me first", gone on one y for
 * "the user likes short answers"). One yes is for exactly what is shown; a no rejects the guess, and what it would have
 * replaced stays as it was.
 */
async function replacesForUser(id, held, replaced, ctx, sumo, signal) {
  let old;
  try {
    ({ memory: old } = JSON.parse((await sumo('show', `m${replaced}`, '--json')).stdout));
  } catch {
    return null;
  }
  if (old?.state !== 'active') return null;
  const textOf = (m) => [m.title, m.body].filter(Boolean).join('\n');
  const memory = { id: Number(replaced), type: old.type, text: textOf(old) };
  const by = { id: Number(id), type: held.type, text: textOf(held) };
  const command = `sumo confirm m${id}`;
  // Filed by the pass from the user's own words, it says so with them; saved by the model's shell, it is a guess.
  const what = held.source_quote ? `it puts what the memory pass filed from your words ("${held.source_quote}")` : "it keeps a guess of the model's";
  const danger = `${what} in the place of a memory of your own — m${memory.id} · ${memory.type}: "${memory.text}" — replaced by m${by.id}: "${by.text}"`;
  const stopped = new Promise((resolve) => signal?.addEventListener('abort', () => resolve(null), { once: true }));
  const answer = signal?.aborted ? null : await Promise.race([ctx.approve({ name: BASH_TOOL.name, server: 'bash', tool: 'a guess that replaces a memory of yours', input: { command }, danger, retires: { command, memory, by }, signal }), stopped]);
  if (answer === null || signal?.aborted) return null;
  const done = await sumo(answer === 'once' ? 'confirm' : 'reject', `m${id}`);
  if (done.status !== 0) return { said: `\n(the user was asked on the screen and said ${answer === 'once' ? 'yes' : 'no'}, but it could not be recorded: ${done.output.trim().slice(0, 300)})`, failed: true };
  return answer === 'once'
    ? { said: `\n(the user was asked on the screen and said yes: m${id} is confirmed and replaces m${replaced})`, failed: false }
    : { said: `\n(the user was asked on the screen and said no: m${id} is rejected and m${replaced} stays as it was — do not save it again)${saidWhy(answer)}`, failed: false };
}

/** The line `sumo forget`, `sumo supersede` and `sumo add --supersedes` end on, from the model's shell, when what would be retired is the user's own memory. */
const RETIRE_LINE = /held for the user to approve: sumo (forget m(\d+)|supersede m(\d+) m(\d+)|gate m(\d+) (.+))$/m;

/**
 * A memory of the user's own that the model's shell asked to let go, or to put another in the place of: put to them
 * on the screen as the command it is, with the memory as the database holds it and what would happen to it. A yes runs
 * the command as theirs; a no leaves everything as it was, and the model is told. Null where nobody can be asked: the
 * command's own words stand, and they name what the user would run.
 */
async function retiredForUser(shown, ctx, sumo, signal) {
  const held = RETIRE_LINE.exec(shown);
  if (!held) return null;
  const [, words, forgotten, replaced, by, gated, pattern] = held;
  // A workflow's gate, read with it: what it holds back now is shown beside what it would.
  const gates = new Map();
  const read = async (id) => {
    try {
      const { memory } = JSON.parse((await sumo('show', `m${id}`, '--json')).stdout);
      if (memory?.state === 'active') gates.set(Number(id), memory);
      return memory?.state === 'active' ? { id: Number(id), type: memory.type, text: [memory.title, memory.body].filter(Boolean).join('\n') } : null;
    } catch {
      return null;
    }
  };
  const memory = await read(forgotten ?? replaced ?? gated);
  const other = by ? await read(by) : null;
  if (!memory || (by && !other)) return null;
  const command = `sumo ${words}`;
  const danger = gated
    ? `it changes what a workflow of your own holds back — m${memory.id} · workflow "${gates.get(memory.id).title}", which gates: ${gates.get(memory.id).gate ?? 'nothing'} — to: ${pattern === 'off' ? 'no gate' : pattern}`
    : by
    ? `it puts another memory in the place of one of your own — m${memory.id} · ${memory.type}: "${memory.text}" — replaced by m${other.id}: "${other.text}"`
    : `it lets go of a memory of your own — m${memory.id} · ${memory.type}: "${memory.text}"`;
  const stopped = new Promise((resolve) => signal?.addEventListener('abort', () => resolve(null), { once: true }));
  const answer = signal?.aborted ? null : await Promise.race([ctx.approve({ name: BASH_TOOL.name, server: 'bash', tool: 'a command that retires a memory of yours', input: { command }, danger, retires: { command, memory, by: other }, signal }), stopped]);
  if (answer === null || signal?.aborted) return null;
  if (answer !== 'once') return { said: `\n(the user was asked on the screen and said no: nothing was changed — do not try it again)${saidWhy(answer)}`, failed: false };
  // A gate's pattern is one word of the command, spaces and all.
  const done = gated ? await sumo('gate', `m${gated}`, pattern) : await sumo(...words.split(' '));
  return done.status === 0
    ? { said: `\n(the user was asked on the screen and said yes: ${done.output.trim().slice(0, 300)})`, failed: false }
    : { said: `\n(the user was asked on the screen and said yes, but it could not be done: ${done.output.trim().slice(0, 300)})`, failed: true };
}

/** The most files a command is said to have changed by name. */
const CHANGED_NAMED = 20;

/**
 * The files the model has viewed that this command changed or removed — a formatter, codegen, a checkout — said after
 * it, so the model views those again and not the rest. What it saw of them stays as it was: an edit made without a
 * fresh view is still said to be against what it remembers.
 */
function changedBy(ctx) {
  const changed = [];
  for (const [path, was] of ctx.seen ?? []) {
    try {
      const now = stampOf(path);
      // Said once for each change: what it was told of is kept beside what it saw, which stays.
      if ((now.mtimeMs !== was.mtimeMs || now.size !== was.size) && (now.mtimeMs !== was.told?.mtimeMs || now.size !== was.told?.size)) {
        was.told = now;
        changed.push(path);
      }
    } catch {
      ctx.seen.delete(path);
      changed.push(`${path} (gone)`);
    }
  }
  if (changed.length === 0) return '';
  const named = changed.slice(0, CHANGED_NAMED);
  const more = changed.length - named.length;
  return `\n(this command changed files you had viewed: ${named.join(', ')}${more > 0 ? ` and ${more} more` : ''} — view one again before editing it)`;
}

/** Whether a directory may be opened for the session: never the home, what is above it, or the top of the disk — the shell would write all of it. */
function mayOpen(dir) {
  const home = landsAt(homedir()) ?? homedir();
  return !(dir === home || `${home}${sep}`.startsWith(`${dir}${sep}`) || dirname(dir) === dir);
}

/**
 * Where the sandbox refused a write, read from what the command printed (`mkdir: /Users/x/new: Operation not
 * permitted`, `EPERM: operation not permitted, open '/x/y'`): the first path named on a refusing line that lands
 * outside every place the shell may write — and that the command itself names. What a command prints is anyone's
 * words: a file it shows, a page it fetched. Only a path the command was given can be what it was refused, so a line
 * that merely reads like a refusal offers nothing and asks nothing. Null when no such path can be read.
 */
export function deniedPlace(output, command, ctx, jail) {
  const inside = (path) => jail.writable.some((place) => path === place || path.startsWith(`${place}${sep}`));
  const home = homedir();
  // Read as far as a refusal goes and no further: a sandbox's refusal is a line or two at most, and a file shown or a
  // page fetched can be megabytes of lines that read like one. So: the first few refusing lines, each once, a few names
  // of each, and the disk asked about a handful of candidates in all (a thousand such lines took twelve seconds).
  const words = saidWords(command).slice(0, REFUSAL_WORDS_MAX);
  const text = String(output);
  const read = new Set();
  let asked = 0;
  for (let from = 0; from <= text.length && read.size < REFUSING_LINES_MAX; ) {
    const end = text.indexOf('\n', from);
    const line = text.slice(from, end === -1 ? text.length : end);
    from = end === -1 ? text.length + 1 : end + 1;
    if (line.length > REFUSAL_LINE_MAX || read.has(line) || !/operation not permitted|read-only file system/i.test(line)) continue;
    read.add(line);
    for (const name of refusedNames(line)) {
      const full = resolve(ctx.cwd, name.startsWith('~/') ? join(home, name.slice(2)) : name);
      if (asked >= REFUSAL_STATS_MAX) return null;
      if (!namedBy(words, name, full, home) && (asked++, !toBeMade(words, full, home, ctx.cwd))) continue;
      asked++;
      const lands = landsAt(full);
      if (lands && !inside(lands)) return lands;
    }
  }
  return null;
}
/** How many lines that read like a refusal are read for a path, how many names of each, how many of the command's words they are held against, and how often the disk is asked. */
const REFUSING_LINES_MAX = 20;
const REFUSED_NAMES_MAX = 8;
const REFUSAL_WORDS_MAX = 256;
const REFUSAL_STATS_MAX = 24;
/** The longest a path is, and how far up one is looked along for a folder the command named. */
const PATH_MAX = 1024;
const NAMED_ABOVE_MAX = 48;

/**
 * The paths a refusing line may be naming, the longest first. A path can hold spaces (`touch: /Users/x/Projects Old/a:
 * Operation not permitted`), so beside each run of characters that reads as a path stands everything from where one
 * could begin up to the refusal's own words, or to the quote that closes it: cut at its first space, `Projects Old` was
 * read as `Projects` — another folder, and the one that was offered.
 */
const REFUSAL_LINE_MAX = 2048;
function refusedNames(line) {
  // A line longer than any path names none: read for one, a hundred thousand `=` took eight seconds.
  if (line.length > REFUSAL_LINE_MAX) return [];
  const names = [...line.matchAll(/(?:^|[\s:'"`(=])((?:~\/|\.{0,2}\/)[^\s:'"`)]+|[^\s:'"`()=]+(?=: (?:Operation not permitted|Read-only file system)))/gi)].map((m) => m[1]);
  const said = /: (?:operation not permitted|read-only file system)/i.exec(line);
  const before = said ? line.slice(0, said.index) : '';
  // Where a path with spaces in it could begin: the first few such places — the longest readings — and no more.
  let starts = 0;
  for (const m of before.matchAll(/(?:^|[\s:])(?=(?:~\/|\.{0,2}\/))/g)) {
    names.push(before.slice(m.index + m[0].length));
    if (++starts >= REFUSED_NAMES_MAX) break;
  }
  for (const m of line.matchAll(/'((?:~\/|\.{0,2}\/)[^']+)'|"((?:~\/|\.{0,2}\/)[^"]+)"/g)) names.push(m[1] ?? m[2]);
  return [...new Set(names)].filter((name) => name.length <= PATH_MAX).sort((a, b) => b.length - a.length).slice(0, REFUSED_NAMES_MAX);
}

/**
 * A command's words as the shell would hand them on — quotes taken off, an escaped space kept in its word — without
 * expanding anything: `"$HOME/My Stuff"` is the one word `$HOME/My Stuff`. A space inside a word is part of a name there,
 * not where a name ends.
 */
function saidWords(command) {
  const words = [];
  let word = null;
  let quote = null;
  const text = String(command);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < text.length) word += text[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= '';
    } else if (c === '\\' && i + 1 < text.length) word = (word ?? '') + text[++i];
    else if (/[\s;|&()<>]/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? '') + c;
  }
  if (word !== null) words.push(word);
  return words;
}

/** Whether a word names a path: the path whole, where a name begins and ends — `--out=/x/y` and `/x/y/` and `/x/y/*` name `/x/y`; `/x/yz`, `/x/y z` and `/x/y/z` do not. */
function wordNames(word, way) {
  for (let at = word.indexOf(way); at !== -1; at = word.indexOf(way, at + 1)) {
    const [before, after, next] = [word[at - 1] ?? '', word[at + way.length] ?? '', word[at + way.length + 1] ?? ''];
    if (!/[\w.~$/{}-]/.test(before) && !/[\w. -]/.test(after) && (after !== '/' || !/[\w. ~-]/.test(next))) return true;
  }
  return false;
}

/**
 * Whether a command (its words) names a path: as it was printed, whole, or by a folder that holds it (`find ~/old -delete`
 * is refused `~/old/keep.txt`) — spelled from the top of the disk, from `~` or from `$HOME`. Never by a path below it or
 * one that only begins the same: `cat ~/Documents/notes/page.txt` names neither `~/Documents` nor `~/Doc`, and a line the
 * page held that reads like a refusal of one of them had that folder offered for the session.
 */
function namedBy(words, printed, full, home) {
  const names = (way) => words.some((word) => wordNames(word, way));
  if (names(printed)) return true;
  for (let path = full, up = 0; path !== dirname(path) && path !== home && up < NAMED_ABOVE_MAX; path = dirname(path), up++) {
    const under = path.startsWith(`${home}${sep}`) ? path.slice(home.length) : null;
    if ([path, under && `~${under}`, under && `$HOME${under}`, under && `\${HOME}${under}`].filter(Boolean).some(names)) return true;
  }
  return false;
}

/**
 * Whether a refused path is a folder the command asked to have made on the way to a path it names: not there, and above
 * that path. `mkdir -p ~/newapp/src/lib` is refused at `~/newapp`, which the command never spells alone — and the folder
 * was not offered. A folder that is there is not made by anything: named only by a path below it, it is the output's choice.
 */
function toBeMade(words, full, home, cwd) {
  if (existsSync(full)) return false;
  const spelled = (word) => resolve(cwd, word.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home));
  return words.some((word) => /^(?:~\/|\$HOME\/|\$\{HOME\}\/|\.{0,2}\/)/.test(word) && spelled(word).startsWith(`${full}${sep}`));
}


/**
 * The folder a refused write could be let into for the rest of the session, or null: the folder the path is, or is to
 * be made in — a new folder directly under the home is offered as itself, never the home. Only below the user's home,
 * and never: a dot-folder or the Library there (`~/.config`, `~/.local`), anything guarded (git's own, the shell's
 * and the tools' files, a folder on the PATH), sumo's home or what holds it, or a folder that holds the project — an
 * independent review (Nov 29 2026) had each of those offered on a line the model printed. Those are asked about each
 * time, one run at a time. Inside what is opened, every repository's hooks and config and every guarded name stay
 * read-only (`openedPatterns`).
 */
function folderToOpen(lands, ctx) {
  if (!lands || !ctx.opened || guardedWhy(lands, { roots: ctx.roots })) return null;
  // The highest part of the path that is not there yet: `mkdir -p a/b/c` is asking for `a`.
  let made = lands;
  while (!existsSync(made) && !existsSync(dirname(made))) made = dirname(made);
  const dir = existsSync(made) ? (statSync(made).isDirectory() ? made : dirname(made)) : mayOpen(dirname(made)) ? dirname(made) : made;
  if (!mayOpen(dir) || guardedWhy(dir, { roots: ctx.roots })) return null;
  const home = landsAt(homedir()) ?? homedir();
  if (!dir.startsWith(`${home}${sep}`) || HOME_KEPT.test(dir.slice(home.length + 1).split(sep)[0])) return null;
  const within = (path, place) => path === place || path.startsWith(`${place}${sep}`);
  const own = landsAt(paths().home) ?? paths().home;
  if (within(dir, own) || within(own, dir)) return null;
  // Inside the project already: what refused it is a rule on a name there (a repository's config, a hook), not the place.
  // And never a folder that holds the project: opened, it would be the project's own guarded names that gave way.
  const roots = ctx.roots.map((root) => landsAt(root) ?? root);
  return roots.some((root) => within(dir, root) || within(root, dir)) ? null : dir;
}

/**
 * A command the sandbox kept from writing: what it printed, and where it may write. Somebody there (`ctx.approve`, the
 * question an MCP call off the allow list is put with) may let that exact command run once more, outside the sandbox —
 * the guard has passed it already — or, where the refused path says which folder was wanted, open that folder for the
 * rest of the session: the command then runs again inside the sandbox, which now lets it write there, and so does every
 * command after it. One yes that let one command through and left the next to fail the same way was the owner's
 * complaint (Nov 29 2026: "approval should allow"). With nobody there, the model is told to report it.
 */
async function blocked(command, shown, ctx, jail, options) {
  const except = jail.readOnly.length > 0 ? `, except what is read later outside it — git's hooks and config, the shell's and the tools' own files: ${jail.readOnly.join(', ')}` : '';
  const offline = jail.offline ? ' — and nothing past this machine can be reached: the user turned the network off (shell.network)' : '';
  const said = `${shown}\n(the sandbox blocked a write outside the project — only these can be written: ${jail.writable.join(', ')}${except}${offline})${jail.note}`;
  if (!ctx.approve) return result(`${said}\n(nobody is here to allow it outside the sandbox: report it, with the command, so the user can run it themselves)`, true);
  const { signal } = options;
  const stopped = new Promise((resolve) => signal?.addEventListener('abort', () => resolve('no'), { once: true }));
  // Asked as what it is — this one run outside the sandbox, yes or no — never as an MCP call that could be allowed always.
  // With what the sandbox refused, so the question says why it is asked: the first line that names a refused write.
  const refusal = String(shown).split('\n').find((line) => /operation not permitted|read-only file system|permission denied/i.test(line));
  const blockedLine = refusal ? redact(refusal.trim()).text.slice(0, 300) : null;
  // A folder is offered once for a command: refused again with it open, what is left is this one run outside.
  const directory = ctx.widened ? null : folderToOpen(deniedPlace(shown, command, ctx, jail), ctx);
  const answer = signal?.aborted ? 'no' : await Promise.race([ctx.approve({ name: BASH_TOOL.name, server: 'bash', tool: 'outside the sandbox', input: { command }, unsandboxed: true, blocked: blockedLine, ...(directory ? { directory } : {}), signal }), stopped]);
  if (answer === 'directory' && directory) {
    ctx.opened.add(directory);
    pinOpened(ctx.opened);
    const again = await runBash({ command }, { ...ctx, widened: true }, options);
    return { ...again, content: `(the sandbox blocked a write outside the project; the user opened ${directory} for this session — it and everything in it can be written from now on, by the shell and the editor${ranTwice(command)})\n${again.content}` };
  }
  // Always is once here: what is allowed is this one run, never the sandbox off.
  if (answer !== 'once' && answer !== 'always') {
    return { ...result(`${said}\n(the user declined running it outside the sandbox: do not run it again; carry on another way, or ask the user)${saidWhy(answer)}`, true), shown: redact(`${shown}\n${declinedShown('the sandbox kept it from writing outside the project, and it was not run outside it', answer)}`).text };
  }
  const again = await runBash({ command }, { ...ctx, sandbox: false }, options);
  return { ...again, content: `(the sandbox blocked a write outside the project; the user let it run again outside the sandbox${ranTwice(command)})\n${again.content}` };
}

/** Said of a line of several commands run again whole: the parts that had worked the first time ran a second time. */
const ranTwice = (command) => (/&&|\|\||[;|\n]/.test(command) ? '; the whole line ran again from its start, so any part of it that had already worked ran twice — check for that' : '');

/** How much of a file is looked at to tell a binary from text: a NUL byte in its first pages is one. */
const BINARY_PROBE_BYTES = 8192;
/** The most a view reads: it shows a few hundred lines, and a file past this is looked at in parts, in the shell. */
const VIEW_MAX_BYTES = 64 * 1024 * 1024;

/** The long side a picture is made smaller to: what the newest models read whole; more is scaled down by the API anyway. */
const PICTURE_LONG_SIDE = 2576;

/** A file's size as a person reads it. */
const sized = (bytes) => (bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/**
 * A picture viewed: said in words and marked one (`picture`), with its bytes beside them (`images`) for the loop to hand the model as a picture. One the
 * API would refuse is said instead, with what makes it one it takes — a refused picture would be refused again with every
 * later request, since it stays in the conversation.
 */
function viewPicture(path, bytes, { mediaType, width, height, encoded }) {
  const kind = `${mediaType.slice('image/'.length).toUpperCase()} picture`;
  const smaller = `make a smaller copy in the shell and view that — sips -Z ${PICTURE_LONG_SIDE} <the file> --out <a new file> — or cut it in parts`;
  if (width === 0 || height === 0) return result(`${path} is a ${kind} whose size cannot be read — not shown: it is cut short or damaged; \`file\` says more`, true);
  if (width > MAX_PICTURE_SIDE || height > MAX_PICTURE_SIDE) return result(`${path} is a ${kind} of ${width}×${height} px — not shown: a side over ${MAX_PICTURE_SIDE} px is refused once a conversation holds many pictures; ${smaller}`, true);
  if (encoded > MAX_IMAGE_BYTES) return result(`${path} is a ${kind} of ${(encoded / 1e6).toFixed(1)} MB once encoded — not shown: the API takes ${MAX_IMAGE_BYTES / 1e6} MB; ${smaller}`, true);
  const what = `${kind}, ${width}×${height} px`;
  // To the model its size to the byte: a picture made again and viewed again is then another answer, not the same call going round.
  return { ...result(`${path} is a ${what}, ${bytes.length.toLocaleString('en-US')} bytes — shown with this answer`), shown: `${what}, ${sized(bytes.length)}`, picture: true, images: [{ mediaType, data: bytes.toString('base64') }] };
}

function view(path, range) {
  // Judged and read through one descriptor that never waits: a FIFO or a device is said to be one, never read.
  const bytes = readPlainFile(path, VIEW_MAX_BYTES, null);
  const picture = bytes && pictureOf(bytes);
  if (picture) return viewPicture(path, bytes, picture);
  const text = bytes?.toString('utf8') ?? null;
  if (text === null) {
    const stat = statSync(path);
    if (stat.isDirectory()) return result(cap(readdirSync(path).join('\n')));
    return result(stat.isFile() ? `${path} is ${stat.size} bytes, too big to view whole — look at a part of it in the shell: sed -n '1,200p', tail or grep` : notPlain(path, stat), true);
  }
  // A binary shown as text is pages of nonsense, every page billed: say what it is instead.
  if (text.slice(0, BINARY_PROBE_BYTES).includes('\0')) return result(`${path} is a binary file (${statSync(path).size} bytes) — not shown; use a tool that reads its kind, or \`file\` and \`xxd | head\` for a look`, true);
  const lines = text.split('\n');
  let [from, to] = Array.isArray(range) && range.length === 2 ? range : [1, lines.length];
  from = Math.max(1, from);
  to = to === -1 ? lines.length : Math.min(lines.length, to);
  // Nothing to show is said, not shown as nothing: an empty answer reads as a view that failed, and is asked for again.
  const count = text === '' ? 0 : lines.length - (text.endsWith('\n') ? 1 : 0);
  if (count === 0) return result(`${path} is empty: it has no lines`);
  if (from > count) return result(`${path} has ${count} line${count === 1 ? '' : 's'}: there is nothing at line ${from} — view a range that ends by ${count}`, true);
  // The window ends at the last whole line that fits the cap a command's output has, so a long file is never shown
  // with a hole in it and the next view carries on from a line. Only a line too long to read — a minified file's — is cut inside.
  const shown = [];
  let size = 0;
  for (const [i, line] of lines.slice(from - 1, Math.min(to, from - 1 + VIEW_CAP_LINES)).entries()) {
    const numbered = `${from + i}\t${cutLine(line)}`;
    if (shown.length > 0 && size + numbered.length + 1 > OUTPUT_CAP_CHARS) break;
    shown.push(numbered);
    size += numbered.length + 1;
  }
  const cut = to - (from - 1 + shown.length);
  const body = shown.join('\n');
  return result(cut > 0 ? `${body}\n[${cut} more lines up to ${to} — view a smaller range]` : body);
}

/**
 * Where old_str is in a file: exactly; else with the file's own line endings; else line by line without trailing spaces;
 * else without the indentation too, in which case the replacement is set in at the file's indentation. One place, with how
 * it was found, or how many places it was found in — a looser match is still held to being the only one. A model that
 * copies a line with a space missing at its end, or at the wrong depth, otherwise spends a turn on "not found".
 */
function locate(text, oldStr) {
  const exact = (needle, how = null) => {
    const hits = [];
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) hits.push(at);
    return hits.length === 0 ? null : { hits: hits.length, start: hits[0], end: hits[0] + needle.length, how };
  };
  const found = exact(oldStr) ?? (text.includes('\r\n') && !oldStr.includes('\r') ? exact(oldStr.replaceAll('\n', '\r\n'), "with the file's line endings") : null);
  if (found) return found;
  const lines = text.split('\n');
  const starts = [];
  for (let at = 0, i = 0; i < lines.length; i++) {
    starts.push(at);
    at += lines[i].length + 1;
  }
  const wanted = oldStr.replace(/\r\n/g, '\n').split('\n');
  // An old_str that ends in a newline ends on a whole line: the piece after its last newline is no line to look for,
  // and the span takes that line's own ending with it, as the replacement brings one.
  const whole = wanted.length > 1 && wanted.at(-1) === '';
  if (whole) wanted.pop();
  const byLines = (same, how) => {
    const hits = [];
    for (let i = 0; i + wanted.length <= lines.length; i++) if (wanted.every((w, j) => same(lines[i + j], w))) hits.push(i);
    if (hits.length === 0) return null;
    const [i] = hits;
    const last = i + wanted.length - 1;
    // The span ends before a carriage return the line keeps: the replacement is given the file's line endings itself.
    const end = whole ? Math.min(text.length, starts[last] + lines[last].length + 1) : starts[last] + lines[last].replace(/\r$/, '').length;
    return { hits: hits.length, start: starts[i], end, how, line: i };
  };
  const trimmed = byLines((a, b) => a.trimEnd() === b.trimEnd(), 'without trailing spaces');
  if (trimmed) return trimmed;
  const loose = byLines((a, b) => a.trim() === b.trim(), 'without its indentation');
  if (!loose) return null;
  // The depth the model wrote at, moved to the depth the file has: every line of the replacement indented like the old one is re-indented.
  const indentOf = (line) => /^[ \t]*/.exec(line)[0];
  const was = indentOf(wanted[0]);
  const is = indentOf(lines[loose.line]);
  // A line with nothing on it stays so: indented, the piece after a last newline would push the next line of the file in.
  if (was !== is) loose.reindent = (replacement) => replacement.split('\n').map((l) => (l.trim() && l.startsWith(was) ? `${is}${l.slice(was.length)}` : l)).join('\n');
  return loose;
}

/**
 * An edit for the screen, which draws it as a diff: the line the change begins on, and the whole lines it touched as
 * the file had them and as it has them now — what was matched and written, not what the model sent. The model is told none of it.
 */
function changeOf(text, { start, end }, replacement) {
  const from = text.lastIndexOf('\n', start - 1) + 1;
  // A span that ends on a newline took whole lines: the line after it is not part of the change.
  const whole = end > start && text[end - 1] === '\n';
  const to = whole ? end : text.indexOf('\n', end) === -1 ? text.length : text.indexOf('\n', end);
  // For the screen the line endings are plain, whatever the file's are.
  const lines = (t) => redact(t.replace(/\r\n/g, '\n').replace(whole ? /\n$/ : /\r$/, '')).text;
  return { line: text.slice(0, from).split('\n').length, old: lines(text.slice(from, to)), new: lines(`${text.slice(from, start)}${replacement}${text.slice(end, to)}`) };
}

/** A file as it stood when the model last looked: a change on disk since moves one or the other. */
const stampOf = (path) => {
  const { mtimeMs, size } = statSync(path);
  return { mtimeMs, size };
};

/** What the model has seen of each file in this context — viewed, or written by the editor — kept for as long as the context is. */
const seenIn = (ctx) => (ctx.seen ??= new Map());

/** The line an edit opens with when its file changed on disk since the model saw it: the edit was made against what it remembers. */
function changedSince(path, ctx) {
  const was = ctx.seen?.get(path);
  if (!was) return null;
  const now = stampOf(path);
  return now.mtimeMs !== was.mtimeMs || now.size !== was.size ? `${path} changed on disk since you last viewed it; view it again if this edit depends on the rest of it.` : null;
}

/** How long a parse check may take before it is let go unanswered. */
const PARSE_TIMEOUT_MS = 5_000;
/** How many lines of a parse error are shown: where it is and what it is, not a stack. */
const PARSE_ERROR_LINES = 5;
/**
 * Python's own parser, its error without a traceback; isolated, so a file in the project named like a module is not run,
 * and writing no bytecode. The bytes are parsed, so the file's own coding line decides how they read, not the locale.
 */
const PY_PARSE = 'import ast,sys,traceback\ntry: ast.parse(open(sys.argv[1], "rb").read(), sys.argv[1])\nexcept Exception as e: sys.exit("".join(traceback.format_exception_only(type(e), e)))';

/**
 * Why a file does not parse, as its parser says it in a few lines — or null: it parses, it is of no kind checked here,
 * or the parser is missing or too slow to say. `.js .mjs .cjs` by `node --check`, `.json` here, `.py` and `.go` by
 * their own tools when they are on the PATH.
 */
function parseError(path, ctx, text) {
  const env = childEnv(ctx.env ?? process.env);
  const ext = extname(path);
  let run;
  // JSON is parsed here, from the text the editor read or wrote: a name looked up again could be anything by now.
  if (ext === '.json') {
    try {
      JSON.parse(text);
      return null;
    } catch (cause) {
      return cause.message;
    }
  }
  // The binary Bun builds is no node to check a script with: it asks the node on PATH, if there is one.
  if (['.js', '.mjs', '.cjs'].includes(ext) && (!process.versions.bun || onPath('node', env.PATH))) run = [process.versions.bun ? 'node' : process.execPath, ['--check', path]];
  else if (ext === '.py' && onPath('python3', env.PATH)) run = ['python3', ['-I', '-B', '-c', PY_PARSE, path]];
  else if (ext === '.go' && onPath('gofmt', env.PATH)) run = ['gofmt', ['-e', '-l', path]];
  else return null;
  const out = spawnSync(run[0], run[1], { env, encoding: 'utf8', timeout: PARSE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  if (out.error || out.status === null || out.status === 0) return null;
  const lines = `${out.stderr}\n${out.stdout}`.split('\n').filter((l) => l.trim());
  return lines.length > 0 ? lines.slice(0, PARSE_ERROR_LINES).map((l) => l.slice(0, 200)).join('\n') : `the parser stopped with status ${out.status}`;
}

/** How many of a session's turns /undo can walk back through; older ones are let go as new ones are kept. */
const UNDO_TURNS = 20;
/** How long the undo of a session nothing has touched is kept: as long as the session can be resumed. */
const UNDO_KEEP_MS = 30 * 24 * 3_600_000;
const MANIFEST = 'manifest.json';

/** A session's kept turns, oldest first: folders named by their number. */
function undoTurns(sessionDir) {
  try {
    return readdirSync(sessionDir).filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b);
  } catch {
    return [];
  }
}

/** Where the sessions keep each file as it stood before the session first changed it — where /diff starts from: beside the undo folder, not in it, so letting old turns go leaves it and a session's folder there holds turns alone. */
const STARTS = 'undo-starts';
const startsOf = (sessionDir) => join(dirname(dirname(sessionDir)), STARTS, basename(sessionDir));
/** The largest file whose start is kept, and the most a session keeps in all: past either the file is named with its size, and not kept. */
const BASELINE_FILE_BYTES = 1024 * 1024;
const BASELINE_BYTES = 16 * 1024 * 1024;

/** A file's start, kept the first time the session's editor changes it and never again: a later turn's `before` is already the session's work. */
function keepStart(sessionDir, path, before, target) {
  const dir = startsOf(sessionDir);
  const file = join(dir, MANIFEST);
  const starts = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  // One file is one start, by where it is: edited through a link and by its own name, it is the same file.
  if (starts.some((item) => item.target === target || item.path === path)) return;
  if (starts.length === 0) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Kept as long as the session's undo is: one nothing has touched for that long is let go.
    for (const name of readdirSync(dirname(dir))) {
      const other = join(dirname(dir), name);
      if (other !== dir && Date.now() - statSync(other).mtimeMs > UNDO_KEEP_MS) rmSync(other, { recursive: true, force: true });
    }
  }
  const bytes = before === null ? 0 : Buffer.byteLength(before);
  const held = starts.reduce((sum, item) => sum + (item.kept === null ? 0 : item.bytes), 0);
  // Which bound kept it out, if one did, with that bound: the file's own size, or what the session already holds.
  const past = before === null ? null : bytes > BASELINE_FILE_BYTES ? { bound: 'file', most: BASELINE_FILE_BYTES } : held + bytes > BASELINE_BYTES ? { bound: 'session', most: BASELINE_BYTES, held } : null;
  const kept = before === null || past ? null : String(starts.length);
  if (kept !== null) writeFileSync(join(dir, kept), before, { mode: 0o600, flag: 'wx' });
  starts.push({ path, target, kept, made: before === null, bytes, ...(past ? { past } : {}) });
  writeFileSync(file + '.tmp', JSON.stringify(starts), { mode: 0o600 });
  renameSync(file + '.tmp', file);
}

/**
 * Every file a session's editor has changed, as it stood before the first change: `before` its text, null for one the
 * session made; `target` where it is, links resolved, which is where it is read from; where its start was not kept, `over` its size and `past` the bound that kept it out — `{ bound: 'file' |
 * 'session', most }`, with what the session `held` already for the session's. A file is one entry by where it is. A
 * session begun before starts were kept is read from the turns it still has.
 */
export function sessionStarts(sessionDir) {
  const listed = (dir) => {
    try {
      return JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8'));
    } catch {
      return [];
    }
  };
  const text = (file) => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  };
  const starts = new Map();
  for (const item of listed(startsOf(sessionDir))) starts.set(item.target ?? item.path, { path: item.path, target: item.target ?? item.path, ...(item.made ? { before: null } : item.kept === null ? { over: item.bytes, past: item.past ?? { bound: 'file', most: BASELINE_FILE_BYTES } } : { before: text(join(startsOf(sessionDir), item.kept)) }) });
  for (const turn of undoTurns(sessionDir)) {
    for (const item of listed(join(sessionDir, String(turn)))) if (!starts.has(item.target ?? item.path)) starts.set(item.target ?? item.path, { path: item.path, target: item.target ?? item.path, before: item.kept === null ? null : text(join(sessionDir, String(turn), item.kept)) });
  }
  return [...starts.values()];
}

/** The folder the coming turn's undo goes in — made only when the editor first changes a file in it. */
export const nextUndoTurn = (sessionDir) => join(sessionDir, String((undoTurns(sessionDir).at(-1) ?? 0) + 1));

export const digest = (data) => createHash('sha256').update(data).digest('hex');

/**
 * Keep the original bytes once, and what the file holds after the editor's last write: /undo judges it by that, not by its
 * inode. `landed` is where the write went — the real path the checks settled on, and the descriptor's own stat after it —
 * never the name looked up again: a link put there since would be taken for the file, and /undo would write through it.
 */
function keepForUndo(turnDir, path, before, written, { target, stat }) {
  const file = join(turnDir, MANIFEST);
  const manifest = existsSync(turnDir) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  if (manifest.length === 0) {
    const sessionDir = dirname(turnDir);
    mkdirSync(turnDir, { recursive: true, mode: 0o700 });
    for (const old of undoTurns(sessionDir).slice(0, -UNDO_TURNS)) rmSync(join(sessionDir, String(old)), { recursive: true, force: true });
    const home = dirname(sessionDir);
    for (const name of readdirSync(home)) {
      const other = join(home, name);
      if (other !== sessionDir && Date.now() - statSync(other).mtimeMs > UNDO_KEEP_MS) rmSync(other, { recursive: true, force: true });
    }
  }
  let entry = manifest.find((item) => item.path === path || item.target === target);
  if (!entry) {
    const kept = before === null ? null : String(manifest.length);
    if (kept !== null) writeFileSync(join(turnDir, kept), before, { mode: 0o600, flag: 'wx' });
    entry = { path, target, kept, original: before === null ? null : digest(before), nlink: stat.nlink };
    manifest.push(entry);
    keepStart(dirname(turnDir), path, before, target);
  } else if (before === null || entry.after !== digest(before) || entry.target !== target || entry.nlink !== stat.nlink) {
    entry.conflict = true; // A later editor write cannot claim an intervening change as its own.
  }
  entry.after = digest(written);
  writeFileSync(file + '.tmp', JSON.stringify(manifest), { mode: 0o600 });
  renameSync(file + '.tmp', file);
}

/** A file that no longer holds what the editor left in it: someone's work since, kept as it is. */
const notAsLeft = (message) => Object.assign(new Error(message), { changed: true });

/**
 * Check every destination and backup before touching the first file. A file changed since the editor wrote it keeps the
 * whole turn for the user to put back and retry; asked again over the same file, the turn is let go, the file kept as it
 * is, so the turns before it can still be undone.
 */
export function undoLast(sessionDir) {
  const n = undoTurns(sessionDir).at(-1);
  if (n === undefined) return null;
  const turnDir = join(sessionDir, String(n));
  const cursor = join(turnDir, 'restoring');
  const refused = join(turnDir, 'refused');
  let manifest, start, plan;
  try {
    manifest = JSON.parse(readFileSync(join(turnDir, MANIFEST), 'utf8'));
    if (!Array.isArray(manifest) || !manifest.length) throw new Error('the undo record is incomplete');
    // The cursor is written before each mutation. After an interruption, recognise a completed
    // write or unlink at the cursor, and leave already restored files alone on the next /undo.
    const resuming = existsSync(cursor);
    start = resuming ? JSON.parse(readFileSync(cursor, 'utf8')) : 0;
    if (!Number.isInteger(start) || start < 0 || start >= manifest.length) throw new Error('invalid undo progress');
    plan = manifest.slice(start).map(({ path, target, kept, original, after, nlink, conflict }, offset) => {
      if (!after || !target) throw new Error(`the saved record for ${path} has no verifiable after-state`);
      if (conflict) throw notAsLeft(`${path} was changed outside the editor during this turn`);
      const atCursor = resuming && offset === 0;
      const stat = statSync(path, { throwIfNoEntry: false });
      // A file the turn made that is gone already is as it was before the turn.
      if (kept === null && original === null && !stat && !lstatSync(target, { throwIfNoEntry: false })) return null;
      if (!stat?.isFile() || realpathSync.native(path) !== target || stat.nlink !== nlink) throw notAsLeft(`${path} was removed or replaced`);
      const content = digest(readFileSync(target));
      if (atCursor && kept !== null && content === original) return null;
      if (content !== after) throw notAsLeft(`${path} changed after the editor wrote it`);
      const remove = kept === null && original === null;
      if (remove) accessSync(dirname(target), constants.W_OK | constants.X_OK);
      else if (kept !== String(start + offset)) throw new Error(`invalid backup for ${path}`);
      else accessSync(target, constants.W_OK);
      const bytes = remove ? null : readFileSync(join(turnDir, kept));
      if (bytes !== null && digest(bytes) !== original) throw new Error(`the backup for ${path} has changed`);
      return { path, target, stat, after, bytes };
    });
  } catch (cause) {
    if (!cause.changed) return { blocked: `undo stopped before changing any files: ${cause.message}. The saved turn is at ${turnDir}.` };
    let refusedBefore = null;
    try {
      refusedBefore = readFileSync(refused, 'utf8');
    } catch {
      // Not refused before: this is the first time.
    }
    if (refusedBefore === cause.message) {
      rmSync(turnDir, { recursive: true, force: true });
      return { blocked: `undo let go of the last turn without changing any more files: ${cause.message}, and it is kept as it is. /undo again reaches the turn before.` };
    }
    writeFileSync(refused, cause.message, { mode: 0o600 });
    return { blocked: `undo stopped before changing any files: ${cause.message}. Put it back as the editor left it and /undo again — or /undo again to let that turn go and keep it as it is. The saved turn is at ${turnDir}.` };
  }
  try {
    for (const [offset, entry] of plan.entries()) {
      if (!entry) continue;
      const { path, target, stat, after, bytes } = entry;
      writeFileSync(cursor + '.tmp', String(start + offset), { mode: 0o600 });
      renameSync(cursor + '.tmp', cursor);
      const current = statSync(path);
      if (realpathSync.native(path) !== target || current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== stat.nlink || digest(readFileSync(target)) !== after) {
        throw new Error(`${path} changed while undo was running`);
      }
      if (bytes === null) rmSync(target);
      else writeTo(target, bytes, current);
    }
    rmSync(turnDir, { recursive: true, force: true });
  } catch (cause) {
    return { blocked: `undo stopped while restoring files: ${cause.message}. Progress is saved in ${turnDir}. Retry /undo to resume.` };
  }
  const done = { restored: [], deleted: [] };
  for (const { path, kept } of manifest) (kept === null ? done.deleted : done.restored).push(path);
  return done;
}

/**
 * One change to a file by the editor, and what is owed around it: what the file held is kept for /undo (`ctx.undo`, the
 * chat's turn folder), a change on disk since the model saw it is said first, and a parse the change broke — one that held
 * before it — is said after. `file`: the descriptor `openChecked` holds, read and written through; with none the file is
 * made at `target`, where the checks found it lands — it was not there, so it parsed before as far as anyone is concerned.
 */
function change(path, ctx, written, { file = null, target = null } = {}) {
  const created = file === null;
  const stale = created ? null : changedSince(path, ctx);
  const before = ctx.undo && !created ? file.bytes : null;
  const broken = created ? null : parseError(path, ctx, file.bytes.toString('utf8'));
  const where = created ? (target ?? path) : file.target;
  const stat = created ? writeTo(where, written) : writeThrough(path, file, written);
  // Kept once the write has gone through: a change refused — a create of a file already there — has nothing to undo. A keep
  // that fails is said, not thrown: the change is made, and a model told it failed would make it twice.
  let unkept = null;
  try {
    if (ctx.undo) keepForUndo(ctx.undo, path, before, written, { target: where, stat });
  } catch (cause) {
    unkept = `(this change could not be kept for /undo: ${cause.message})`;
  }
  if (created || ctx.seen?.has(path)) seenIn(ctx).set(path, stampOf(path));
  const now = broken === null ? parseError(path, ctx, written) : null;
  return (said) => [stale, said, unkept, now && `The file no longer parses:\n${now}`].filter(Boolean).join('\n');
}

/** A whole line that is one comment — `//`, `#`, `/* *\/`, `<!-- -->`, `--`, JSX's `{/* *\/}` — and what it says. */
const COMMENT_LINE = /^(?:\/\/+|#+|\/\*+|<!--|--|\{\/\*+)\s*(.*?)\s*(?:\*+\/\}?|--!?>)?$/;
/** The block comments that close on their line (HTML's closes on `--!>` too): only dots in one is a gap left in the code, where `// ...` alone may be a deliberate stub. */
const CLOSED_COMMENT = /(?:\*\/\}?|--!?>)$/;
const DOTS = /\.{3,}|…/g;
/** That what was left out stays as it was: optional after `rest of the code`; needed after `other methods` with no dots around it, which could be a heading. */
const STAYS = String.raw`(?:\s+(?:is\s+|are\s+|stays\s+|remains\s+|goes\s+)?(unchanged|the same|as before|as is|omitted|here|goes here|follows|not shown))?`;
/** What a gap stands for. */
const STUFF = String.raw`(?:code|file|function|functions|method|methods|class|implementation|component|module|body|content|contents|imports?|tests?|logic|lines?|cases|fields|properties|props|styles)`;
const REST_OF = new RegExp(String.raw`^(?:(?:the|and|all)\s+)?(?:rest|remainder)\s+of\s+(?:the\s+|this\s+|your\s+)?(?:\w+\s+)?${STUFF}${STAYS}$`);
const KEPT_AS_IS = new RegExp(String.raw`^(?:(?:the|all)\s+)?(?:existing|previous|original|other|remaining|unchanged|same)\s+(?:\w+\s+)?${STUFF}${STAYS}$`);
const UNCHANGED = /^(?:unchanged|no changes|as before|same as before)$/;
/** Files whose text is prose for a reader: an example in one shows code with its gaps on purpose. */
const PROSE = ['.md', '.mdx', '.markdown', '.txt', '.rst', '.adoc'];
/** The longest a line that stands for code is: a gap is said in a few words, and a longer line is never read for one. */
const GAP_MAX_CHARS = 200;

/**
 * Whether a line stands for code instead of holding it — `// ... rest of the code unchanged`, `# ... existing code ...`,
 * `/* rest of file *\/`, `// (unchanged)`, `<!-- ... -->` — as a model writes one when it means "keep what is there".
 * Gemini CLI refuses the same; read narrowly here: a whole line, a comment or dots around it, and nothing in it but the gap. A
 * `...` in code or prose, a comment that only mentions the rest of something, and `// ...` alone are never one.
 */
function standsForCode(line) {
  const trimmed = line.trim();
  if (trimmed.length > GAP_MAX_CHARS) return false;
  const comment = COMMENT_LINE.exec(trimmed);
  const said = comment ? comment[1] : trimmed;
  const dotted = /^(?:\.{3}|…)|(?:\.{3}|…)$/.test(said);
  const words = said.replace(DOTS, ' ').replace(/^[\s([{]+|[\s)\]}.,;:]+$/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const kept = KEPT_AS_IS.exec(words);
  // Bare, only dots around the words make it one: `...existing code...`; a spread such as `...rest,` never reads as words.
  if (!comment) return dotted && (REST_OF.test(words) || kept !== null);
  if (words === '') return dotted && CLOSED_COMMENT.test(trimmed);
  return REST_OF.test(words) || UNCHANGED.test(words) || (kept !== null && (dotted || kept[1] !== undefined));
}

/** Why an edit's new text is not written: a line of it stands for code, and the file — `had`, as it is — does not already hold that line. Null when none does. */
function placeholderIn(path, field, text, had = '') {
  if (PROSE.includes(extname(path).toLowerCase())) return null;
  const lines = String(text ?? '').split('\n').filter(standsForCode);
  if (lines.length === 0) return null;
  const there = new Set(had.split('\n').map((l) => l.trim()));
  const gap = lines.find((l) => !there.has(l.trim()));
  return gap === undefined ? null : `not written: ${field} has a line that stands for code instead of holding it — ${JSON.stringify(gap.trim())} — and the file would hold that line, not the code. Write the code out in full; to leave code as it is, leave it out of the edit.`;
}

/** The longest reason a refusal carries: a sentence or two, not a document. */
const REASON_MAX_CHARS = 500;

/**
 * What the user said when they refused a call — an answer of `{ no: 'their words' }` — as the line the model reads
 * after the refusal; empty for a plain no. Their words are their direction for what to do instead.
 */
export function saidWhy(answer) {
  const words = wordsOf(answer);
  return words ? `\n(the user declined it and said: "${words}" — do what they said instead)` : '';
}
/** The user's words with a no, redacted, on one line; empty for a plain no. */
const wordsOf = (answer) => (answer && typeof answer === 'object' && typeof answer.no === 'string' ? redact(answer.no).text.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX_CHARS) : '');
/**
 * A refusal as the screen says it: what was declined, in a line, and the user's own words — not the paths and the
 * instructions the model is given. The model's text stays whole in `content`; the full view shows it.
 */
export const declinedShown = (what, answer) => {
  const words = wordsOf(answer);
  return `declined: ${what}${words ? ` · you said: "${words}"` : ''}`;
};

/** The most lines an ambiguous old_str is said to start on. */
const HITS_NAMED = 10;

/** Where an old_str found more than once starts, as ` (lines 4, 18, 40)`, so one view of those lines makes it unique; empty when it matched only loosely. */
function linesOf(text, old) {
  const lines = [];
  for (let at = text.indexOf(old); at !== -1 && lines.length <= HITS_NAMED; at = text.indexOf(old, at + 1)) lines.push(text.slice(0, at).split('\n').length);
  if (lines.length < 2) return '';
  const more = lines.length > HITS_NAMED ? ', …' : '';
  return ` (lines ${lines.slice(0, HITS_NAMED).join(', ')}${more})`;
}

/** Why a file with another name is asked about each time. */
const HARD_LINK = 'it has another name elsewhere (a hard link), and a change here changes that file too';

/** What the editor says when the file it checked is not the one at that name any more. */
const replaced = (path) => `${path} was replaced while it was being changed; nothing was written — view it again`;
/** Why a path that is not a plain file is neither read nor written: a FIFO would wait on a writer for good, a device never ends. */
const notPlain = (path, stat) => `${path} is ${stat.isDirectory() ? 'a directory' : 'not a plain file (a FIFO, a device or a socket)'} — not opened; look at it in the shell if it is safe to`;

/** Bytes put in place of a file's, from its start, through a descriptor already open on it. */
function overwrite(fd, data) {
  const bytes = Buffer.from(data);
  ftruncateSync(fd, 0);
  for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at, bytes.length - at, at);
}

/**
 * A file written at its real path, never looked up again: made new (`expected` null, and never through a link), or
 * written over only when the file opened there — the last name not followed — is the one `expected` names. Nothing is
 * truncated before that. (A folder above it swapped for a link between the check and the open is not caught: Node has no openat.)
 * Returns the stat of what was written, from its descriptor.
 */
function writeTo(target, data, expected = null) {
  const fd = openSync(target, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (expected ? 0 : constants.O_CREAT | constants.O_EXCL), 0o666);
  try {
    const opened = fstatSync(fd);
    if (expected && (!opened.isFile() || opened.ino !== expected.ino || opened.dev !== expected.dev)) throw new Error(replaced(target));
    overwrite(fd, data);
    return fstatSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * A file the editor changes, opened once where its checks found it lands (`target`, a real path; `checked`, its lstat
 * then): read and later written through this one descriptor, so what is written is what was read and judged. The last
 * name is not followed, nothing but a plain file is opened, and nothing that waits on a writer.
 */
function openChecked(path, target, checked) {
  if (!checked) throw new Error(`${path} does not exist`);
  if (!checked.isFile()) throw new Error(notPlain(path, checked));
  const fd = openSync(target, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== checked.dev || stat.ino !== checked.ino) throw new Error(replaced(path));
    return { fd, target, stat, bytes: readFileSync(fd) };
  } catch (cause) {
    closeSync(fd);
    throw cause;
  }
}

/** The change written through the descriptor `openChecked` holds — and only while the name still leads to that file: a link or another file put there since is neither written through nor said to be changed. Returns the descriptor's stat after it. */
function writeThrough(path, file, data) {
  const now = lstatSync(file.target, { throwIfNoEntry: false });
  if (!now?.isFile() || now.dev !== file.stat.dev || now.ino !== file.stat.ino) throw new Error(replaced(path));
  overwrite(file.fd, data);
  return fstatSync(file.fd);
}

/** The text editor's four commands, each inside the jail; secret files are neither shown nor written. */
/** Whether the user opened a place for the session that holds this path (`ctx.opened`, kept by real path: a file, or a directory with everything under it). */
function openedIn(ctx, path) {
  for (const place of pinOpened(ctx.opened ?? [])) if (path === place || path.startsWith(`${place}${sep}`)) return true;
  return false;
}

/**
 * Where a write to a path lands, by real path: through every link on the way, to a file not there yet below the deepest
 * directory that is. Null for a link that points at nothing yet — a write there goes where the link says, which no
 * question has shown.
 */
function landsAt(path) {
  if (existsSync(path)) return realpathSync.native(path);
  let probe = path;
  while (!existsSync(probe)) {
    if (isLink(probe)) return null;
    const up = dirname(probe);
    if (up === probe) return null;
    probe = up;
  }
  return join(realpathSync.native(probe), relative(probe, path));
}

/** The directory a file's question may open for the session: never the home, what is above it, or the top of the disk — the shell would write there too. */
function directoryFor(path) {
  const dir = dirname(path);
  return mayOpen(dir) ? dir : null;
}

/** A refusal the model reads, with the question for the user on it: where the write lands, whether that is outside the project, why it is guarded, and what directory may be opened. */
function askFirst(message, path, { outside, guarded }) {
  return { ...result(message, true), ask: { path, outside, guarded, directory: outside && !guarded ? directoryFor(path) : null } };
}

export function runEditor(input, ctx) {
  let path;
  /** Whether the user let this file, outside the project, be changed: for the session, or this once. */
  let opened = false;
  try {
    path = jailed(input.path, ctx);
  } catch (cause) {
    // Outside the project: read as the shell reads, anywhere; written only where the user has said so — else refused
    // with the path on it, for whoever runs the tool to put to the user. A guarded file is never opened for the session.
    // Judged by where the write lands, so a link in an opened directory cannot carry it somewhere else.
    const absolute = typeof input.path === 'string' && input.path ? resolve(ctx.cwd, input.path) : null;
    if (absolute === null) return result(cause.message, true);
    const lands = landsAt(absolute);
    if (input.command !== 'view') {
      if (lands === null) return result(`${absolute} is a link to something not there yet, outside the project — not written: say in your report what it needs`, true);
      // In a folder opened for the session the names the shell is kept from at any depth are kept from this too — by the name
      // given, in the real folder it is in, and by where the write lands: a link called `.envrc` is `.envrc` to what reads it.
      const named = join(landsAt(dirname(absolute)) ?? dirname(absolute), basename(absolute));
      const guarded = guardedWhy(absolute, { roots: ctx.roots }) ?? guardedWhy(lands, { roots: ctx.roots }) ?? openedWhy(named, ctx.opened ?? []) ?? openedWhy(lands, ctx.opened ?? []);
      opened = ctx.granted === lands || (!guarded && openedIn(ctx, lands));
      // macOS's own /var, /tmp and /etc are links into /private: no link worth naming.
      const shown = lands === absolute || lands === `/private${absolute}` ? absolute : `${absolute} (a link to ${lands})`;
      if (!opened) return guarded ? askFirst(`${shown} is changed only when the user says so: ${guarded}`, lands, { outside: true, guarded }) : askFirst(`${shown} is outside the project (${ctx.roots[0]})`, lands, { outside: true, guarded: null });
    }
    path = lands ?? absolute;
  }
  try {
    const secret = guardPath(path) ?? guardPath(realAncestor(path));
    // Every root can be read; only the project (the first) can be written. A job's own folder holds what judges it.
    if (input.command !== 'view' && !opened && ctx.roots.length > 1) {
      try {
        jailed(input.path, { cwd: ctx.cwd, roots: ctx.roots.slice(0, 1) });
      } catch {
        return result(`${path} can be read, not changed — only files in the project (${ctx.roots[0]}) are edited`, true);
      }
    }
    // Where a write lands, decided here once — its real path, and the file there as it is now — and carried to the write,
    // which opens that and nothing else: a name swapped for a link while the work goes on cannot move it.
    const target = input.command === 'view' ? null : landsAt(path);
    const checked = target === null ? null : (lstatSync(target, { throwIfNoEntry: false }) ?? null);
    // What git runs by itself — a hook on the next commit, a command its config names — runs outside the sandbox: the shell cannot write it, nor can this.
    // Each check is made of the name given, the deepest folder there, and where the write lands: a link in the project to the
    // project (`ln -s . sub`) makes `sub/.npmrc` a new `.npmrc` at its top, which neither of the first two names.
    if (input.command !== 'view') {
      if (target === null) return result(`${path} goes through a link to something not there yet — not written: say in your report what it needs`, true);
      const at = realAncestor(path);
      const kept = readOnlyPlaces(ctx.roots).find((place) => [path, at, target].some((p) => p === place || p.startsWith(`${place}${sep}`)));
      if (kept) return result(`${path} is git's own hooks or configuration: not changed here — what git runs by itself would run outside the sandbox. Say in your report what it needs.`, true);
      const hidden = secret ?? guardPath(target);
      if (hidden) return result(hidden, true);
      // What something else reads later — the shell at its start, a tool before it runs, an editor — is changed only when the user says so, this once.
      const guarded = guardedWhy(path, { roots: ctx.roots }) ?? guardedWhy(at, { roots: ctx.roots });
      if (guarded && ctx.granted !== path) return askFirst(`${path} is changed only when the user says so: ${guarded}`, path, { outside: false, guarded });
      const lands = guarded ? null : guardedWhy(target, { roots: ctx.roots });
      if (lands && ctx.granted !== target) return askFirst(`${path} (a link to ${target}) is changed only when the user says so: ${lands}`, target, { outside: false, guarded: lands });
      // A hard link is the same file under another name, perhaps one outside the project or guarded: no path check sees it.
      // Judged on the file the write lands on, so a link to it is no way round.
      if (checked?.isFile() && checked.nlink > 1 && ctx.granted !== path) return askFirst(`${path} is changed only when the user says so: ${HARD_LINK}`, path, { outside: false, guarded: HARD_LINK });
    }
    switch (input.command) {
      case 'view': {
        if (secret) return result(secret, true);
        if (!existsSync(path)) return result(`${path} does not exist`, true);
        const shown = view(path, input.view_range);
        if (!shown.isError && statSync(path).isFile()) seenIn(ctx).set(path, stampOf(path));
        return shown;
      }
      case 'create': {
        if (secret) return result(secret, true);
        const gap = placeholderIn(path, 'file_text', input.file_text);
        if (gap) return result(gap, true);
        // The write below refuses a file that is there anyway; said here in words that tell the model what to do instead.
        let held = null;
        try {
          held = readPlainFile(path);
        } catch {
          // Not there: made below.
        }
        if (held !== null) {
          const lines = held.split('\n').length - (held.endsWith('\n') ? 1 : 0);
          return result(`${path} already exists (${lines} line${lines === 1 ? '' : 's'}): change the lines that change with str_replace or insert — a file is never rewritten whole`, true);
        }
        mkdirSync(dirname(path), { recursive: true });
        const said = change(path, ctx, String(input.file_text ?? ''), { target });
        return result(said(`created ${path}`));
      }
      case 'str_replace': {
        if (secret) return result(secret, true);
        if (!input.old_str) return result('str_replace needs old_str', true);
        if (input.new_str !== undefined && input.old_str === input.new_str) return result('old_str and new_str are the same — nothing would change', true);
        const file = openChecked(path, target, checked);
        try {
          const text = file.bytes.toString('utf8');
          const gap = placeholderIn(path, 'new_str', input.new_str, text);
          if (gap) return result(gap, true);
          const where = locate(text, input.old_str);
          if (!where) return result(`old_str was not found in ${path}`, true);
          if (where.hits !== 1) return result(`old_str appears ${where.hits} times in ${path}${linesOf(text, input.old_str)} — include more context so it is unique`, true);
          let replacement = String(input.new_str ?? '');
          if (where.how) {
            if (text.includes('\r\n')) replacement = replacement.replace(/\r?\n/g, '\r\n');
            if (where.reindent) replacement = where.reindent(replacement);
          }
          const said = change(path, ctx, `${text.slice(0, where.start)}${replacement}${text.slice(where.end)}`, { file });
          return { ...result(said(`edited ${path}${where.how ? ` (old_str matched ${where.how})` : ''}`)), edit: changeOf(text, where, replacement) };
        } finally {
          closeSync(file.fd);
        }
      }
      case 'insert': {
        if (secret) return result(secret, true);
        const file = openChecked(path, target, checked);
        try {
          const whole = file.bytes.toString('utf8');
          const lines = whole.split('\n');
          // A call without the line is not a call for the top of the file: said, as a missing insert_text is.
          const line = input.insert_line === undefined || input.insert_line === null || input.insert_line === '' ? NaN : Number(input.insert_line);
          if (!Number.isInteger(line)) return result('insert needs insert_line: the number of the line to insert after, 0 for the top of the file', true);
          // The tool sends the text as insert_text, a line with its newline; new_str is what an earlier version of the tool sent.
          const text = input.insert_text ?? input.new_str;
          if (typeof text !== 'string') return result('insert needs insert_text: the text to insert', true);
          const gap = placeholderIn(path, input.insert_text === undefined ? 'new_str' : 'insert_text', text, lines.join('\n'));
          if (gap) return result(gap, true);
          // A file ending in a newline splits to a last empty piece, which is not a line to insert after.
          const at = Math.max(0, Math.min(lines.at(-1) === '' ? lines.length - 1 : lines.length, line));
          // In a file of CRLF lines the inserted ones end as the rest do, as a str_replace's do: a line's own `\r` stays on the
          // line before it, so the new line brings one — or, put after a last line that has no ending, gives it one.
          const crlf = whole.includes('\r\n') && !text.includes('\r');
          const body = crlf ? text.replace(/\n$/, '').replaceAll('\n', '\r\n') : text.replace(/\n$/, '');
          if (crlf && at === lines.length && at > 0) lines[at - 1] += '\r';
          lines.splice(at, 0, crlf && at < lines.length ? `${body}\r` : body);
          const said = change(path, ctx, lines.join('\n'), { file });
          return { ...result(said(`inserted into ${path} after line ${at}`)), edit: { line: at + 1, old: '', new: redact(text.replace(/\n$/, '')).text } };
        } finally {
          closeSync(file.fd);
        }
      }
      default:
        // Said with the way out: a model that never saw this tool's own schema (Cursor's) guesses its shape at first.
        return result(`${input.command === undefined ? 'no command given' : `unknown command ${input.command}`} — command is one of view, create, str_replace, insert`, true);
    }
  } catch (cause) {
    return result(cause.message, true);
  }
}

/**
 * A change the editor refused — a file outside the project, or a guarded one — put to whoever is there (`ctx.approve`,
 * the question a blocked command is put with): the file and the change, to make once; or, outside the project and not
 * guarded, this file or its directory for the rest of the session (`ctx.opened`), which the shell then writes too.
 * With nobody there, the model is told to report it.
 */
async function askUser(input, refused, ctx, signal) {
  const { ask } = refused;
  if (!ctx.approve) return result(`${refused.content}\n(nobody is here to allow it: report it, with the path and the change, so the user can make it themselves)`, true);
  const stopped = new Promise((resolve) => signal?.addEventListener('abort', () => resolve('no'), { once: true }));
  const answer = signal?.aborted ? 'no' : await Promise.race([ctx.approve({ name: EDITOR_TOOL.name, server: 'editor', tool: ask.guarded ? 'a guarded file' : 'outside the project', input, ...ask, signal }), stopped]);
  const session = !ask.guarded && (answer === 'always' || answer === 'directory');
  if (answer !== 'once' && !session) return { ...result(`${refused.content}\n(the user declined changing it: do not try again; carry on another way, or ask the user)${saidWhy(answer)}`, true), shown: declinedShown('not changed', answer) };
  if (session) {
    ctx.opened?.add(answer === 'directory' && ask.directory ? ask.directory : ask.path);
    pinOpened(ctx.opened);
  }
  const again = runEditor(input, { ...ctx, granted: ask.path });
  const why = ask.guarded ? 'is a guarded file' : 'is outside the project';
  return { ...again, content: `(${ask.path} ${why}; the user allowed this change)\n${again.content}` };
}

/** One tool call, whichever tool it names; a name nothing answers to is an error the model can read. */
export async function runTool(block, ctx, { signal = null, onOutput = null } = {}) {
  if (block.name === BASH_TOOL.name) return runBash(block.input ?? {}, ctx, { signal, onOutput });
  if (block.name === EDITOR_TOOL.name) {
    const out = runEditor(block.input ?? {}, ctx);
    return out.ask ? askUser(block.input ?? {}, out, ctx, signal) : out;
  }
  return result(`no tool called ${block.name}`, true);
}
