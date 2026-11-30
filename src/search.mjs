import { LOOSE_BELOW, markHits, recordMiss, resolveProject, search } from './memory.mjs';
import { searchJournal } from './sessions.mjs';
import { distance, ftsWord, stem, words } from './text.mjs';

/** How many lines of the conversations follow memories that answered: the memories are the answer, these are where it was said. */
const SAID_AFTER_MEMORIES = 3;
const NONE = { results: [], hits: [], elsewhere: {}, more: 0, best: 0 };
/** The three indexes a word can be in: memories, what the user said, what sumo answered — each with the table its text is in. */
const INDEXES = [['memories_fts', 'memories', 'body'], ['user_turns_fts', 'user_turns', 'text'], ['replies_fts', 'replies', 'text']];
/** A word shorter than this is not guessed at, nor guessed: "logo" is one letter from "log", "sleek" from "seek", and neither was meant. */
const MEANT_MIN = 5;
/** How much of a typed word a stem must start with to be read back to its written words, and how many such stems are. */
const MEANT_START = 3;
const MEANT_STEMS = 12;
/** How many texts holding the guessed stem are read for the word as someone wrote it. */
const MEANT_READ = 5;

/** Whether any index holds the word, in any scope. */
const known = (db, word) => INDEXES.some(([fts]) => db.prepare(`SELECT 1 FROM ${fts} WHERE ${fts} MATCH ? LIMIT 1`).get(ftsWord(word)) !== undefined);

/**
 * The word in the indexes one letter away from a word no index holds, or null: "colour" typed, "color" said. The
 * indexes keep words by their stems, so the typed word and its stem are both compared, the stem found most often
 * wins, and what is returned is that word as a text has it. Offered, never searched for: the search says what was
 * typed found, and a guess run in its place would answer a question nobody asked.
 */
function meant(db, word) {
  if (word.length < MEANT_MIN || /\d/.test(word)) return null;
  // In the connection's own temp schema: the user's database gains no table.
  for (const [fts] of INDEXES) db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS temp.vocab_${fts} USING fts5vocab('main', '${fts}', 'row')`);
  const typed = [...new Set([word, stem(word)])];
  const terms = db
    .prepare(`SELECT term, SUM(doc) AS docs FROM (${INDEXES.map(([fts]) => `SELECT term, doc FROM temp.vocab_${fts} WHERE length(term) BETWEEN ?1 AND ?2`).join(' UNION ALL ')}) GROUP BY term ORDER BY docs DESC, term`)
    .all(MEANT_MIN, word.length + 1);
  // The stem back to the words someone wrote: those starting as it does, in the texts that hold it, nearest what was typed first.
  const writtenAs = (term) => {
    const start = term.slice(0, Math.max(3, term.length - 1));
    const written = new Set();
    // Asked for by how they start: asked for as a word, the index stems the stem again — "deploy", kept for "deployment", becomes "deploi".
    const asStart = `"${start.replaceAll('"', '""')}"*`;
    for (const [fts, table, column] of INDEXES) {
      const rows = db.prepare(`SELECT t.${column} AS text FROM ${fts} JOIN ${table} t ON t.id = ${fts}.rowid WHERE ${fts} MATCH ? LIMIT ?`).all(asStart, MEANT_READ);
      for (const { text } of rows) for (const w of text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []) if (w.startsWith(start) && w !== word) written.add(w);
    }
    return [...written].sort((a, b) => distance(a, word) - distance(b, word) || a.length - b.length || (a < b ? -1 : 1));
  };
  const near = terms.find(({ term }) => typed.some((t) => distance(t, term) === 1));
  if (near) return writtenAs(near.term)[0] ?? near.term;
  // The index's stem can be letters away from the word it keeps — "polici" for "policy", "deploy" for "deployment" —
  // so no stem is one letter from "polcy". The stems that start as the typed word does are read back to the words
  // written, and one of those a letter away is the word meant.
  for (const { term } of terms.filter((t) => t.term.slice(0, MEANT_START) === word.slice(0, MEANT_START)).slice(0, MEANT_STEMS)) {
    const [nearest] = writtenAs(term);
    if (nearest && distance(nearest, word) === 1) return nearest;
  }
  return null;
}

