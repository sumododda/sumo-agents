import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardedIn, ownGit } from './sandbox.mjs';
import { DIFF } from './verify.mjs';

/**
 * A worker's own git worktree, for when another worker already has the project's tree to itself. It is made from the
 * project as it stands — uncommitted edits and untracked files included — without touching the user's files, index or
 * branches, and what the work changed is brought back to the project at the end. Nothing here knows about jobs.
 */

/** Sumo's own git calls: nothing the project's git files name runs (`ownGit`), nothing is signed, and a commit has an author where git has no identity. */
const OWN = ['-c', 'commit.gpgsign=false', '-c', 'user.name=sumo', '-c', 'user.email=sumo@localhost'];

const git = (root, args) => execFileSync('git', ['-C', root, ...OWN, ...ownGit(args, root)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }).trim();
/** How a git command that reads a patch on stdin went: whether it succeeded, and the first lines of what it said, on one line. */
const fed = (root, args, patch, env = {}) => {
  let own;
  try {
    own = ownGit(args, root);
  } catch (error) {
    // A repository that says its config is elsewhere is given no git of sumo's: said as the failure it is.
    return { ok: false, said: error.message };
  }
  const run = spawnSync('git', ['-C', root, ...OWN, ...own], { input: patch, env: { ...process.env, ...env }, stdio: ['pipe', 'ignore', 'pipe'], encoding: 'utf8' });
  return { ok: run.status === 0, said: (run.stderr ?? '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3).join('; ') };
};
/** The paths a NUL-separated git listing names. */
const listed = (out) => out.split('\0').filter(Boolean);

/** The folders at a project's top level its installed dependencies live in — git ignores them, so a tree is made without them. */
const DEPENDENCIES = ['node_modules', '.venv', 'venv'];

const isDir = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
/** Whether anything is at a path, a link to nothing included. */
const taken = (path) => {
  try {
    return Boolean(lstatSync(path));
  } catch {
    return false;
  }
};

/**
 * Makes the tree at `top`: `git stash create` captures the tracked edits in a commit nobody points at (none: the head),
 * the tree is checked out from it detached, and what git does not track is copied in and committed there, on the tree's
 * own head — so the change brought back is the work's, and nothing the user already had. A project in a subdirectory of
 * its repository works in the same subdirectory of the tree: that is `path`. The project's installed dependencies that
 * exist are linked in, not copied, so its checks run there: `linked` names them.
 */
export function makeTree(root, top) {
  const prefix = git(root, ['rev-parse', '--show-prefix']).replace(/\/$/, '');
  // The branches there are now: one that is new when the tree goes is named to the user (`dropTree`).
  const branches = branchesOf(root);
  // git looks before it is asked what changed: a tracked file saved again with the same words in it (an editor, a `touch`)
  // is "changed" to an index that has not looked, and `stash create` then made a stash of nothing and failed — no tree, no job.
  try {
    git(root, ['update-index', '-q', '--refresh']);
  } catch {
    // Files that did change, or an index that cannot be written: `stash create` says what is wrong, if anything is.
  }
  const start = git(root, ['stash', 'create']) || git(root, ['rev-parse', 'HEAD']);
  git(root, ['worktree', 'add', '--detach', top, start]);
  const path = join(top, prefix);
  // An untracked repository inside the project is listed as `dir/`: it is not part of this one, and is left out.
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter((f) => f && !f.endsWith('/'));
  for (const file of untracked) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    // A link is copied as the link it is, wherever it leads: followed, one to a folder could not be copied at all, and the
    // tree would hold the user's files from outside the project. What is later written below it is judged at `bringBack`.
    if (lstatSync(join(root, file)).isSymbolicLink()) symlinkSync(readlinkSync(join(root, file)), join(path, file));
    else cpSync(join(root, file), join(path, file), { verbatimSymlinks: true });
  }
  // A link to the project's own folder: the sandbox follows it out of the job's roots, so the job reads the user's packages and cannot change them.
  const linked = DEPENDENCIES.filter((name) => isDir(join(root, name)) && !taken(join(path, name)));
  for (const name of linked) symlinkSync(join(root, name), join(path, name));
  if (untracked.length > 0 || linked.length > 0) {
    git(top, ['add', '-A']);
    // `node_modules/` in a .gitignore does not match a link of that name, and info/exclude is the user's own, shared by every
    // worktree: the links are committed on the tree's head instead, and marked in its own index as never changing — so whatever
    // the job does to one, an install that puts a folder in its place included, no `git add -A` stages it and no diff shows it.
    const links = linked.map((name) => join(prefix, name));
    if (links.length > 0) git(top, ['add', '-f', '--', ...links]);
    git(top, ['commit', '-q', '--no-verify', '-m', 'what the project held outside git, as it was']);
    if (links.length > 0) git(top, ['update-index', '--skip-worktree', '--', ...links]);
  }
  return { top, path, prefix, base: git(top, ['rev-parse', 'HEAD']), linked, branches };
}

/** A repository's branches, by name. */
const branchesOf = (root) => git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean);

