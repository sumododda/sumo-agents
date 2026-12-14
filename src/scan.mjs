import { execFileSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ownGit } from './sandbox.mjs';

/**
 * Reads what a repository says about itself — deterministically, with no model.
 * Each fact has a stable key so a re-scan replaces exactly the fact it updates.
 *
 * Only pointers are taken, never content: what a repo already records stays in
 * the repo, and the agent is told where to read it.
 */

const ABOUT_MAX = 200;

/** More than any README, Makefile or package.json a scan takes a pointer from. */
const READ_MAX_BYTES = 1024 * 1024;

/**
 * A plain file's text, judged and read through one descriptor, so what is read is what was judged — or null when it
 * is not a plain file (a FIFO is opened without waiting on a writer) or is over `maxBytes`. Throws when it cannot be opened.
 * With `encoding` null, its bytes.
 */
export function readPlainFile(path, maxBytes = Infinity, encoding = 'utf8') {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= maxBytes ? readFileSync(fd, encoding) : null;
  } finally {
    closeSync(fd);
  }
}

/**
 * A file of the repository's own, as text — or null. A link that leads out of the repository (a README that is
 * really ~/.netrc) is not the repository's to say, and what is not a plain file of sane size (a FIFO, /dev/zero)
 * would hang the scan or fill memory, while the database waits on it.
 */
const read = (root, name) => {
  try {
    const real = realpathSync(join(root, name));
    const home = realpathSync(root);
    if (!real.startsWith(`${home}/`)) return null;
    return readPlainFile(real, READ_MAX_BYTES);
  } catch {
    return null;
  }
};

const readJson = (root, name) => {
  try {
    return JSON.parse(read(root, name));
  } catch {
    return null;
  }
};

