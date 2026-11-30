import { getMeta, setMeta } from './db.mjs';
import { aliasesOf, getProject, isScratch, ordinary, scratchRules } from './projects.mjs';
import { retiresAsked } from './memory.mjs';
import { ago, clip, estimateTokens, localDay } from './text.mjs';

const CARD_BUDGET_TOKENS = 200;
const LINE_MAX = 110;
/** The longest a memory's line may be and still be shown: it is shown whole, and one rule is never most of a card. */
const WHOLE_MAX = 160;
/** A memory this new comes first among its kind: said this week or last, it has had no time to be used. */
const NEW_DAYS = 14;

/** Lower number = kept first when the card has to shrink. Scanned facts are ranked by their key. */
const SCAN_PRIORITY = { instructions: 1, stack: 2, commands: 3, index: 7, workspaces: 9, gaps: 9, ci: 10, about: 11 };
const PRIORITY = { rule: 4, last: 5, gotcha: 6, workflow: 6, fact: 8 };

/** How long a held memory is put to the user; after that it waits on the memory page. */
const HELD_ASKED_DAYS = 14;
/** How many times a notice is put to the user — a session's block, or a card — before it is left to the memory page. */
const NOTICE_ASKED_TIMES = 3;
const askedKey = (id) => `notice.asked.${id}`;
const ASK_LINE_MAX = 120;
/** The longest a held memory's words may be and still be quoted in its question. */
const ASK_BODY_MAX = 120;
/** The question put, by why the memory is held: read from outside, or saved from the model's shell without the user's words. */
const HELD_ASKS = { outside: 'is this right?', shell: 'they never typed this — keep it?' };

/**
 * What to put to the user about these scopes: memories newer than two weeks that are held for them — because the
 * conversation they came from read the web or an MCP server, or because the model saved from its shell what the user
 * never typed; nothing else is held: what the memory pass cannot tie to the user's own words is dropped, not queued
 * as a guess — and notices whose two memories both still stand (superseding
 * or forgetting either settles one), two that cannot both be true first: a look-alike the user left standing because
 * both hold must not keep a clash out of view. The session-start block asks about everything and the session's own project; a
 * project's card asks about that project, wherever the session was started.
 *
 * A notice is asked as a held memory is: for two weeks from the day it was raised, and on NOTICE_ASKED_TIMES days at
 * most — the days are kept here (`notice.asked.<id>`). After that it waits on the memory page: eleven of them
 * once cost every session two lines of its block, and the same clash was asked session after session, unanswered.
 */
export function askLines(db, { scopes, beside = [], now, held: maxHeld, notices: maxNotices, session = null }) {
  const marks = scopes.map(() => '?').join(', ');
  // A notice may pair a memory of these scopes with one of `beside` — a project's rule and one that holds everywhere,
  // asked with the project's card: with only the project's own pairs asked there, a session started elsewhere never heard of it.
  const pairs = noticePairs(scopes, beside);
  const since = new Date(Date.parse(now) - HELD_ASKED_DAYS * 86_400_000).toISOString();
  const held = db.prepare(`SELECT * FROM memories WHERE state = 'unconfirmed' AND held_for IS NOT NULL AND scope IN (${marks}) AND created_at >= ? ORDER BY id LIMIT ?`).all(...scopes, since, maxHeld);
  // Shown whole or named: a guess too long for its line is read with sumo show, never by its first half.
  const said = (m) => {
    const text = m.type === 'procedure' ? `workflow "${m.title}"` : m.body.replace(/\s+/g, ' ').trim();
    // What a job or a page brought is quoted as it always was; what the model's shell holds is the kind that crowds a block.
    if (m.held_for === 'outside') return `"${clip(text, ASK_LINE_MAX)}"`;
    return text.length <= ASK_BODY_MAX ? `"${text}"` : `m${m.id}, a ${m.type === 'procedure' ? 'workflow' : m.type} too long for this line: sumo show m${m.id}`;
  };
  const out = held.map((m) => `Ask the user (then sumo confirm|reject m${m.id}): ${HELD_ASKS[m.held_for] ?? HELD_ASKS.outside} ${said(m)}`);
  // What the model's shell asked to do to a memory of the user's own, where no screen could ask (Claude Code): put
  // to them here, with the command their yes lets through.
  const requests = retiresAsked(db, now).filter((r) => scopes.includes(r.memory.scope));
  for (const r of requests) out.push(`Ask the user: ${r.command.replace(/^sumo /, '')} ${said(r.memory).startsWith('"') ? said(r.memory) : `(its words: sumo show m${r.id})`}? — if they say yes: ${r.command}`);
  // Asked in this conversation: a yes typed in it may answer (`asked:m12`, `asked:retire:m12` beside the cards it was shown).
  // Written here, not through sessions.mjs, which reads this file: the same row `markInjected` writes.
  if (session) {
    const mark = db.prepare('INSERT OR REPLACE INTO session_injections (session_id, slug, ts) VALUES (?, ?, ?)');
    for (const m of held) mark.run(session, `asked:m${m.id}`, now);
    for (const r of requests) mark.run(session, `asked:retire:m${r.id}`, now);
  }
  // An asking is a day it was asked on: the block is built again by every /new and every `sumo prime`, and three of
  // those in one morning must not retire a notice nobody answered because nobody saw it. The user's day, not UTC's:
  // an evening that runs past midnight there was two of the three.
  const today = localDay(now);
  const askedOn = (id) => daysAsked(db, id);
  const notices = db
    .prepare(`${pairs.sql} WHERE n.created_at >= ? ORDER BY n.kind = 'contradiction' DESC, n.id`)
    .all(...pairs.params, since)
    .filter((n) => askedOn(n.id).length < NOTICE_ASKED_TIMES || askedOn(n.id).includes(today))
    .slice(0, maxNotices);
  for (const n of notices) {
    if (!askedOn(n.id).includes(today)) setMeta(db, askedKey(n.id), [...askedOn(n.id), today].join(','));
    const verb = n.kind === 'lookalike' ? 'look alike' : 'disagree';
    out.push(`Ask the user: m${n.memory_a} and m${n.memory_b} ${verb} — ${clip(n.note, ASK_LINE_MAX)} (sumo show both; settle with sumo supersede or sumo forget)`);
  }
  return out;
}

