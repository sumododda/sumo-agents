import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { anthropicClient, authenticatedRequest, FALLBACK_BETA, resolveAnthropicCredential } from './auth.mjs';
import { allModels, askableModels, assertOn, CHEAPEST, describeApiError, discoverModels, discoverySummary, knownModel, laneOf, modelLadder, MODELS, modelsChecked, modelStates, NONE_ASKABLE, onModels, pickedModel, unaskable } from './catalog.mjs';
import { getMeta, openDb, SCHEMA_VERSION, schemaVersion, setMeta } from './db.mjs';
import { savedScorecard } from './scorecard.mjs';
import { damaged, restoreHint } from './export.mjs';
import { alive } from './lock.mjs';
import { latestCrash, crashFiles, logFiles, tailOf } from './logs.mjs';
import { Refusal, UsageError } from './memory.mjs';
import { COMPILED, ENTRY, homeProblem, paths, REPO_ROOT, VERSION } from './paths.mjs';
import { redact } from './redact.mjs';
import { unsandboxable } from './sandbox.mjs';
import { DatabaseSync } from './sqlite.mjs';
import { closest } from './text.mjs';
import { tilde } from './tty.mjs';

const NODE_REQUIREMENT = '24.6+';
// route.mjs's EFFORTS, spelled out: importing it would close a cycle (route → setup). A test keeps them equal.
export const CHAT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The settings the settings page shows and `sumo config` prints, with the value used when none is stored. `memory.model`
 * and `route.model` pick a model for questions asked outside a conversation, and start on `cheapest`: the cheapest that is
 * on, whichever that is — no model's name is written here.
 */
export const CONFIG_DEFAULTS = {
  'chat.budget': '5',
  'chat.effort': 'medium',
  'chat.model': 'opus',
  'chat.notify': 'on',
  'chat.screen': 'full',
  'jobs.advisor': 'off',
  'jobs.budget': '10',
  'jobs.floor': 'haiku',
  'jobs.minutes': '60',
  'jobs.review': 'risky',
  'memory.model': CHEAPEST,
  'projects.home': '~',
  'route.model': CHEAPEST,
  'route.scorecard': 'on',
  'shell.network': 'on',
  'shell.sandbox': 'on',
};

/** What a setting that is gone became, said when its old name is used, instead of "unknown setting". */
const RETIRED = {
  'chat.motion': 'chat.motion is now chat.screen — Chat › Screen, still, on the settings page (sumo config)',
  'chat.plain': 'chat.plain is now chat.screen — Chat › Screen, plain, on the settings page (sumo config)',
  ...Object.fromEntries(['model.url', 'model.source', 'model.repo', 'model.file'].map((key) => [key, `${key} is no longer a setting: Sumo has no local model now — Routing › Sorted by and Memory › Filed by, on the settings page (sumo config), pick the models that do its work`])),
  'prime.budget': 'prime.budget is no longer a setting: the memory block every session starts with holds every rule and 600 tokens of the rest; what is left is found by search',
  'scratch.days': 'scratch.days is no longer a setting: a scratch folder nothing is written in for 14 days is deleted',
  'jobs.escalate': 'jobs.escalate is no longer a setting: a worker\'s first attempt that fails is always retried once, one step up',
  'guides.auto': 'guides.auto is no longer a setting: a guide always rides in with a message that asks for its kind of work (--guide none on a job for none)',
};

/**
 * The launcher exists because sub-agents and scripts run where a version
 * manager's `node` is not on PATH and the repo's location is unknown. It pins
 * both as absolute paths, so `sumo` means the same thing everywhere.
 */
function launcherScript() {
  // Single quotes keep a `$`, backtick or `"` in either path literal; a `'` is closed, escaped and reopened.
  const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
  const self = COMPILED ? quote(ENTRY) : `${quote(process.execPath)} --disable-warning=ExperimentalWarning ${quote(ENTRY)}`;
  return `#!/bin/sh\nexport NODE_USE_SYSTEM_CA=1\nexec ${self} "$@"\n`;
}

/** A directory already on PATH, inside the home folder, that a command can be linked into without sudo. */
function pickBinDir() {
  const home = homedir();
  const onPath = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const usable = (dir) => {
    try {
      accessSync(dir, constants.W_OK);
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  };
  // Version-manager and toolchain directories are on PATH too, but they are
  // replaced on upgrade — a link placed there silently disappears.
  const volatile = /\/(\.nvm|\.volta|\.asdf|\.cargo|\.bun|node_modules|\.rbenv|\.pyenv)\//;
  const preferred = [join(home, '.local', 'bin'), join(home, 'bin')].filter((d) => onPath.includes(d));
  const others = onPath.filter((d) => d.startsWith(`${home}/`) && !volatile.test(`${d}/`));
  return [...preferred, ...others].find(usable) ?? null;
}

function linkInto(binDir, launcher) {
  const link = join(binDir, 'sumo');
  let existing = null;
  try {
    existing = lstatSync(link);
  } catch {
    // Nothing there yet.
  }
  if (existing) {
    const target = existing.isSymbolicLink() ? readlinkSync(link) : null;
    if (target === launcher) return { link, status: 'already linked' };
    if (target === null || !target.endsWith('/.sumo-agents/bin/sumo')) return { link, status: 'skipped — a different `sumo` is already there' };
    // Another home's sumo, still there, is someone's main command — a second home set up beside it never takes it over.
    // Only a link to a home that is gone is replaced.
    if (existsSync(link)) return { link, status: `skipped — it runs the sumo in ${dirname(dirname(target))}; to point it here: ln -sf ${launcher} ${link}` };
    unlinkSync(link);
  }
  symlinkSync(launcher, link);
  return { link, status: 'linked' };
}

/** "2621440000" -> "2.4 GB". Decimal (1000-based), the way Hugging Face itself labels file sizes. */
function formatBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n;
  let i = 0;
  while (value >= 1000 && i < units.length - 1) {
    value /= 1000;
    i++;
  }
  return `${value.toFixed(1)} ${units[i]}`;
}

