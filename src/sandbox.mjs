import { execFileSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { paths } from './paths.mjs';

/**
 * The OS sandbox around the model's shell: macOS Seatbelt, the way Codex and Claude Code wrap their commands. Reads and
 * the network stay open — git over ssh reads ~/.ssh, a smoke test calls out, and the user chose to give the shell their
 * environment — while writes are held to the project, its git directory, the temporary folders and the tool caches —
 * never Sumo's own home — and never reach git's hooks or config, which run later outside it. The user can close the network
 * past this machine (`shell.network off`). The guard refuses the commands it knows; this stops the ones it does not,
 * whatever they are spelled as.
 * `sandbox-exec` execs into the shell in place, so the shell keeps its pid and its process group, and a stop still reaches it.
 */

/** Only the one in /usr/bin: one found on the PATH could be anything. */
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** The caches under the home a build or an install writes into: each is writable when it exists. */
const TOOL_CACHES = ['.npm', 'Library/Caches', '.cache', 'go/pkg', '.cargo/registry', '.cargo/git', 'Library/pnpm', '.bun/install/cache', '.gradle/caches', '.m2/repository'];

/** What is printed for a write the sandbox refused — Codex looks for the same two — in any case: Node says `EPERM: operation not permitted`. */
const BLOCKED = /operation not permitted|read-only file system|unable to open database file|readonly database/i;

/** Why the model's shell cannot be sandboxed here, or null when it can. */
export function unsandboxable({ platform = process.platform, exec = SANDBOX_EXEC } = {}) {
  if (platform !== 'darwin') return 'there is a sandbox for it only on macOS so far';
  if (!existsSync(exec)) return `${exec} is missing`;
  return null;
}

const real = (path) => {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
};

/**
 * A place the user opened, by its real path — or, not there yet, below the real path of the deepest folder that is: a
 * new folder opened for the session (`mkdir ~/app`, answered with the folder) is writable, and guarded by shape, before
 * the command that makes it has run. Left out as a place not there is, the yes opened nothing and was asked for twice.
 */
function realOrNew(path) {
  const rest = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    const there = real(at);
    if (there) return join(there, ...rest);
    if (dirname(at) === at) return null;
    rest.unshift(basename(at));
  }
}

/** Each set of opened places, with what every place in it was when it was first seen: its real path then. */
const pins = new WeakMap();

/**
 * The places the user opened for the session that are still what they said yes to, by the real path each had then.
 * A place is pinned when it is opened (`pinOpened`, or the first time it is seen here): where it resolved at that moment
 * is the only thing it ever stands for. One that resolves somewhere else now — itself replaced by a link, or a folder
 * above it — is closed for good and taken out of the set: read afresh on every command, an opened `~/stuff` swapped for a
 * link to the home made the whole home writable to the next command (an independent review, Nov 29 2026, wrote
 * `~/Library/Preferences` that way). A file opened and written back by a rename is still that path, and stays.
 */
export function pinOpened(opened) {
  if (!opened || typeof opened !== 'object') return [];
  if (!pins.has(opened)) pins.set(opened, new Map());
  const pinned = pins.get(opened);
  const still = [];
  for (const place of [...opened]) {
    if (!pinned.has(place)) pinned.set(place, realOrNew(place));
    const was = pinned.get(place);
    if (was !== null && realOrNew(place) === was && !isLink(was)) still.push(was);
    else {
      pinned.set(place, null);
      if (opened instanceof Set) opened.delete(place);
    }
  }
  return [...new Set(still)];
}

const isLink = (path) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/** git's commands that look into a submodule's working tree — run in it, under its own config — unless told not to. */
const LOOK_INTO_SUBMODULES = new Set(['status', 'diff', 'diff-index', 'diff-files']);

/** git's commands that take the options that keep a diff git's own: no program a repository names to show one. */
const SHOWS_DIFFS = new Set(['diff', 'show', 'log']);

/**
 * Why sumo runs no git in a folder, or null: the repository it is in says its config is somewhere it may not be. Read
 * straight from the files, since asking git is running it. A repository's own `.git` directory has no `commondir`: with
 * one, git takes its config, hooks and attributes from wherever the file says — a folder the shell wrote. A `.git` that
 * is a file names a worktree's or a submodule's directory inside some repository's `.git`, nothing else; and a
 * worktree's `commondir` leads back to that `.git`, nowhere else.
 */
