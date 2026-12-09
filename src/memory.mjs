import { createHash } from 'node:crypto';
import { getMeta, setMeta, tx } from './db.mjs';
import { redact } from './redact.mjs';
import { asTyped, cjkTerms, containing, ftsAllQuery, ftsPrefixQuery, ftsQuery, ftsWord, overlap, stem, words } from './text.mjs';
import { matchWithin } from './workflows.mjs';

/** A search of several words that had to settle for any of them, and whose best result holds fewer of them than this, answered nothing. */
export const LOOSE_BELOW = 2;

/**
 * The two kinds of memory. A rule is how the user wants things done: every rule in force is in the block a session
 * starts with, whole, and is never searched for. A fact is something true that the code cannot say — about the user,
 * their setup, a project, a trap that cost time: never in the block, found by search when it is needed.
 */
export const KINDS = ['rule', 'fact'];
/** A taught workflow is stored beside them, and is not a kind of memory: a title, a cue, steps, a gate (`sumo learn`). */
const TYPES = [...KINDS, 'procedure'];
/** The kinds from before there were two, as they are still typed: each is read as the kind it became. */
export const OLD_KINDS = { preference: 'rule', decision: 'fact', gotcha: 'fact' };
/**
 * The most a scope holds of each kind — everything, or one project. A scope that is full takes a new memory by putting
 * a derived one away (`roomFor`); what the user wrote, confirmed or pinned is never put away to make room.
 */
export const RULES_MAX = 30;
export const FACTS_MAX = 50;
const CAPS = { rule: RULES_MAX, fact: FACTS_MAX };
/** A fact a pass derived that nobody was shown for this long is archived by the tidy. A rule does not age, nor does a fact of the user's own. */
export const FACT_UNUSED_DAYS = 60;

const IMPORTANCE = { rule: 0.8, procedure: 0.8, fact: 0.6 };
const PROVENANCE_WEIGHT = { stated: 1, observed: 0.9, scanned: 0.7, inferred: 0.5 };
/**
 * Why a memory waits unconfirmed for the user: its conversation read the web or an MCP server ('outside', only the user
 * confirms); the model saved from its shell what is not shown to be the user's words ('shell'); the pass filed a
 * statement on a matter one of the user's own memories already settles, which it never rewrites ('own'); or its scope
 * is full of what only the user may let go ('full').
 */
const HELD_FOR = ['outside', 'shell', 'own', 'full'];
const PROJECT_MATCH_BOOST = 1.5;
const OTHER_PROJECT_PENALTY = 0.5;
const SIMILAR_OVERLAP = 0.5;
/** How many search terms a memory carries beside its words, and how long one may be. */
const KEYS_KEPT = 6;
const KEY_CHARS = 32;

/** Commands no gate may ever catch: a pattern that matches these would hold back everything. */
const NEVER_GATED = ['', 'ls', 'cd src', 'git status', 'cat README.md'];
/** Text of the kind that sets a backtracking pattern off: long runs of one character, of words, of spaces, each with a miss at the end. */
const RUNAWAY = ['a'.repeat(40), 'word '.repeat(30), ' '.repeat(60), '1'.repeat(40), 'gh pr create '.repeat(8)].map((text) => `${text}!`);

/** A mistake in how `sumo` was called (exit 2), as opposed to something going wrong (exit 1). */
export class UsageError extends Error {
  exit = 2;
}
/** Understood, and not done: what it names is not there, not in a state for it, or not the asker's to do (exit 1). */
export class Refusal extends UsageError {
  exit = 1;
}
/** Not done for want of an Anthropic credential in this shell (exit 4, as other tools say "log in first"). */
export class NeedsCredential extends UsageError {
  exit = 4;
}

/**
 * A gate is a regular expression over a shell command: the commands a workflow has to come before.
 * It is written once, by whoever teaches the workflow, and shown to the user — stated, not guessed.
 */
function checkGate(raw) {
  const pattern = String(raw ?? '').trim();
  const example = 'a gate is a regular expression over the shell command, e.g. gh(-axi)? pr create';
  if (!pattern) throw new UsageError(example);
  let regex;
  try {
    regex = new RegExp(pattern, 'i');
  } catch (cause) {
    throw new UsageError(`that gate is not a valid regular expression: ${cause.message}`);
  }
  const caught = NEVER_GATED.find((command) => regex.test(command));
  if (caught !== undefined) throw new UsageError(`that gate is too broad — it would hold back "${caught || 'every command'}"`);
  if (pattern.length < 4) throw new UsageError(`that gate is too short to mean one command — ${example}`);
  if (RUNAWAY.some((text) => matchWithin(regex, text) === null)) {
    throw new UsageError(`that gate takes too long to match — a repeat inside a repeat, such as (a+)+ or (\\w+\\s*)+, makes it run for minutes on some commands. ${example}`);
  }
  return pattern;
}

export function setGate(db, id, raw, { actor, now = new Date().toISOString() } = {}) {
  const row = get(db, id);
  if (row.type !== 'procedure') throw new Refusal(`m${id} is not a workflow — only a workflow can gate a command`);
  const gate = raw === null ? null : checkGate(raw);
  return tx(db, () => {
    db.prepare('UPDATE memories SET gate = ? WHERE id = ?').run(gate, id);
    // Who changed what a workflow holds back, and when — never the pattern itself: its history says "set" or "off".
    noteEvent(db, id, 'gate', { actor, reason: gate === null ? 'off' : 'set', now });
    return get(db, id);
  });
}

export function parseId(raw) {
  if (raw === undefined) throw new UsageError('a memory id is needed — ids look like m12');
  const match = /^m?(\d+)$/.exec(String(raw ?? '').trim());
  if (!match) throw new UsageError(`"${raw}" is not a memory id — ids look like m12`);
  return Number(match[1]);
}

export function resolveProject(db, nameOrAlias) {
  const find = (key) => db.prepare('SELECT slug FROM projects WHERE slug = ?').get(key) ?? db.prepare('SELECT slug FROM project_aliases WHERE alias = ?').get(key);
  // A project is also known by the name it was registered from, as typed: "My Proj" is my-proj (the slug projects.mjs makes).
  const row = find(nameOrAlias.toLowerCase()) ?? find(nameOrAlias.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, ''));
  if (!row) {
    const known = db.prepare(`SELECT slug FROM projects WHERE status = 'active' ORDER BY slug LIMIT 9`).all().map((r) => r.slug);
    const listed = known.length === 0 ? '' : ` (known: ${known.slice(0, 8).join(', ')}${known.length > 8 ? ', …' : ''})`;
    throw new Refusal(`unknown project "${nameOrAlias}"${listed} — register it first: sumo project add <path>`);
  }
  return row.slug;
}

function scopeFor(db, project) {
  return project ? `project:${resolveProject(db, project)}` : 'global';
}

export function get(db, id) {
  const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  if (!row) throw new Refusal(`no memory m${id}`);
  return row;
}

function requireActive(db, id, verb) {
  const row = get(db, id);
  if (row.state !== 'active') throw new Refusal(`m${id} is ${row.state} — only an active memory can be ${verb}`);
  return row;
}

