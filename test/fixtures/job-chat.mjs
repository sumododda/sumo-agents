// A chat and the jobs it delegates over one stand-in for the API: what the job graph and the chat's own job tool are tested with.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createChat } from '../../src/chat.mjs';
import { openDb } from '../../src/db.mjs';
import { finish } from '../../src/jobs.mjs';
import { closeMcp } from '../../src/mcp.mjs';
import { REPO_ROOT } from '../../src/paths.mjs';
import { addProject } from '../../src/projects.mjs';
import { freshHome, withHome } from './env-sandbox.mjs';

export const NOW = '2026-12-08T12:00:00.000Z';
export const TASK = '## Goal\nMake the thing return 2.\n## Check\n`make test` exits 0.\n';
export const REPORT = '## Summary\nThe thing returns 2.\n## Files changed\nsrc.js — returns 2\n## Check\n`make test` → ok\n';
/** A project whose one check passes while `status` says ok. */
export const CHECKED = { Makefile: '.PHONY: test\ntest:\n\t@test "$$(cat status)" = ok\n', status: 'ok\n', 'src.js': 'export const thing = 1;\n' };

export const reply = (stop, content) => ({ stop_reason: stop, content, usage: { input_tokens: 100, output_tokens: 10 }, model: 'claude-sonnet-5-5' });
export const call = (id, name, input) => ({ type: 'tool_use', id, name, input });
export const says = (text) => reply('end_turn', [{ type: 'text', text }]);

export const until = async (test, what) => {
  for (let i = 0; i < 1500; i++) {
    if (test()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`never happened: ${what}`);
};

/** A committed repository of the given files; `git` runs there as somebody with a name. */
export function gitRepo(dir, files = CHECKED) {
  const write = (file, text) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) write(file, text);
  const git = (...args) => spawnSync('git', ['-C', dir, '-c', 'user.email=test@example.com', '-c', 'user.name=test', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  return { dir, git, write };
}

/** A fresh home with the router answering sonnet/medium, not risky; `project(slug, files)` makes a git project there. */
export async function inHome(fn) {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-graph-'));
  const routerFile = join(root, 'router.json');
  writeFileSync(routerFile, JSON.stringify({ is_error: false, result: '', structured_output: { kind: 'routine', surface: 'one spot', risky: false, model: 'sonnet', effort: 'medium', reason: 'stand-in' }, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 }));
  const env = { SUMO_AGENTS_SPAWN_LOG: join(root, 'spawned.log'), SUMO_AGENTS_MODEL_CMD: join(REPO_ROOT, 'test', 'fixtures', 'model-stub.mjs'), STUB_ROUTER_ANSWER: routerFile };
  return withHome(freshHome(), env, async () => {
    const db = openDb();
    try {
      const project = (slug, files) => {
        const repo = gitRepo(join(root, slug), files);
        addProject(db, repo.dir, { slug, now: NOW });
        return repo;
      };
      return await fn({ db, root, project });
    } finally {
      db.close();
      await closeMcp();
    }
  });
}

/** A worker's DONE as its `finish` would give it: the first is answered with the task as a list, the second is judged by the checks. */
export function done(db, id, report = REPORT) {
  assert.throws(() => finish(db, id, { status: 'DONE', report }, NOW), /is not closed yet/);
  return finish(db, id, { status: 'DONE', report }, NOW);
}

/** A gate a job's request waits behind until it is opened — or until the request is aborted, as the API's would be. */
export function gate() {
  let open;
  const opened = new Promise((r) => (open = r));
  const wait = (signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('Request was aborted.'));
      signal?.addEventListener('abort', () => reject(new Error('Request was aborted.')), { once: true });
      opened.then(resolve);
    });
  return { open, wait };
}

/** What the API would refuse: a field or a role it does not know, a call to a tool the request does not hold, a call left unanswered, a result nothing called for. */
function takes(params) {
  const tools = new Set(params.tools.map((t) => t.name));
  const turns = [];
  for (const m of params.messages) {
    assert.ok(['user', 'assistant', 'system'].includes(m.role), `a role the API knows: ${m.role}`);
    if (m.role === 'system') continue;
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    if (turns.at(-1)?.role === m.role) turns.at(-1).blocks.push(...blocks);
    else turns.push({ role: m.role, blocks: [...blocks] });
  }
  assert.equal(turns[0].role, 'user', 'the first turn is the user');
  for (const [i, t] of turns.entries()) {
    for (const used of t.role === 'assistant' ? t.blocks.filter((b) => b.type === 'tool_use') : []) {
      assert.ok(tools.has(used.name), `${used.name} is a tool of the request`);
      assert.ok(turns[i + 1]?.blocks.some((b) => b.type === 'tool_result' && b.tool_use_id === used.id), `${used.id} is answered in the next turn`);
    }
    for (const result of t.role === 'user' ? t.blocks.filter((b) => b.type === 'tool_result') : []) {
      assert.ok(turns[i - 1]?.blocks.some((b) => b.type === 'tool_use' && b.id === result.tool_use_id), `${result.tool_use_id} answers a call in the turn before`);
    }
  }
}

/**
 * A chat over a stand-in for the API that checks each request as the API would. The chat's requests are answered from
 * `chat`, in order — a reply, or a function of the request that gives one. A job's request — told by its brief's first
 * line — runs the next step of `jobs[id]`: a function of `{ db, id, signal, params }` that does what the job would with
 * that request (finish, ask, wait at a gate) and may give the reply; with no step left the job ends its turn.
 * What comes back: the session, every request seen (`asked` the chat's, `ran` the jobs' as `{ id, params }`), what the
 * screen was told (`watched`), and `answers(n)` — the tool results in the chat's nth request, by call id.
 */
export function chatWith(db, { chat, jobs = {}, background = true, ask = null, cwd = '/' }) {
  const asked = [];
  const ran = [];
  const watched = [];
  const send = async (params, { signal } = {}) => {
    takes(params);
    const first = params.messages[0]?.content?.[0]?.text ?? '';
    const id = Number(/^# Job j(\d+)/.exec(first)?.[1]);
    if (!id) {
      asked.push(structuredClone(params));
      const next = chat.shift();
      assert.ok(next, 'nothing left to answer the chat with');
      return typeof next === 'function' ? next(asked.at(-1)) : next;
    }
    ran.push({ id, params: structuredClone(params) });
    const step = jobs[id]?.shift();
    return (await step?.({ db, id, signal, params })) ?? says(`j${id} ends its turn`);
  };
  const session = createChat(db, { model: 'opus', effort: 'high', cwd, send, background, ask, watch: (e) => watched.push(e), now: () => NOW });
  session.start('startup');
  const answers = (n) => Object.fromEntries(asked[n].messages.at(-1).content.filter((b) => b.type === 'tool_result').map((b) => [b.tool_use_id, b]));
  return { session, asked, ran, watched, answers };
}