export function gitMistrust(root) {
  for (let dir = real(root) ?? resolve(root); ; dir = dirname(dir)) {
    const dot = join(dir, '.git');
    let stat;
    try {
      stat = statSync(dot);
    } catch (cause) {
      // A link that leads nowhere, or round to itself, is no repository git could use, and nothing sumo reads.
      if (cause.code !== 'ENOENT' && cause.code !== 'ENOTDIR') return `${dot} cannot be looked at (${cause.code})`;
      if (isLink(dot)) return `${dot} is a link to nothing`;
      if (dirname(dir) === dir) return null;
      continue;
    }
    if (stat.isDirectory()) return taken(join(dot, 'commondir')) ? `${join(dot, 'commondir')} says this repository's config is somewhere else, which only a worktree's own directory may say` : null;
    const said = /^gitdir: (.+)$/m.exec(smallFile(dot) ?? '')?.[1]?.trim();
    // Not a folder, and not a small file that names one: a FIFO, a device, megabytes. git would wait on it or choke; sumo runs none.
    if (!said) return `${dot} is neither a git directory nor a file that names one`;
    const gitDir = real(resolve(dir, said));
    if (!gitDir) return `${dot} names a git directory that is not there`;
    const inside = /^(.*\/\.git)\/(?:worktrees\/[^/]+|modules\/.+)$/i.exec(gitDir);
    if (!inside) return `${dot} names ${gitDir} as its git directory, which is not a worktree's or a submodule's inside a repository's own`;
    const common = join(gitDir, 'commondir');
    if (!taken(common)) return null;
    const leads = real(resolve(gitDir, (smallFile(common) ?? '\0').trim()));
    return /\/worktrees\/[^/]+$/i.test(gitDir) && leads === inside[1] ? null : `${common} says this repository's config is in ${leads ?? 'a place that cannot be read'}, not in ${inside[1]}`;
  }
}
/** Whether anything is at a path, whatever it is: a link to nothing, a FIFO. */
const taken = (path) => {
  try {
    return Boolean(lstatSync(path));
  } catch {
    return false;
  }
};
/** The longest a file that names a git directory is read: it holds one path. */
const GIT_FILE_MAX = 4096;
/**
 * A small plain file's text, or null: looked at before it is opened, and never opened unless it is a regular file of a few
 * kilobytes at most — a FIFO is waited on for ever, a device never ends (`.git` as a link to /dev/zero stopped the chat).
 */