/** A memory's text as it is stored: secrets scrubbed, and — since a memory is one statement — on one line, unless it is a procedure, which may be a document. */
export function storedBody(type, text) {
  const cleaned = redact(text ?? '');
  return { text: type === 'procedure' ? cleaned.text.trim() : cleaned.text.replace(/\s+/g, ' ').trim(), redacted: cleaned.count };
}

/**
 * A memory's search terms as they are stored, or null: what it is about, in words its body does not use — "lint" for
 * "always run eslint --fix before you commit". A model writes them, so each is checked here and a bad one is dropped,
 * never the memory: not text, longer than a term, secret-looking, a repeat, or only words the body has already.
 */
export function storedKeys(raw, body) {
  const given = (Array.isArray(raw) ? raw : [raw]).filter((k) => typeof k === 'string').flatMap((k) => k.split(','));
  const known = new Set(words(body).map(stem));
  const kept = [];
  for (const term of given) {
    const key = term.replace(/\s+/g, ' ').trim();
    // Before it is lowercased: a token's mixed case is part of what gives it away.
    if (!key || key.length > KEY_CHARS || redact(key).count > 0 || kept.includes(key.toLowerCase())) continue;
    if (words(key).every((w) => known.has(stem(w)))) continue;
    kept.push(key.toLowerCase());
    if (kept.length === KEYS_KEPT) break;
  }
  return kept.length > 0 ? kept.join(', ') : null;
}

/**
 * One line of a memory's history (`memory_events`): what happened to it, when, by whom — `actor` is the writer of an
 * add, 'user' or 'model-shell' where the caller says who asked, else 'sumo' — and in which pass (`runId`, an
 * extractions row). Never the memory's words: the history outlives a purge of it.
 */
function noteEvent(db, id, op, { actor = 'sumo', runId = null, reason = null, now }) {
  db.prepare('INSERT INTO memory_events (ts, memory_id, op, actor, run_id, reason) VALUES (?, ?, ?, ?, ?, ?)').run(now, id, op, actor ?? 'sumo', runId ?? null, reason ?? null);
}

/** In a held memory's history: the conversation it was saved in (`reason` is its id), so a yes typed in another one is no yes to it. */
const HELD_IN = 'held-in';
/** In a held memory's history: the memory it replaces once the user says yes (`reason` is that memory, as `m12`). */
const WAITS_TO_REPLACE = 'replaces-on-yes';

/**
 * Stores one memory. Returns it with any active memories that look like the
 * same statement, so the caller can supersede instead of piling up duplicates.
 * `derivedBy` is the extractor version that drew it from the journal (absent: primary, the user's to keep);
 * `runId` is the extractions row of the pass that filed it; `edit` says the memory it supersedes is this one reworded;
 * `saidAt` when the user said it, for one drawn from a turn. A scope at its cap takes it by putting a derived memory
 * away (`archived`, its id) — or, with none to put away, holds it for the user (`full`). A topic another memory of
 * its scope holds is not given to it (`topicTaken`: that memory's id, and the topic): it is kept without one.
 */
export function add(db, input) {
  if (!TYPES.includes(input.type)) {
    throw new UsageError(`unknown type "${input.type}" — one of: ${TYPES.join(', ')}`);
  }
  // Held for the user, and only for one of two reasons: nothing else is ever unconfirmed — a guess is not kept.
  const asked = input.heldFor ?? null;
  if (asked !== null && !HELD_FOR.includes(asked)) throw new UsageError(`unknown reason to hold a memory "${asked}" — one of: ${HELD_FOR.join(', ')}`);
  if (input.provenance !== undefined && !(input.provenance in PROVENANCE_WEIGHT)) throw new UsageError(`unknown provenance "${input.provenance}"`);
  if (input.provenance === 'inferred' && !asked) throw new UsageError('a guess is not kept: a memory is held for the user only with why (heldFor)');

  const { text: body, redacted } = storedBody(input.type, input.body);
  if (!body) throw new UsageError('nothing to remember — the text is empty');
  if (input.type === 'procedure' && !input.title?.trim()) throw new UsageError('a procedure needs a title');
  const gate = input.gate === undefined ? null : checkGate(input.gate);
  if (gate !== null && input.type !== 'procedure') throw new UsageError('only a workflow can gate a command');

  const scope = scopeFor(db, input.project);
  const now = input.now ?? new Date().toISOString();

  return tx(db, () => {
    const topic = input.topic?.trim().toLowerCase() || null;
    const replaced = input.supersedes === undefined ? null : requireActive(db, input.supersedes, 'superseded');
    const similar = replaced ? [] : findSimilar(db, { type: input.type, title: input.title, body, scope });
    // One that takes the place of another of its kind and scope adds nothing there — a fact put in a rule's place
    // adds a fact; one read off disk is the scanner's to keep.
    const inPlace = replaced !== null && replaced.type === input.type && replaced.scope === scope;
    const room = asked || inPlace || input.scanKey ? ROOM : roomFor(db, { type: input.type, scope }, now);
    const heldFor = asked ?? (room.full ? 'full' : null);
    const provenance = heldFor ? 'inferred' : (input.provenance ?? 'stated');

    const writer = input.writtenBy ?? 'chat-model';
    const runId = input.runId ?? null;
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO memories (type, scope, title, cue, gate, body, topic, keys, provenance, state, pinned, importance,
                               scan_key, written_by, source_session, source_turn, source_quote, valid_from, created_at, derived_by, held_for)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.type,
        scope,
        input.title?.trim() || null,
        input.cue?.trim() || null,
        gate,
        body,
        // In force, a rule or fact gets its topic through the one door, once what it replaces has left (`setTopic`).
        KINDS.includes(input.type) && !heldFor ? null : topic,
        storedKeys(input.keys, body),
        provenance,
        heldFor ? 'unconfirmed' : 'active',
        input.pin ? 1 : 0,
        IMPORTANCE[input.type],
        input.scanKey ?? null,
        writer,
        input.sourceSession ?? null,
        input.sourceTurn ?? null,
        input.sourceQuote ?? null,
        input.saidAt ?? now,
        now,
        // Null is what the user said to remember; a version is what an extractor drew from the journal, and may be rebuilt.
        input.derivedBy ?? null,
        heldFor,
      );
    const id = Number(lastInsertRowid);
    noteEvent(db, id, 'added', { actor: writer, runId, now });
    // A memory that waits for the user replaces nothing yet: what it would replace is written in its history, and
    // made so when they say yes (`confirm`). A guess from the model's shell once retired the user's own rule the
    // moment it was saved, and their no did not bring the rule back.
    if (heldFor && input.heldIn) noteEvent(db, id, HELD_IN, { actor: writer, reason: String(input.heldIn), now });
    if (replaced && heldFor) noteEvent(db, id, WAITS_TO_REPLACE, { actor: writer, runId, reason: `m${replaced.id}`, now });
    // An edit is the user keeping the memory in other words: its history says so, and it is never counted as thrown out.
    else if (replaced) markSuperseded(db, replaced.id, id, now, { actor: writer, runId, op: input.edit ? 'edited' : 'superseded' });
    if (room.out) archive(db, room.out.id, { reason: FULL, runId, now });
    const holder = KINDS.includes(input.type) && !heldFor && topic ? setTopic(db, id, topic) : null;

    return { memory: get(db, id), similar, redacted, waitsToReplace: replaced && heldFor ? replaced.id : null, archived: room.out?.id ?? null, full: room.full, topicTaken: holder === null ? null : { id: holder, topic } };
  });
}

