import { aliasesOf, getProject, isScratch, ordinary, scratchRules } from './projects.mjs';
import { adoptDue } from './dream.mjs';
import { capOf, markHits, retiresAsked, RULES_MAX, search, UsageError, waitsToReplace } from './memory.mjs';
import { ago, clip, estimateTokens } from './text.mjs';

const CARD_BUDGET_TOKENS = 200;
const LINE_MAX = 110;

/** Lower number = kept first when the card has to shrink. Scanned facts are ranked by their key. */
const SCAN_PRIORITY = { instructions: 1, stack: 2, commands: 3, index: 7, workspaces: 9, gaps: 9, ci: 10, about: 11 };
const PRIORITY = { last: 5, workflow: 6 };

/** How long a held memory is put to the user; after that it waits on the memory page. */
const HELD_ASKED_DAYS = 14;
/** The longest a held memory's words, and the words it was drawn from, may be and still be quoted in its question. */
const ASK_BODY_MAX = 200;
const ASK_QUOTE_MAX = 160;

/** The memory a held one would take the place of on a yes, when that still stands. */
const replacedBy = (db, m) => (m.held_for === 'own' ? waitsToReplace(db, m.id) : null);

/**
 * What to put to the user about these scopes: memories newer than two weeks that are held for them. Nothing is held
 * as a guess — what the memory pass cannot tie to the user's own words is dropped — so each waits for a reason, and
 * is asked as what its yes does: a trap from a job that read the web or an MCP server (is it right?); a save from the
 * model's shell that is not shown to be their words (keep it?); a statement the pass filed on a matter one of their
 * own memories settles (replace that one with this? — both shown); a memory whose scope is full of their own (which
 * one goes?). One the pass filed is shown with the words it was drawn from. The session-start block asks about
 * everything and the session's own project; a project's card asks about that project, wherever the session started.
 */
export function askLines(db, { scopes, now, held: maxHeld, session = null }) {
  const marks = scopes.map(() => '?').join(', ');
  const since = new Date(Date.parse(now) - HELD_ASKED_DAYS * 86_400_000).toISOString();
  const held = db.prepare(`SELECT * FROM memories WHERE state = 'unconfirmed' AND held_for IS NOT NULL AND scope IN (${marks}) AND created_at >= ? ORDER BY id LIMIT ?`).all(...scopes, since, maxHeld);
  // Shown whole or named: a memory too long for its line is read with sumo show, never by its first half.
  const said = (m) => {
    const text = m.type === 'procedure' ? `workflow "${m.title}"` : m.body.replace(/\s+/g, ' ').trim();
    return text.length <= ASK_BODY_MAX ? `"${text}"` : `m${m.id}, a ${m.type === 'procedure' ? 'workflow' : m.type} too long for this line: sumo show m${m.id}`;
  };
  const theirWords = (m) => (!m.source_quote ? '' : m.source_quote.length <= ASK_QUOTE_MAX ? ` — they said: "${m.source_quote}"` : ` — their words: sumo show m${m.id}`);
  const question = (m) => {
    const old = replacedBy(db, m);
    if (old) return `replace m${old.id} ${said(old)} with ${said(m)}?${theirWords(m)}`;
    if (m.held_for === 'full') return `${said(m)} waits: ${m.scope === 'global' ? 'global memory' : m.scope.slice('project:'.length)} holds ${capOf(m.type)}, each one theirs — which one goes (sumo forget <id>)?${theirWords(m)}`;
    if (m.held_for === 'outside') return `is this right? ${said(m)}`;
    if (m.held_for === 'shell') return `saved by the model, and not shown to be their words — keep it? ${said(m)}`;
    return `keep this? ${said(m)}${theirWords(m)}`;
  };
  const out = held.map((m) => `Ask the user (then sumo confirm|reject m${m.id}): ${question(m)}`);
  // What the model's shell asked to do to a memory of the user's own, where no screen could ask (another harness's
  // shell): put to them here, with the command the chat then runs — which its panel asks them about.
  const requests = retiresAsked(db, now).filter((r) => scopes.includes(r.memory.scope));
  for (const r of requests) out.push(`Ask the user: ${r.command.replace(/^sumo /, '')} ${said(r.memory).startsWith('"') ? said(r.memory) : `(its words: sumo show m${r.id})`}? — if they say yes: ${r.command}`);
  // Asked in this conversation: a yes typed in it may answer (`asked:m12` beside the cards it was shown).
  // Written here, not through sessions.mjs, which reads this file: the same row `markInjected` writes.
  if (session) {
    const mark = db.prepare('INSERT OR REPLACE INTO session_injections (session_id, slug, ts) VALUES (?, ?, ?)');
    for (const m of held) mark.run(session, `asked:m${m.id}`, now);
  }
  return out;
}