const within = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};
/** Where a path leads, or null for a link to nothing: that loads nothing, so it is no one's source. */
const realOrNull = (path) => {
  try {
    return realpathSync(path);
  } catch (cause) {
    if (cause.code === 'ENOENT') return null;
    throw cause;
  }
};

/** Inspect package-manager links, including scoped packages and pnpm's virtual store. */
function nodeLoadsOriginal(modules, repository, candidate) {
  const installed = realpathSync(modules);
  const queue = [modules];
  const seen = new Set();
  while (queue.length) {
    const dir = queue.pop();
    const real = realpathSync(dir);
    if (seen.has(real)) continue;
    seen.add(real);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.name === '.pnpm' && entry.isDirectory()) {
        for (const name of readdirSync(path)) if (isDir(join(path, name, 'node_modules'))) queue.push(join(path, name, 'node_modules'));
      } else if (entry.name.startsWith('@') && entry.isDirectory()) queue.push(path);
      else if (entry.isSymbolicLink()) {
        const target = realOrNull(path);
        if (target && within(repository, target) && !within(installed, target) && !within(candidate, target)) return true;
      } else if (entry.isDirectory() && isDir(join(path, 'node_modules'))) queue.push(join(path, 'node_modules'));
    }
  }
  return false;
}

/** Common editable-install formats: PEP 610/660 metadata, path-based .pth files and legacy egg links — each judged by where it points. */
function pythonLoadsOriginal(env, repository, candidate) {
  function loadsOriginal(path) {
    const target = realOrNull(path);
    return target !== null && within(repository, target) && !within(candidate, target);
  }
  const lib = join(env, 'lib');
  const sites = [join(env, 'Lib', 'site-packages')];
  if (isDir(lib)) for (const name of readdirSync(lib)) sites.push(join(lib, name, 'site-packages'));
  for (const site of sites.filter(isDir)) {
    for (const name of readdirSync(site)) {
      const file = join(site, name);
      if (name.endsWith('.egg-link') || name.endsWith('.pth')) {
        for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
          const path = line.trim();
          if (isAbsolute(path) && taken(path) && loadsOriginal(path)) return true;
        }
      }
      if (name.endsWith('.dist-info') && taken(join(file, 'direct_url.json'))) {
        const metadata = JSON.parse(readFileSync(join(file, 'direct_url.json'), 'utf8'));
        if (metadata.dir_info?.editable && metadata.url?.startsWith('file:') && loadsOriginal(fileURLToPath(metadata.url))) return true;
      }
    }
  }
  return false;
}