/**
 * A fact read off disk that was retired by anything but the scanner — forgotten, or replaced — stays retired: the next
 * rescan reads the same text off disk, and must not bring back what was let go. A different text is news, and comes in.
 */
const retiredKey = (scope, scanKey) => `scan.retired.${scope}.${scanKey}`;
// Kept as a digest, never the text: a purge erases the words, and the fact still stays let go.
const digestOf = (body) => createHash('sha256').update(body).digest('hex');
function noteRetired(db, id) {
  const row = db.prepare('SELECT scope, scan_key, body FROM memories WHERE id = ?').get(id);
  if (row?.scan_key) setMeta(db, retiredKey(row.scope, row.scan_key), digestOf(row.body));
}
/** Whether a scanned fact with this text was let go by someone other than the scanner. */
export const scanRetired = (db, scope, scanKey, body) => getMeta(db, retiredKey(scope, scanKey)) === digestOf(body);

function markSuperseded(db, oldId, newId, now, { actor, runId, op = 'superseded' } = {}) {
  noteRetired(db, oldId);
  db.prepare(`UPDATE memories SET state = 'superseded', superseded_by = ?, invalid_at = ? WHERE id = ?`).run(
    newId,
    now,
    oldId,
  );
  noteEvent(db, oldId, op, { actor, runId, reason: `by m${newId}`, now });
}

/** Links two memories that already exist: `oldId` stops being true because of `newId`. `actor` and `runId` say who asked, and in which pass. */
export function supersede(db, oldId, newId, now = new Date().toISOString(), { actor, runId } = {}) {
  if (oldId === newId) throw new UsageError('a memory cannot supersede itself');
  return tx(db, () => {
    requireActive(db, oldId, 'superseded');
    requireActive(db, newId, 'the replacement');
    markSuperseded(db, oldId, newId, now, { actor, runId });
    return get(db, oldId);
  });
}

function findSimilar(db, { type, title, body, scope }) {
  const match = ftsQuery(type === 'procedure' ? `${title} ${body}` : body);
  if (!match) return [];
  // Same scope, plus global: a project rule that overrides a global one is
  // legitimate, but whoever adds it should see what it overrides.
  const candidates = db
    .prepare(
      `SELECT m.* FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
       WHERE memories_fts MATCH ? AND m.state = 'active' AND m.scope IN (?, 'global')
         AND (m.type = 'procedure') = ?
       ORDER BY bm25(memories_fts) LIMIT 8`,
    )
    .all(match, scope, type === 'procedure' ? 1 : 0);

  const text = (m) => (m.type === 'procedure' ? m.title : m.body);
  const mine = type === 'procedure' ? title : body;
  return candidates.filter((m) => overlap(mine, text(m)) >= SIMILAR_OVERLAP).slice(0, 3);
}

/**
 * Higher is better. Pure, so ranking can be tested without a database or a clock.
 *
 * Relevance is each row's BM25 relative to the best match, square-rooted. Raw
 * BM25 rewards short text so heavily that, among one-sentence memories, a terse
 * scanned fact would outrank the fuller sentence the user actually said. Damped
 * like this it still orders by relevance, but trust and scope can outweigh it.
 */
export function score(row, { projectScope, bestRank }) {
  const relevance = Math.sqrt(row.rank / bestRank); // bm25() is negative, most negative = best, so this is 0..1
  const scopeWeight =
    row.scope === projectScope ? PROJECT_MATCH_BOOST : row.scope === 'global' ? 1 : OTHER_PROJECT_PENALTY;
  return relevance * scopeWeight * PROVENANCE_WEIGHT[row.provenance] * (0.5 + row.importance);
}

/** Memories put in front of someone count as used: where room is short, what is used often is shown first. */
export function markHits(db, ids, now) {
  if (ids.length === 0) return;
  db.prepare(`UPDATE memories SET hits = hits + 1, last_hit_at = ? WHERE id IN (${ids.map(() => '?').join(', ')})`).run(now, ...ids);
}

/** The fields of a memory that are searched, in the order the index holds them. */
const SEARCHED = ['title', 'cue', 'body', 'topic', 'keys'];
/**
 * How much a word found in each of them counts, in that order: a title and the search terms a writer added say what a
 * memory is about; a word somewhere in a long body says less.
 */
const RANKED = 'bm25(memories_fts, 3.0, 1.0, 1.0, 2.0, 2.0)';
const searchedText = (row) => SEARCHED.map((f) => row[f] ?? '').join(' ');

/**
 * What the index found, with the memories holding a Chinese, Japanese or Korean word of the search: the index keeps a
 * run of those characters as one word, so a word inside it is looked for in the text itself, under the same `filters`.
 * One found that way ranks by the share of those words it holds, the best the index found counting as all of them.
 * With no such word, the index alone answers, unchanged.
 */
function withCjk(db, terms, found, filters, params) {
  if (terms.length === 0) return found;
  const holds = terms.flatMap(() => SEARCHED.map((f) => `m.${f} LIKE ? ESCAPE '\\'`)).join(' OR ');
  const rows = db
    .prepare(`SELECT m.* FROM memories m WHERE (${holds})${filters.map((w) => ` AND ${w}`).join('')}`)
    .all(...terms.flatMap((t) => SEARCHED.map(() => containing(t))), ...params);
  const best = found.length > 0 ? found.reduce((min, row) => Math.min(min, row.rank), 0) : -1;
  const byId = new Map(found.map((row) => [row.id, row]));
  for (const row of rows) {
    const text = searchedText(row).toLowerCase();
    const rank = (best * terms.filter((t) => text.includes(t)).length) / terms.length;
    const known = byId.get(row.id);
    if (!known || rank < known.rank) byId.set(row.id, { ...row, rank });
  }
  return [...byId.values()];
}

/**
 * How many of a search's distinct words each of `rows` holds, as the index holds them: a Map from a row's id. The
 * index is asked, word by word — it stems as it was built ("policies" is "policy" to it), and a count made here with
 * another stemmer called a line that held both words a loose match, and kept the search as a miss. A Chinese, Japanese
 * or Korean word is looked for in the text itself (`textOf(row)`), as it is searched. `prefix`: a word counts where
 * any word starts with it, as a search by prefixes found the rows.
 */
export function wordsHeld(db, fts, query, rows, textOf, { prefix = false } = {}) {
  const held = new Map(rows.map((row) => [row.id, 0]));
  const cjk = new Set(cjkTerms(query));
  for (const word of new Set(words(query))) {
    if (cjk.has(word)) {
      for (const row of rows) if (textOf(row).toLowerCase().includes(word)) held.set(row.id, held.get(row.id) + 1);
      continue;
    }
    // One question a word, the rows picked out of its answer here: asked per 500 rows with their ids listed, a closing
    // question of twenty words took 89 statements and a quarter of a second at 2,000 memories, at every turn's end.
    for (const { id } of db.prepare(`SELECT rowid AS id FROM ${fts} WHERE ${fts} MATCH ?`).iterate(ftsWord(word, prefix))) {
      if (held.has(id)) held.set(id, held.get(id) + 1);
    }
  }
  return held;
}