const daysAsked = (db, id) => String(getMeta(db, askedKey(id)) ?? '').split(',').filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
/** The notices whose two memories both still stand, one of them in `scopes` and the other there or in `beside`: the query, up to its WHERE, and what it is run with. */
function noticePairs(scopes, beside) {
  const [own, all] = [scopes.map(() => '?').join(', '), [...scopes, ...beside].map(() => '?').join(', ')];
  return {
    sql: `SELECT n.* FROM notices n
       JOIN memories a ON a.id = n.memory_a AND a.state = 'active' AND a.scope IN (${all})
       JOIN memories b ON b.id = n.memory_b AND b.state = 'active' AND b.scope IN (${all}) AND (a.scope IN (${own}) OR b.scope IN (${own}))`,
    params: [...scopes, ...beside, ...scopes, ...beside, ...scopes, ...scopes],
  };
}

/**
 * What `askLines` no longer asks about these scopes and nobody has settled: `{ held, notices }` — memories held for
 * the user for more than two weeks, and notices past their two weeks or their three days. They wait on the memory
 * page; leaving the block without a word, they waited there unseen.
 */
export function noLongerAsked(db, { scopes, now }) {
  const marks = scopes.map(() => '?').join(', ');
  const since = new Date(Date.parse(now) - HELD_ASKED_DAYS * 86_400_000).toISOString();
  const held = db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE state = 'unconfirmed' AND held_for IS NOT NULL AND scope IN (${marks}) AND created_at < ?`).get(...scopes, since).n;
  const pairs = noticePairs(scopes, []);
  const today = localDay(now);
  const notices = db.prepare(pairs.sql).all(...pairs.params).filter((n) => n.created_at < since || (daysAsked(db, n.id).length >= NOTICE_ASKED_TIMES && !daysAsked(db, n.id).includes(today))).length;
  return { held, notices };
}

/** The most a card asks: room is kept for what the project is. */
const CARD_HELD = 2;
const CARD_NOTICES = 1;

/**
 * What an agent needs the moment a project comes up, under a hard budget.
 * To fit, whole lines are left out — and counted, so the card says how much it
 * is not showing. A memory is shown whole or not at all: one too long for a line is named with how to read it
 * (`rule m266 (sumo show m266)`), since a rule cut mid-sentence can say its opposite. What was read off disk, and
 * where the project was left, is clipped with a visible ellipsis.
 *
 * Within a kind, pinned come first, then what was said in the last NEW_DAYS days, then what was used last — found by
 * a search, handed over before a question. The card itself is no use: it counts a line only the first time it shows
 * it (what `expireUnusedGotchas` reads as "never shown"). It once counted every line on every showing and ordered by
 * that count, so the rules it showed stayed shown and a new rule never reached it.
 */
export function card(db, nameOrAlias, { budget = CARD_BUDGET_TOKENS, now = new Date().toISOString(), asks = false, session = null } = {}) {
  const project = getProject(db, nameOrAlias);
  // Scratch has no memory to show: its card is how it is used.
  if (isScratch(project)) return [`<project ${project.slug}> ${project.path}`, ...scratchRules(), '</project>'].join('\n');
  const scope = `project:${project.slug}`;
  const rows = db
    .prepare(`SELECT * FROM memories WHERE scope = ? AND state = 'active' ORDER BY pinned DESC, created_at >= ? DESC, COALESCE(last_hit_at, created_at) DESC, id DESC`)
    .all(scope, new Date(Date.parse(now) - NEW_DAYS * 86_400_000).toISOString());

  const candidates = [];
  let order = 0;
  // A line that is a memory carries its id, so the first time the card shows it can be counted.
  const offer = (priority, text, id = null) => candidates.push({ priority, order: order++, text: clip(text, LINE_MAX), id });
  /** A memory's own words: whole, or — too long for a line — its id and how to read it. */
  const whole = (priority, label, m) => {
    const text = `${label} m${m.id}: ${m.body.replace(/\s+/g, ' ').trim()}`;
    candidates.push({ priority, order: order++, text: text.length <= WHOLE_MAX ? text : `${label} m${m.id}${m.topic ? `, on ${m.topic}` : ''} (sumo show m${m.id})`, id: m.id });
  };

  // Asked of the user, so only where the user is: first, and whole — clipped, a question would lose what it asks.
  // A job's brief and `sumo project show` leave them out.
  if (asks) for (const text of askLines(db, { scopes: [scope], beside: ['global'], now, held: CARD_HELD, notices: CARD_NOTICES, session })) candidates.push({ priority: 0, order: order++, text, id: null });

  for (const m of rows.filter((r) => r.scan_key)) offer(SCAN_PRIORITY[m.scan_key] ?? 11, m.body, m.id);
  for (const m of rows.filter((r) => !r.scan_key && (r.type === 'preference' || r.type === 'decision'))) whole(PRIORITY.rule, 'rule', m);

  const last = db.prepare('SELECT * FROM checkpoints WHERE project = ? ORDER BY ts DESC, id DESC LIMIT 1').get(project.slug);
  if (last) offer(PRIORITY.last, `last (${ago(last.ts, now)}): ${last.done}${last.next_step ? ` → next: ${last.next_step}` : ''}`);

  for (const m of rows.filter((r) => r.type === 'gotcha')) whole(PRIORITY.gotcha, 'gotcha', m);
  for (const m of rows.filter((r) => r.type === 'procedure')) offer(PRIORITY.workflow, `workflow m${m.id}: "${m.title}"${m.cue ? ` (when: ${m.cue})` : ''} — follow it: sumo show m${m.id}`, m.id);
  for (const m of rows.filter((r) => !r.scan_key && r.type === 'fact')) whole(PRIORITY.fact, 'fact', m);

  // A name that is an ordinary word is never read from a sentence (`detect`): said, so nobody waits for it to bring the card.
  const aliases = aliasesOf(db, project.slug);
  const [plain, names] = [aliases.filter(ordinary), aliases.filter((a) => !ordinary(a))];
  const header = `<project ${project.slug}${project.status === 'archived' ? ' (archived)' : ''}> ${project.path}${names.length ? ` · also called: ${names.join(', ')}` : ''}${plain.length ? ` · only with --project, too ordinary a word to mean it in a sentence: ${plain.join(', ')}` : ''}`;
  const footer = '</project>';
  const more = (n) => `(+${n} more — sumo search "<topic>" --project ${project.slug})`;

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

  // Shown for the first time, a line is counted once — never again: being on the card is not being used.
  const shown = kept.flatMap((l) => (l.id === null ? [] : [l.id]));
  if (shown.length > 0) db.prepare(`UPDATE memories SET hits = 1, last_hit_at = ? WHERE hits = 0 AND id IN (${shown.map(() => '?').join(', ')})`).run(now, ...shown);

  const dropped = candidates.length - kept.length;
  const body = kept.sort((a, b) => a.priority - b.priority || a.order - b.order).map((l) => l.text);
  return [header, ...body, ...(dropped > 0 ? [more(dropped)] : []), footer].join('\n');
}
