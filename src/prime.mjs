import { homedir } from 'node:os';
import { askLines, noLongerAsked, ruleLines, rulesMark } from './card.mjs';
import { getMeta } from './db.mjs';
import { paths } from './paths.mjs';
import { isScratch, listProjects, SCRATCH_DAYS } from './projects.mjs';
import { adoptDue } from './dream.mjs';
import { filingState, memoryModel } from './ledger.mjs';
import { ago, clip, estimateTokens } from './text.mjs';

const LINE_MAX = 120;
const NAME_MAX = 60;
const MAX_PROJECTS = 12;
const MAX_LEFT_OFF = 3;
/** Where a project was left is news for two weeks; after that it is its card's last line, and search's. */
const LEFT_OFF_DAYS = 14;
const MAX_CONFIRM = 3;
/** The ceiling, in tokens, of everything in the block but the rules. */
const PRIME_BUDGET = 600;
const SCRIBE_FAILURES_TO_WARN = 3;

// Only a whole leading directory: /Users/sumo2 is not inside /Users/sumo.
const tilde = (path) => (path === homedir() || path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path);

/**
 * The block every session starts with. It is generated, never hand-kept. Of memory it carries the rules — every one
 * in force, everywhere and in the project the session works in, whole — and what is held for the user; then where
 * things stand: the workflows by name, the projects, where each was left, the open jobs. Facts are not in it: they
 * are looked up when a question would otherwise be asked.
 *
 * The rules are never cut and never left out: half a rule can say its opposite, and a scope holds RULES_MAX at most.
 * `budget` is the ceiling, in tokens, of everything else; what of that does not fit is left out and counted in the
 * block, never cut in silence.
 */
export function prime(db, { budget, project = null, session = null, now = new Date().toISOString() } = {}) {
  // A budget that is not a number would hold nothing back: the default stands in for it.
  const limit = Number.isInteger(budget) && budget > 0 ? budget : PRIME_BUDGET;
  const machine = getMeta(db, 'machine');
  const open = `<sumo-memory${machine ? ` machine="${machine}"` : ''}>`;
  const close = '</sumo-memory>';

  const rules = rulesOf(db, { project, session, now });
  const sections = [workflows(db), projectsLine(db, project), leftOff(db, now), jobs(db, now), toConfirm(db, { project, session, now }), warnings(db)];
  // Where the work with no project goes is said every time, and is not something remembered.
  const remembered = rules.length + sections.flat().length;
  sections.splice(2, 0, scratchLine());
  const fixed = sections.flat();
  const wrap = (body) => [open, ...rules, ...body, close].join('\n');
  const fits = (body) => estimateTokens([open, ...body, close].join('\n')) <= limit;
  if (fits(fixed)) return wrap(remembered === 0 ? ['Nothing remembered yet. It fills in as the user talks.', ...fixed] : fixed);

  // What is left out for room is counted in the block: never a silent cut. What is time-sensitive is kept first —
  // warnings, what to ask, the jobs — and the lists last.
  const more = (left) => `(${left} line${left === 1 ? '' : 's'} left out for room: sumo prime --budget ${limit * 4} shows them)`;
  const wanted = sections.slice().reverse().flat();
  const kept = [];
  // Room for the count is set aside at its longest, so saying it can never push the block over.
  for (const text of wanted) if (fits([...kept, text, more(wanted.length)])) kept.push(text);
  return wrap([...kept, more(wanted.length - kept.length)]);
}

/**
 * The rules a session starts with: those that hold everywhere, then those of the project it works in, each under its
 * heading. A conversation given a project's rules here is marked so (`rulesMark`), and its card does not repeat them.
 */
function rulesOf(db, { project, session, now }) {
  const everywhere = ruleLines(db, 'global', now);
  const here = project ? ruleLines(db, `project:${project}`, now) : [];
  if (project && session) db.prepare('INSERT OR REPLACE INTO session_injections (session_id, slug, ts) VALUES (?, ?, ?)').run(session, rulesMark(project), now);
  return [
    ...(everywhere.length > 0 ? ['Rules — how the user wants things done; they hold in every reply:', ...everywhere] : []),
    ...(here.length > 0 ? [`Rules for ${project}:`, ...here] : []),
  ];
}

function workflows(db) {
  const rows = db.prepare(`SELECT * FROM memories WHERE scope = 'global' AND state = 'active' AND type = 'procedure' ORDER BY hits DESC, id DESC LIMIT 10`).all();
  if (rows.length === 0) return [];
  // Named, not quoted in full: sumo show has the rest. A workflow is steps to follow when its moment comes, not a rule to hold in mind.
  return [`Workflows — before doing what one covers, run sumo show <id> and follow it: ${rows.map((m) => `m${m.id} "${clip(m.title, NAME_MAX)}"${m.cue ? ` — when: ${clip(m.cue, NAME_MAX)}` : ''}`).join(' · ')}`];
}