function smallFile(path) {
  try {
    // Opened once, without waiting (a FIFO opened so returns at once), then judged and read through that descriptor:
    // looked at by name and then opened by name, what is read could be a FIFO put there in between.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      return stat.isFile() && stat.size <= GIT_FILE_MAX ? readFileSync(fd, 'utf8') : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * A git command as sumo runs it for itself, outside the sandbox, in a folder the model's shell can write: nothing the
 * folder's git files name is run — no fsmonitor, no hook, no attributes file of its choosing, no external diff or
 * textconv, no pager, ssh command, credential helper or `ext::` transport — and no submodule is gone into, whose config
 * the shell could have planted (a gitlink in the index and a repository beside it are all it takes). `.gitmodules` can
 * set a submodule's `ignore` over any config, so the commands that would look into one are told on their own command
 * line, which nothing in the folder overrides; the fsmonitor setting reaches the git a submodule would run all the same.
 * A filter or a merge driver cannot be blanked by name, so the flags are not the whole of it: given the folder (`root`),
 * git is not run there at all when the repository says its config is elsewhere (`gitMistrust`) — it throws, and the
 * caller has no git. `git config` runs nothing, and is asked what the folder's config says: it is left to say it.
 */
export function ownGit(args, root = null) {
  if (root !== null) {
    const why = gitMistrust(root);
    if (why) throw new Error(`git is not run in ${root}: ${why}`);
  }
  const [command, ...rest] = args;
  if (command === 'config') return args;
  const blind = LOOK_INTO_SUBMODULES.has(command) && !rest.includes('--no-index') ? ['--ignore-submodules=dirty'] : [];
  const plain = SHOWS_DIFFS.has(command) ? ['--no-ext-diff', '--no-textconv'].filter((flag) => !rest.includes(flag)) : [];
  const forced = ['core.fsmonitor=false', 'core.hooksPath=/dev/null', 'core.attributesFile=/dev/null', 'submodule.recurse=false', 'diff.ignoreSubmodules=dirty', 'diff.external=', 'core.sshCommand=false', 'core.pager=cat', 'credential.helper=', 'protocol.ext.allow=never'];
  return [...forced.flatMap((setting) => ['-c', setting]), command, ...blind, ...plain, ...rest];
}

/** Each root's git common directory, asked of git once: a root does not turn into a worktree of another repository halfway through. */
const commonDirs = new Map();

/** The git directory a root's history is written to, when it lies outside the root — a worktree's is in the main checkout. */
function gitCommonDir(root) {
  if (!commonDirs.has(root)) {
    let dir = null;
    try {
      const said = execFileSync('git', ownGit(['rev-parse', '--git-common-dir'], root), { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }).trim();
      dir = said ? real(resolve(root, said)) : null;
    } catch {
      // Not in a repository, or no git: there is nothing outside the root to write history to.
    }
    commonDirs.set(root, dir && dir !== root && !dir.startsWith(`${root}/`) ? dir : null);
  }
  return commonDirs.get(root);
}

/** Each root's hooks directory when git's config moves it, asked of git once, like the common directory. */
const hooksPaths = new Map();

/**
 * Where git runs a root's hooks from when its config sets `core.hooksPath` — husky's `.husky/_` — by its real path where it
 * is there, else as git would find it: a relative one from the top of the working tree, where git runs its hooks. Null when unset.
 */
function hooksPathOf(root) {
  if (!hooksPaths.has(root)) {
    let dir = null;
    try {
      const ask = (...args) => execFileSync('git', ownGit(args, root), { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }).trim();
      const said = ask('config', '--type=path', '--get', 'core.hooksPath');
      if (said) {
        const path = resolve(ask('rev-parse', '--show-toplevel') || root, said);
        dir = real(path) ?? path;
      }
    } catch {
      // Not set, not in a repository, or no git: the hooks are in the git directory, kept already.
    }
    hooksPaths.set(root, dir);
  }
  return hooksPaths.get(root);
}

/** The per-user cache folder macOS gives every program — clang's module cache and swift's are in it — asked of getconf once a process; null where there is none. */
let userCacheDir;
function darwinUserCache() {
  if (userCacheDir === undefined) userCacheDir = darwinDir('DARWIN_USER_CACHE_DIR');
  return userCacheDir;
}
/**
 * The per-user temporary folder macOS gives every program, whatever `TMPDIR` says: `mktemp` with no template and the
 * compilers ask the system for it, not the environment. Asked of getconf once a process; null where there is none.
 */
let userTempDir;
function darwinUserTemp() {
  if (userTempDir === undefined) userTempDir = darwinDir('DARWIN_USER_TEMP_DIR');
  return userTempDir;
}
function darwinDir(name) {
  try {
    return execFileSync('/usr/bin/getconf', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }).trim().replace(/(.)\/+$/, '$1') || null;
  } catch {
    return null;
  }
}

/** Each place a command may write, by the path it is asked for, with the real path it had when it was first seen there — or null once it is closed. */
const rootPins = new Map();
/** The places closed since anyone last asked (`closedPlaces`), for the model to be told. */
let closedNow = [];
/** The folders directly in the home that hold programs' own settings and state: never opened for a session, never what a link stands for. */
export const HOME_KEPT = /^(?:\..*|Library|Applications)$/i;

/**
 * Whether a link may stand for a place the shell writes — a cache kept on another disk does: not when it leads to the
 * home or above it, to a guarded place, or into a dot-folder, `Library` or `Applications` of the home.
 */
function mayStandFor(target, home) {
  const own = real(home) ?? home;
  if (target === own || own.startsWith(`${target}/`) || target === '/') return false;
  if (target.startsWith(`${own}/`) && HOME_KEPT.test(target.slice(own.length + 1).split('/')[0])) return false;
  return guardedWhy(target, { home }) === null;
}

/**
 * A place the shell may write, pinned: its real path when it was first seen there, and that path only for as long as
 * the place still resolves to it. Looked up afresh on every command, a cache or the temporary folder moved aside and
 * replaced by a link to the home made the home writable — to that command's successors, and to every chat after (an
 * independent review, Nov 29 2026, wrote another repository's hook and `~/Library/Preferences` through `~/.npm`). So:
 * resolved once; closed for good when it later leads elsewhere; and a place that is a link when first seen — `expected`
 * is where it would be with no link in it — is taken only where a link may lead (`mayStandFor`). Absent, it is nothing
 * yet, and is looked at again. Null when it is not, or no longer, a place to write.
 */
/** The places looked for and not found: one that turns up later as a link was not a link the user kept there. */
const absentAtFirst = new Set();
function pinned(place, { home, expected = null, within = [] } = {}) {
  if (rootPins.has(place)) {
    const was = rootPins.get(place);
    if (was === null || real(place) === was) return was;
    rootPins.set(place, null);
    closedNow.push(place);
    return null;
  }
  const now = real(place);
  if (!now) {
    if (expected !== null) absentAtFirst.add(place);
    return null;
  }
  const linked = expected !== null && now !== expected;
  // A link is taken only as one that was there when sumo first looked, that the shell could not have made — its own node
  // lies in no place the shell writes — and that leads where a link may.
  const made = linked && (absentAtFirst.has(place) || within.some((open) => inside(linkOn(place) ?? place, open)));
  rootPins.set(place, linked && (made || !mayStandFor(now, home)) ? null : now);
  return rootPins.get(place);
}

const inside = (path, place) => path === place || path.startsWith(`${place}/`);
/** The first link on the way to a path, by where it stands; null when there is none. */
function linkOn(path) {
  const above = [];
  for (let at = path; dirname(at) !== at; at = dirname(at)) above.unshift(at);
  return above.find(isLink) ?? null;
}

/** The places closed since this was last asked, each once: what the model is told with the result of the command that found it so. */
export function closedPlaces() {
  const closed = [...new Set(closedNow)];
  closedNow = [];
  return closed;
}

/**
 * The places a sandboxed command may write, by their real paths — the sandbox sees through a link — each once: every
 * root given and the git directory it commits to, the temporary folders, the per-user cache macOS gives compilers, and
 * the tool caches that exist. Each is pinned (`pinned`): the real path it had when first seen, never looked up again by
 * name. A place that does not exist is left out, but for one the user opened (`realOrNew`). Never Sumo's home: what is in it is read later by
 * sumo, outside the sandbox — an /undo turn it restores, a backup it puts back, another job's inbox read as the user's
 * words — and the sumo commands the shell runs, run as sumo outside it, write there themselves. A root inside the home
 * (a scratch chore, a job's worktree) is that root's.
 */
export function writablePlaces(given, { home = homedir(), tmp = tmpdir(), userCache = darwinUserCache(), userTemp = darwinUserTemp(), opened = [] } = {}) {
  const places = [];
  const open = pinOpened(opened);
  for (const root of given.map((place) => pinned(place)).filter(Boolean)) places.push(root, gitCommonDir(root));
  const own = real(home) ?? home;
  // A temporary folder is wherever the system put it, below the system's own links (`/var`): only one that is itself a link
  // is somebody's doing. A cache is below the home, and a link anywhere on the way to it is.
  for (const place of [tmp, '/private/tmp', userTemp, userCache].filter(Boolean)) places.push(pinned(place, { home, expected: isLink(place) ? '' : null }));
  for (const cache of TOOL_CACHES) {
    // A cache's name inside a folder the user opened (`~/go` opened, `~/go/pkg`) has no standing of its own: the folder's
    // rules are its rules, and a link the shell makes there leads nowhere it could not already write.
    if (open.some((place) => inside(join(own, cache), place) || inside(join(home, cache), place))) continue;
    places.push(pinned(join(home, cache), { home, expected: join(own, cache), within: [...places.filter(Boolean), ...open] }));
  }
  // What the user opened for the session at the editor's question — a file, or a directory with everything under it — the shell may write too.
  places.push(...open);
  return [...new Set(places.filter(Boolean))];
}

/**
 * Files that something else reads later, outside the sandbox — the shell at its next start, a tool before it runs, an
 * editor, a commit hook — by name: changed only when the user says so, in the project or anywhere else, and never
 * opened for the session. Claude Code and Codex keep the same names. `sumo`'s own MCP file holds what may run unasked.
 */
const GUARDED = {
  'your shell reads it when it starts': ['.zshrc', '.zshenv', '.zprofile', '.zlogin', '.bashrc', '.bash_profile', '.bash_login', '.profile', '.envrc'],
  // Husky's hooks are the directory git's config names (`.husky/_`), kept with git's own; the rest of `.husky` is the project's.
  'a tool reads it before it runs': ['.npmrc', '.yarnrc', '.yarnrc.yml', 'bunfig.toml', '.pre-commit-config.yaml', 'lefthook.yml', '.mcp.json', '.claude', '.codex', '.agents', '.cursor'],
  'your editor reads it': ['.vscode', '.idea', '.devcontainer'],
  // Keys and logins other programs trust: a line added to authorized_keys or a profile in .aws outlives every session.
  'it holds credentials other programs trust': ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.netrc', '.git-credentials', '.pgpass'],
};
/**
 * Names that matter only in the home: a program's own setup, which runs or is read whenever that program starts. In a
 * project a `bin` folder or a `.gitconfig` is the project's own.
 */
const HOME_GUARDED = {
  'git reads it, and runs what it names': ['.gitconfig', '.config/git'],
  'macOS runs it when you log in': ['Library/LaunchAgents'],
  'a program there runs as a command': ['.local/bin', 'bin'],
  'a program you use reads it when it starts': ['.config/fish', '.vimrc', '.config/nvim', '.tmux.conf'],
};
const whyOf = (lists) => [...Object.entries(lists)].flatMap(([why, names]) => names.map((name) => [name.toLowerCase(), why]));
const GUARDED_WHY = whyOf(GUARDED);
const HOME_WHY = [...GUARDED_WHY, ...whyOf(HOME_GUARDED)];

/**
 * What sumo keeps for itself, which only sumo writes: its memory and settings, its MCP servers, its own program and model —
 * the memory pass's locks, by name, there or
 * not (one naming a process that never ends would stop every pass); its logs, which hold the saved sessions (resumed as
 * the conversation itself) and each turn's /undo (whose files sumo writes back); the backups a restore puts back; and
 * the chat's history of what was typed; and the scorecard routing reads (a file the shell wrote would choose the models). Nothing sandboxed writes them: the passes and the chat run as sumo. The home is
 * not the shell's to write at all (`writablePlaces`); these hold where it lies in a place that is — a home under /tmp.
 * `cursor` is the folder Cursor's agents are run in, with the `.git` that stops git looking above it (src/cursor.mjs).
 * Two more are sumo's by shape, not by one name: every copy of the database beside it (`memory.db.pre-v18.bak`, one a
 * restore set aside — a restore puts one back), and the jobs (`SUMO_JOBS`).
 */
const SUMO_PRIVATE = ['memory.db', 'memory.db-wal', 'memory.db-shm', 'mcp.json', 'bin', 'models', 'eval.env', 'scribe.lock', 'dream.lock', 'logs', 'backups', 'history', 'scorecard.json', 'adopt', 'cursor'];
const SUMO_OWN = "it is sumo's own: its memory, settings or program";
/**
 * Every job's folder is sumo's too, all of it: the brief and the report (a report is carried into the briefs of the jobs
 * that waited for it), the inbox (read as what the user told the job), the questions and answers, the pulse the stall
 * watchdog reads, the verdict, the outputs kept whole. One folder there is a shell's to write — the worktree a job was
 * given, `jobs/<id>/tree`, and only for the job whose root it is (`ownTreeIds`).
 */
const SUMO_JOBS = "it is sumo's own: a job's files — what it was asked, what it reported, what it is told and what judges it";

/**
 * The jobs whose worktree — `jobs/<id>/tree` in sumo's home — one of the roots is, or lies in (a project in a subfolder
 * of its repository): their ids. None for a chat, or a job that works in the project itself.
 */
function ownTreeIds(roots, sumo) {
  const given = roots.flatMap((root) => [root, real(root)]).filter(Boolean);
  const ids = [sumo, real(sumo)].filter(Boolean).flatMap((place) => {
    const tree = new RegExp(`^${literally(join(place, 'jobs'))}/([^/]+)/tree(?:/|$)`, 'i');
    return given.map((root) => tree.exec(root)?.[1]);
  });
  return [...new Set(ids.filter(Boolean))];
}

/** Either case of a letter, for a character class: the disk does not tell them apart, whichever way a pattern is matched. */
const eitherCase = (c) => [...new Set([c.toLowerCase(), c.toUpperCase()])].map((x) => (/[\]\\^-]/.test(x) ? `\\${x}` : x)).join('');
/**
 * One name on a path that is not `name`, as a pattern without look-ahead — seatbelt's regexes have none: it parts from
 * the name at some letter, stops short of it, or runs on past it.
 */