/**
 * The memories under `filters` that hold every word of the search (`how` is 'all'), any of them ('any'), or any word
 * starting with one of them ('prefix'). Every word: the index answers for the words it keeps apart, and a Chinese,
 * Japanese or Korean word must be in the text itself.
 */
function matching(db, query, how, filters, params) {
  const cjk = cjkTerms(query);
  const also = filters.map((w) => ` AND ${w}`).join('');
  const indexed = (match, extra = '', extraParams = []) =>
    db
      .prepare(`SELECT m.*, ${RANKED} AS rank FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid WHERE memories_fts MATCH ?${extra}${also}`)
      .all(match, ...extraParams, ...params);
  if (how === 'prefix') return ftsPrefixQuery(query) ? indexed(ftsPrefixQuery(query)) : [];
  if (how === 'any') return withCjk(db, cjk, indexed(ftsQuery(query)), filters, params);
  const holds = cjk.map(() => ` AND (${SEARCHED.map((f) => `m.${f} LIKE ? ESCAPE '\\'`).join(' OR ')})`).join('');
  const patterns = cjk.flatMap((t) => SEARCHED.map(() => containing(t)));
  const match = ftsAllQuery(query);
  if (match) return indexed(match, holds, patterns);
  // Only words the index cannot tell apart: the text itself answers, and none ranks above another.
  return db.prepare(`SELECT m.*, -1.0 AS rank FROM memories m WHERE 1 = 1${holds}${also}`).all(...patterns, ...params);
}

/**
 * Ranked search. It answers with facts: rules are in the block a session starts with and are not looked up, so they
 * and workflows are searched only when `type` names them. What is in force is searched — or, with `archived`, only
 * what was put away, rules and facts alike; with `all`, every state. Scope is `global` plus the named project; other projects stay
 * invisible unless `everywhere` is set — only their hit counts come back, so
 * the caller learns where to look without one project's memory leaking into
 * another's work. `record: false` is for a search nobody asked for, or one whose
 * caller decides what was shown: it counts nothing as used.
 * `since` and `before` (ISO times) hold it to a time: since, what was said or
 * last changed — replaced, let go — at or after it; before, what was said before it.
 *
 * All the words first: only when no memory in scope holds every one of them is it tried with any of them
 * (`fellBack`). `terms: 'all' | 'any'` asks for one of the two alone, and `'prefix'` for the words taken as the start
 * of longer ones. `best` is the most of the search's words one of the results holds, as the index holds them
 * (`wordsHeld`); a search of several words that fell back and whose best holds fewer than two is `loose`: something
 * is shown — one word in common is an accident, not an answer — and what it shows is not counted as used. Among
 * any-word matches, a memory holding more of the words comes before one holding fewer.
 */
export function search(db, query, opts = {}) {
  if (!ftsQuery(query)) throw new UsageError('nothing to search for');
  // Said as the user knows them: a procedure is a workflow everywhere they look.
  if (opts.type && !TYPES.includes(opts.type)) throw new UsageError(`unknown type "${opts.type}" — one of: ${TYPES.map((t) => (t === 'procedure' ? 'workflow' : t)).join(', ')}`);
  // Facts, unless a kind is named — and, of what was put away, rules too: a rule is in no block once it is archived.
  const types = opts.type ? [opts.type] : opts.archived ? KINDS : ['fact'];

  const projectScope = opts.project ? scopeFor(db, opts.project) : null;
  const now = opts.now ?? new Date().toISOString();
  const limit = opts.limit ?? 8;

  const where = [`m.type IN (${types.map(() => '?').join(', ')})`];
  const params = [...types];
  if (opts.archived) where.push(`m.state = 'archived'`);
  else if (!opts.all) where.push(`m.state = 'active'`);
  if (opts.since) {
    where.push('(m.created_at >= ? OR m.invalid_at >= ?)');
    params.push(opts.since, opts.since);
  }
  // A memory is changed only after it is said: one said before then is all that happened before then.
  if (opts.before) {
    where.push('m.created_at < ?');
    params.push(opts.before);
  }

  const inScope = (row) => opts.everywhere || row.scope === 'global' || row.scope === projectScope;
  // Any-word matches are on any one of them. Fine for words a caller picked; a caller searching with
  // words nobody picked — a sentence lifted from a reply — sets a floor on how many must be shared.
  // The floor is counted as the index holds the words: by another stemmer, a memory of "policies" was not close to a question about a "policy".
  const several = new Set(words(query)).size > 1;
  let rows = [];
  let candidates = [];
  let held = new Map();
  let fellBack = false;
  for (const how of opts.terms ? [opts.terms] : several ? ['all', 'any'] : ['all']) {
    rows = matching(db, query, how, where, params);
    candidates = rows.filter(inScope);
    // Every word held needs no count; any word does, to tell an answer from an accident.
    held = how === 'all' ? new Map() : wordsHeld(db, 'memories_fts', query, candidates, searchedText, { prefix: how === 'prefix' });
    if (opts.minShared) candidates = candidates.filter((row) => (how === 'all' ? new Set(words(query)).size : held.get(row.id)) >= opts.minShared);
    fellBack = how !== 'all' && !opts.terms;
    if (candidates.length > 0) break;
  }
  const all = new Set(words(query)).size;
  const holds = (row) => held.get(row.id) ?? all;
  // Not Math.min(...ranks): spread into arguments, a broad query's rows overflow the call stack.
  const bestRank = candidates.reduce((best, row) => Math.min(best, row.rank), Infinity);
  const results = candidates
    .map((row) => ({ ...row, score: score(row, { projectScope, bestRank }) }))
    .sort((a, b) => holds(b) - holds(a) || b.score - a.score || b.id - a.id)
    .slice(0, limit);

  const elsewhere = {};
  for (const row of rows) if (!inScope(row)) elsewhere[row.scope] = (elsewhere[row.scope] ?? 0) + 1;
  // Matches past the limit, counted, so a list cut short says so.
  const more = candidates.length - results.length;
  const best = results.reduce((most, row) => Math.max(most, holds(row)), 0);
  const loose = fellBack && results.length > 0 && best < LOOSE_BELOW;
  const found = { results, elsewhere, more, fellBack, best, loose };

  // Shown to someone who asked: used. What was matched and left out for scope or room was not — nor what a loose
  // match shows: one word in common is no use of a memory, and counted as one it kept a fact nobody needed from ever being put away.
  if (opts.record !== false && !loose) markHits(db, results.map((r) => r.id), now);
  return found;
}