/**
 * How many memories `askLines` no longer asks about in these scopes and nobody has settled: held for the user for
 * more than two weeks. They wait on the memory page; leaving the block without a word, they waited there unseen.
 */
export function noLongerAsked(db, { scopes, now }) {
  const marks = scopes.map(() => '?').join(', ');
  const since = new Date(Date.parse(now) - HELD_ASKED_DAYS * 86_400_000).toISOString();
  return db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE state = 'unconfirmed' AND held_for IS NOT NULL AND scope IN (${marks}) AND created_at < ?`).get(...scopes, since).n;
}

/**
 * A scope's rules as a session or a job is handed them: every one in force, whole, pinned first. A rule is never cut
 * and never left out for room — half a rule can say its opposite, and a scope holds RULES_MAX at most. Loaded for the
 * first time, a rule is counted once as shown: a derived rule no session ever loaded is the first put away when its
 * scope is full.
 *
 * That cap does not hold on a home that waits to be adopted: forty-five old preferences are forty-five rules until
 * the user has sorted them. There the cap is held here instead — the pinned, then those said or loaded last, RULES_MAX
 * of them, each whole — and the rest are counted in one line that names what sorts them. Never a rule clipped.
 */
export function ruleLines(db, scope, now) {
  const waits = adoptDue(db);
  const all = db.prepare(`SELECT * FROM memories WHERE scope = ? AND state = 'active' AND type = 'rule' ORDER BY pinned DESC, ${waits ? 'COALESCE(last_hit_at, created_at) DESC, id DESC' : 'id'}`).all(scope);
  const rows = waits ? all.slice(0, RULES_MAX) : all;
  if (rows.length > 0) db.prepare(`UPDATE memories SET hits = 1, last_hit_at = ? WHERE hits = 0 AND id IN (${rows.map(() => '?').join(', ')})`).run(now, ...rows.map((m) => m.id));
  const rest = all.length - rows.length;
  return [
    ...rows.map((m) => `- m${m.id} ${m.body.replace(/\s+/g, ' ').trim()}`),
    ...(rest > 0 ? [`(${rest} more rule${rest === 1 ? ' is' : 's are'} in force here and not loaded: ${all.length} are held, over the ${RULES_MAX} a scope holds, until sumo memory adopt has sorted them)`] : []),
  ];
}

/** What a job's brief may spend on the project's facts, in tokens, and how many words of its task a fact must share. */
const BRIEF_FACTS_BUDGET = 150;
const BRIEF_FACTS_SHARED = 2;

/**
 * The project's facts a job is handed with its brief: those its task's own words call up — the one search, unasked —
 * a line each with its id, the best first, within a small budget; then one line saying how many more the project has
 * and how the job reaches them. A job has nobody to ask and is not told to search, so a trap an earlier job met would
 * otherwise wait unseen until it was put away for its age: code looks on its behalf. What is handed over counts as
 * used. The chat's block carries no fact: there the question that would be asked is what looks one up.
 */
export function briefFacts(db, slug, text, now) {
  const scope = `project:${slug}`;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE scope = ? AND type = 'fact' AND state = 'active' AND scan_key IS NULL`).get(scope).n;
  if (total === 0) return [];
  let found = [];
  try {
    found = search(db, text, { project: slug, minShared: BRIEF_FACTS_SHARED, limit: 12, now, record: false }).results.filter((m) => m.scope === scope && m.scan_key === null);
  } catch (cause) {
    // A task with no word to search by calls nothing up.
    if (!(cause instanceof UsageError)) throw cause;
  }
  const shown = [];
  let used = 0;
  for (const m of found) {
    const text = `fact m${m.id}: ${m.body.replace(/\s+/g, ' ').trim()}`;
    if ((used += estimateTokens(text) + 1) > BRIEF_FACTS_BUDGET) break;
    shown.push({ id: m.id, text });
  }
  markHits(db, shown.map((f) => f.id), now);
  const rest = total - shown.length;
  return [...shown.map((f) => f.text), ...(rest > 0 ? [`(${rest} ${shown.length > 0 ? 'more ' : ''}fact${rest === 1 ? '' : 's'} about ${slug}: search_memory finds them)`] : [])];
}