const notNamed = (name) =>
  `(${[...[...name].map((c, i) => `${literally(name.slice(0, i))}${i === 0 ? `[^/${eitherCase(c)}][^/]*` : `([^/${eitherCase(c)}][^/]*)?`}`), `${literally(name)}[^/]+`].join('|')})`;

/** The directories on the PATH, absolute: a program put in one runs whenever its name is typed. */
const pathDirs = (env = process.env) => [...new Set(String(env.PATH ?? '').split(':').filter((d) => d.startsWith('/')).map((d) => resolve(d)))];

/**
 * Why a path is changed only when the user says so, or null: it is, or is in, one of the guarded names directly under
 * the project or the home — whichever holds it most closely, so a project kept inside `~/.claude` is its own. A
 * `.vscode` deep in a package is the package's. Any repository's git directory, any folder on the PATH and sumo's own
 * files are guarded wherever they are.
 */
export function guardedWhy(path, { roots = [], home = homedir(), sumo = paths().home, env = process.env } = {}) {
  // By name in any case: on macOS's disk `.ENVRC` is `.envrc` to whatever opens it.
  const lower = path.toLowerCase();
  for (const place of [sumo, real(sumo)].filter(Boolean)) {
    const name = SUMO_PRIVATE.find((n) => lower === join(place, n).toLowerCase() || lower.startsWith(`${join(place, n).toLowerCase()}/`));
    if (name) return name === 'mcp.json' ? 'it is the MCP allow list, which says what may run unasked' : SUMO_OWN;
    // Every copy of the database, whatever a migration or a restore named it.
    if (dirname(lower) === place.toLowerCase() && basename(lower).startsWith('memory.db')) return SUMO_OWN;
    const jobs = join(place, 'jobs').toLowerCase();
    if (inside(lower, jobs) && !ownTreeIds(roots, sumo).some((id) => inside(lower, join(jobs, id.toLowerCase(), 'tree')))) return SUMO_JOBS;
  }
  const homes = new Set([home, real(home)].filter(Boolean));
  const bases = [...new Set([...roots, home].flatMap((base) => [base, real(base)]).filter(Boolean))].sort((a, b) => b.length - a.length);
  const base = bases.find((b) => path.startsWith(`${b}/`));
  if (base) {
    const rel = path.slice(base.length + 1).toLowerCase();
    const named = (homes.has(base) ? HOME_WHY : GUARDED_WHY).find(([name]) => rel === name || rel.startsWith(`${name}/`));
    if (named) return named[1];
  }
  // Any repository's git directory, not only the project's: its hooks run outside the sandbox on the next commit there.
  if (lower.split('/').includes('.git')) return 'git runs what is in it, outside the sandbox';
  const dirs = pathDirs(env);
  return dirs.includes(dirname(path)) || dirs.some((d) => real(d) === dirname(path)) ? 'it is on your PATH: a program there runs as a command' : null;
}