/** Every memory connected to `id` by supersession, oldest first. */
export function history(db, id) {
  get(db, id);
  const seen = new Map();
  const queue = [id];
  while (queue.length > 0) {
    const current = queue.pop();
    if (seen.has(current)) continue;
    const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(current);
    if (!row) continue;
    seen.set(current, row);
    if (row.superseded_by !== null) queue.push(row.superseded_by);
    for (const prev of db.prepare('SELECT id FROM memories WHERE superseded_by = ?').all(current)) queue.push(prev.id);
  }
  return [...seen.values()].sort((a, b) => a.valid_from.localeCompare(b.valid_from) || a.id - b.id);
}

/**
 * The search indexes keep a deleted entry's words until they next merge, unless told to drop them at once. The
 * setting stays on once made. FTS5 has it from SQLite 3.42, which every Node this runs on bundles; a build linked
 * against an older system SQLite still purges, leaving those words to the next merge.
 */
function eraseFromIndexes(db) {
  const [major, minor] = db.prepare('SELECT sqlite_version() AS v').get().v.split('.').map(Number);
  if (major === 3 && minor < 42) return;
  db.exec(`
    INSERT INTO memories_fts(memories_fts, rank) VALUES ('secure-delete', 1);
    INSERT INTO user_turns_fts(user_turns_fts, rank) VALUES ('secure-delete', 1);
    INSERT INTO replies_fts(replies_fts, rank) VALUES ('secure-delete', 1);
  `);
}

const sameLetters = (text) => text.toLowerCase().replace(/\s+/g, ' ').trim();

/** A phrase shorter than both of these is too common to erase by: "we use bun" stands in conversations that are not about it. */
const PHRASE_MIN_WORDS = 5;
const PHRASE_MIN_CHARS = 25;

/**
 * Whether a text says any of `phrases` whole, whatever the case or the line breaks — a phrase counting only when it
 * is at least five words or twenty-five characters; never, when no phrase is that long.
 */
export function saying(phrases) {
  const needles = [...new Set(phrases.filter(Boolean).map(sameLetters))].filter((n) => n.length >= PHRASE_MIN_CHARS || n.split(' ').length >= PHRASE_MIN_WORDS);
  return (text) => needles.length > 0 && needles.some((n) => sameLetters(String(text ?? '')).includes(n));
}

const hasTable = (db, name) => db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;

/**
 * What of the journal a purge of this memory erases: the turn it cites, and every turn and reply, in any
 * conversation, that holds its whole body or the whole of the words it was drawn from — when that phrase is long
 * enough to be this memory's and not three words any conversation may hold (`saying`). A purge once took a long
 * plan in another conversation with a memory that said "we use bun". What only mentions part of it stays, and the
 * purge says so. `{ source, turns, replies, sessions }`: `source` the cited turn's id when it is here; `turns` and
 * `replies` as `{ id, ts, text }`, to be shown before they go.
 */
export function purgeReach(db, row) {
  const says = saying([row.source_quote, row.body]);
  const source = row.source_turn === null || row.source_turn === undefined ? null : (db.prepare('SELECT id, session_id FROM user_turns WHERE id = ?').get(row.source_turn) ?? null);
  const turns = [];
  const replies = [];
  const sessions = new Set([row.source_session ?? source?.session_id].filter(Boolean));
  // One row at a time: a journal of pasted logs is not read into memory whole.
  for (const t of db.prepare('SELECT id, session_id, ts, text FROM user_turns ORDER BY id').iterate()) {
    if (t.id !== source?.id && !says(t.text)) continue;
    turns.push({ id: t.id, ts: t.ts, text: t.text });
    sessions.add(t.session_id);
  }
  // A copy from before replies were kept has none.
  if (hasTable(db, 'replies')) {
    for (const r of db.prepare('SELECT id, session_id, ts, text FROM replies ORDER BY id').iterate()) {
      if (!says(r.text)) continue;
      replies.push({ id: r.id, ts: r.ts, text: r.text });
      sessions.add(r.session_id);
    }
  }
  return { source: source?.id ?? null, turns, replies, sessions: [...sessions] };
}

/** Every string a value holds, at any depth. */
const stringsIn = (value) => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : []);

/** What the passes proposed (`extractions.ops_json`) cleared wherever `which(row)` says: they keep that they ran. Returns how many. */
function clearProposals(db, which) {
  if (!hasTable(db, 'extractions')) return 0;
  let cleared = 0;
  for (const x of db.prepare('SELECT id, session_id, ops_json FROM extractions WHERE ops_json IS NOT NULL').all()) {
    if (!which(x)) continue;
    db.prepare('UPDATE extractions SET ops_json = NULL WHERE id = ?').run(x.id);
    cleared++;
  }
  return cleared;
}

/**
 * Erases what `purgeReach` finds, and what the passes over those conversations proposed: a pass keeps the model's
 * answer, the quote among it — those of the conversations touched, of the passes that filed the memory (`runs`), and
 * any other whose answer says it. The same rule for the database and for each backup. Returns the reach, with `ops`
 * the answers cleared.
 */
export function eraseSaid(db, row, { runs = [] } = {}) {
  const reach = purgeReach(db, row);
  for (const { id } of reach.turns) db.prepare('DELETE FROM user_turns WHERE id = ?').run(id);
  for (const { id } of reach.replies) db.prepare('DELETE FROM replies WHERE id = ?').run(id);
  const says = saying([row.source_quote, row.body]);
  const proposed = (json) => {
    try {
      return stringsIn(JSON.parse(json));
    } catch {
      return [json];
    }
  };
  const ops = clearProposals(db, (x) => reach.sessions.includes(x.session_id) || runs.includes(x.id) || proposed(x.ops_json).some(says));
  return { ...reach, ops };
}

const JOURNAL_TABLE = { turn: 'user_turns', reply: 'replies' };

/**
 * One turn or reply erased from a database — this one, or a backup: the row with that id and those very words (in a
 * copy, the number alone may be another row), and what the passes over its conversation proposed. False when the
 * row is not there.
 */
export function eraseRow(db, { kind, id, text, session_id: session }) {
  const table = JOURNAL_TABLE[kind];
  if (!hasTable(db, table) || Number(db.prepare(`DELETE FROM ${table} WHERE id = ? AND text = ?`).run(id, text).changes) === 0) return false;
  clearProposals(db, (x) => x.session_id === session);
  return true;
}

/**
 * `sumo forget --purge t12`: one turn or reply erased for good — what a memory's purge leaves when a conversation
 * only mentions part of it. `entry` is the journal row (`journalEntry` in sessions.mjs). Returns the ids of the
 * memories that cite the turn: they hold its words still, and are the user's to purge or keep.
 */
export function purgeRow(db, entry) {
  const cites = entry.kind === 'turn' ? db.prepare('SELECT id FROM memories WHERE source_turn = ? ORDER BY id').all(entry.id).map((m) => m.id) : [];
  tx(db, () => {
    eraseFromIndexes(db);
    eraseRow(db, entry);
  });
  // As for a memory: the write-ahead log still holds the pages as they were.
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return cites;
}

/**
 * Stops a memory being true. With `purge` it is erased outright, for things that should never have been stored: the
 * memory, the sentence it came from, and every turn and reply of the journal that says it whole (`eraseSaid`;
 * `erased_turns` and `erased_replies` are those rows). `actor`, `runId` and `reason` go into its history; `op`
 * names a letting-go that is not the user's.
 */
