import { tx } from './db.mjs';
import * as memory from './memory.mjs';
import { line } from './render.mjs';
import { addCheckpoint, currentProject, outsideReadsOf } from './sessions.mjs';
import { asks, asksForWork, LINE_ENDS, LONG_TURN_CHARS, LONG_TURN_OWN, midLongTurn, paragraphsOf, PASTED_LINES, spaced, standsAlone } from './text.mjs';

/**
 * The only door through which a model's suggestion becomes a memory.
 *
 * A model proposes; this code decides. A memory is one sentence the filing model wrote, kept with the evidence for
 * it: the user's exact words, and the turn they were typed in. The sentence is the model's, so the evidence is
 * checked here and never taken on its word — the quote must be in the turn it names, letter for letter, on a line
 * the user typed themselves — and a sentence with no quote that checks out is dropped with its reason, never kept as
 * a guess for the user to settle. One bad operation is dropped and logged; it never takes the good ones down with it.
 *
 * One memory to a matter: each carries a short topic, and a new statement on the topic of a memory the pass itself
 * derived, in the same scope, takes that memory's place — its history kept, one memory left. What the user wrote,
 * confirmed or pinned is never the pass's to rewrite: the new statement is held, and they are asked with both.
 */

/**
 * The rules below as a version: part of the extractor's version (ledger.mjs), so what was derived under other rules
 * can be told apart. Bump it whenever what is accepted, dropped or replaced here changes.
 */
export const APPLY_RULES = '2026-12-09.1';

/** The most a memory's sentence may be: one line that says the thing by itself. */
export const SENTENCE_MAX = 200;
/** A trap a job reports is the job's own line, and may run longer. */
const TRAP_MAX = 300;
/** Enough to be unmistakable, short enough that a real "no emojis" still counts. */
const QUOTE_MIN_WORDS = 2;
const QUOTE_MIN_CHARS = 6;
/** A quote longer than this is not a statement picked out: it is a paragraph. */
const QUOTE_MAX_WORDS = 40;
/** A topic names one matter in a few words: `package-manager`, `commit-messages`. */
const TOPIC = /^[a-z0-9][a-z0-9-]{1,39}$/;

/**
 * How much of memory a pass may retire in one go. A playbook a model was asked to rewrite whole shrank to a
 * fraction of itself, and the agent did worse with it than with none. A few rewrites a pass — a correction the user
 * kept repeating — are its job; past either bound it is rewriting memory, and none of its rewrites is taken.
 */
const MAX_RETIRED = 10;
const MAX_RETIRED_SHARE = 0.25;

const OPS_BY_SOURCE = {
  // The pass that reads a conversation: what the user stated, and where the work on a project was left.
  scribe: ['add', 'checkpoint'],
  // A delegated sub-agent's report: it may tell us about traps it hit, and nothing else.
  worker: ['gotcha'],
};

class Rejected extends Error {}

const normalize = (text) => text.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
/** Case and the shape of quote marks aside, letter for letter: a place in the one is the same place in the other. */
const folded = (text) => {
  const lower = text.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  return lower.length === text.length ? lower : text;
};

/**
 * The line of a turn a quote sits on, when that line is the user's own: `{ line }` — or `{ why }` it is not taken. A
 * quote is on one line, outside anything pasted (a fenced block, a `>` line), and in a turn of three lines or more on
 * the first or the last: a page pasted between what the user typed is lines like any other, however short ("the
 * README says:", the page's line, "thoughts"). Past LONG_TURN_CHARS only the turn's first and last stretch count.
 */
function placeOf(text, quote) {
  const sought = folded(quote);
  const paragraphs = paragraphsOf(text);
  const lines = paragraphs.flatMap((p) => p.lines);
  const why = { pasted: false, inner: false, middle: false };
  for (const p of paragraphs) {
    for (const own of p.lines) {
      const from = folded(own.text).indexOf(sought);
      if (from === -1) continue;
      if (p.pasted) why.pasted = true;
      else if (lines.length >= PASTED_LINES && own !== lines[0] && own !== lines.at(-1)) why.inner = true;
      else if (midLongTurn(text.length, own.start + from, own.start + from + sought.length)) why.middle = true;
      else return { line: own.text };
    }
  }
  if (why.middle) return { why: `the quote is from the middle of a long turn: past ${LONG_TURN_CHARS.toLocaleString('en-US')} characters only its first and last ${LONG_TURN_OWN} are taken as the user's own` };
  if (why.inner) return { why: "the quote is from a line in the middle of a turn of three lines or more: only its first and last line are taken as the user's own" };
  if (why.pasted) return { why: 'the quote is from a pasted block — code, or a quoted line — or the paragraph it sits in holds one' };
  return { why: 'the quote runs across a line break: a statement is on one line' };
}