/** An isolated job cannot be graded using source reached through the original checkout's installed dependencies. */
export function sharedSourceDependencies(tree, project) {
  if (!tree) return [];
  const shared = [];
  for (const name of DEPENDENCIES) {
    const dependency = join(tree.path, name);
    if (!taken(dependency)) continue;
    try {
      const candidate = realpathSync(tree.top);
      const repository = realpathSync(git(project, ['rev-parse', '--show-toplevel']));
      if (name === 'node_modules' ? nodeLoadsOriginal(dependency, repository, candidate) : pythonLoadsOriginal(dependency, repository, candidate)) shared.push(name);
    } catch {
      shared.push(name); // Unreadable installation or link: its source cannot be verified.
    }
  }
  return shared;
}

/** Everything changed in the tree since it was made, new files included, as git itself writes a diff: with `binary`, whole enough to apply. */
export function treeDiff({ top, prefix, base }, { binary = false } = {}) {
  git(top, ['add', '-A']);
  return execFileSync('git', ['-C', top, ...ownGit([...DIFF, '--cached', ...(binary ? ['--binary'] : []), base, '--', prefix || '.'], top)], {
    encoding: binary ? 'buffer' : 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 256 * 1024 * 1024,
  });
}

/**
 * The paths a patch touches, from the top of the repository — both sides of a rename — as git itself reads them out of
 * it (`git apply --numstat -z`, which writes nothing); `{ why }` when git cannot read the patch.
 */