/**
 * Why a path, given from the top of a project, is one of the guarded names at any depth of it — in any case, as the disk
 * reads it — or null. For what lands in a project without the sandbox or the editor having judged it: a job's change
 * brought back from its worktree (`bringBack`, src/worktree.mjs). The one list (`GUARDED`), and git's own directory.
 */
export function guardedIn(path) {
  const parts = String(path).toLowerCase().split('/');
  if (parts.includes('.git')) return 'git runs what is in it, outside the sandbox';
  return GUARDED_WHY.find(([name]) => parts.includes(name))?.[1] ?? null;
}

/**
 * Guarded names directly under a folder, by path there or not — a `.envrc` or `.claude/settings.json` the shell made
 * would be read later all the same — and, for one that is a link, where it leads too.
 */
const guardedUnder = (dir, names) => {
  const base = real(dir);
  return base ? names.flatMap((name) => [join(base, name), real(join(base, name))]) : [];
};

/**
 * What the shell may not write inside the places it may: the guarded names in each root and the home, there or not;
 * sumo's own files by name, there or not (`mcp.json` made by the shell would be read as servers allowed to run); and
 * the PATH's folders outside the project. Kept read-only as git's hooks are.
 */
export function guardedPlaces(roots, { home = homedir(), sumo = paths().home, env = process.env } = {}) {
  const places = [];
  for (const dir of roots) places.push(...guardedUnder(dir, Object.values(GUARDED).flat()));
  places.push(...guardedUnder(home, [...Object.values(GUARDED), ...Object.values(HOME_GUARDED)].flat()));
  const own = real(sumo) ?? sumo;
  places.push(...SUMO_PRIVATE.map((name) => join(own, name)));
  // A PATH folder in a project is the project's; one above a project would make all of it read-only.
  const inRoot = (d) => roots.map(real).filter(Boolean).some((r) => d === r || d.startsWith(`${r}/`) || r.startsWith(`${d}/`));
  places.push(...pathDirs(env).map(real).filter((d) => d && !inRoot(d)));
  return [...new Set(places.filter(Boolean))];
}