/** Written on a conversation whose block carried a project's rules (`rules:<slug>`): its card does not say them again. */
export const rulesMark = (slug) => `rules:${slug}`;

/** The most a card asks: room is kept for what the project is. */
const CARD_HELD = 2;

/**
 * What an agent needs the moment a project comes up: the project's rules, every one and whole, then what the project
 * is — what was read off its files, where it was left, its workflows — under a hard budget. To fit, whole lines of
 * that second part are left out, and counted, so the card says how much it is not showing; what was read off disk,
 * and where the project was left, is clipped with a visible ellipsis. The project's facts are not here: they are
 * looked up when a question would otherwise be asked, and a job is handed those its task calls up (`briefFacts`). A conversation whose block already carried the rules (it
 * started in the project) is not told them twice.
 */
export function card(db, nameOrAlias, { budget = CARD_BUDGET_TOKENS, now = new Date().toISOString(), asks = false, session = null } = {}) {
  const project = getProject(db, nameOrAlias);
  // Scratch has no memory to show: its card is how it is used.
  if (isScratch(project)) return [`<project ${project.slug}> ${project.path}`, ...scratchRules(), '</project>'].join('\n');
  const scope = `project:${project.slug}`;
  const rows = db.prepare(`SELECT * FROM memories WHERE scope = ? AND state = 'active' AND (scan_key IS NOT NULL OR type = 'procedure') ORDER BY pinned DESC, id DESC`).all(scope);
  const told = session !== null && db.prepare('SELECT 1 FROM session_injections WHERE session_id = ? AND slug = ?').get(session, rulesMark(project.slug)) !== undefined;
  const rules = told ? [] : ruleLines(db, scope, now);

  const candidates = [];
  let order = 0;
  const offer = (priority, text) => candidates.push({ priority, order: order++, text: clip(text, LINE_MAX) });

  // Asked of the user, so only where the user is: first, and whole — clipped, a question would lose what it asks.
  // A job's brief and `sumo project show` leave them out.
  if (asks) for (const text of askLines(db, { scopes: [scope], now, held: CARD_HELD, session })) candidates.push({ priority: 0, order: order++, text });

  for (const m of rows.filter((r) => r.scan_key)) offer(SCAN_PRIORITY[m.scan_key] ?? 11, m.body);

  const last = db.prepare('SELECT * FROM checkpoints WHERE project = ? ORDER BY ts DESC, id DESC LIMIT 1').get(project.slug);
  if (last) offer(PRIORITY.last, `last (${ago(last.ts, now)}): ${last.done}${last.next_step ? ` → next: ${last.next_step}` : ''}`);

  for (const m of rows.filter((r) => r.type === 'procedure')) offer(PRIORITY.workflow, `workflow m${m.id}: "${m.title}"${m.cue ? ` (when: ${m.cue})` : ''} — follow it: sumo show m${m.id}`);

  // A name that is an ordinary word is never read from a sentence (`detect`): said, so nobody waits for it to bring the card.
  const aliases = aliasesOf(db, project.slug);
  const [plain, names] = [aliases.filter(ordinary), aliases.filter((a) => !ordinary(a))];
  const header = `<project ${project.slug}${project.status === 'archived' ? ' (archived)' : ''}> ${project.path}${names.length ? ` · also called: ${names.join(', ')}` : ''}${plain.length ? ` · only with --project, too ordinary a word to mean it in a sentence: ${plain.join(', ')}` : ''}`;
  const footer = '</project>';
  const more = (n) => `(+${n} more line${n === 1 ? '' : 's'} left out for room)`;

  // The rules stand outside the budget: it is for what the project is.
  let used = estimateTokens(`${header}\n${footer}`);
  const kept = [];
  const byPriority = [...candidates].sort((a, b) => a.priority - b.priority || a.order - b.order);
  // Reserve room for the "+N more" line up front, so adding it can never push the card over.
  const reserve = estimateTokens(more(99)) + 1;
  for (const line of byPriority) {
    const cost = estimateTokens(line.text) + 1;
    if (used + cost > budget - reserve) continue;
    used += cost;
    kept.push(line);
  }

  const dropped = candidates.length - kept.length;
  const body = kept.sort((a, b) => a.priority - b.priority || a.order - b.order).map((l) => l.text);
  return [header, ...(rules.length > 0 ? ['rules — they hold for all work here:', ...rules] : []), ...body, ...(dropped > 0 ? [more(dropped)] : []), footer].join('\n');
}