export function forget(db, id, { purge = false, now = new Date().toISOString(), actor, runId, reason, op = 'forgotten' } = {}) {
  const row = get(db, id);
  if (purge) {
    let erased = null;
    tx(db, () => {
      eraseFromIndexes(db);
      // A scanned fact let go for good stays let go: only its digest is kept, never its words.
      noteRetired(db, id);
      const runs = db.prepare('SELECT run_id FROM memory_events WHERE memory_id = ? AND run_id IS NOT NULL').all(id).map((e) => e.run_id);
      db.prepare('DELETE FROM memories WHERE id = ?').run(id);
      // Erasing the memory but keeping the sentence it came from, or an answer that said it back, would not be erasing it.
      erased = eraseSaid(db, row, { runs });
      noteEvent(db, id, 'purged', { actor, runId, now });
    });
    // The write-ahead log still holds the pages as they were before the delete; copy it into the file and empty it.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return { ...row, state: 'purged', erased_source: erased.source, erased_turns: erased.turns, erased_replies: erased.replies };
  }
  if (row.state === 'invalid') return row;
  return tx(db, () => {
    noteRetired(db, id);
    db.prepare(`UPDATE memories SET state = 'invalid', invalid_at = ? WHERE id = ?`).run(now, id);
    noteEvent(db, id, op, { actor, runId, reason, now });
    return get(db, id);
  });
}

/**
 * The user said yes to a memory held for them: from here on it carries the weight of something they stated, and it is
 * theirs — primary (`derived_by` cleared), never rebuilt with what an extractor drew.
 */
export function confirm(db, id, { byUser = true, now = new Date().toISOString(), sourceSession = null, sourceTurn = null, replace = () => true, yes = null } = {}) {
  const row = get(db, id);
  if (row.state !== 'unconfirmed') throw new Refusal(`m${id} is ${row.state} — only an unconfirmed memory can be confirmed`);
  // Held because what it says came from a page or an MCP server the model read: the model may not vouch for it.
  if (row.held_for === 'outside' && !byUser) throw new Refusal(`m${id} came from a conversation that read the web or an MCP server: only the user confirms it — on the memory page (/memory), or with sumo confirm in their own terminal`);
  return tx(db, () => {
    // What it replaces makes its own room. Otherwise the scope's cap holds for a yes as for a save: a derived memory is
    // put away for it, and where only the user's own are left the yes waits until they have let one go.
    const room = waitsToReplace(db, id) ? ROOM : roomFor(db, row, now);
    if (room.full) throw new Refusal(`m${id} still waits: ${scopeName(row.scope)} holds ${capOf(row.type)}, each one yours — let one go first (sumo forget <id>, or the memory page: sumo memory), then sumo confirm m${id}`);
    if (room.out) archive(db, room.out.id, { reason: FULL, now });
    // What it was saved to replace is replaced now — if that still stands: let go since, there is nothing to replace.
    // `replace(old)` may say no: from the model's shell a memory of the user's own is not replaced on the model's word (`unreplaced`).
    // It leaves before this one comes into force: the two may hold one topic, and a scope has one memory to a topic.
    const old = waitsToReplace(db, id);
    const done = old !== null && replace(old);
    if (done) markSuperseded(db, old.id, id, now, { actor: byUser ? 'user' : 'model-shell' });
    if (row.topic !== null && topicHolder(db, row) !== null) db.prepare('UPDATE memories SET topic = NULL WHERE id = ?').run(id);
    db.prepare(`UPDATE memories SET state = 'active', provenance = 'stated', derived_by = NULL WHERE id = ?`).run(id);
    // `yes`: the turn that was the user's yes, when the model's shell confirms on one — written here, so it answers nothing else.
    noteEvent(db, id, 'confirmed', { actor: byUser ? 'user' : 'model-shell', reason: yes === null ? null : `t${yes}`, now });
    // Confirmed because the user said it in a turn: kept with that turn, as a memory saved from one is.
    if (sourceTurn !== null && sourceTurn !== undefined) db.prepare('UPDATE memories SET source_session = ?, source_turn = ? WHERE id = ?').run(sourceSession ?? null, sourceTurn, id);
    return { ...get(db, id), replaced: done ? old.id : null, unreplaced: old !== null && !done ? old.id : null };
  });
}

