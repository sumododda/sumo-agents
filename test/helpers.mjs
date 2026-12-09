import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ENTRY, REPO_ROOT } from '../src/paths.mjs';
// For its one effect: the test runner's FORCE_COLOR taken away, so `sumo` runs here as it would for the user.
import './fixtures/env-sandbox.mjs';

/** An empty credential environment: no ambient token decides whether a test pays for a fallback call. */
export const NO_KEY = { ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_AUTH_TOKEN: '', CURSOR_API_KEY: '' };

/** A pseudo-terminal from Python's standard library — Node has none: it types PTY_ANSWER once the output ends with PTY_UNTIL. */
const PTY = `import os, pty, re, select, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
out, sent, deadline = b'', False, time.time() + 20
while time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.05)
    chunk = b''
    if ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b''
        out += chunk
        if not sent and re.sub(rb'\\x1b\\[[0-9;?]*[A-Za-z]', b'', out).rstrip().endswith(os.environ['PTY_UNTIL'].encode()):
            os.write(fd, os.environ['PTY_ANSWER'].encode() + b'\\r')
            sent = True
    if not chunk:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            break
else:
    os.kill(pid, 9)
    status = os.waitpid(pid, 0)[1]
sys.stdout.buffer.write(out)
sys.exit(os.waitstatus_to_exitcode(status))
`;
/** A pseudo-terminal relay: what the program writes comes out as it is written; what is written in goes to its terminal (\\x03 is a Ctrl-C). */
const PTY_RELAY = `import os, pty, select, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
inputs = [fd, sys.stdin.fileno()]
while True:
    ready, _, _ = select.select(inputs, [], [], 0.05)
    if fd in ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b''
        if chunk:
            sys.stdout.buffer.write(chunk)
            sys.stdout.flush()
    if sys.stdin.fileno() in ready:
        typed = os.read(sys.stdin.fileno(), 4096)
        if typed:
            os.write(fd, typed)
        else:
            inputs.remove(sys.stdin.fileno())
    done, status = os.waitpid(pid, os.WNOHANG)
    if done:
        break
sys.exit(os.waitstatus_to_exitcode(status))
`;
/** `sumo` started at a terminal and left running: read its stdout as it comes, write to its stdin to type (a Ctrl-C is '\\x03'). */
export const atTerminal = (args, env) => spawn('python3', ['-I', '-c', PTY_RELAY, process.execPath, '--disable-warning=ExperimentalWarning', ENTRY, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });

/** Whether a test can run sumo at a terminal here: python3 with its pty module. */
export const HAS_PTY = spawnSync('python3', ['-c', 'import pty, os; os.waitstatus_to_exitcode'], { stdio: 'ignore' }).status === 0;

/** The id of the model `sorterOn` lists. */
const SORTER = 'claude-sorter-1';

/**
 * A Claude model that only sorts work for the router: listed as taking an answer held to a schema, switched on, and with
 * no price, so routing never picks it. A test about how work sorted one way or another is routed over Cursor's models
 * alone puts it there: with nobody to sort, such a home routes everything unsorted. `db` is the home's database, open.
 */
export function sorterOn(db) {
  const read = (key) => JSON.parse(db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? '{}');
  const write = (key, value) => db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
  const listed = read('models.listed');
  write('models.listed', { cursor: [], ...listed, claude: [...(listed.claude ?? []).filter((e) => e.id !== SORTER), { id: SORTER, label: 'Sorter', efforts: [], schema: true }] });
  write('models.state', { ...read('models.state'), [SORTER]: { on: true, note: 'found 2026-11-18' } });
}