/**
 * The one search: memories first, then the conversations themselves — what the user typed and what sumo answered.
 * Only extracted facts used to be searched, and a topic talked through at length and never made a memory of was a
 * miss. All the words are tried first, across both; only when neither holds them all in scope is any word tried; and
 * only when no word typed is in scope as it stands, words starting with them ("qwen" finds "Qwen3-4B": `prefix`).
 *
 * When memories answer, a few lines of the conversations follow them; when none does, the conversations are the
 * answer and the search is not a miss. A miss is kept when nothing is shown, or when what is shown is `loose`: the
 * search had several words, fell back to any of them, and no line holds two. Memories shown count as used — not
 * those of a loose match, which answered nothing; rows of the conversations carry no such count.
 *
 * `turns` leaves memories out (and keeps no miss: nothing was asked of memory); `type` leaves the conversations out,
 * a type being a kind of memory. `record: false` is a search nobody asked — a replay, a check: nothing shown counts
 * as used and no miss is kept. The rest — `project`, `everywhere`, `all`, `since`, `before`, `limit` — is as
 * `memory.search` has it, and holds for both. Returns `{ memories, conversations, more, moreSaid, elsewhere, loose,
 * prefix, allElsewhere, byWord, didYouMean }`: `more` and `moreSaid` count what matched in scope and was not shown,
 * `elsewhere` what other projects hold, by scope. `allElsewhere` is what other projects hold with every word, when
 * nothing in scope does: the answer is there, and a count of any-word matches would not say so. For a search that
 * answered nothing, `byWord` is how many lines in scope hold each word (`[{ word, lines }]`, when it was loose) and
 * `didYouMean` a word one letter from each word no index holds (`[{ word, meant }]`).
 */
export function searchAll(db, query, opts = {}) {
  const slug = opts.project ? resolveProject(db, opts.project) : null;
  const now = opts.now ?? new Date().toISOString();
  const limit = opts.limit ?? 8;
  const { everywhere, since, before } = opts;
  const asked = [...new Set(words(query))];
  const several = asked.length > 1;
  const inMemory = (text, terms, most) => (opts.turns ? NONE : search(db, text, { project: opts.project, type: opts.type, all: opts.all, everywhere, since, before, limit: most, now, terms, record: false }));
  const inSaid = (text, terms, most) => (opts.type ? NONE : searchJournal(db, text, { terms, project: slug, everywhere, since, before, limit: most }));
  const merged = (a, b) => Object.entries(b).reduce((sum, [scope, n]) => ({ ...sum, [scope]: (sum[scope] ?? 0) + n }), { ...a });

  let found = { memories: NONE, said: NONE, how: 'all' };
  let allElsewhere = {};
  for (const how of several ? ['all', 'any', 'prefix'] : ['all', 'prefix']) {
    const memories = inMemory(query, how, limit);
    const said = inSaid(query, how, memories.results.length > 0 ? Math.min(limit, SAID_AFTER_MEMORIES) : limit);
    const any = memories.results.length + said.hits.length > 0;
    // Words by how they start are a last try: finding nothing, they leave the counts of the words as typed standing.
    if (how !== 'prefix' || any) found = { memories, said, how };
    if (how === 'all' && !any) allElsewhere = merged(memories.elsewhere, said.elsewhere);
    if (any) break;
  }
  const { memories, said, how } = found;
  const shown = memories.results.length + said.hits.length;
  const loose = how !== 'all' && several && shown > 0 && Math.max(memories.best, said.best) < LOOSE_BELOW;
  const missed = shown === 0 || loose;
  if (!opts.turns && opts.record !== false) {
    if (!loose) markHits(db, memories.results.map((m) => m.id), now);
    if (missed) recordMiss(db, query, everywhere ? 'everywhere' : slug ? `project:${slug}` : 'global', now);
  }
  // What the next search can be made of: how many lines hold each word alone, and a word that may have been meant.
  const alone = (word) => {
    const [m, t] = [inMemory(word, 'all', 1), inSaid(word, 'all', 1)];
    return m.results.length + m.more + t.hits.length + t.more;
  };
  const byWord = loose ? asked.map((word) => ({ word, lines: alone(word) })) : [];
  const didYouMean = [];
  for (const word of missed ? asked : []) {
    const guess = known(db, word) ? null : meant(db, word);
    if (guess) didYouMean.push({ word, meant: guess });
  }
  const elsewhere = merged(memories.elsewhere, said.elsewhere);
  return { memories: memories.results, conversations: said.hits, more: memories.more, moreSaid: said.more, elsewhere, loose, prefix: how === 'prefix', allElsewhere: how === 'all' ? {} : allElsewhere, byWord, didYouMean };
}