function changePaths(at, patch) {
  let own;
  try {
    own = ownGit(['apply', '--numstat', '-z'], at);
  } catch (error) {
    return { why: error.message };
  }
  const run = spawnSync('git', ['-C', at, ...OWN, ...own], { input: patch, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
  if (run.status !== 0) return { why: (run.stderr ?? '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3).join('; ') || 'git could not read the change' };
  const paths = [];
  const fields = run.stdout.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const row = /^(?:\d+|-)\t(?:\d+|-)\t([\s\S]*)$/.exec(fields[i]);
    if (!row) continue;
    // A rename has no name on its own line: the two that follow are where it was and where it goes.
    if (row[1] !== '') paths.push(row[1]);
    else paths.push(fields[++i] ?? '', fields[++i] ?? '');
  }
  return [...new Set(paths.filter(Boolean))];
}

/**
 * Why a path of a change may not be written in the project, or null: judged as the editor judges a write, by where it
 * lands. Every folder on the way to it, below the project's top, is looked at without following it: a link there would
 * carry the write wherever it leads — an ignored `x.log -> ~/Library/LaunchAgents`, and a change that adds
 * `x.log/com.evil.plist`. Nor is it written onto a link, a FIFO or a device.
 */
function landsBadly(top, path) {
  const parts = path.split('/');
  if (isAbsolute(path) || parts.some((part) => part === '..' || part === '' || part === '.')) return `${path} is not a path inside the project`;
  if (parts.some((part) => part.toLowerCase() === '.git')) return `${path} is inside a git directory`;
  let at = top;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    let stat;
    try {
      stat = lstatSync(at);
    } catch {
      return null; // Not there yet: made by the change, inside what was looked at so far.
    }
    const last = i === parts.length - 1;
    if (stat.isSymbolicLink()) {
      const leads = (() => {
        try {
          return readlinkSync(at);
        } catch {
          return 'somewhere that cannot be read';
        }
      })();
      return last ? `${path} is a link (to ${leads}), and what a link leads to is not a job's to change` : `${path} would be written through ${parts.slice(0, i + 1).join('/')}, which is a link to ${leads}`;
    }
    if (last && !stat.isFile() && !stat.isDirectory()) return `${path} is not a plain file (a FIFO, a device or a socket)`;
    if (!last && !stat.isDirectory()) return null; // A file where a folder is wanted: git says so itself.
  }
  return null;
}

/**
 * Brings the tree's change back to the project. Sumo applies it outside the sandbox, so where each path of it lands is
 * sumo's to judge, not git's: before anything is applied every path the patch names is looked at in the real project
 * (`landsBadly`), and one that would go through a link, onto a link, or out of the project refuses the whole change —
 * `why` says which. A change that holds a guarded file (`guardedIn`: a `.envrc`, an editor's settings, a tool's config, at
 * any depth) is not applied unless the caller says the user allowed it (`guarded: true`): `guarded` names the files.
 * Then straight onto the files first: it applies whole or not at all, touches no index, and the user's uncommitted edits
 * are the very start the work was made from. Where the project has moved since, a three-way merge — tried first on a
 * copy of the index, since one that conflicts leaves its markers in the user's files — unless a file it touches has edits
 * not staged in the project: git refuses a three-way merge over those, whatever the trial said. A refusal by git that is
 * about where a path lands ("beyond a symbolic link") is the answer, never a reason to try a looser git: the three-way
 * merge follows the link the plain apply refused. `scratch` is a folder of sumo's own for that copy. Not applied, `why`
 * is what git said.
 */
export function bringBack(root, tree, scratch, patch = treeDiff(tree, { binary: true }), { guarded = false } = {}) {
  if (patch.length === 0) return { applied: false, empty: true };
  const at = git(root, ['rev-parse', '--show-toplevel']);
  const paths = changePaths(at, patch);
  if (!Array.isArray(paths)) return { applied: false, why: paths.why };
  const top = realpathSync(at);
  const badly = paths.map((path) => landsBadly(top, path)).find(Boolean);
  if (badly) return { applied: false, why: `${badly} — a job's change lands on the project's own files and nowhere else, so none of it was applied` };
  const held = paths.filter((path) => guardedIn(path) !== null).sort();
  if (held.length > 0 && !guarded) return { applied: false, guarded: held };
  const plain = fed(at, ['apply', '--whitespace=nowarn'], patch);
  if (plain.ok) return { applied: true, merged: false };
  if (/symbolic link/i.test(plain.said)) return { applied: false, why: plain.said };
  const unstaged = new Set(listed(git(at, ['diff', '--name-only', '-z'])));
  const edited = listed(git(tree.top, ['diff', '--cached', '--name-only', '--no-renames', '-z', tree.base, '--', tree.prefix || '.'])).filter((f) => unstaged.has(f));
  if (edited.length > 0) {
    const named = `${edited.slice(0, 5).join(', ')}${edited.length > 5 ? ` and ${edited.length - 5} more` : ''}`;
    return { applied: false, why: `${plain.said} — and ${named} ${edited.length === 1 ? 'has' : 'have'} edits in ${at} not staged, so a three-way merge could not be tried` };
  }
  const index = join(scratch, 'index.try');
  try {
    copyFileSync(git(at, ['rev-parse', '--path-format=absolute', '--git-path', 'index']), index);
    const trial = fed(at, ['apply', '--whitespace=nowarn', '--3way', '--cached'], patch, { GIT_INDEX_FILE: index });
    if (!trial.ok) return { applied: false, why: trial.said };
    const merged = fed(at, ['apply', '--whitespace=nowarn', '--3way'], patch);
    return merged.ok ? { applied: true, merged: true } : { applied: false, why: merged.said };
  } finally {
    rmSync(index, { force: true });
  }
}

/**
 * Removes the tree, and git's record of it; a tree git will not let go of is deleted all the same. Neither way follows a
 * link: the project's dependencies linked in (`makeTree`) stay as they are. No branch is ever deleted: a repository's
 * branches are shared by its worktrees, and nothing a job's shell can write — a reflog, where a branch points — says a
 * branch is the job's and not one the user made meanwhile. What comes back are the branches that are new since the tree
 * was made (`branches`: the ones there then) and still there, for whoever reads the note to decide; none for a tree
 * made before branches were written down.
 */
export function dropTree(root, top, branches = null) {
  try {
    git(root, ['worktree', 'remove', '--force', top]);
  } catch {
    rmSync(top, { recursive: true, force: true });
  }
  if (!branches) return [];
  try {
    const was = new Set(branches);
    return branchesOf(root).filter((name) => !was.has(name));
  } catch {
    return [];
  }
}
