#!/usr/bin/env node
// A live measurement, not a test: the last jobs of your own home put to the router again, as it is now, to see where
// work lands — the routes that were stored beside the routes it gives today. Your home is only read: the database is
// copied into a throwaway one, and each job's task comes from its brief. Every job is sorted as a first attempt (a
// retry or a reviewer's target is left out of it), by one paid call to the sorting model: a few cents for forty.
//   set -a; source ~/.sumo-agents/eval.env; set +a
//   node probes/route-replay.mjs --stored            → what was stored, counted: no call, nothing spent
//   node probes/route-replay.mjs                     → the last 40 jobs, by the router's rule (no scorecard)
//   node probes/route-replay.mjs --card              → with your scorecard (sumo scorecard write makes one)
//   node probes/route-replay.mjs --card <file>       → with that scorecard file
//   node probes/route-replay.mjs --jobs 60 --sorter sonnet
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { leaveNothing } from './throwaway.mjs';

/** The task as it was given to `sumo job new`, out of the brief written around it: from "## The task" to how to work. */
export function taskOf(brief) {
  const from = brief.indexOf('\n## The task\n');
  if (from === -1) return '';
  const rest = brief.slice(from + '\n## The task\n'.length);
  const end = rest.search(/^## How (?:this kind of work is done here|to work)$/m);
  return (end === -1 ? rest : rest.slice(0, end)).trim();
}

/** Routes counted, the most taken first: `opus/high 22 (55%)`. */
export function tally(routes) {
  const counts = new Map();
  for (const route of routes) counts.set(route, (counts.get(route) ?? 0) + 1);
  return [...counts].sort(([a, n], [b, m]) => m - n || (a < b ? -1 : 1)).map(([route, n]) => `${route} ${n} (${Math.round((n / routes.length) * 100)}%)`);
}

async function main(argv) {
  const value = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
  const count = Number(value('jobs') ?? 40);
  if (!(Number.isInteger(count) && count > 0)) throw new Error('--jobs needs a whole number above zero');
  const { paths } = await import('../src/paths.mjs');
  const real = paths();
  if (!existsSync(real.db)) throw new Error(`no database at ${real.db}: run sumo setup`);
  const source = new DatabaseSync(real.db, { readOnly: true });
  const jobs = source.prepare('SELECT id, project, title, agent, model, effort FROM jobs WHERE model IS NOT NULL ORDER BY id DESC LIMIT ?').all(count).reverse();
  if (jobs.length === 0) throw new Error('no job with a route in this home');
  const stored = jobs.map((j) => `${j.model}/${j.effort}`);
  console.log(`stored, the last ${jobs.length} jobs with a route (j${jobs[0].id}–j${jobs.at(-1).id}):\n  ${tally(stored).join('\n  ')}`);
  if (argv.includes('--stored')) return source.close();

  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-route-replay-'));
  const home = join(root, 'home');
  mkdirSync(home);
  // A copy taken through SQLite, so what the WAL holds is in it too.
  source.exec(`VACUUM INTO '${join(home, 'memory.db').replaceAll("'", "''")}'`);
  source.close();
  process.env.SUMO_AGENTS_HOME = home;
  delete process.env.SUMO_AGENTS_MODEL_CMD;
  try {
    const card = argv.includes('--card') ? (value('card')?.startsWith('--') || value('card') === undefined ? real.scorecard : value('card')) : null;
    if (card && !existsSync(card)) throw new Error(`no scorecard at ${card}: sumo scorecard write makes one`);
    if (card) copyFileSync(card, join(home, 'scorecard.json'));
    const { openDb, setMeta } = await import('../src/db.mjs');
    const { getProject } = await import('../src/projects.mjs');
    const { chooseRoute, sortingModel } = await import('../src/route.mjs');
    const db = openDb();
    try {
      if (value('sorter')) setMeta(db, 'config.route.model', value('sorter'));
      console.log(`\nsorted again by ${sortingModel(db) ?? 'no model: none is on'}, ${card ? `with the scorecard at ${card}` : 'by the rule: no scorecard'}\n`);
      const now = [];
      for (const job of jobs) {
        const brief = join(real.jobs, String(job.id), 'brief.md');
        const project = getProject(db, job.project);
        if (!project || !existsSync(brief)) {
          console.log(`  j${job.id} left out: ${project ? 'its brief is gone' : `project ${job.project} is gone`}`);
          continue;
        }
        const was = `${job.model}/${job.effort}`;
        try {
          const route = await chooseRoute(db, { agent: job.agent, project, title: job.title, task: taskOf(readFileSync(brief, 'utf8')) });
          now.push(`${route.model}/${route.effort}`);
          console.log(`  j${job.id} ${job.agent.padEnd(8)} ${was.padEnd(13)} → ${now.at(-1).padEnd(13)} ${job.title}\n      ${route.reason}`);
        } catch (cause) {
          console.log(`  j${job.id} ${job.agent.padEnd(8)} ${was.padEnd(13)} → no route: ${cause.message}`);
        }
      }
      const spent = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS usd FROM model_runs WHERE kind = 'route'`).get();
      console.log(`\nnow, ${now.length} of them:\n  ${tally(now).join('\n  ')}\n\n${spent.n} sortings, $${spent.usd.toFixed(4)}`);
    } finally {
      db.close();
    }
  } finally {
    leaveNothing(root);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
