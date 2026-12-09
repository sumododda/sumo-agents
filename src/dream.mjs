import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { topicOf } from './apply.mjs';
import { NONE_ASKABLE } from './catalog.mjs';
import { getMeta, setMeta, tx } from './db.mjs';
import { memoryModel } from './ledger.mjs';
import { archiveUnused, FACT_UNUSED_DAYS, storedKeys } from './memory.mjs';
import { callModel, failure, logRun } from './model.mjs';
import { REPO_ROOT } from './paths.mjs';
import { JOURNAL_DAYS, pruneJournal } from './sessions.mjs';
import { clip } from './text.mjs';

/**
 * Memory's tidy, the second half of the one memory pass: weekly, memory is kept small. Code puts away the facts
 * nobody was shown in two months and prunes the journal past its thirty days; the model `memory.model` names gives a
 * topic and search terms to the memories that have none. It reads memory only; conversations are read once, by the
 * filing half (scribe.mjs).
 */

/** How long memory goes between tidies. */
const TIDY_EVERY_MS = 7 * 86_400_000;
/** Memories given a topic and search terms in one call. */
const KEYS_PER_CALL = 20;
/**
 * Calls a tidy makes for them before it leaves the rest to next week. One call could not keep up: the owner said
 * twenty memories a week, and after ten weeks 104 of 127 had no search terms.
 */
const CATCH_UP_CALLS = 5;
const KEYS_CURSOR = 'dream.keys_cursor';
const LAST_TIDY = 'dream.last_tidy';
const NO_USAGE = { inputTokens: 0, outputTokens: 0, costUsd: 0, cacheReadTokens: null, cacheCreationTokens: null };

/**
 * Whether memory from before there were rules and facts still waits for `sumo memory adopt` (the migration says so, the
 * adoption clears it). While it does, nothing is put away for its age and the journal is not pruned: the first prune
 * of an old home takes months of history, and that is shown and counted in the plan before the user's yes.
 */
const ADOPT = 'memory.adopt';
export const adoptDue = (db) => getMeta(db, ADOPT) === 'due';
export const noteAdopted = (db, now) => setMeta(db, ADOPT, now);

/** The memories the model step reads: in force, the user's rather than read off a repository, and not workflows. */
const tidyable = (db) => db.prepare(`SELECT * FROM memories WHERE state = 'active' AND scan_key IS NULL AND type != 'procedure' ORDER BY id`).all();

const KEYS_SCHEMA = {
  type: 'object',
  properties: {
    memories: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'integer' }, topic: { type: 'string' }, keys: { type: 'array', items: { type: 'string' } } },
        required: ['id', 'topic', 'keys'],
        additionalProperties: false,
      },
    },
  },
  required: ['memories'],
  additionalProperties: false,
};

const added = (x, y) => ({ ...x, inputTokens: x.inputTokens + y.inputTokens, outputTokens: x.outputTokens + y.outputTokens, costUsd: x.costUsd + y.costUsd });

/**
 * A topic and search terms for memories that have none, so a search in other words finds them and a later statement
 * on the same matter takes their place: the next batch from where the last call stopped, leaving out those this tidy
 * has asked about already (`asked`, a Set of ids it adds to) — a memory the model gave nothing for is not asked again
 * until next week. Each term passes the same check as the filing pass's (`storedKeys`), a topic the same as its
 * (`topicOf`); a bad one is dropped, never stored. What a memory already has is never replaced.
 */
async function fillKeys(db, { now, asked: before }) {
  const out = { applied: [], dropped: [], usage: NO_USAGE, calls: 0, error: null, stop: false };
  const lacking = tidyable(db).filter((m) => (m.keys === null || m.topic === null) && !before.has(m.id));
  const from = Number(getMeta(db, KEYS_CURSOR) ?? 0);
  const batch = [...lacking.filter((m) => m.id > from), ...lacking.filter((m) => m.id <= from)].slice(0, KEYS_PER_CALL);
  if (batch.length === 0) return out;
  for (const m of batch) before.add(m.id);
  const system = readFileSync(join(REPO_ROOT, 'prompts', 'dream.md'), 'utf8').trim();
  const prompt = ['A topic and search terms for each memory:', ...batch.map((m) => `[m${m.id}] ${clip(m.body, 300)}`)].join('\n');
  const model = memoryModel(db);
  // Paid for like every call of the pass, and a row of the ledger whatever came back.
  const result = model === null ? failure(NONE_ASKABLE) : await callModel(db, { system, prompt, schema: KEYS_SCHEMA, model, kind: 'dream-keys' });
  const log = (note) => logRun(db, { kind: 'dream', model: model ?? 'none', result, note, now });
  out.calls = 1;
  out.usage = result.usage;
  if (!result.ok) {
    out.error = result.error;
    log(result.error);
    return out;
  }
  const answers = Array.isArray(result.data?.memories) ? result.data.memories : null;
  if (!answers) {
    out.dropped.push('search terms: the answer had no list of memories');
    log('the answer had no list of memories');
    setMeta(db, KEYS_CURSOR, batch.at(-1).id);
    return { ...out, stop: true };
  }
  const waiting = new Map(batch.map((m) => [m.id, m]));
  const given = [];
  tx(db, () => {
    for (const answer of answers) {
      const m = waiting.get(Number(answer?.id));
      if (!m) {
        out.dropped.push(`search terms for m${JSON.stringify(answer?.id)}: not one of the memories asked`);
        continue;
      }
      const topic = m.topic === null ? topicOf(answer.topic) : null;
      const keys = m.keys === null ? storedKeys(answer.keys, m.body) : null;
      if (!topic && !keys) continue;
      db.prepare('UPDATE memories SET topic = COALESCE(topic, ?), keys = COALESCE(keys, ?) WHERE id = ?').run(topic, keys, m.id);
      waiting.delete(m.id);
      given.push(`m${m.id}`);
    }
  });
  setMeta(db, KEYS_CURSOR, batch.at(-1).id);
  if (given.length > 0) out.applied.push(`a topic and search terms for ${given.length} memor${given.length === 1 ? 'y' : 'ies'}: ${given.join(', ')}`);
  log(`search terms for ${given.length} of ${batch.length}`);
  return out;
}