const isDirectory = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * What stays read-only inside the places a command may write, by real paths: git's hooks and its config, which run or
 * are read later outside the sandbox — a hook on the user's next commit — in each root's git directory and in the
 * common one a worktree commits into, outside it; a root's `.git` that is a file, which says where its git
 * directory is; and the hooks directory git's config names instead, where it does — husky's `.husky/_` is in the project.
 * Only for a repository that is there when the command starts: `git init` makes its own.
 */
export function readOnlyPlaces(roots) {
  const places = [];
  for (const root of roots.map(real).filter(Boolean)) {
    const dotGit = join(root, '.git');
    const gitDir = real(dotGit);
    if (gitDir && isDirectory(gitDir)) places.push(join(gitDir, 'hooks'), join(gitDir, 'config'));
    else if (gitDir) places.push(gitDir);
    const common = gitCommonDir(root);
    if (common) places.push(join(common, 'hooks'), join(common, 'config'));
    const hooks = hooksPathOf(root);
    if (hooks) places.push(hooks);
  }
  return [...new Set(places)];
}

/**
 * What git reads, in a git directory, to find its config or a program — each by name, kept from the shell there or not:
 * `config` and `config.worktree`; `hooks`; `commondir`, which says where config, hooks and attributes are instead (a
 * folder the shell wrote, once: an independent review, Nov 29 2026, had the user's `git status` run a planted fsmonitor
 * through it); `gitdir`, a worktree's way back; and `info/attributes`, which picks the filter, diff and merge drivers a
 * file is put through. Not here: `objects`, `refs`, `HEAD`, the index, `info/exclude`, `objects/info/alternates` — data,
 * which names no program; and `rebase-merge`, whose todo can hold `exec` but which a rebase has to write.
 */