/** The settings that pick a model for questions asked outside a conversation, and what each of them does. */
const PICKERS = { 'route.model': 'the model that sorts work for routing', 'memory.model': 'the model that files memory' };

/**
 * A setting as it is in force: what is stored, else its default. One that picks a model reads as `cheapest` while what is
 * stored is no model that is on and can take the question — the `local` an older Sumo stored, a model since switched off.
 */
export function settingOf(db, key) {
  const stored = getMeta(db, `config.${key}`) ?? (key === 'jobs.floor' ? modelLadder(db)[0] : null) ?? CONFIG_DEFAULTS[key];
  if (!Object.hasOwn(PICKERS, key) || (key === 'memory.model' && stored === 'off')) return stored;
  return askableModels(db).includes(stored) ? stored : CHEAPEST;
}

/** What an older Sumo recorded of its local model: the llama-server it started, and where the program was. */
const OLD_SERVER = 'llama.server';
const OLD_PROGRAM = 'llama.path';

/**
 * What is left of the local model Sumo ran before, for setup and doctor to say: its llama-server, stopped — once, and
 * only the one an older Sumo recorded, still on the port it was started on — and its folder of model files, which is the
 * user's to delete: its size and the command are said, nothing is removed. `{ stopped, folder, size }`.
 */
function leftOfLocalModel(db) {
  let stopped = null;
  let server = null;
  try {
    server = JSON.parse(getMeta(db, OLD_SERVER) ?? 'null');
  } catch {
    server = null;
  }
  if (Number.isInteger(server?.pid) && alive(server.pid)) {
    // A pid is reused once the server is gone: only a llama-server still carrying the port it was started on is Sumo's.
    const command = spawnSync('ps', ['-o', 'command=', '-p', String(server.pid)], { encoding: 'utf8' }).stdout ?? '';
    if (command.includes('llama-server') && command.includes(`--port ${server.port}`)) {
      try {
        process.kill(server.pid, 'SIGTERM');
        stopped = server.pid;
      } catch {
        // Gone between the look and the signal.
      }
    }
  }
  db.prepare('DELETE FROM meta WHERE key IN (?, ?)').run(OLD_SERVER, OLD_PROGRAM);
  const folder = paths().models;
  let size = null;
  try {
    const files = readdirSync(folder).map((name) => lstatSync(join(folder, name))).filter((st) => st.isFile());
    if (files.length > 0) size = files.reduce((sum, st) => sum + st.size, 0);
  } catch {
    // No such folder: nothing is left.
  }
  return { stopped, folder, size };
}

/** That, as setup's lines: nothing while nothing is left. */
function localModelLines(left) {
  return [
    ...(left.stopped === null ? [] : [`stopped   the llama-server an older sumo left running (process ${left.stopped}): Sumo has no local model now`]),
    ...(left.size === null ? [] : [`models    ${tilde(left.folder)} (${formatBytes(left.size)}) is no longer used: Sumo has no local model now — ${freeing(left.folder)}`]),
  ];
}

/** The command that deletes a folder, for the user to run: the path under ~ where a shell reads it so unquoted, else quoted whole. */
function freeing(folder) {
  const short = tilde(folder);
  return `rm -r ${/^[\w@%+=:,./~-]+$/.test(short) ? short : `'${folder.replaceAll("'", `'\\''`)}'`} frees it`;
}