/** A throwaway home, so no test ever touches the real ~/.sumo-agents. */
export function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-test-'));
  const home = join(root, 'home');
  const spawnLog = join(root, 'spawned.log');
  const modelAnswer = join(root, 'model-answer.json');
  const modelSaw = join(root, 'model-saw.json');
  const routerAnswer = join(root, 'router-answer.json');
  const modelsAnswer = join(root, 'models-answer.json');
  const env = {
    ...process.env,
    ...NO_KEY,
    // sumo dates what it shows on the machine's own clock: a test that reads a day or an hour runs on UTC's unless it names another (extraEnv).
    TZ: 'UTC',
    SUMO_AGENTS_HOME: home,
    SUMO_AGENTS_SPAWN_LOG: spawnLog,
    SUMO_AGENTS_MODEL_CMD: join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs'),
    STUB_ANSWER: modelAnswer,
    STUB_CAPTURE: modelSaw,
    STUB_ROUTER_ANSWER: routerAnswer,
    STUB_MODELS: modelsAnswer,
  };

  // Run from inside Claude Code the suite carries its CLAUDECODE=1, and with no terminal every `sumo` spawned here would be
  // the model's shell: its saves held, its forgets refused. A test about that shell sets the sign itself (extraEnv).
  delete env.CLAUDECODE;

  /** Runs `sumo` exactly as a user would. Never throws: exit code and streams come back for asserting on. */
  const sumo = (args, { input, extraEnv } = {}) => {
    const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, ...args], {
      env: { ...env, ...extraEnv },
      input,
      encoding: 'utf8',
    });
    return { code: run.status, out: run.stdout, err: run.stderr };
  };

  /** What the settings page does when a row changes — a setting, a model's switch, Discover — in this home, as `sumo` says it. */
  const page = (args, { extraEnv } = {}) => {
    const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO_ROOT, 'test', 'fixtures', 'settings-page.mjs'), ...args], { env: { ...env, ...extraEnv }, encoding: 'utf8' });
    return { code: run.status, out: run.stdout, err: run.stderr };
  };

  /** Runs `sumo` at a terminal and answers its question with `answer` once the prompt ends with `until`; the text the terminal showed comes back. */
  const typed = (args, answer, until) => {
    const run = spawnSync('python3', ['-I', '-c', PTY, process.execPath, '--disable-warning=ExperimentalWarning', ENTRY, ...args], {
      env: { ...env, PTY_ANSWER: answer, PTY_UNTIL: until },
      encoding: 'utf8',
    });
    // What a person reads: the terminal's cursor moves and clears are not text.
    return { code: run.status, out: run.stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n/g, '\n') };
  };

  /** Direct access, for arranging state no command can create yet and for checking what was really stored. */
  const sql = (fn) => {
    const db = new DatabaseSync(join(home, 'memory.db'));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };

  const addProject = (slug, alias) => {
    sumo(['config']); // first touch creates the database
    sql((db) => {
      db.prepare('INSERT INTO projects (slug, name, path, created_at) VALUES (?, ?, ?, ?)').run(
        slug,
        slug,
        `/tmp/projects/${slug}`,
        new Date().toISOString(),
      );
      if (alias) db.prepare('INSERT INTO project_aliases (alias, slug) VALUES (?, ?)').run(alias, slug);
    });
  };

  /** Raises one session event in this home, as sumo's chat does: what the handler hands back is `out`. */
  const hook = (event, payload, extraEnv) => {
    const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO_ROOT, 'test', 'fixtures', 'session-event.mjs'), event], { env: { ...env, ...extraEnv }, input: JSON.stringify(payload), encoding: 'utf8' });
    return { code: run.status, out: run.stdout, err: run.stderr };
  };

  /** What the cheap model will answer next, in Claude Code's own envelope. */
  const modelWillSay = (ops, { isError = false } = {}) =>
    writeFileSync(
      modelAnswer,
      JSON.stringify({ is_error: isError, result: isError ? 'rate limited' : '', structured_output: isError ? null : { ops }, usage: { input_tokens: 3400, output_tokens: 120 }, total_cost_usd: 0.004 }),
    );

  /** What the router will answer for every `sumo job new` and `sumo job retry` from here on; null makes it fail. */
  const routerWillSay = (model, effort, reason = 'stand-in route') =>
    model === null ? rmSync(routerAnswer, { force: true }) : writeFileSync(routerAnswer, JSON.stringify({ is_error: false, result: '', structured_output: { model, effort, reason }, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 }));

  /**
   * Which of Sumo's models the API will say it has, by short name, for every discovery from here on; `errors` names ones whose
   * check fails; `listed` is every model the API lists, as it lists them (`/v1/models`); `refused`, by id, what trying one answers.
   */
  const modelsFound = (found, { errors = {}, listed = [], refused = {} } = {}) => writeFileSync(modelsAnswer, JSON.stringify({ found, errors, listed, refused }));
  // What the scorecard's sources say, by source id: `{ entries: [{ model, effort, score, cost }] }` or `{ error }`.

  const modelWasShown = () => JSON.parse(readFileSync(modelSaw, 'utf8'));
  const spawned = () => (existsSync(spawnLog) ? readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean) : []);

  return { root, home, sumo, page, typed, sql, addProject, hook, modelWillSay, routerWillSay, modelsFound, modelWasShown, spawned };
}

/**
 * How long `run` takes at its quickest of a few tries, in ms. A bound on time is a bound on the work, and a loaded
 * machine (the whole suite, in parallel) can make any one try slow; work that is truly too much is slow every time.
 */
export function quickest(run, tries = 5) {
  let best = Infinity;
  for (let i = 0; i < tries && best >= 1; i++) {
    const began = performance.now();
    run();
    best = Math.min(best, performance.now() - began);
  }
  return best;
}