/**
 * What code keeps small with no model: the facts nobody was shown in FACT_UNUSED_DAYS days are archived, and turns and
 * replies older than JOURNAL_DAYS leave the journal. Each is said with its count, never done unsaid. Nothing while
 * the home waits to be adopted — that is said instead, when there would be something to do.
 */
function keepSmall(db, now) {
  if (adoptDue(db)) {
    const old = pruneJournal(db, { now, dry: true });
    return old.turns + old.replies > 0 ? ['memory from before waits to be adopted: until then nothing is archived for its age and the journal is not pruned — sumo memory adopt shows the plan'] : [];
  }
  const lines = [];
  const unused = archiveUnused(db, now);
  if (unused > 0) lines.push(`archived ${unused} fact${unused === 1 ? '' : 's'} nobody was shown in ${FACT_UNUSED_DAYS} days (sumo search --archived finds them, and brings one back)`);
  const pruned = pruneJournal(db, { now });
  if (pruned.turns + pruned.replies > 0) {
    lines.push(`pruned ${pruned.turns} turn${pruned.turns === 1 ? '' : 's'} and ${pruned.replies} repl${pruned.replies === 1 ? 'y' : 'ies'} older than ${JOURNAL_DAYS} days from the journal${pruned.unread > 0 ? ` — ${pruned.unread} of the turns no pass had read` : ''}`);
  }
  return lines;
}

/**
 * Whether the weekly tidy is due: a week since the last one, with something to tidy. Never tidied, the week runs from
 * the oldest memory — memory a day old has nothing to tidy yet. Pure: it reads, never runs.
 */
export function tidyDue(db, now = new Date().toISOString()) {
  const since = getMeta(db, LAST_TIDY) ?? db.prepare(`SELECT MIN(created_at) AS at FROM memories WHERE state = 'active' AND scan_key IS NULL`).get()?.at;
  if (!since || Date.parse(now) - Date.parse(since) < TIDY_EVERY_MS) return false;
  return Boolean(db.prepare(`SELECT 1 FROM memories WHERE state = 'active' AND scan_key IS NULL LIMIT 1`).get());
}

/**
 * The tidy: what is old put away and pruned (`keepSmall`, no model), then topics and search terms filled in — a few
 * calls, until it has caught up with what was said since, stopping at the first the model cannot answer (keeper.mjs
 * then rests it six hours: a model that is down is asked once, not five times). Run when the week is up, or now when
 * asked (`sumo memory run --tidy`); the caller decides which, and holds the lock. With `memory.model` off only the
 * first half runs. A tidy the model could not answer stays due.
 */
export async function runDream(db, { now = new Date().toISOString() } = {}) {
  const kept = keepSmall(db, now);
  const tidy = { applied: [...kept], dropped: [], usage: NO_USAGE, calls: 0, error: null };
  const off = memoryModel(db) === 'off';
  const asked = new Set();
  while (!off && tidy.calls < CATCH_UP_CALLS) {
    const out = await fillKeys(db, { now, asked });
    if (out.calls === 0) break;
    tidy.calls += out.calls;
    tidy.applied.push(...out.applied);
    tidy.dropped.push(...out.dropped);
    tidy.usage = added(tidy.usage, out.usage);
    tidy.error = out.error;
    if (out.error || out.stop) break;
  }
  if (!tidy.error) setMeta(db, LAST_TIDY, now);
  // Nothing put away and nobody asked is nothing to say; a call that was paid for is said, whatever it gave.
  if (tidy.calls === 0 && kept.length === 0) return { skipped: off ? 'memory.model is off' : 'memory has nothing to tidy' };
  if (tidy.error && tidy.applied.length === 0) return { ok: false, error: tidy.error, applied: [], dropped: tidy.dropped, usage: tidy.usage };
  return { ok: true, error: null, applied: tidy.applied, dropped: tidy.dropped, usage: tidy.usage };
}