export async function setup({ binDir, link = true } = {}) {
  const p = paths();
  for (const dir of [p.home, p.bin, p.logs, p.backups, p.jobs, p.scratch]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  chmodSync(p.home, 0o700);

  const db = openDb();
  chmodSync(p.db, 0o600);
  if (!getMeta(db, 'machine')) setMeta(db, 'machine', hostname().replace(/\.local$/, ''));
  const left = leftOfLocalModel(db);
  const modelsLine = await checkModels(db);
  const scorecardLine = scorecardState(db);
  db.close();

  // Written aside and renamed in, so a command running the launcher mid-setup never reads half a script.
  const staged = `${p.launcher}.${process.pid}.tmp`;
  writeFileSync(staged, launcherScript(), { mode: 0o755 });
  chmodSync(staged, 0o755);
  renameSync(staged, p.launcher);

  const lines = [`home      ${p.home}`, `database  ${p.db}`, `launcher  ${p.launcher}`];
  lines.push(modelsLine, scorecardLine, ...localModelLines(left));
  if (link) {
    const dir = binDir ?? pickBinDir();
    if (dir) {
      const { link: at, status } = linkInto(dir, p.launcher);
      lines.push(`command   ${at} (${status})`);
    } else {
      lines.push(`command   not linked — add this to your shell profile: export PATH="${p.bin}:$PATH"`);
    }
  } else {
    lines.push(`command   not linked (--no-link) — run ${p.launcher}, or put ${p.bin} on PATH`);
  }
  lines.push('next      sumo doctor');
  return lines;
}

/**
 * Which of Sumo's models this credential can use, asked of the API the first time only: a later setup
 * leaves the switches as they are, since the user may have set some by hand — API models › Discover, on the settings page, asks again.
 * Never throws: a check that could not be made is not a reason for `sumo setup` to fail.
 */
async function checkModels(db) {
  const checked = modelsChecked(db);
  if (checked) return `models    checked ${checked.slice(0, 10)} — API models › Discover, on the settings page (sumo config), checks again`;
  const result = await discoverModels(db);
  return result.ok ? `models    ${discoverySummary(result)}` : `models    not checked — ${result.error}`;
}

/** Where the scorecard routing reads stands: setup writes none — it is a model's work, paid for; the first chat has it written, or `sumo scorecard write`. */
function scorecardState(db) {
  const card = savedScorecard();
  if (card) return `scorecard written ${card.at.slice(0, 10)} — sumo scorecard write, or /scorecard in a chat, writes it again`;
  return settingOf(db, 'route.scorecard') === 'off'
    ? 'scorecard none written — sumo scorecard write, or /scorecard in a chat, has the strongest Claude model on write it; until then routing goes by its rule'
    : 'scorecard none written — the next chat has the strongest Claude model on write it, in the background, or now: sumo scorecard write; until then routing goes by its rule';
}

function commandOnPath(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    try {
      // A directory passes the X_OK check too (it means "searchable"), so it is ruled out the way `which` rules it out.
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

/** Each check is [ok, label, how to fix]. `warn` checks never fail the run. */
export async function doctor() {
  const p = paths();
  const checks = [];
  const check = (ok, label, fix, warn = false) => checks.push({ ok, label, fix, warn });

  // First, so it is still visible when a terminal folds the rest away: "did the update land?" is the
  // question asked most often, and the answer is which commit this copy is running.
  const code = codeVersion();
  check(code !== null, `code ${code ?? 'unknown'}`, 'neither a git checkout nor an installed package — reinstall: npm i -g sumo-agents', true);

  const [major, minor] = process.versions.node.split('.').map(Number);
  const nodeOk = (major === 24 && minor >= 6) || major > 24;
  // The binary Bun builds carries its own runtime, whatever Node version that says it is.
  if (process.versions.bun) check(true, `bun ${process.versions.bun} (a built binary: no Node needed)`, '');
  else check(nodeOk, `node ${process.versions.node}`, `needs Node ${NODE_REQUIREMENT}`);

  // A file where the home should be is the one thing to say: every check after this one reads from the home.
  const notAFolder = homeProblem();
  if (notAFolder) {
    check(false, 'home is a folder', notAFolder);
    return checks;
  }

  let db = null;
  // Read here, inside the one guarded open: a database that will not open is a failed check, not the end of the report.
  let stored = { models: null, checked: null, configured: [], pickers: [], left: null, sandbox: CONFIG_DEFAULTS['shell.sandbox'] };
  try {
    db = openDb();
    const options = db.prepare('PRAGMA compile_options').all().map((r) => Object.values(r)[0]);
    check(options.includes('ENABLE_FTS5'), 'SQLite full-text search (FTS5)', 'this Node build lacks FTS5 — use the official nodejs.org build');
    check(schemaVersion(db) === SCHEMA_VERSION, `schema version ${schemaVersion(db)}`, 'database is from a newer sumo-agents — update this repo');
    const setting = (key) => getMeta(db, `config.${key}`) ?? CONFIG_DEFAULTS[key];
    stored = {
      models: modelStates(db),
      available: onModels(db),
      checked: modelsChecked(db),
      configured: ['chat.model'].map((key) => [key, setting(key)]),
      // Each setting that picks a model for a question outside a conversation: what is stored, and the model that answers now.
      pickers: Object.keys(PICKERS).map((key) => ({ key, stored: setting(key), inUse: key === 'memory.model' && setting(key) === 'off' ? 'off' : pickedModel(db, key), why: unaskable(db, setting(key)) })),
      left: leftOfLocalModel(db),
      sandbox: setting('shell.sandbox'),
    };
    // Loaded here: every command reaches this module for its settings, and only doctor needs the checks.
    const { memoryCheck, memoryHealth, memoryHealthLine } = await import('./check.mjs');
    stored.memory = memoryHealthLine(memoryHealth(db));
    stored.checks = memoryCheck(db);
  } catch (cause) {
    check(false, 'database opens', damaged(cause) ? `${cause.message} — ${restoreHint()}` : cause.message);
  } finally {
    db?.close();
  }

  // The models the chat, the router and the passes may use: none on means nothing can run, and a chat set to one that is off runs nothing either.
  if (stored.models) {
    const custom = Object.keys(stored.models).filter((name) => laneOf(name) === 'openai');
    const names = custom.length > 0 ? [...MODELS, ...custom] : MODELS;
    const on = names.filter((name) => stored.models[name]?.on);
    const off = names.filter((name) => !stored.models[name]?.on);
    check(on.length > 0, `models on: ${on.join(', ') || 'none'}${off.length > 0 ? `; off: ${off.join(', ')}` : ''}`, 'turn one on under API models, on the settings page: sumo config');
    check(stored.checked !== null, `models checked against the API${stored.checked ? ` (${stored.checked.slice(0, 10)})` : ''}`, 'API models › Discover, on the settings page: sumo config', true);
    for (const [key, value] of stored.configured) {
      if (value !== 'auto' && names.includes(value)) check(stored.models[value].on, `${key} is on (${value})`, `turn ${value} on under API models, or pick another model, on the settings page: sumo config`);
    }
    // Sorting for routing and filing memory are paid calls to one model each: which, and a pick that is not in force said beside it.
    for (const { key, stored: picked, inUse, why } of stored.pickers) {
      const aside = picked === inUse ? '' : picked === CHEAPEST ? ', the cheapest that is on' : `: ${picked}, as stored, is ${picked === 'local' ? 'gone with the local model' : why === 'no schema' ? 'not known to hold an answer to a schema' : why}, so the cheapest that is on`;
      check(inUse !== null, inUse === 'off' ? `${key} is off: nothing is filed by itself` : inUse === null ? `${key} runs on no model` : `${key} runs on ${inUse}${aside}`, NONE_ASKABLE);
    }
  }

  const mode = (file) => (existsSync(file) ? statSync(file).mode & 0o777 : null);
  // doctor --fix sets both as they should be; only a home not made yet needs setup.
  const modeFix = (file) => (mode(file) === null ? 'run: sumo setup' : 'run: sumo doctor --fix');
  check(mode(p.home) === 0o700, 'home directory is private (0700)', modeFix(p.home));
  check(mode(p.db) === 0o600, 'database is private (0600)', modeFix(p.db));
  // Everything else the home keeps of the user's — what they typed, the sessions, the logs, the jobs' briefs — is theirs
  // alone too; a file made before a mode was set keeps the mode it was born with until something changes it.
  const loose = loosePlaces();
  const shown = loose.slice(0, LOOSE_SHOWN).map((place) => place.slice(p.home.length + 1)).join(', ');
  check(
    loose.length === 0,
    loose.length === 0 ? "the home's files are private (0600, folders 0700)" : `${loose.length} place${loose.length === 1 ? '' : 's'} in the home others can read: ${shown}${loose.length > LOOSE_SHOWN ? ` and ${loose.length - LOOSE_SHOWN} more` : ''}`,
    'run: sumo doctor --fix',
    true,
  );

  const spool = leftSpool();
  if (spool) check(false, 'a spool is left from when sumo heard Claude Code: nothing reads it now', `it holds what was said there and never reached memory — delete it: rm -r ${spool}`, true);

  // A crash in the last week is said, with where it was written: what it says is the start of a bug report.
  const crash = latestCrash(new Date(Date.now() - CRASH_SHOWN_MS));
  if (crash) check(false, `crash on ${crash.at.toISOString().slice(0, 19).replace('T', ' ')}: ${crash.said}`, `${crash.file}; sumo doctor --report bundles it for a bug report`, true);

  // Memory, in one line: when the user was last heard and filed, and scans gone stale. Conversations left unread for
  // two days are a failure; silence alone is not. Then each check of the layer itself.
  if (stored.memory) check(stored.memory.ok, stored.memory.label, stored.memory.fix, !stored.memory.fail);
  for (const c of stored.checks ?? []) check(c.ok, `memory: ${c.label}`, c.fix);

  // The shell's sandbox is on by default: where it cannot be, every command writes wherever the user can, and that is said.
  if (stored.sandbox !== 'off') {
    const why = unsandboxable();
    check(why === null, 'shell sandbox (/usr/bin/sandbox-exec)', `${why} — the model's shell can write wherever you can; turning Sandbox off on the settings page (sumo config) says you know`, true);
  }
  check(commandOnPath('git') !== null, 'git on PATH', "install git — a job's worktree, its changes and the checks that judge it need it", true);
  // The MCP servers moved from mcp.json into the database the first time anything read them — asked for here, so that
  // has happened — and a file that would not read was left where it was: said, since its servers are not in use.
  if (stored.models) {
    const { readConfig } = await import('./mcp.mjs');
    let unread = null;
    try {
      readConfig();
      const db = openDb();
      try {
        // Said while the file is there: deleted, as the advice says, there is nothing left to bring in.
        unread = existsSync(join(p.home, 'mcp.json')) ? getMeta(db, 'mcp.import_failed') : null;
      } finally {
        db.close();
      }
    } catch (cause) {
      unread = cause.message;
    }
    if (unread) check(false, 'MCP servers moved from mcp.json', `${unread} — add them on the settings page (sumo config), then delete the file`);
    else if (readdirSync(p.home).some((name) => name.startsWith('mcp.json.imported'))) check(true, 'MCP servers moved from mcp.json — mcp.json.imported is a copy nothing reads; delete it when you like');
  }

  const launcherOk = existsSync(p.launcher) && readFileSync(p.launcher, 'utf8') === launcherScript();
  check(launcherOk, 'launcher points at this repo and this node', 'run: sumo setup');
  check(launcherOk && launcherRuns(), 'launcher runs with a bare environment', 'run: sumo setup');

  const herdr = commandOnPath('herdr');
  // Optional: without it a job still runs in the chat; only the tab that shows it as it works is not opened.
  // Said within 100 columns: most machines have no herdr, and this is the line they all see.
  check(herdr !== null, 'herdr on PATH (optional: a tab to watch each job)', 'brew install herdr, or sumo job watch <id>', true);
  // Ours is the launcher, or the shim `npm install -g` makes, which points straight at this copy's entry.
  const found = commandOnPath('sumo');
  const real = found === null ? null : realpathSync(found);
  const ours = real !== null && ((existsSync(p.launcher) && real === realpathSync(p.launcher)) || real === realpathSync(ENTRY));
  // This one's folder as the user would type it on their PATH: by the variable that names the home, or under ~.
  const bin = process.env.SUMO_AGENTS_HOME ? '$SUMO_AGENTS_HOME/bin' : tilde(p.bin);
  check(ours, '`sumo` on PATH is this one', found ? `run: sumo setup, or put ${bin} first on PATH` : 'run: sumo setup');

  // The chat, every job, the router's sorting and the memory pass all go to the API.
  const standInKey = Boolean(process.env.SUMO_AGENTS_MODEL_CMD);
  const customAvailable = stored.available?.some((name) => laneOf(name) === 'openai');
  if (customAvailable) check(true, 'an API endpoint model is available', '');
  else if (Object.keys(stored.models ?? {}).some((name) => laneOf(name) === 'openai') && !resolveAnthropicCredential() && !standInKey) check(false, 'an API endpoint model is available', 'check its models and key in sumo config');
  else check(
    standInKey || Boolean(resolveAnthropicCredential()),
    'an Anthropic credential (every call)',
    'export ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN',
  );
  // What every request of each role pays for before its first word: the first number of the ledger, and never a failed check.
  const chatModel = stored.configured.find(([key]) => key === 'chat.model')?.[1];
  checks.push(await promptCheck(MODELS.includes(chatModel) ? chatModel : CONFIG_DEFAULTS['chat.model']));

  // What an older Sumo's local model left: its server was stopped just now, once; its folder is the user's to delete.
  if (stored.left?.stopped != null) check(true, `stopped the llama-server an older sumo left running (process ${stored.left.stopped}): Sumo has no local model now`, '');
  if (stored.left?.size != null) check(false, `the local model's folder is no longer used (${formatBytes(stored.left.size)})`, freeing(stored.left.folder), true);

  return checks;
}

/** How long doctor waits for a count: it is one request, and a doctor that hangs tells nobody anything. */
const COUNT_TIMEOUT_MS = 15_000;

/**
 * The fixed prompt of each role — its tools and its system prompt, with a one-word turn after them, as the endpoint takes
 * no empty conversation — counted by the API's free count_tokens, every role on the chat's model so the numbers compare.
 * The MCP servers' tools are left out: connecting them is not doctor's to do, and they go deferred, outside the prefix.
 * Without a credential, or on any error, it is a warning that says why nothing was counted.
 */
async function promptCheck(model) {
  const skipped = (why) => ({ ok: false, warn: true, label: 'prompt: not counted', fix: why });
  const credential = resolveAnthropicCredential();
  if (!credential) return skipped('no Anthropic credential to count with');
  try {
    // Loaded here: the loop and the chat import this module, and only doctor needs them from it.
    const { jobParams, paramsFor } = await import('./loop.mjs');
    const { CHAT_TOOLS, chatSystem } = await import('./chat.mjs');
    const requests = [
      ['chat', paramsFor({ model, tools: CHAT_TOOLS, system: chatSystem(), text: 'hi' })],
      ...['worker', 'scout', 'reviewer'].map((agent) => [agent, jobParams({ job: { agent, model }, text: 'hi' })]),
    ];
    const client = anthropicClient({ timeout: COUNT_TIMEOUT_MS, maxRetries: 0 }, credential);
    // Sent as each role sends it, less what only bounds a reply.
    // A fallback is the Messages endpoint's, not the counter's: left out with its beta.
    const counted = ({ max_tokens: _bound, fallbacks: _fallbacks, ...params }) => ({ ...params, ...(params.betas ? { betas: params.betas.filter((b) => b !== FALLBACK_BETA) } : {}) });
    const counts = await Promise.all(requests.map(([, params]) => client.beta.messages.countTokens(authenticatedRequest(counted(params), credential))));
    const said = requests.map(([role], i) => `${role} ${counts[i].input_tokens.toLocaleString('en-US')}`).join(' · ');
    return { ok: true, warn: false, label: `prompt: ${said} tokens on ${model}, without MCP tools`, fix: '' };
  } catch (cause) {
    return skipped(describeApiError(cause));
  }
}

/** A checkout says its commit; an installed package says its version. */
/** The most of `code <hash> · <date> · <subject>` doctor shows: with its six-column mark and the word, inside 100. */
const CODE_SHOWN = 88;

function codeVersion() {
  try {
    if (existsSync(join(REPO_ROOT, '.git'))) {
      // The subject cut short: a release's can run to a paragraph, and doctor's lines fit a window.
      const said = execFileSync('git', ['-C', REPO_ROOT, 'log', '-1', '--format=%h · %cs · %s'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return said ? (said.length > CODE_SHOWN ? `${said.slice(0, CODE_SHOWN - 1).trimEnd()}…` : said) : null;
    }
    return JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

/** How many of the places others can read doctor names before it says how many more. */
const LOOSE_SHOWN = 5;
/**
 * The spool of a sumo that still heard Claude Code — what its hooks could not write at once waited there — when one is
 * left in the home: its path, else null. Nothing reads it now, and a purge does not search it.
 */
export function leftSpool() {
  const at = join(paths().home, 'spool');
  return existsSync(at) ? at : null;
}

/** How far back doctor looks for a crash to say. */
const CRASH_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;
/** The folders of the home whose every file and folder holds the user's words or settings. */
const PRIVATE_TREES = ['logs', 'backups', 'scribe', 'adopt'];

/**
 * What in the home others can read, by full path: the home and its own files; everything in the logs, the backups,
 * the scribe's folder and the plans and exports of `sumo memory adopt`; the jobs folder, each job's folder and the files directly in it — never deeper, where a job's
 * worktree holds a copy of a project whose files keep their own modes. The models, the launcher's folder and scratch (a
 * project) are not the user's words. Only group and other bits count: what the owner may do is the owner's.
 */
function loosePlaces(home = paths().home) {
  const found = [];
  // A home that is not a folder, or not there, has nothing in it to make private — and a file there is not sumo's to change.
  try {
    if (!statSync(home).isDirectory()) return found;
  } catch {
    return found;
  }
  const look = (path, deep) => {
    let st;
    try {
      st = lstatSync(path);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.mode & 0o077) found.push(path);
    if (!st.isDirectory() || deep === 0) return;
    for (const name of readdirSync(path)) look(join(path, name), deep - 1);
  };
  look(home, 0);
  for (const name of existsSync(home) ? readdirSync(home) : []) {
    const path = join(home, name);
    if (PRIVATE_TREES.includes(name)) look(path, Infinity);
    else if (name === 'jobs') {
      look(path, 0);
      for (const id of existsSync(path) ? readdirSync(path) : []) {
        const job = join(path, id);
        look(job, 0);
        // Its own files only: a folder in it is a worktree, a copy of a project.
        for (const file of lstatSync(job).isDirectory() ? readdirSync(job) : []) if (lstatSync(join(job, file)).isFile()) look(join(job, file), 0);
      }
    } else if (!['models', 'bin', 'scratch'].includes(name)) look(path, 0);
  }
  return found.sort();
}

/** `sumo doctor --fix`: each place others can read made the owner's alone — group and other bits taken off, the owner's kept. Returns what it changed. */
export function makePrivate(home = paths().home) {
  const fixed = [];
  // The home and the database are the owner's to read and write, as well as no one else's: a home that lost its write
  // bit is one no command can open.
  for (const [place, wanted, folder] of [[home, 0o700, true], [join(home, 'memory.db'), 0o600, false]]) {
    try {
      const st = lstatSync(place);
      if ((folder ? st.isDirectory() : st.isFile()) && (st.mode & 0o777) !== wanted) {
        chmodSync(place, wanted);
        fixed.push(place);
      }
    } catch {
      // Not there, or not ours: doctor says it again.
    }
  }
  for (const place of loosePlaces(home)) {
    try {
      chmodSync(place, statSync(place).mode & 0o700);
      fixed.push(place);
    } catch {
      // Gone, or not ours: doctor says it again.
    }
  }
  return fixed;
}

/**
 * `sumo doctor --report`: what is needed to read a problem, in one text to paste into a bug report — the version and
 * runtime, doctor's lines, the settings, the MCP servers by name only, the last crash and the tail of each log. Every
 * part is redacted, and nothing is sent anywhere: it is printed, for the user to read before they share it.
 */
/**
 * The logs that hold the user's own words — what the memory pass saved or dropped, what a session event failed on — and their
 * older generations. A report counts them; it never quotes them.
 */
const WORDS_LOGS = /^(?:scribe|hook)\.log(?:\.\d+)?$/;
/** The longest a failure line is said: its time, its pass and model, and the start of the error. */
const FAILURE_SHOWN = 160;

/**
 * A words log, counted: for the memory pass's, its passes and failures and the last failure's own line — the line a pass
 * writes about itself, never the "saved" and "dropped" lines under it, which quote what was said; for the session
 * events' (hook.log), its entries and the first line of the last.
 */
function countedLog(file, name) {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return '(could not be read)';
  }
  const lines = text.split('\n');
  const cut = (line) => (line.length > FAILURE_SHOWN ? `${line.slice(0, FAILURE_SHOWN - 1)}…` : line);
  if (name.startsWith('scribe')) {
    const passes = lines.filter((l) => /^\S+ (?:scribe|dream)\S* \S+ (?:ok|FAILED) /.test(l));
    const failed = passes.filter((l) => / FAILED /.test(l));
    return `${count(passes.length, 'pass', 'passes')}, ${failed.length} failed${failed.length > 0 ? `; the last failure: ${cut(failed.at(-1))}` : ''}`;
  }
  const entries = lines.filter((l) => /^\d{4}-\d{2}-\d{2}T\S+ /.test(l));
  return entries.length === 0 ? 'no entries' : `${count(entries.length, 'entry', 'entries')}; the last: ${cut(entries.at(-1))}`;
}
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export async function reportOf(doctorLines, { now = new Date() } = {}) {
  const parts = [
    `# sumo ${VERSION || 'unknown'} report`,
    `node: ${process.versions.bun ? `bun ${process.versions.bun}` : process.version} · ${process.platform} ${process.arch}`,
    `written: ${now.toISOString()} — redacted, and sent nowhere: read it before you share it`,
    "memory text is left out: the memory pass's log and the session events' (hook.log) are counted here, not quoted",
    '',
    '## doctor',
    ...doctorLines,
    '',
    '## config',
  ];
  try {
    parts.push(...config());
  } catch (cause) {
    parts.push(`(could not be read: ${cause.message})`);
  }
  parts.push('', '## mcp servers');
  try {
    const { readConfig } = await import('./mcp.mjs');
    const names = Object.keys(readConfig().mcpServers);
    parts.push(...(names.length > 0 ? names : ['(none)']));
  } catch (cause) {
    parts.push(`(could not be read: ${cause.message})`);
  }
  const [crash] = crashFiles();
  parts.push('', crash ? `## last crash: ${basename(crash)}` : '## last crash', crash ? tailOf(crash, 200) : '(none)');
  for (const file of logFiles()) {
    const name = basename(file);
    if (WORDS_LOGS.test(name)) parts.push('', `## logs/${name} — ${countedLog(file, name)}`);
    else parts.push('', `## logs/${name} (last 50 lines)`, tailOf(file, 50) || '(empty)');
  }
  return redact(parts.join('\n')).text;
}

/** The largest count a command line takes: lines, days, tokens. Past it a number is a slip of the keys, or one SQLite and a date cannot hold. */
const MOST = 1_000_000;
/**
 * A whole number above zero, as `-n` and `--budget` take it; anything else is refused with `message` — a usage error, so
 * the exit says the command line was wrong. One past `MOST` is refused the same way, with the bound: 99999999999999999999
 * is no integer a database or a calendar takes, and reached them as "datatype mismatch" and "Invalid time value".
 */
export function positiveInteger(raw, message) {
  // Digits and nothing else: read as a number, "1e3", "0x10", " 5" and "+5" were each a count nobody typed.
  if (!/^\d+$/.test(String(raw))) throw new UsageError(message);
  const n = Number(raw);
  if (!(Number.isSafeInteger(n) && n > 0)) throw new UsageError(n > MOST ? `${message}, ${MOST.toLocaleString('en-US')} at most` : message);
  if (n > MOST) throw new UsageError(`${message}, ${MOST.toLocaleString('en-US')} at most`);
  return n;
}

export function config(key, value) {
  const db = openDb();
  const shown = (k) => `${k} = ${settingOf(db, k)}`;
  try {
    // By name, so each section's settings stand together: chat.*, jobs.*, memory.*, shell.* …
    if (key === undefined) {
      return Object.keys(CONFIG_DEFAULTS).sort().map(shown);
    }
    if (Object.hasOwn(RETIRED, key)) throw new UsageError(RETIRED[key]);
    if (!Object.hasOwn(CONFIG_DEFAULTS, key)) {
      const near = closest(key, Object.keys(CONFIG_DEFAULTS));
      throw new UsageError(`unknown setting "${key}" — ${near ? `did you mean ${near}? ` : ''}sumo config lists them all`);
    }
    if (value !== undefined) {
      // A cap that is not a number of dollars would be read as the default without a word; 0 is a choice, no cap at all.
      if (key === 'jobs.budget' && !/^\d+(\.\d+)?$/.test(value)) throw new UsageError('jobs.budget needs a number of dollars, 0 or more: what one job may spend before it is stopped, 0 for no cap');
      // The same for a limit in time: whole minutes, and 0 for none.
      if (key === 'jobs.minutes' && !/^\d+$/.test(value)) throw new UsageError('jobs.minutes needs a whole number of minutes, 0 or more: how long one job may run before it is stopped, 0 for no limit');

      // Where a new project is made: a place that is not there, or that moves with the shell's directory, is no answer to "where".
      if (key === 'projects.home') {
        const dir = value.replace(/^~(?=$|\/)/, homedir());
        if (!isAbsolute(dir) || !existsSync(dir) || !statSync(dir).isDirectory()) throw new UsageError(`${value} is not a directory — projects.home is where new projects are made, absolute or under ~`);
      }
      // Sent with every chat turn: a word the API does not take would fail each one, not this command.
      if (key === 'chat.effort' && !CHAT_EFFORTS.includes(value)) throw new UsageError(`no such effort "${value}" — one of: ${CHAT_EFFORTS.join(', ')}`);
      if (key === 'chat.notify' && value !== 'on' && value !== 'off') throw new UsageError('chat.notify is on or off: the bell and the notification when a long turn ends behind another window');
      if (key === 'chat.screen' && !['full', 'still', 'plain'].includes(value)) {
        throw new UsageError('chat.screen is full, still or plain: colours flowing through the working line, the same standing still, or drawn for a screen reader — plain marks, no frames, nothing moving');
      }
      // A word would be no budget at all, and the line it holds back would never be said.
      if (key === 'chat.budget' && !/^\d+(\.\d+)?$/.test(value)) throw new UsageError('chat.budget is a sum in US dollars, like 5 or 2.50 (0 for never): what a chat session costs before the screen says so, once');

      if (key === 'jobs.advisor' && value !== 'on' && value !== 'off') throw new UsageError('jobs.advisor is on or off: a job asking the next model up for advice, from inside its own request');

      if (key === 'jobs.floor' && !modelLadder(db).includes(value)) throw new UsageError(`jobs.floor is one of ${modelLadder(db).join(', ')}: the smallest model a job may run on — haiku holds nothing back`);
      if (key === 'jobs.review' && !['risky', 'all', 'off'].includes(value)) {
        throw new UsageError('jobs.review is risky, all or off: which workers that finish DONE, verified, are reviewed without being asked — the ones the router called risky, every one, or none');
      }
      if (key === 'shell.sandbox' && value !== 'on' && value !== 'off') throw new UsageError('shell.sandbox is on or off: the model\'s shell writing only in the project, the temporary folders and the tool caches, on macOS');
      if (key === 'shell.network' && value !== 'on' && value !== 'off') throw new UsageError('shell.network is on or off: the sandboxed shell reaching past this machine — off, it reaches only loopback and local sockets');
      if (key === 'route.scorecard' && value !== 'on' && value !== 'off') throw new UsageError('route.scorecard is on or off: Sumo having the scorecard written by itself when there is none to read');
      // A model is one Sumo knows and one that is on; the chat also takes `auto`.
      if (key === 'chat.model' && value !== 'auto') {
        knownModel(value, ['auto'], allModels(db));
        assertOn(db, value);
      }
      // A model picked for questions outside a conversation is one that can take them; `cheapest` picks none, and memory also takes `off`.
      if (Object.hasOwn(PICKERS, key) && value !== CHEAPEST && !(key === 'memory.model' && value === 'off')) {
        const takes = [CHEAPEST, ...(key === 'memory.model' ? ['off'] : []), ...askableModels(db)].join(', ');
        if (!allModels(db).includes(value)) throw new UsageError(`no such model "${value}" — one of: ${takes}`);
        if (unaskable(db, value) === 'Cursor') throw new UsageError(`${value} runs through Cursor, which holds an answer to no schema: ${PICKERS[key]} is one of Claude's — one of: ${takes}`);
        if (unaskable(db, value) === 'no schema') throw new UsageError(`${value} is not known to hold an answer to a schema — API models › Discover, on the settings page (sumo config), asks the API which models do — one of: ${takes}`);
        assertOn(db, value);
      }
      setMeta(db, `config.${key}`, value);
      // Read once a process, so a shell that edits the database cannot switch them off under itself: a chat already open keeps
      // what it read, for the jobs it starts too.
      if (key === 'shell.sandbox' || key === 'shell.network') {
        const warning = key === 'shell.sandbox' && value === 'off' ? ["warning: the model's shell is no longer held to the project — its commands can write anywhere you can"] : [];
        return [shown(key), ...warning, 'takes effect in chats and `sumo job run`s started from now on — a chat already open keeps its setting, for the jobs it starts too, until it is started again'];
      }
    }
    return [shown(key)];
  } finally {
    db.close();
  }
}

/** Runs the launcher with a bare environment — no PATH help — to prove it works end to end. */
function launcherRuns() {
  try {
    return execFileSync(paths().launcher, ['help'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).startsWith('sumo');
  } catch {
    return false;
  }
}

/**
 * What sumo makes in its home, by name: an uninstall removes these and leaves anything else where it is. `spool` is
 * from before the hooks for Claude Code were removed: a home made then may still hold one. A chat writes the scorecard
 * unasked and the memory passes take their locks, so a home that was ever used holds those: left out, the folder stayed.
 * `cursor` is where Cursor's agents are run (src/cursor.mjs); a scorecard's `.tmp` is one a write that died left half-made.
 */
const MADE_HERE = new Set(['memory.db', 'memory.db-wal', 'memory.db-shm', 'backups', 'bin', 'logs', 'jobs', 'models', 'scratch', 'history', 'mcp.json', 'scribe', 'spool', 'sumo.db', 'adopt', 'scorecard.json', 'scribe.lock', 'dream.lock', 'cursor']);
const madeHere = (name) => MADE_HERE.has(name) || /^memory\.db\.(?:pre-v\d+\.bak|damaged-|replaced-)/.test(name) || /^mcp\.json\.imported(?:-\d+)?$/.test(name) || /^scorecard\.json\.[0-9a-f-]{36}\.tmp$/.test(name);

/** The servers of the local model an older Sumo ran for this home: every llama-server whose command line names its models folder. */
function serversFor(home) {
  const models = join(home, 'models');
  const listed = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout ?? '';
  return listed
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((m) => m && Number(m[1]) !== process.pid && m[2].includes('llama-server') && m[2].includes(models))
    .map((m) => Number(m[1]));
}

/**
 * What `sumo uninstall` would remove, looked at and nothing touched: this home's own files, the `sumo` links on the
 * PATH that run it, and a local model's server an older Sumo left running. A home that is the user's home folder, or above it, is refused —
 * SUMO_AGENTS_HOME can name any folder, and an uninstall removes only one of sumo's own.
 */
export function uninstallPlan() {
  const { home, launcher } = paths();
  const own = homedir();
  if (home === '/' || home === own || own.startsWith(`${home}/`)) throw new Refusal(`${home} is your home folder, or above it — sumo uninstall removes only a folder of its own`);
  if (!existsSync(home)) throw new Refusal(`nothing to remove: ${home} is not there`);
  const entries = readdirSync(home);
  if (!entries.some(madeHere)) throw new Refusal(`nothing of sumo's is in ${home} — sumo uninstall removes only a folder of its own`);
  const links = [...new Set((process.env.PATH ?? '').split(delimiter).filter(Boolean))]
    .map((dir) => join(dir, 'sumo'))
    .filter((link) => {
      try {
        return lstatSync(link).isSymbolicLink() && readlinkSync(link) === launcher;
      } catch {
        return false;
      }
    });
  return { home, links, servers: serversFor(home), removed: entries.filter(madeHere), kept: entries.filter((name) => !madeHere(name)) };
}

/** The plan as it is put to the user before anything is removed. */
export function uninstallQuestion(plan, { keepMemory }) {
  return [
    'sumo uninstall removes:',
    `  from ${plan.home}: ${plan.removed.join(', ')}${plan.removed.includes('scratch') ? ' — scratch holds work that belonged to no project' : ''}`,
    ...plan.links.map((link) => `  the sumo link at ${link}`),
    ...(plan.servers.length > 0 ? ['  the llama-server an older sumo left running'] : []),
    ...(plan.kept.length > 0 ? [`and leaves, as not sumo's: ${plan.kept.join(', ')}`] : []),
    keepMemory ? `Your memory is copied first, beside it, to ${dirname(plan.home)}.` : 'Your memory is not kept (--discard-memory).',
    'Type uninstall to go on: ',
  ].join('\n');
}

/**
 * Carries the plan out, a line said for each step: the memory copied out first unless it is not to be kept — a copy that
 * cannot be made stops everything here — then the servers, the links and what sumo made in the home.
 */
export function uninstall(plan, { keepMemory = true, now = new Date() } = {}) {
  const lines = [];
  const db = join(plan.home, 'memory.db');
  if (keepMemory && existsSync(db)) {
    const copy = join(dirname(plan.home), `sumo-memory-${now.toISOString().slice(0, 19).replace(/[:T]/g, '-')}.db`);
    try {
      const live = new DatabaseSync(db, { readOnly: true });
      try {
        live.prepare('VACUUM INTO ?').run(copy);
      } finally {
        live.close();
      }
      chmodSync(copy, 0o600);
    } catch (cause) {
      throw new Error(`the memory could not be copied out (${cause.message}) — nothing was removed. sumo uninstall --discard-memory removes it all the same`);
    }
    lines.push(`kept your memory: ${copy} — after a reinstall, sumo backup restore ${copy} --yes puts it back`);
  }
  for (const pid of plan.servers) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Gone between the look and the signal.
    }
  }
  if (plan.servers.length > 0) lines.push('stopped the llama-server an older sumo left running');
  for (const link of plan.links) {
    rmSync(link, { force: true });
    lines.push(`removed the sumo link at ${link}`);
  }
  // Looked at again: copying the memory out opened it, and its -wal and -shm are back.
  for (const name of readdirSync(plan.home).filter(madeHere)) rmSync(join(plan.home, name), { recursive: true, force: true });
  if (plan.kept.length === 0) rmSync(plan.home, { recursive: true, force: true });
  lines.push(`removed what sumo made in ${plan.home}${plan.kept.length > 0 ? ` — left in place, not sumo's: ${plan.kept.join(', ')}` : ''}`);
  lines.push("last: npm uninstall -g sumo-agents (or delete the clone you built it from), and take out any `sumo hook` lines an older sumo had you add to Claude Code's settings");
  return lines;
}