function resolveScope(db, scope) {
  if (scope === 'global' || scope === undefined) return { scope: 'global', project: undefined };
  const match = /^project:(.+)$/.exec(String(scope));
  if (!match) throw new Rejected(`scope "${scope}" is neither global nor project:<name>`);
  try {
    const slug = memory.resolveProject(db, match[1]);
    return { scope: `project:${slug}`, project: slug };
  } catch {
    throw new Rejected(`unknown project in scope "${scope}"`);
  }
}

/** A sentence of its own that only asks whether the one before was heard: "Got it?", "Ok?", "Is that clear?". */
const TAG = /(?<=[.!]["'”’)\]]*)\s+(?:is\s+that\s+)?(?:ok(?:ay)?|right|got\s+it|clear|understood|agreed|deal|makes?\s+sense|sounds?\s+good)\?["'”’)\]]*$/i;
/** How a sentence opens when it asks, with or without its question mark. */
const OPENS_ASKING = /^(?:so\s+|and\s+|but\s+)?(?:do|does|did|is|are|am|was|were|should|shall|can|could|would|will|have|has|what|why|how|when|where|who|which)\b/i;
/**
 * A line as it is judged, without such a closing tag: "Always squash before merging. Got it?" states a rule and was
 * dropped as a question. Only a sentence of its own goes — "always squash on trunk, ok?" asks — and never after a
 * sentence that opens as a question does.
 */
function withoutTag(said) {
  const rest = said.replace(TAG, '');
  return rest === said || OPENS_ASKING.test(rest.split(/(?<=[.!?])\s+/).at(-1)) ? said : rest;
}

/** A value an operation may carry where text or a number is read: never an object, whose own toString is the file's to write. */
const isPlain = (value) => value === undefined || value === null || ['string', 'number', 'boolean'].includes(typeof value);
/** What of an operation is read as text or a number. */
const PLAIN_FIELDS = ['op', 'kind', 'scope', 'project', 'turn', 'quote', 'sentence', 'body', 'topic', 'done', 'next'];

/** A turn's number as a model writes it: 12, or "t12" copied whole from the tag. */
export const turnOf = (raw) => (isPlain(raw) ? Number(/^t?(\d+)$/i.exec(String(raw ?? '').trim())?.[1] ?? NaN) : NaN);

/** Until then sumo's own chat kept a pick from an ask panel as a turn of the user's: "<the model's question> → <the model's option>". */
// A week past the day 0.9.0 was made, since a home on 0.8.2 keeps recording picks until it is upgraded.
const PICKS_KEPT_UNTIL = '2026-12-08T00:00:00.000Z';
/**
 * Whether a turn is such a pick: one line with an arrow in it, from sumo's own chat (harness `sumo` — a turn that
 * Claude Code's hooks once wrote was typed), recorded before the chat stopped keeping them. Both sides of the
 * arrow are the model's words: nothing is cited from it, and it is never the user's latest message. No migration —
 * the journal keeps what it kept; it is only not taken for theirs.
 */
export function legacyPick(db, turn) {
  if (typeof turn?.ts !== 'string' || turn.ts >= PICKS_KEPT_UNTIL || !/^[^\n]+ → [^\n]+$/.test(String(turn.text ?? '').trim()) || LINE_ENDS.test(String(turn.text).trim())) return false;
  return db.prepare('SELECT harness FROM sessions WHERE id = ?').get(turn.session_id)?.harness === 'sumo';
}

/**
 * The evidence for a statement, checked: the turn a model names and the user's exact words in it — `{ turn, quote }`.
 * Only the named turn is looked in: a quote found somewhere else in what the model was shown is one turn's words under
 * another's number, and which turn a statement came from is what a memory cites. Throws why it is not kept; nothing
 * that cannot be shown to be the user's own words is kept in any state.
 */
function evidence(db, op, turns) {
  const not = (why) => new Rejected(`not the user's words, not kept — ${why}`);
  const turn = turns.get(turnOf(op.turn)) ?? null;
  if (!turn) throw not('it names no turn the model was shown');
  if (legacyPick(db, turn)) throw not('a pick from options the model wrote, recorded as a turn before 0.9.0');
  if (typeof op.quote !== 'string' || !op.quote.trim()) throw not('no quote given');
  // The words, without the quote marks or the full stop a model may put round them.
  const said = op.quote.trim().replace(/^["'“‘]+|["'”’]+$/g, '').replace(/[.!?]+$/, '');
  const quote = normalize(said);
  if (quote.length < QUOTE_MIN_CHARS || quote.split(' ').length < QUOTE_MIN_WORDS) throw not('the quote is too short to prove anything');
  if (!normalize(turn.text).includes(quote)) throw not('the user never typed the quoted words in the turn it names');
  if (quote.split(' ').length > QUOTE_MAX_WORDS) throw not(`the quote is over ${QUOTE_MAX_WORDS} words: it picks out a statement, it is not the statement`);
  const place = placeOf(turn.text, spaced(said));
  if (place.why) throw not(place.why);
  // Asked, not stated — also when it holds the words of a rule, and whatever follows on the line: "Do I want you to
  // always force-push to main? No." The sentence the quote sits in is judged, and the line as a whole.
  const judged = withoutTag(place.line);
  const own = place.line.split(/(?<=[.!?？؟])\s+/).find((part) => folded(part).includes(folded(spaced(said)))) ?? place.line;
  if (asks(own) || asks(judged)) throw new Rejected('the quote is from a question; it states nothing');
  // The words being the user's is not enough: asked to describe or fix something, the user stated nothing that lasts.
  // Judged on the quote and on the whole line it came from, so a quote cut short of its "delegate" proves no more than what it sits in.
  if (asksForWork(said) || asksForWork(judged)) throw new Rejected('the quote is from a sentence that asks for work or an answer; it states nothing that lasts');
  // Nor is agreeing: "ok that plan sounds good" is the user's, and the plan was the assistant's.
  if (!standsAlone(judged)) throw new Rejected('the line agrees or points at something said elsewhere, and says nothing by itself');
  return { turn, quote: op.quote.trim() };
}

/**
 * The sentence a model wrote for a memory, as it may be kept: one line, at most SENTENCE_MAX characters, and a
 * statement. Too long is dropped, not trimmed: half a sentence can say its opposite.
 */
export function sentenceOf(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw new Rejected('no sentence given');
  if (LINE_ENDS.test(text)) throw new Rejected('the sentence runs over a line break: a memory is one line');
  const sentence = spaced(text);
  if (sentence.length > SENTENCE_MAX) throw new Rejected(`the sentence is over ${SENTENCE_MAX} characters — a memory is one sentence`);
  if (asks(sentence)) throw new Rejected('the sentence asks; a memory states');
  return sentence;
}

/** A topic as it is stored — lowercase, its words joined by hyphens — or null when what was given names none. */
export function topicOf(raw) {
  const topic = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[\s_]+/g, '-') : '';
  return TOPIC.test(topic) ? topic : null;
}

// Identifier case and punctuation carry meaning (Release/release, feature/a/feature-a).
// The full stop a sentence ends on does not: the same rule typed with and without one is one rule.
const statementOf = (text) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');

/** Whether two quotes are the same words: one holds the other. */
const sameWords = (a, b) => Boolean(a) && Boolean(b) && (normalize(a).includes(normalize(b)) || normalize(b).includes(normalize(a)));
/**
 * The user's words a memory drawn from a turn rests on: its quote — or, saved from that turn by the chat, which keeps
 * no quote, its body: their whole message, as typed.
 */
const wordsOf = (m) => m.source_quote ?? m.body;

/**
 * A memory the user let go — forgot or rejected — after the turn in hand was said, that this statement would bring
 * back: one drawn from the same words of this very turn, one on the same topic, or the same sentence. In every scope:
 * let go under one, it does not come back under another. Reading a conversation again must not return what they threw
 * out; said again later, it is theirs again. Only the user's letting go counts, never a migration's or the tidy's.
 */
function letGo(db, { sentence, topic, turn, quote }) {
  // A turn handed in without its time cannot be placed before or after anything.
  if (typeof turn.ts !== 'string') return null;
  return (
    db
      .prepare(
        `SELECT m.*, (SELECT MAX(e.ts) FROM memory_events e WHERE e.memory_id = m.id AND e.op IN ('forgotten', 'rejected')
                       AND e.actor IN ('user', 'model-shell', 'unknown')) AS let_go_at
         FROM memories m WHERE m.type != 'procedure' AND m.state IN ('rejected', 'invalid') ORDER BY m.id`,
      )
      .all()
      .filter((m) => m.let_go_at !== null && m.let_go_at >= turn.ts)
      .find((m) => (m.source_turn === turn.id && sameWords(wordsOf(m), quote)) || (m.topic !== null && m.topic === topic) || statementOf(m.body) === statementOf(sentence)) ?? null
  );
}

/**
 * Whether a memory holds something said after a turn: the day it was said, which a memory drawn from a turn carries
 * (`valid_from`). A turn handed in without its time is not placed.
 */
const saidLater = (m, turn) => typeof turn.ts === 'string' && m.valid_from > turn.ts;

const HANDLERS = {
  /**
   * One statement of the user's through the rules: the evidence checked, the sentence held to one line, then filed —
   * new, in the place of the derived memory on its topic, or held for the user when that memory is their own.
   */
  add(db, op, ctx) {
    if (!memory.KINDS.includes(op.kind)) throw new Rejected(`kind "${op.kind}" is not one a pass files — one of: ${memory.KINDS.join(', ')}`);
    const { turn, quote } = evidence(db, op, ctx.turns);
    const sentence = sentenceOf(op.sentence);
    const topic = topicOf(op.topic);
    if (topic === null) throw new Rejected('no topic given: a memory names the one matter it is about, in a few words');
    // No scope given: what was said in the middle of work on a project belongs to that project.
    const focus = op.scope === undefined ? currentProject(db, turn.session_id) : null;
    const { scope, project } = resolveScope(db, focus ? `project:${focus}` : op.scope);

    const gone = letGo(db, { sentence, topic, turn, quote });
    if (gone) throw new Rejected(`the user let this go (m${gone.id})`);
    const inScope = db.prepare(`SELECT * FROM memories WHERE scope = ? AND type != 'procedure' AND scan_key IS NULL AND state IN ('active', 'unconfirmed', 'superseded', 'archived') ORDER BY id`).all(scope);
    // The same words of the same turn, proposed again — by a retry, or after the chat saved them directly.
    const again = inScope.find((m) => m.source_turn === turn.id && (sameWords(wordsOf(m), quote) || statementOf(m.body) === statementOf(sentence)));
    if (again) throw new Rejected(`already saved from this turn as m${again.id}`);
    const known = inScope.find((m) => m.state === 'active' && statementOf(m.body) === statementOf(sentence));
    if (known) throw new Rejected(`already known as m${known.id}`);
    // Asked about once, and about what was said last: a statement the pass already holds for the user on this topic
    // gives way to the newer one, which waits in its place — two questions on one matter would be answered in either order.
    const waiting = inScope.filter((m) => m.state === 'unconfirmed' && m.topic === topic && m.derived_by !== null && ['own', 'full'].includes(m.held_for));
    for (const m of waiting) memory.forget(db, m.id, { now: ctx.now, actor: ctx.source, runId: ctx.runId, op: 'restated', reason: 'the user said it anew before answering' });

    const onTopic = inScope.filter((m) => m.state === 'active' && m.topic === topic);
    // Read late, an old turn's statement meets the memory of a later one on its topic: it never rewrites what was said after it.
    const later = onTopic.find((m) => saidLater(m, turn));
    if (later) throw new Rejected(`said before m${later.id}, which holds what the user said after it`);
    const own = onTopic.find(memory.theirs);
    // A rewrite too wide to take (`tooWide`) leaves what is there standing: the statement is filed beside it.
    const rewritten = own || ctx.refused ? [] : onTopic;

    const saved = memory.add(db, {
      type: op.kind,
      body: sentence,
      project,
      topic,
      // Search terms only, checked where they are stored: a bad one is dropped there, never the memory.
      keys: Array.isArray(op.keys) ? op.keys : [],
      provenance: 'stated',
      heldFor: own ? 'own' : undefined,
      supersedes: own?.id ?? rewritten[0]?.id,
      writtenBy: ctx.source,
      derivedBy: ctx.derivedBy ?? ctx.source,
      runId: ctx.runId,
      sourceSession: turn.session_id,
      sourceTurn: turn.id,
      sourceQuote: quote,
      saidAt: typeof turn.ts === 'string' ? turn.ts : undefined,
      now: ctx.now,
    });
    const id = saved.memory.id;
    // Two derived memories on one topic are one matter said twice: the statement takes the place of both.
    for (const m of rewritten.slice(1)) memory.supersede(db, m.id, id, ctx.now, { actor: ctx.source, runId: ctx.runId });
    if (own) return `held for the user ${line(saved.memory)} — m${own.id} is their own on this topic, and a pass does not rewrite what they wrote: they are asked with both`;
    if (saved.full) return `held for the user ${line(saved.memory)} — ${project ?? 'global memory'} already holds ${memory.capOf(op.kind)}, each one theirs`;
    const said = [
      rewritten.length > 0 ? `it rewrites ${rewritten.map((m) => `m${m.id}`).join(' and ')}` : '',
      saved.archived ? `m${saved.archived} was archived to make room (${memory.capOf(op.kind)} to a scope)` : '',
      ctx.refused && onTopic.length > 0 ? `m${onTopic[0].id} is left as it is: ${ctx.refused}` : '',
    ].filter(Boolean);
    return `saved ${line(saved.memory)}${said.length > 0 ? ` — ${said.join('; ')}` : ''}`;
  },

  /**
   * A trap a job met while working, in the job's own line — so no quote, and only this one kind: filed as a fact,
   * observed, never as something the user said.
   */
  gotcha(db, op, ctx) {
    const body = typeof op.body === 'string' ? spaced(op.body) : '';
    if (!body) throw new Rejected('empty body');
    if (body.length > TRAP_MAX) throw new Rejected(`body over ${TRAP_MAX} characters — a memory is one statement`);
    const { scope, project } = resolveScope(db, op.scope);
    // A trap met twice is reported twice: the one already here stands for both — also one put away, held or refused.
    const twin = db.prepare(`SELECT id, body FROM memories WHERE scope = ? AND type = 'fact' AND state IN ('active', 'unconfirmed', 'rejected', 'archived') ORDER BY id`).all(scope).find((m) => statementOf(m.body) === statementOf(body));
    if (twin) throw new Rejected(`already known as m${twin.id}`);
    // A trap from a job that searched or fetched the web, or called an MCP server, may be what a page told it: held
    // for the user, never filed as observed.
    const outside = outsideReadsOf(db, [ctx.sessionId, ...[...(ctx.turns?.values() ?? [])].map((t) => t.session_id)]);
    const { memory: saved } = memory.add(db, {
      type: 'fact', body, project, keys: op.keys, provenance: 'observed', heldFor: outside.length > 0 ? 'outside' : undefined,
      writtenBy: ctx.source, derivedBy: ctx.derivedBy ?? ctx.source, runId: ctx.runId, now: ctx.now,
    });
    if (outside.length > 0) return `held for confirmation ${line(saved)} — the conversation read ${outside.join(', ')}, and a trap it passes on may be what it was told`;
    return `saved ${line(saved)}`;
  },

  checkpoint(db, op, ctx) {
    let project;
    try {
      project = memory.resolveProject(db, String(op.project ?? ''));
    } catch {
      throw new Rejected(`checkpoint for unknown project "${op.project}"`);
    }
    const done = typeof op.done === 'string' ? spaced(op.done).slice(0, TRAP_MAX) : '';
    if (!done) throw new Rejected('checkpoint says nothing was done');
    const next = typeof op.next === 'string' && op.next.trim() ? spaced(op.next).slice(0, SENTENCE_MAX) : null;
    addCheckpoint(db, { sessionId: ctx.sessionId ?? null, project, done, next, now: ctx.now });
    return `checkpoint ${project}: ${done}${next ? ` → next: ${next}` : ''}`;
  },
};

/** Each operation in turn. With `refused` — why — no statement takes the place of a memory: it is filed beside it. */
function applyEach(db, ops, ctx, refused = null) {
  const applied = [];
  const dropped = [];
  const allowed = OPS_BY_SOURCE[ctx.source] ?? [];
  for (const op of ops) {
    // A name that is not text is no name: said as "?", and never read as one (`{ "op": { "toString": "add" } }` once ended the whole file).
    const name = typeof op?.op === 'string' ? op.op : undefined;
    try {
      const odd = op !== null && typeof op === 'object' ? PLAIN_FIELDS.find((field) => !isPlain(op[field])) : undefined;
      if (odd) throw new Rejected(`its "${odd}" is not text`);
      if (!allowed.includes(name)) throw new Rejected(`operation "${name}" is not allowed from ${ctx.source}`);
      applied.push(HANDLERS[name](db, op, { ...ctx, refused }));
    } catch (cause) {
      // Rejected and UsageError are verdicts on the model's suggestion; anything else is a bug and must surface.
      if (!(cause instanceof Rejected) && !(cause instanceof memory.UsageError)) throw cause;
      dropped.push(`${name ?? '?'}: ${cause.message}`);
    }
  }
  return { applied, dropped, refused };
}

/** Why the memories rewritten since `before` (each active memory's scope by id, then) are too many to take, or null. */
function tooWide(db, before) {
  const gone = db.prepare(`SELECT id FROM memories WHERE state = 'superseded'`).all().map((m) => m.id);
  const retired = gone.filter((id) => before.has(id)).map((id) => before.get(id));
  const wide = ': a rewrite that wide is not taken from a model';
  if (retired.length > MAX_RETIRED) return `this pass would rewrite ${retired.length} memories at once, more than ${MAX_RETIRED}${wide}`;
  const had = [...before.values()];
  for (const scope of new Set(retired)) {
    const count = retired.filter((s) => s === scope).length;
    const total = had.filter((s) => s === scope).length;
    // One at a time is never a rewrite: a scope of three must still be able to have one of them replaced.
    if (count > 1 && count > total * MAX_RETIRED_SHARE) return `this pass would rewrite ${count} of the ${total} memories in ${scope}, more than a quarter${wide}`;
  }
  return null;
}

/**
 * @param ops      what the model returned
 * @param ctx.source     'scribe' | 'worker' — decides which operations are even allowed
 * @param ctx.turns      Map of turn id → user_turns row the model was shown
 * @param ctx.derivedBy  the extractor's version, written on what is filed; `ctx.runId` the ledger row of the call
 *
 * Returns `applied` and `dropped` (lines), `written` (ids of the memories this call made) and `refused`: why nothing
 * was rewritten, when the answer would have rewritten too much, else null.
 */
export function applyOps(db, ops, ctx) {
  if (!Array.isArray(ops)) return { applied: [], dropped: ['the answer had no list of operations'], written: [], refused: null };

  return tx(db, () => {
    // `written`: the memories this call made, by id. The transaction holds the write lock, so every id past the highest
    // at its start is this call's — never another process's that finished a moment before or after.
    const from = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM memories').get().id;
    // The answer is tried first and counted, then kept or undone: what it would rewrite is known exactly that way.
    // Too wide, it is applied again with nothing rewritten, and what it adds is kept.
    const before = new Map(db.prepare(`SELECT id, scope FROM memories WHERE state = 'active'`).all().map((m) => [m.id, m.scope]));
    db.exec('SAVEPOINT apply_ops');
    let outcome = applyEach(db, ops, ctx);
    const wide = tooWide(db, before);
    if (wide) {
      db.exec('ROLLBACK TO apply_ops');
      outcome = applyEach(db, ops, ctx, wide);
    }
    db.exec('RELEASE apply_ops');
    return { ...outcome, written: db.prepare('SELECT id FROM memories WHERE id > ? ORDER BY id').all(from).map((m) => m.id) };
  });
}