const GIT_OWN_MADE = '(config|config\\.worktree|hooks(/.*)?|info/attributes)';
const GIT_OWN = '(config|config\\.worktree|commondir|gitdir|hooks(/.*)?|info/attributes)';

/**
 * In a git directory, what says where each worktree that is there keeps its config and where it is checked out:
 * `worktrees/<name>/commondir` and `gitdir`. Rewritten, the user's `git status` in that worktree — a job's, or one of
 * their own — reads a config the shell chose. By path, for the ones there when the command starts: git writes both when
 * it makes a worktree, which the shell may still do.
 */
function worktreeLinks(gitDir) {
  try {
    return readdirSync(join(gitDir, 'worktrees')).flatMap((name) => [join(gitDir, 'worktrees', name, 'commondir'), join(gitDir, 'worktrees', name, 'gitdir')]);
  } catch {
    return [];
  }
}

/** A path as a pattern that matches it alone. */
const literally = (path) => path.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);

/**
 * What stays read-only by its shape rather than by a path that is there (seatbelt's regex matches case as the disk does):
 * a repository's config and hooks below each root — one the shell made or cloned is as much git's to run later, by the
 * user's `git status` going into a submodule or an editor scanning the folder, as the root's own — and the `.git` there
 * itself, so neither a `.git` file pointing elsewhere nor a whole `.git` moved in brings its own; the config and hooks
 * of the root repository's submodules and worktrees; and, in sumo's home, every copy of the database beside it, which a
 * restore puts back, and the jobs — all of them, but the one worktree a root is (`SUMO_JOBS`). A root's own `git init` still makes its own. Not caught: a folder moved in whole from a place the shell may
 * write, with a repository inside it — sumo's own git never runs what such a one names (`ownGit`).
 */
export function readOnlyPatterns(roots, { sumo = paths().home } = {}) {
  const own = GIT_OWN;
  const patterns = [];
  for (const root of roots.map(real).filter(Boolean)) {
    const r = literally(root);
    // The root's own repository too, made or not: `git init --template` in a root with none writes a config and hooks
    // git runs later outside the sandbox — your prompt's `git status`, an editor — the same as a planted nested one.
    patterns.push(`^${r}/.+/\\.git$`, `^${r}/.+/\\.git/(.+/)?${own}$`, `^${r}/\\.git/${own}$`);
    const gitDir = real(join(root, '.git'));
    // A root with no repository is not given one: a `.git` made there — a folder with a `commondir`, a file that names
    // another — would be the user's repository from then on. (One that is there cannot be moved aside: `sandboxWrap`.)
    if (!gitDir) patterns.push(`^${r}/\\.git$`);
    for (const dir of new Set([gitDir && isDirectory(gitDir) ? gitDir : join(root, '.git'), gitCommonDir(root)].filter(Boolean))) {
      // The git directory's own — the root's, and the main checkout's that a worktree commits into — and its submodules' and worktrees'.
      // A worktree's `commondir` and `gitdir` are git's to write when it makes one (`git worktree add`): those of the
      // worktrees that are there are kept by path instead (`worktreeLinks`), each as a pattern of that one path.
      patterns.push(`^${literally(dir)}/${own}$`, `^${literally(dir)}/modules/(.+/)?${own}$`, `^${literally(dir)}/worktrees/(.+/)?${GIT_OWN_MADE}$`, ...worktreeLinks(dir).map((file) => `^${literally(file)}$`));
    }
  }
  const home = literally(real(sumo) ?? sumo);
  patterns.push(`^${home}/memory\\.db[^/]*$`);
  // The jobs, there or not: all of them — but, for a job at work in the worktree it was given, that one tree.
  const [id] = ownTreeIds(roots, sumo);
  if (id === undefined) patterns.push(`^${home}/jobs(/.*)?$`);
  else patterns.push(`^${home}/jobs$`, `^${home}/jobs/${notNamed(id)}(/.*)?$`, `^${home}/jobs/${literally(id)}$`, `^${home}/jobs/${literally(id)}/${notNamed('tree')}(/.*)?$`);
  return [...new Set(patterns)];
}

