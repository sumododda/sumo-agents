#!/usr/bin/env node
// The job graph and the chat's own job tool, live, through the real chat (piped: jobs run under their delegate call). Two
// turns in a throwaway home with a tiny git project: two delegate calls in one reply, the second `after` the first; then
// a job that asks a question the repository settles, which the chat's model is to answer itself with the job tool.
// What it prints is for a person to read: the chat as it went, every job with its state and what it waited for, each
// job's questions and answers with whose each answer is, and what it cost. Nothing is left behind.
//   set -a; source ~/.sumo-agents/eval.env; set +a; node probes/job-graph.mjs            → on sonnet (a few cents to a few tens)
//   node probes/job-graph.mjs --dry                                                       → the project and the two turns, no request made
// First run live Dec 9 2026: the scout, run again on the answer, asked the same question — its brief did not say it had been
// answered. It now does (`brief`, src/jobs.mjs), and the same question come back is the user's (`repeat`).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { leaveNothing } from './throwaway.mjs';

const dry = process.argv.includes('--dry');
const root = mkdtempSync(join(tmpdir(), 'sumo-agents-job-graph-'));
const home = join(root, 'home');
const project = join(root, 'greet');
// The probe's own shell, without a stand-in for the router: the runs are the real ones.
const env = { ...process.env, SUMO_AGENTS_HOME: home };
delete env.SUMO_AGENTS_MODEL_CMD;
const sumo = (args, options = {}) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'bin', 'sumo.mjs'), ...args], { env, encoding: 'utf8', ...options });
const git = (...args) => spawnSync('git', ['-C', project, '-c', 'user.email=probe@example.com', '-c', 'user.name=probe', ...args], { encoding: 'utf8' });

// Every job is given its model by name, so no router is needed to make one.
const TURNS = [
  'In the project greet, with model sonnet and effort low on every delegate call: in ONE reply make two delegate calls. ' +
    'First a worker, key "greet": create greet.mjs exporting greet(name), which returns `hello, <name>`, and greet.test.mjs testing it with node:test; its check is `npm test`. ' +
    'Second a scout with after ["greet"]: read greet.mjs and report the names it exports. Then tell me what each of the two reported.',
  'Delegate one scout to greet, model sonnet, effort low, whose task says: "Before you look at anything, use your ask tool to ask which package manager this project uses; then report the answer you were given." ' +
    'When it asks, look in the repository yourself; if the repository settles it, answer it with the job tool and tell me what you answered and what you looked at.',
];

try {
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), `${JSON.stringify({ name: 'greet', type: 'module', packageManager: 'npm@11.0.0', scripts: { test: 'node --test' } }, null, 2)}\n`);
  writeFileSync(join(project, 'package-lock.json'), `${JSON.stringify({ name: 'greet', lockfileVersion: 3, requires: true, packages: { '': { name: 'greet' } } }, null, 2)}\n`);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  const added = sumo(['project', 'add', project, '--slug', 'greet']);
  if (added.status !== 0) throw new Error(`could not add the project: ${added.stderr}`);
  if (dry) {
    console.log(`${project}: ${git('log', '--oneline').stdout.trim()}\n${sumo(['project', 'list']).stdout}`);
    for (const [i, turn] of TURNS.entries()) console.log(`turn ${i + 1}: ${turn}\n`);
    console.log('--dry: no request was made');
  } else {
    const started = Date.now();
    const chat = sumo(['chat', '--model', 'sonnet', '--effort', 'medium'], { input: `${TURNS.join('\n')}\n`, cwd: project, stdio: ['pipe', 'inherit', 'inherit'] });
    console.log(`\n— the chat ended with ${chat.status} after ${((Date.now() - started) / 1000).toFixed(0)} s —\n`);
    console.log(sumo(['job', 'list', '--all']).stdout);
    for (let id = 1; existsSync(join(home, 'jobs', String(id))); id++) {
      console.log(sumo(['job', 'show', String(id)]).stdout.split('\n').slice(0, 6).join('\n'));
      const qa = join(home, 'jobs', String(id), 'qa.md');
      if (existsSync(qa)) console.log(`its questions and answers:\n${readFileSync(qa, 'utf8')}`);
    }
    console.log(sumo(['cost']).stdout);
    console.log('To look for: j2 listed after j1 and started only once j1 was DONE, with j1\'s report in its brief; the third job\'s answer headed "from the chat\'s model", and no turn of the user\'s holding it.');
  }
} finally {
  leaveNothing(root);
}
