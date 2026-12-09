import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { topicOf } from './apply.mjs';
import { NONE_ASKABLE } from './catalog.mjs';
import { getMeta, setMeta, tx } from './db.mjs';
import { memoryModel } from './ledger.mjs';
import { archiveUnused, FACT_UNUSED_DAYS, label, storedKeys, unlabelled } from './memory.mjs';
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
const LAST_TIDY = 'dream.last_tidy';
const NO_USAGE = { inputTokens: 0, outputTokens: 0, costUsd: 0, cacheReadTokens: null, cacheCreationTokens: null };

/**
 * Whether memory from before there were rules and facts still waits for `sumo memory adopt` (the migration says so, the
 * adoption clears it). While it does, nothing is put away for its age, the journal is not pruned and the model is asked
 * nothing about it: the first prune
 * of an old home takes months of history, and that is shown and counted in the plan before the user's yes.
 */
const ADOPT = 'memory.adopt';
export const adoptDue = (db) => getMeta(db, ADOPT) === 'due';
export const noteAdopted = (db, now) => setMeta(db, ADOPT, now);
/** Whether this home was ever marked as waiting: one that never was has nothing from before. */
export const adoptKnown = (db) => getMeta(db, ADOPT) !== null;
/** What a chat says once as it opens on a home that waits — to the user, by code, so the model need not be told to say it. */
export const ADOPT_NOTE = 'memory from an earlier sumo waits to be adopted: sumo memory adopt shows a plan — nothing is archived, pruned or sorted until you take it';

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
 * on the same matter takes their place: the oldest batch nobody has asked about. Each term passes the same check as
 * the filing pass's (`storedKeys`), a topic the same as its (`topicOf`) and goes through the one door a topic is set
 * by (`label`): one another memory of the scope and kind holds is left empty — the memory stays findable by its
 * terms — and what a memory already has is never replaced. Every memory of a batch the model answered is asked about
 * once, whatever it was given: one it had nothing for is not put to it again next week, and the week after.
 */
async function fillKeys(db, { now }) {
  const out = { applied: [], dropped: [], usage: NO_USAGE, calls: 0, error: null, stop: false };
  const batch = unlabelled(db).slice(0, KEYS_PER_CALL);
  if (batch.length === 0) return out;
  const system = readFileSync(join(REPO_ROOT, 'prompts', 'dream.md'), 'utf8').trim();
  const prompt = ['A topic and search terms for each memory:', ...batch.map((m) => `[m${m.id}] ${clip(m.body, 300)}`)].join('\n');
  const model = memoryModel(db);
  // Paid for like every call of the pass, and a row of the ledger whatever came back.
  const result = model === null ? failure(NONE_ASKABLE) : await callModel(db, { system, prompt, schema: KEYS_SCHEMA, model, kind: 'dream-keys' });
  const log = (note) => logRun(db, { kind: 'dream', model: model ?? 'none', result, note, now });
  out.calls = 1;
  out.usage = result.usage;
  // A model that could not be asked leaves them unasked: the tidy stays owed.
  if (!result.ok) {
    out.error = result.error;
    log(result.error);
    return out;
  }
  const answers = Array.isArray(result.data?.memories) ? result.data.memories : null;
  const given = new Map();
  for (const answer of answers ?? []) {
    if (batch.some((m) => m.id === Number(answer?.id))) given.set(Number(answer.id), answer);
    else out.dropped.push(`search terms for m${JSON.stringify(answer?.id)}: not one of the memories asked`);
  }
  const named = [];
  tx(db, () => {
    for (const m of batch) {
      const answer = given.get(m.id);
      if (label(db, m.id, { topic: topicOf(answer?.topic), keys: storedKeys(answer?.keys ?? [], m.body), now })) named.push(`m${m.id}`);
    }
  });
  if (!answers) {
    out.dropped.push('search terms: the answer had no list of memories');
    log('the answer had no list of memories');
    return { ...out, stop: true };
  }
  if (named.length > 0) out.applied.push(`a topic and search terms for ${named.length} memor${named.length === 1 ? 'y' : 'ies'}: ${named.join(', ')}`);
  log(`search terms for ${named.length} of ${batch.length}`);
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
    return old.turns + old.replies > 0 ? ['memory from before waits to be adopted: until then nothing is archived for its age, the journal is not pruned and no topics are filled in — sumo memory adopt shows the plan'] : [];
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
  // Nor is the model asked about memory a plan is still to sort: a topic given now would be on what adoption may drop
  // or reword, and would make a plan the user is reading out of date.
  const off = memoryModel(db) === 'off' || adoptDue(db);
  while (!off && tidy.calls < CATCH_UP_CALLS) {
    const out = await fillKeys(db, { now });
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
  if (tidy.calls === 0 && kept.length === 0) return { skipped: memoryModel(db) === 'off' ? 'memory.model is off' : 'memory has nothing to tidy' };
  if (tidy.error && tidy.applied.length === 0) return { ok: false, error: tidy.error, applied: [], dropped: tidy.dropped, usage: tidy.usage };
  return { ok: true, error: null, applied: tidy.applied, dropped: tidy.dropped, usage: tidy.usage };
}