/** Pins a memory, or lets it go again: pinned comes first where room is short — a project's card, the block a session starts with. Its history says who did it. */
export function setPinned(db, id, pinned, { actor, now = new Date().toISOString() } = {}) {
  const row = requireActive(db, id, pinned ? 'pinned' : 'unpinned');
  // As it already is: nothing changes, and its history gains no line.
  if (Boolean(row.pinned) === Boolean(pinned)) return row;
  return tx(db, () => {
    db.prepare('UPDATE memories SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, id);
    noteEvent(db, id, pinned ? 'pinned' : 'unpinned', { actor, now });
    return get(db, id);
  });
}

/**
 * The active memory of this kind and reach that already says `body`, the full stop it ends on aside, or null: the
 * same sentence added again is the one there, not a second line of every block. Case stays — it can be a name's.
 */
export function sameStatement(db, { type, body, project, which = 'active' }) {
  // A rule and a fact that say the same sentence are one memory; a workflow is told apart by its title, never here.
  const among = type === 'procedure' ? `type = 'procedure'` : `type != 'procedure'`;
  // Compared as a save is held against the user's message (`asTyped`): a copy in another case is the same copy.
  const mine = asTyped(storedBody(type, body).text);
  if (!mine) return null;
  // 'held': the copy the model's shell saved unsaid, still waiting for the user — saved again, it was asked about
  // again. 'rejected': the newest one the user said no to.
  const where = { active: `state = 'active'`, held: `state = 'unconfirmed' AND held_for = 'shell'`, rejected: `state = 'rejected'` }[which];
  const rows = db.prepare(`SELECT * FROM memories WHERE ${where} AND ${among} AND scope = ? ORDER BY id`).all(scopeFor(db, project)).filter((m) => asTyped(m.body) === mine);
  return (which === 'rejected' ? rows.at(-1) : rows[0]) ?? null;
}

/**
 * The memory saying `body` that the user let go — forgot or rejected — at or after `since` (an ISO time), or null:
 * a message of theirs from before they let it go is no licence to save it again. In any kind and reach.
 */
export function letGoSince(db, body, since) {
  const mine = asTyped(storedBody('fact', body).text);
  return (
    db
      .prepare(
        `SELECT m.* FROM memories m WHERE m.state IN ('invalid', 'rejected') AND m.type != 'procedure'
           AND EXISTS (SELECT 1 FROM memory_events e WHERE e.memory_id = m.id AND e.op IN ('forgotten', 'rejected') AND e.actor IN ('user', 'model-shell', 'unknown') AND e.ts >= ?)
         ORDER BY m.id DESC`,
      )
      .all(since)
      .find((m) => asTyped(m.body) === mine) ?? null
  );
}

/** A held memory given something to replace once the user says yes: written in its history, as `add` writes it. The memory named must still stand. */
export function replaceOnYes(db, id, oldId, { actor, now = new Date().toISOString() } = {}) {
  if (get(db, id).state !== 'unconfirmed') throw new Refusal(`m${id} does not wait for the user`);
  requireActive(db, oldId, 'superseded');
  noteEvent(db, id, WAITS_TO_REPLACE, { actor, reason: `m${oldId}`, now });
}

/**
 * Whether a memory is the user's own writing and in force: stated, primary (no extractor drew it), active. Retiring
 * one — forgetting it, putting another in its place — is theirs to say, never the model's shell's to do unasked.
 */
export const usersOwn = (row) => row?.state === 'active' && row.provenance === 'stated' && row.derived_by === null;

/**
 * The rule or fact in force that holds a topic in a scope, other than `id` — or null. One memory to a topic, whatever
 * its kind: it is what lets a new statement on a matter take the place of exactly the memory that says it, also when
 * the two were sorted differently — a rule corrected by what reads as a fact.
 */
const topicHolder = (db, { id = null, scope, topic }) =>
  db.prepare(`SELECT id FROM memories WHERE scope = ? AND type != 'procedure' AND topic = ? AND state = 'active' AND id IS NOT ? ORDER BY id LIMIT 1`).get(scope, topic, id)?.id ?? null;

/**
 * The one door through which a rule or fact in force is given a topic — the pass, a save, the tidy and an adoption all
 * come through it. A topic another memory of the same scope holds stays that one's: nothing is set, and its
 * id is returned; null when the topic was set. The table holds the same line by an index of its own.
 */
function setTopic(db, id, topic) {
  const row = get(db, id);
  const holder = topicHolder(db, { ...row, topic });
  if (holder === null) db.prepare('UPDATE memories SET topic = ? WHERE id = ?').run(topic, id);
  return holder;
}

/**
 * What the tidy's model gave a memory that had no topic or no search terms: each set only where the memory had none
 * and — for the topic — no other holds it. Whatever was given, the memory has now been asked about, once: its history
 * says so (`labelled`), and it is not put to the model again. Returns whether anything was set.
 */
export function label(db, id, { topic = null, keys = null, now = new Date().toISOString() }) {
  const row = get(db, id);
  return tx(db, () => {
    const named = row.topic === null && topic !== null && setTopic(db, id, topic) === null;
    const termed = row.keys === null && keys !== null;
    if (termed) db.prepare('UPDATE memories SET keys = ? WHERE id = ?').run(keys, id);
    noteEvent(db, id, LABELLED, { actor: 'dream', now });
    return named || termed;
  });
}
/** In a memory's history: the tidy asked the model for its topic and search terms. */
const LABELLED = 'labelled';
/** The rules and facts in force that have no topic or no search terms and were never asked about, oldest first. */
export const unlabelled = (db) =>
  db
    .prepare(
      `SELECT m.* FROM memories m WHERE m.state = 'active' AND m.scan_key IS NULL AND m.type != 'procedure' AND (m.keys IS NULL OR m.topic IS NULL)
         AND NOT EXISTS (SELECT 1 FROM memory_events e WHERE e.memory_id = m.id AND e.op = ?) ORDER BY m.id`,
    )
    .all(LABELLED);

/** What the user wrote, confirmed or pinned: never rewritten, dropped or put away by code unasked. */
export const theirs = (row) => row.derived_by === null || row.pinned === 1;

/**
 * A rule or fact filed under the other kind, or another topic, its words untouched (`sumo memory adopt`): its
 * history says what it was. A topic of null leaves the one it has; one another memory holds is not taken from it.
 */
export function relabel(db, id, { type, topic = null, actor, now = new Date().toISOString() }) {
  const row = requireActive(db, id, 'filed anew');
  if (!KINDS.includes(type) || !KINDS.includes(row.type)) throw new UsageError(`m${id} is filed as a rule or a fact, not as "${type}"`);
  if (row.type === type && (topic === null || topic === row.topic)) return row;
  return tx(db, () => {
    const wanted = topic ?? row.topic;
    if (row.type !== type) {
      // Its topic goes with it: a topic is the scope's, not a kind's.
      db.prepare('UPDATE memories SET type = ?, importance = ? WHERE id = ?').run(type, IMPORTANCE[type], id);
      noteEvent(db, id, 'retyped', { actor, reason: `was ${row.type}`, now });
    }
    if (wanted !== null && wanted !== row.topic) setTopic(db, id, wanted);
    return get(db, id);
  });
}

/** What a held memory waits to replace once the user says yes: that memory, if it still stands, else null. */
export function waitsToReplace(db, id) {
  const waited = db.prepare('SELECT reason FROM memory_events WHERE memory_id = ? AND op = ? ORDER BY id DESC LIMIT 1').get(id, WAITS_TO_REPLACE);
  const old = waited ? db.prepare(`SELECT * FROM memories WHERE id = ? AND state = 'active'`).get(Number(/^m(\d+)$/.exec(waited.reason ?? '')?.[1] ?? NaN)) : null;
  return old && old.id !== id ? old : null;
}

/** In a memory's history: the model's shell asked to retire it or change its gate (`reason` is the command, as the user would run it), and that request used. */
const RETIRE_ASKED = 'retire-asked';
const RETIRE_APPROVED = 'retire-approved';
/** How long a request waits for the user's answer: as long as the block asks about anything. */
const REQUEST_DAYS = 14;
const DAY_MS = 86_400_000;

/** Writes down that the model's shell asked for `command` on a memory of the user's own — once while it waits. */
export function askRetire(db, id, command, { now = new Date().toISOString() } = {}) {
  if (!retireAsked(db, id, command, now)) noteEvent(db, id, RETIRE_ASKED, { actor: 'model-shell', reason: command, now });
}
/** The request for `command` on this memory that still waits — asked within REQUEST_DAYS, not used since — as `{ ts }`, or null. */
function retireAsked(db, id, command, now = new Date().toISOString()) {
  const since = new Date(Date.parse(now) - REQUEST_DAYS * DAY_MS).toISOString();
  const asked = db.prepare('SELECT id, ts FROM memory_events WHERE memory_id = ? AND op = ? AND reason = ? AND ts >= ? ORDER BY id DESC LIMIT 1').get(id, RETIRE_ASKED, command, since);
  if (!asked) return null;
  return db.prepare('SELECT 1 FROM memory_events WHERE memory_id = ? AND op = ? AND id > ?').get(id, RETIRE_APPROVED, asked.id) ? null : { ts: asked.ts };
}
/** Every request that still waits, on a memory still in force: `{ id, command, memory }`, oldest first. */
export function retiresAsked(db, now = new Date().toISOString()) {
  const since = new Date(Date.parse(now) - REQUEST_DAYS * DAY_MS).toISOString();
  const rows = db.prepare(`SELECT DISTINCT e.memory_id AS id, e.reason AS command FROM memory_events e JOIN memories m ON m.id = e.memory_id AND m.state = 'active' WHERE e.op = ? AND e.ts >= ? ORDER BY e.id`).all(RETIRE_ASKED, since);
  return rows.filter((r) => retireAsked(db, r.id, r.command, now)).map((r) => ({ ...r, memory: get(db, r.id) }));
}
/**
 * A request the user answered by running `command` themselves: spent, so no block asks it again. One the command
 * retired the memory for needs no word here — a memory no longer in force is not asked about.
 */
export function retireAnswered(db, id, command, { now = new Date().toISOString() } = {}) {
  if (retireAsked(db, id, command, now)) noteEvent(db, id, RETIRE_APPROVED, { actor: 'user', reason: command, now });
}
/**
 * The memory a turn of the user's was already the yes to, or null: the turn is written on what it answered, as `t12`,
 * so one yes answers one question.
 */
export const yesTo = (db, turnId) => db.prepare(`SELECT memory_id AS id FROM memory_events WHERE reason = ? AND op = 'confirmed' ORDER BY id LIMIT 1`).get(`t${turnId}`)?.id ?? null;

/** The conversation a held memory was saved in, when that was written down (`heldIn` of `add`), or null. */
export const heldIn = (db, id) => db.prepare('SELECT reason FROM memory_events WHERE memory_id = ? AND op = ? ORDER BY id DESC LIMIT 1').get(id, HELD_IN)?.reason ?? null;

export function reject(db, id, now = new Date().toISOString(), { actor } = {}) {
  const row = get(db, id);
  if (row.state !== 'unconfirmed') throw new Refusal(`m${id} is ${row.state} — only an unconfirmed memory can be rejected`);
  return tx(db, () => {
    db.prepare(`UPDATE memories SET state = 'rejected', invalid_at = ? WHERE id = ?`).run(now, id);
    noteEvent(db, id, 'rejected', { actor, now });
    return get(db, id);
  });
}

/** Why a memory was put away, as its history says it: nobody was shown it in FACT_UNUSED_DAYS days, or its scope was full. */
const UNUSED = 'unused';
const FULL = 'full';
/** Nothing to put away and nothing held: a scope with room, or a memory no cap counts. */
const ROOM = { out: null, full: false };

/** The memories a cap counts in a scope: of one kind, in force, and not read off the project's files — those are the scanner's. */
const counted = (db, type, scope) => db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE type = ? AND scope = ? AND state = 'active' AND scan_key IS NULL`).get(type, scope).n;

/**
 * What a new memory of this kind does to its scope: `{ out, full }`. With room, nothing. In a scope at its cap, `out`
 * is the memory put away to make room — one a pass derived and the user never made their own, never a pinned one: of
 * rules, one never used first (no session loaded it, though it has been there a day: one filed a moment ago has had
 * no chance to be); then, and of facts, the least recently used. One in, one out: a
 * scope over its cap from before the caps (`sumo memory adopt` settles that) does not grow, and is not emptied here.
 * With nothing of the kind left but what the user wrote, confirmed or pinned, the scope is `full`: the new memory is
 * held for them, and nothing of theirs is put away by code.
 */
function roomFor(db, { type, scope }, now) {
  if (!(type in CAPS) || counted(db, type, scope) < CAPS[type]) return ROOM;
  const out = db
    .prepare(
      `SELECT * FROM memories WHERE type = ? AND scope = ? AND state = 'active' AND scan_key IS NULL AND derived_by IS NOT NULL AND pinned = 0
       ORDER BY (? = 'rule' AND hits = 0 AND created_at < ?) DESC, COALESCE(last_hit_at, created_at), id LIMIT 1`,
    )
    .get(type, scope, type, new Date(Date.parse(now) - DAY_MS).toISOString());
  return { out: out ?? null, full: !out };
}

/** The kind's cap, said where a scope is full: "30 rules". */
export const capOf = (type) => `${CAPS[type]} ${type}s`;

/**
 * Puts a memory away: `archived`, a state of its own — not deleted, not shown, not counted against a cap, found only
 * with `sumo search --archived`. `reason` goes into its history: `unused`, `full`, or what `sumo memory adopt` gave.
 */
export function archive(db, id, { reason, actor, runId, now = new Date().toISOString() }) {
  const row = requireActive(db, id, 'archived');
  return tx(db, () => {
    db.prepare(`UPDATE memories SET state = 'archived', invalid_at = ? WHERE id = ?`).run(now, id);
    noteEvent(db, id, 'archived', { actor, runId, reason, now });
    return { ...row, state: 'archived', invalid_at: now };
  });
}

/** Why a memory was put away, as its history has it, or null. */
export const archivedFor = (db, id) => db.prepare(`SELECT reason FROM memory_events WHERE memory_id = ? AND op = 'archived' ORDER BY id DESC LIMIT 1`).get(id)?.reason ?? null;

/** Whether what put it away was sumo's own housekeeping — its age, a full scope — and not a choice the user made (`sumo memory adopt`). */
export const putAwayByItself = (db, id) => [UNUSED, FULL].includes(archivedFor(db, id));

/**
 * Brings an archived memory back into force, used as of now. Its scope keeps its cap: where it is full, a derived
 * memory is put away in its place, and where only the user's own are left it is refused, saying how to choose.
 */
export function revive(db, id, { actor, now = new Date().toISOString() } = {}) {
  const row = get(db, id);
  if (row.state !== 'archived') throw new Refusal(`m${id} is ${row.state} — only an archived memory is brought back`);
  return tx(db, () => {
    const room = roomFor(db, row, now);
    if (room.full) throw new Refusal(`m${id} cannot come back: ${scopeName(row.scope)} already holds ${capOf(row.type)}, each one yours — let one go first (sumo forget <id>, or the memory page: sumo memory)`);
    // Its topic may have been given to another while it was away: that one keeps it.
    if (row.topic !== null && topicHolder(db, row) !== null) db.prepare('UPDATE memories SET topic = NULL WHERE id = ?').run(id);
    db.prepare(`UPDATE memories SET state = 'active', invalid_at = NULL, hits = hits + 1, last_hit_at = ? WHERE id = ?`).run(now, id);
    noteEvent(db, id, 'revived', { actor, now });
    if (room.out) archive(db, room.out.id, { reason: FULL, now });
    return { ...get(db, id), archived: room.out?.id ?? null };
  });
}

/** A scope as a sentence names it. */
const scopeName = (scope) => (scope === 'global' ? 'global memory' : scope.slice('project:'.length));

/**
 * Puts away the facts a pass derived that nobody was shown in FACT_UNUSED_DAYS days — found by a search, handed over
 * before a question or to a job — counted from the day they were filed when never used. Never one the user typed,
 * confirmed or pinned: theirs does not age out. Never a rule, a workflow or what was read off a project's files.
 * Returns how many went.
 */
export function archiveUnused(db, now = new Date().toISOString()) {
  const before = new Date(Date.parse(now) - FACT_UNUSED_DAYS * DAY_MS).toISOString();
  const unused = db.prepare(`SELECT id FROM memories WHERE type = 'fact' AND state = 'active' AND scan_key IS NULL AND derived_by IS NOT NULL AND pinned = 0 AND COALESCE(last_hit_at, created_at) < ?`).all(before);
  tx(db, () => {
    for (const { id } of unused) archive(db, id, { reason: UNUSED, now });
  });
  return unused.length;
}