export function gitRemote(root) {
  try {
    return execFileSync('git', ['-C', root, ...ownGit(['remote', 'get-url', 'origin'], root)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

function nodePackageManager(root) {
  if (existsSync(join(root, 'bun.lock')) || existsSync(join(root, 'bun.lockb'))) return 'bun';
  if (existsSync(join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(root, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

function stack(root, pkg) {
  const parts = [];
  if (pkg) {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    parts.push(existsSync(join(root, 'tsconfig.json')) || 'typescript' in deps ? 'TypeScript' : 'JavaScript');
    for (const [dep, label] of [['next', 'Next.js'], ['react', 'React'], ['vue', 'Vue'], ['svelte', 'Svelte'], ['express', 'Express']]) {
      if (dep in deps) {
        parts.push(label);
        break;
      }
    }
    parts.push(nodePackageManager(root));
  }
  if (existsSync(join(root, 'pyproject.toml')) || existsSync(join(root, 'requirements.txt'))) {
    parts.push('Python');
    if (existsSync(join(root, 'uv.lock'))) parts.push('uv');
    else if (existsSync(join(root, 'poetry.lock'))) parts.push('poetry');
  }
  if (existsSync(join(root, 'go.mod'))) parts.push('Go');
  if (existsSync(join(root, 'Cargo.toml'))) parts.push('Rust');
  if (existsSync(join(root, 'Gemfile'))) parts.push('Ruby');
  if (existsSync(join(root, 'pom.xml')) || existsSync(join(root, 'build.gradle')) || existsSync(join(root, 'build.gradle.kts'))) parts.push('JVM');
  if (existsSync(join(root, 'Package.swift'))) parts.push('Swift');
  return parts.length > 0 ? `stack: ${parts.join(', ')}` : null;
}

/** A make target's own lines — its rule and the recipe under it. */
function recipe(makefile, target) {
  const lines = makefile.split('\n');
  const at = lines.findIndex((l) => l.startsWith(`${target}:`));
  // make reads past a blank or comment line inside a recipe; only the next line of anything else ends it.
  const end = lines.findIndex((l, i) => i > at && !l.startsWith('\t') && l.trim() !== '' && !l.trimStart().startsWith('#'));
  const own = lines.slice(at, end === -1 ? lines.length : end);
  while (own.length > 1 && !own.at(-1).startsWith('\t')) own.pop();
  return own.join('\n');
}

/**
 * The commands a project declares about itself, as data: the card prints them
 * and a job's verification runs them, so the two can never disagree. Where the
 * project itself says what a command runs — a script, a recipe — that is its
 * `definition`, so a job that rewrites it can be told apart from one that does not.
 */
function projectCommands(root, pkg = readJson(root, 'package.json')) {
  const found = [];
  if (pkg?.scripts) {
    const pm = nodePackageManager(root);
    // `bun test` is bun's own runner, not the package's test script, so bun always goes through `run`.
    const run = (script) => (script === 'test' && pm !== 'bun' ? `${pm} test` : `${pm} run ${script}`);
    for (const script of ['check', 'test', 'lint', 'typecheck', 'build', 'dev']) {
      if (script in pkg.scripts) found.push({ name: script, command: run(script), definition: String(pkg.scripts[script]) });
    }
  }
  const makefile = read(root, 'Makefile');
  if (makefile) {
    for (const target of ['check', 'test', 'lint', 'build']) {
      if (new RegExp(`^${target}:`, 'm').test(makefile) && !found.some((f) => f.name === target)) {
        found.push({ name: target, command: `make ${target}`, definition: recipe(makefile, target) });
      }
    }
  }
  // A project whose files declare no test of their own is run by its toolchain's: a Makefile with only `build:` does not hide `go test`.
  if (!found.some((f) => f.name === 'test' || f.name === 'check')) {
    const names = new Set(found.map((f) => f.name));
    found.push(...toolchainCommands(root).filter((c) => !names.has(c.name)));
  }
  return found;
}

/** Whether any file directly in the project's folder ends as one of these: a .NET solution or project has no fixed name. */
function hasFileEnding(root, endings) {
  try {
    return readdirSync(root).some((name) => endings.some((e) => name.endsWith(e)));
  } catch {
    return false;
  }
}

/**
 * The commands a toolchain itself gives a project, by the file that marks one — only where the command is the
 * toolchain's own and certain: no guess at a script. They have no `definition`: the project does not say what they run.
 */
function toolchainCommands(root) {
  const has = (name) => existsSync(join(root, name));
  const found = [];
  if (has('go.mod')) found.push({ name: 'test', command: 'go test ./...' });
  // Every test target run, not stopped at the first that fails: what a red one stops is never run, before the work or after it.
  if (has('Cargo.toml')) found.push({ name: 'test', command: 'cargo test --no-fail-fast' });
  if (/\bpytest\b/.test(read(root, 'pyproject.toml') ?? '') || has('pytest.ini') || has('conftest.py')) found.push({ name: 'test', command: 'pytest' });
  if (has('Package.swift')) found.push({ name: 'build', command: 'swift build' }, { name: 'test', command: 'swift test' });
  if (has('mix.exs')) found.push({ name: 'test', command: 'mix test' });
  if (has('gradlew')) found.push({ name: 'test', command: './gradlew test' });
  else if (has('mvnw')) found.push({ name: 'test', command: './mvnw test' });
  else if (has('pom.xml')) found.push({ name: 'test', command: 'mvn test' });
  if (hasFileEnding(root, ['.sln', '.csproj', '.fsproj'])) found.push({ name: 'test', command: 'dotnet test' });
  if (/\brspec\b/.test(read(root, 'Gemfile') ?? '')) found.push({ name: 'test', command: 'bundle exec rspec' });
  // Zig has a test only where build.zig makes the step.
  if (/\.step\(\s*"test"/.test(read(root, 'build.zig') ?? '')) found.push({ name: 'test', command: 'zig build test' });
  return found;
}

/** What a command is, whatever runs it: a package script by its name — `npm test` and `pnpm test` are one script — a make target, or the command itself. */
const kindOf = (c) => (c.command.startsWith('make ') ? `make:${c.name}` : c.definition !== undefined ? `script:${c.name}` : `command:${c.command}`);

/**
 * The checks a job began with, as the project stands now: each one the project still declares — under any package
 * manager, beside whatever was added since — with what it runs now (`now`, undefined where the project does not say);
 * `gone` are the ones nothing declares any more. A toolchain's own command is still declared while its marker file is there.
 */
export function stillDeclared(root, started) {
  const now = new Map([...toolchainCommands(root), ...projectCommands(root)].map((c) => [kindOf(c), c]));
  const kept = [];
  const gone = [];
  for (const c of started) {
    const same = now.get(kindOf(c));
    if (same) kept.push({ ...c, now: same.definition });
    else gone.push(c);
  }
  return { kept, gone, added: verifyCommands(root).filter((c) => !started.some((s) => kindOf(s) === kindOf(c))) };
}

/**
 * What proves a change in this project. `check` is the project's own gate — the
 * one command its CI runs — so when it exists it is the whole answer; running
 * its parts beside it would only pay for the suite twice.
 */
export function verifyCommands(root) {
  const all = projectCommands(root);
  const gate = all.filter((c) => c.name === 'check');
  return gate.length > 0 ? gate : all.filter((c) => ['test', 'lint', 'typecheck'].includes(c.name));
}

function commands(root, pkg) {
  const found = projectCommands(root, pkg).map((c) => `${c.name} \`${c.command}\``);
  return found.length > 0 ? `commands: ${found.join(' · ')}` : null;
}

/** What this project has not set up, so nobody mistakes "nothing failed" for "it was checked". Said once, on the card. */
function gaps(root, pkg) {
  const names = new Set(projectCommands(root, pkg).map((c) => c.name));
  const missing = [];
  if (!names.has('test') && !names.has('check')) missing.push('a test command');
  if (!names.has('lint') && !names.has('check')) missing.push('a lint command');
  if (ci(root) === null) missing.push('a CI workflow');
  if (instructions(root) === null) missing.push('AGENTS.md');
  return missing.length > 0 ? `not set up here: ${missing.join(', ')}` : null;
}

/** The first real paragraph of the README: not a heading, badge, image, or HTML. */
function about(root) {
  const name = ['README.md', 'readme.md', 'README', 'README.rst'].find((f) => existsSync(join(root, f)));
  const text = name ? read(root, name) : null;
  if (!text) return null;
  const paragraph = text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .find((p) => p.length > 20 && !/^(#|!\[|\[!\[|<|```|=+$|-+$|>)/.test(p));
  if (!paragraph) return null;
  const plain = paragraph.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '');
  return `about: ${plain.length > ABOUT_MAX ? `${plain.slice(0, ABOUT_MAX - 1)}…` : plain}`;
}

function instructions(root) {
  const files = ['AGENTS.md', 'CLAUDE.md', join('.claude', 'CLAUDE.md')].filter((f) => existsSync(join(root, f)));
  // File names only: the card's first line already carries the project path, and a full path here gets clipped into uselessness.
  return files.length > 0 ? `has its own instructions — read ${files.join(' and ')} in the project root before editing` : null;
}

function workspaces(root, pkg) {
  const globs = Array.isArray(pkg?.workspaces) ? pkg.workspaces : pkg?.workspaces?.packages;
  if (globs?.length) return `monorepo: workspaces ${globs.join(', ')}`;
  if (existsSync(join(root, 'pnpm-workspace.yaml'))) return 'monorepo: pnpm workspaces (see pnpm-workspace.yaml)';
  return null;
}

function ci(root) {
  try {
    const count = readdirSync(join(root, '.github', 'workflows')).filter((f) => /\.ya?ml$/.test(f)).length;
    return count > 0 ? `CI: GitHub Actions, ${count} workflow${count === 1 ? '' : 's'}` : null;
  } catch {
    return null;
  }
}

/**
 * Everything a scan reads, by its place in the repository: a file here changed, appeared or went away, and a fact may
 * have too. The directories are in it for what is made or deleted in them — a README added, a CLAUDE.md removed.
 */
/**
 * The files and folders a scan reads. Not the project folder itself: its time moves with every swap file, .DS_Store and
 * save-by-rename. A scanned file made or deleted is told by `presentOf` instead.
 */
const READS = [
  '.claude', join('.github', 'workflows'),
  'package.json', 'tsconfig.json', 'bun.lock', 'bun.lockb', 'pnpm-lock.yaml', 'yarn.lock', 'pnpm-workspace.yaml',
  'pyproject.toml', 'requirements.txt', 'uv.lock', 'poetry.lock', 'go.mod', 'Cargo.toml', 'Gemfile', 'pom.xml',
  'build.gradle', 'build.gradle.kts', 'Package.swift', 'mix.exs', 'gradlew', 'mvnw', 'build.zig', 'pytest.ini', 'conftest.py', 'Makefile', 'README.md', 'readme.md', 'README', 'README.rst',
  'AGENTS.md', 'CLAUDE.md', join('.claude', 'CLAUDE.md'),
];

/** Which of the files and folders a scan reads are there, as one string to keep beside the scan and compare with later. */
export function presentOf(root) {
  return READS.filter((name) => existsSync(join(root, name))).join('\n');
}

/** Whether anything a scan reads changed after `since` (an ISO time): a stat of each, never a read. */
export function changedSince(root, since) {
  const at = Date.parse(since);
  if (!Number.isFinite(at)) return true;
  return READS.some((name) => {
    try {
      return statSync(join(root, name)).mtimeMs > at;
    } catch {
      return false;
    }
  });
}

/** Facts in the order the project card should show them. A key with nothing to say is simply absent. */
export function scan(root) {
  const pkg = readJson(root, 'package.json');
  const facts = [
    ['instructions', instructions(root)],
    ['stack', stack(root, pkg)],
    ['commands', commands(root, pkg)],
    ['workspaces', workspaces(root, pkg)],
    ['ci', ci(root)],
    ['gaps', gaps(root, pkg)],
    ['about', about(root)],
  ];
  return facts.filter(([, body]) => body !== null).map(([key, body]) => ({ key, body }));
}