function projectsLine(db, here = null) {
  const all = listProjects(db).filter((p) => !isScratch(p));
  if (all.length === 0) return [];
  const shown = all.slice(0, MAX_PROJECTS).map((p) => `${p.slug} (${tilde(p.path)})`);
  const more = all.length > MAX_PROJECTS ? ` · +${all.length - MAX_PROJECTS} more: sumo project list` : '';
  // The project the session started in is said as the one it works in: told only the list and where work with no
  // project goes, a model once took a turn that named none for scratch's, in a chat started inside the project.
  const at = here ? all.find((p) => p.slug === here) : null;
  return [`Projects: ${shown.join(' · ')}${more}`, ...(at ? [`Working in: ${at.slug} (${tilde(at.path)}) — this session started there; the work is there unless the user names another`] : [])];
}

function scratchLine() {
  return [`Scratch: ${tilde(paths().scratch)} — work that belongs to no project goes here, a folder per chore; one idle ${SCRATCH_DAYS} days is deleted`];
}

function leftOff(db, now) {
  const since = new Date(Date.parse(now) - LEFT_OFF_DAYS * 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT c.* FROM checkpoints c
       JOIN (SELECT project, MAX(id) AS id FROM checkpoints GROUP BY project) latest ON latest.id = c.id
       JOIN projects p ON p.slug = c.project AND p.status = 'active'
       WHERE c.ts >= ?
       ORDER BY c.ts DESC LIMIT ?`,
    )
    .all(since, MAX_LEFT_OFF);
  return rows.map((c) => clip(`Left off: ${c.project} — ${c.done}${c.next_step ? ` → next: ${c.next_step}` : ''} (${ago(c.ts, now)})`, LINE_MAX * 2));
}

function jobs(db, now) {
  const rows = db.prepare(`SELECT * FROM jobs WHERE status IN ('running', 'needs_input') ORDER BY updated_at DESC LIMIT 5`).all();
  return rows.map((j) => `Job j${j.id} ${j.project} "${clip(j.title, 60)}" ${j.queued ? 'QUEUED' : j.status.toUpperCase()} (${ago(j.updated_at, now)}) → sumo job show ${j.id}`);
}

/**
 * What to put to the user at the start: the memories held for them (`askLines`) — about everything and about this
 * session's project, each for two weeks. One about another project is asked with that project's card, when it comes up.
 */
function toConfirm(db, { project = null, session = null, now }) {
  const scopes = ['global', ...(project ? [`project:${project}`] : [])];
  const asked = askLines(db, { scopes, now, held: MAX_CONFIRM, session });
  // What stopped being asked is said, counted, in one line: unasked and unsaid, it waited on a page nobody was sent to.
  const held = noLongerAsked(db, { scopes, now });
  return held > 0 ? [...asked, `No longer asked, waiting on the memory page (sumo memory): ${held} held memor${held === 1 ? 'y' : 'ies'}`] : asked;
}

function warnings(db) {
  const out = [];
  // A home that waits to be adopted: the chat tells the user as it opens, so the model is told what is so, not to say it.
  if (adoptDue(db)) out.push('Memory from an earlier sumo waits to be adopted (the user has been told): sumo memory adopt is theirs to run. Until then more rules may be in force than are loaded here, and facts are unsorted.');
  // AGENTS.md says a background writer files what the user says; with it off, nothing does unless the model is told.
  if (memoryModel(db) === 'off') {
    out.push('The memory pass is off (memory.model): save what the user plainly states to last, as it is said, with sumo add rule|fact.');
  }
  // As the ledger counts them, which is what the status says: failures kept under an extractor since changed are not this one's.
  const filing = filingState(db);
  const failures = filing.failures;
  if (failures >= SCRIBE_FAILURES_TO_WARN) out.push(`Warning: the background memory writer has failed ${failures} times in a row — nothing new is being remembered. Tell the user; sumo memory status shows why.`);
  // Paused for another reason — most of what it filed thrown out — nothing new is filed either, and it is said as plainly.
  else if (filing.paused) out.push(`Warning: the memory pass has stopped filing by itself — ${filing.reason}. Tell the user.`);
  const backup = getMeta(db, 'backup.failed');
  if (backup) out.push(`Warning: the weekly backup could not be written (${backup}). Tell the user; sumo backup tries again.`);
  return out;
}