/**
 * What stays read-only inside a place the user opened for the session, by shape, at any depth: every repository's `.git`
 * node, config and hooks, and every guarded name — a folder opened is often a parent of several projects, and each one's
 * hooks, `.envrc` and editor settings are run later outside the sandbox as the project's own are. Without this an opened
 * folder was the one place the shell could plant a hook (an independent review, Nov 29 2026, wrote
 * `other/.git/hooks/pre-commit` there and had the user's next commit run it).
 */
export function openedPatterns(opened) {
  const own = GIT_OWN;
  const names = Object.values(GUARDED).flat().map(literally).join('|');
  const patterns = [];
  for (const place of pinOpened(opened)) {
    const o = literally(place);
    patterns.push(`^${o}/(.+/)?\\.git$`, `^${o}/(.+/)?\\.git/(.+/)?${own}$`, `^${o}/(.+/)?(${names})(/.*)?$`);
  }
  return patterns;
}

/**
 * Why a path inside a place opened for the session is still changed only when the user says so, or null: it is one of
 * the names the shell is kept from there (`openedPatterns`), matched as the disk matches them, in any case. The editor
 * asks about it each time: opened with the folder, a `.envrc` or `.vscode/tasks.json` two folders down was written unasked.
 */
export function openedWhy(path, opened) {
  return openedPatterns(opened).some((pattern) => new RegExp(pattern, 'i').test(path)) ? 'something else reads it later, outside the sandbox — a shell, a tool, an editor or git — and a folder opened for the session opens none of those' : null;
}

/** Every directory above a path, up to and without the root of the disk. */
function ancestors(path) {
  const above = [];
  for (let up = dirname(path); up !== dirname(up); up = dirname(up)) above.push(up);
  return above;
}

/**
 * What a command runs under: sandbox-exec with a profile that allows everything but writing, then writing to each
 * place — given as a parameter, so no path is ever spelled inside the profile — but never to what is kept read-only in
 * them, carved out with require-not as Codex does, nor to a path of a shape kept read-only (`patterns`, regexes, given as
 * parameters too); and to the devices every shell writes to. No directory above a path
 * kept read-only can be moved or removed: renamed aside, what is under it would be out of the carve-out, and could be
 * written and moved back. Nor a folder opened for the session (`fixed`). With the network off, nothing past this machine is reached; loopback — a dev server, a
 * test's own — and local sockets stay open. The shell and its command follow it.
 */
export function sandboxWrap(writable, { readOnly = [], patterns = [], network = true, fixed = [], rooted = [] } = {}) {
  const places = writable.map((_, i) => `(subpath (param "W${i}"))`).join(' ');
  const kept = [
    ...readOnly.map((_, i) => `(require-not (literal (param "R${i}"))) (require-not (subpath (param "R${i}")))`),
    ...patterns.map((_, i) => `(require-not (regex (param "P${i}")))`),
  ].join(' ');
  const above = [...new Set(readOnly.flatMap(ancestors))];
  const rules = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${kept === '' ? places : `(require-all (require-any ${places}) ${kept})`} (literal "/dev/null") (regex #"^/dev/(tty|fd/|zero|dtracehelper)"))`,
  ];
  if (!network) rules.push('(deny network-outbound (remote ip))', '(allow network-outbound (remote ip "localhost:*"))');
  // Last, so no allowance after it opens the unlink a rename is made of.
  if (above.length > 0) rules.push(`(deny file-write-unlink (require-all (vnode-type DIRECTORY) (require-any ${above.map((_, i) => `(literal (param "A${i}"))`).join(' ')})))`);
  // Nor can a folder opened for the session (`fixed`) be removed or moved aside: a link put in its place would stand for it.
  if (fixed.length > 0) rules.push(`(deny file-write-unlink (require-all (vnode-type DIRECTORY) (require-any ${fixed.map((_, i) => `(literal (param "F${i}"))`).join(' ')})))`);
  // Nor the root of any place it may write (`rooted`: the project, a cache, the temporary folder), whatever stands there: moved
  // aside, a link in its place would be what the next chat finds and takes for it.
  if (rooted.length > 0) rules.push(`(deny file-write-unlink (require-any ${rooted.map((_, i) => `(literal (param "N${i}"))`).join(' ')}))`);
  const params = [...writable.map((place, i) => `-DW${i}=${place}`), ...readOnly.map((place, i) => `-DR${i}=${place}`), ...patterns.map((pattern, i) => `-DP${i}=${pattern}`), ...above.map((place, i) => `-DA${i}=${place}`), ...fixed.map((place, i) => `-DF${i}=${place}`), ...rooted.map((place, i) => `-DN${i}=${place}`)];
  return [SANDBOX_EXEC, '-p', rules.join('\n'), ...params, '--'];
}

/** Whether what a failed command printed says a write was refused. */
export const blockedWrite = (output) => BLOCKED.test(output);
