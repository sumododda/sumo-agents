import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sentenceOf, topicOf } from './apply.mjs';
import { NONE_ASKABLE } from './catalog.mjs';
import { tx } from './db.mjs';
import { adoptDue, adoptKnown, noteAdopted } from './dream.mjs';
import { exportMarkdown } from './export.mjs';
import { memoryModel } from './ledger.mjs';
import * as memory from './memory.mjs';
import { Refusal, UsageError } from './memory.mjs';
import { callModel, logRun, MAX_API_ANSWER_TOKENS, priceOf } from './model.mjs';
import { paths, REPO_ROOT } from './paths.mjs';
import { scopeLabel } from './render.mjs';
import { JOURNAL_DAYS, pruneJournal } from './sessions.mjs';
import { clip, estimateTokens, localDay, overlap, spaced } from './text.mjs';

/**
 * `sumo memory adopt`: memory from before there were rules and facts, carried into the new process. The migration
 * already mapped every memory by code and lost none; this asks the filing model to read them and propose, for each,
 * to keep it as a rule or a fact in one clean sentence with a topic, to merge it into another, or to drop it — and
 * writes that down as a plan. Nothing is changed by the plan being made. `--apply <plan>` makes exactly what that
 * file said when the question was put, in one transaction, after the user's yes, with a copy of the database made
 * first: a drop or a merge is an archive with its reason in the memory's history, never a row deleted or replaced,
 * and the journal is pruned to its thirty days then.
 *
 * The model proposes and code decides, here as in the pass: every proposal is checked, a batch that is wrong is
 * refused whole and its memories kept as they are. What the user wrote, confirmed or pinned is kept exactly as it is
 * — its words, its kind, its topic: whatever the model would change of it is only a suggestion, taken when the user
 * moves it under its own heading, and then said in full in the question their yes answers.
 */

/**
 * What a memory costs in the answer, in tokens — its entry, and the thinking before it, which is billed as answer and
 * counts toward the limit. Measured on the owner's 127 memories with the cheapest model (Dec 9 2026), the answers
 * read off the wire: an entry is some 60 tokens, and the thinking was the rest — 6,539 of one answer's 8,167 for 19
 * memories, 430 a memory, and 44,345 for the run. Twice a run on that database left memories without a proposal:
 * forty to a call, then nineteen, did not fit. So the thinking is turned down (`EFFORT`), an entry carries only what
 * its action needs (`SCHEMA`), and a call is sized by the worst that was measured, not the mean. At the lowest effort
 * a first answer is rarely thought about — 25 to 55 tokens a memory — and one asked again with what was wrong is:
 * 5,670 tokens for 11 memories at the worst, 520 a memory.
 */
const ANSWER_TOKENS_EACH = 520;
/** What a memory costs in the answer over a whole run, the answers asked again included: what "likely about" is reckoned from. */
const ANSWER_TOKENS_LIKELY = 200;
/** How much of an answer's limit a call plans to fill: the rest is room for a model that writes more than was measured. */
const ANSWER_FILL = 0.7;
/** The most memories one call reads: what fills that share of an answer. */
const BATCH = Math.floor((MAX_API_ANSWER_TOKENS * ANSWER_FILL) / ANSWER_TOKENS_EACH);
/**
 * The limit a call of n memories is sent with: room to think, and more than a memory was ever measured to cost. Its
 * own, not the most any answer gets — a call of one memory that could spend 8,192 tokens would make the bound said
 * before the first call five times what it is.
 */
const answerLimit = (n) => Math.min(MAX_API_ANSWER_TOKENS, 1536 + 640 * n);
/**
 * The length a sentence is asked for at, under the 200 that may be stored (apply.mjs): a model does not count
 * characters, and asked for "under 200" it wrote 210 to 260 — six answers of one live run were refused for it.
 */
const SENTENCE_ASKED = 160;
/** Sorting needs little thought, and every model takes an effort (catalog.mjs lists none that does not). */
const EFFORT = 'low';
/** Two memories this near in words may say one thing: where a scope is read in several calls they are kept in one. */
const NEAR = 0.9;
/** How often a call is asked again with what was wrong with its answer, before its memories are asked for in halves. */
const TRIES = 2;
/**
 * Every call a batch of n memories can come to: itself, and — should each answer be cut off or wrong — its halves,
 * and theirs, down to the one memory. The sizes of those calls; each may be asked TRIES times. This is what makes
 * the halving always able to finish, and the price said before the first call a bound all the same.
 */
const halvings = (n) => (n <= 1 ? [n] : [n, ...halvings(Math.ceil(n / 2)), ...halvings(Math.floor(n / 2))]);
/** How much of what was wrong with an answer is sent back with the request to mend it: the bound's input counts it. */
const PROBLEMS_MAX = 1500;
/** Characters to a token, reckoned low, so that a prompt's tokens are never under-counted in the price said beforehand. */
const CHARS_PER_TOKEN_LOW = 2.5;
const REASON_MAX = 120;
const SHOWN = 90;
/** How many copies of the database adoption keeps beside its plans: the newest. Never among the weekly backups, whose five a few dry runs would push out. */
const COPIES_KEPT = 3;
const CAP = { rule: memory.RULES_MAX, fact: memory.FACTS_MAX };

/** The memories adoption is about: in force, the user's rather than read off a repository, and not workflows. */
const candidates = (db) => db.prepare(`SELECT * FROM memories WHERE state = 'active' AND scan_key IS NULL AND type != 'procedure' ORDER BY scope, id`).all();

/**
 * A memory as a plan's line was written for it: a short digest of what the line rests on or may change. A plan is for
 * the memories it names, as they stood — one of those forgotten, reworded or refiled since is another memory; one
 * filed meanwhile, which no line names, is not the plan's business.
 */
const stoodAs = (m) => createHash('sha256').update(JSON.stringify([m.type, m.scope, m.body, m.topic, m.state, m.pinned, m.derived_by])).digest('hex').slice(0, 8);

const SCHEMA = {
  type: 'object',
  properties: {
    memories: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          action: { type: 'string', enum: ['rule', 'fact', 'merge', 'drop'] },
          topic: { type: 'string', description: 'rule and fact only: the one matter it is about, two or three lowercase words joined by hyphens' },
          sentence: { type: 'string', description: `rule and fact only, and only when the memory is not already one clean sentence: it, reworded, under ${SENTENCE_ASKED} characters` },
          into: { type: 'integer', description: 'merge only: the id of the memory in this list, of the same kind, that says it' },
          reason: { type: 'string', description: 'drop only: why, under 60 characters' },
        },
        // Nothing an entry does not need is written, or paid for: a kept memory that reads well as it is is an id, an action and a topic.
        required: ['id', 'action'],
        additionalProperties: false,
      },
    },
  },
  required: ['memories'],
  additionalProperties: false,
};

/** Why a memory's words are no sentence to keep as they stand — too long, over a line, a question — or null: code's to tell, not a model's to count. */
function noSentence(m) {
  try {
    sentenceOf(m.body);
    return null;
  } catch (cause) {
    return cause.message;
  }
}
const shownTo = (m) => `[m${m.id}] (${memory.theirs(m) ? 'theirs' : 'derived'} · ${m.type} · said ${m.valid_from.slice(0, 10)} · ${m.hits === 0 ? 'never used' : `used ${m.hits}×`}${noSentence(m) ? ' · needs a sentence' : ''}) ${m.body.replace(/\s+/g, ' ').trim()}`;
const promptFor = (batch, problems) =>
  [
    `Memories of ${batch[0].scope === 'global' ? 'the user, holding everywhere' : `the project "${scopeLabel(batch[0].scope)}"`} — propose one entry for each:`,
    ...batch.map(shownTo),
    ...(problems.length > 0 ? ['', 'Your last answer was refused. Answer again, whole, with these mended:', clip(problems.map((p) => `- ${p}`).join('\n'), PROBLEMS_MAX)] : []),
  ].join('\n');

/**
 * A batch's answer held to the rules: `{ entries, problems }`. Every memory shown is answered once and no other; a
 * kept one has a sentence that may be stored (`sentenceOf`) and a topic (`topicOf`) no other kept one of its kind
 * shares; a merge names a memory of the batch that is itself kept, as the kind the merged one is; a drop says why. Any
 * problem refuses the whole answer.
 */
function readProposals(batch, answer) {
  const problems = [];
  const byId = new Map(batch.map((m) => [m.id, m]));
  const entries = new Map();
  for (const raw of Array.isArray(answer?.memories) ? answer.memories : []) {
    const id = Number(raw?.id);
    if (!byId.has(id)) problems.push(`m${JSON.stringify(raw?.id)} is not one of the memories shown`);
    else if (entries.has(id)) problems.push(`m${id} is answered twice`);
    else entries.set(id, raw);
  }
  for (const m of batch) if (!entries.has(m.id)) problems.push(`m${m.id} has no entry`);
  const topics = new Map();
  const out = [];
  for (const [id, raw] of entries) {
    if (raw.action === 'rule' || raw.action === 'fact') {
      const topic = topicOf(raw.topic);
      // No sentence given: the memory keeps its words, letter for letter — and so it does when the one given cannot be
      // stored. Only a memory whose own words are no sentence to keep (it was shown as needing one) must be given one.
      const needs = noSentence(byId.get(id));
      let sentence = byId.get(id).body;
      if (typeof raw.sentence === 'string' && raw.sentence.trim() !== '') {
        try {
          sentence = sentenceOf(raw.sentence);
        } catch (cause) {
          // Told how long it was: "over 200" alone was answered with another sentence over 200, three times in a live run.
          if (needs) problems.push(`m${id}: ${cause.message}${raw.sentence.trim().length > SENTENCE_ASKED ? ` (it was ${spaced(raw.sentence.trim()).length}: say it in twenty-five words)` : ''}`);
        }
      } else if (needs) problems.push(`m${id} is kept without a sentence, and as it stands ${needs}: give its sentence`);
      const held = `${raw.action} ${topic}`;
      if (topic === null) problems.push(`m${id}: "${clip(String(raw.topic ?? ''), 40)}" is no topic — two or three lowercase words joined by hyphens`);
      else if (topics.has(held)) problems.push(`m${id} and m${topics.get(held)} share the topic ${topic}: merge one into the other, or name what tells them apart`);
      else topics.set(held, id);
      out.push({ id, action: 'keep', kind: raw.action, topic, sentence });
    } else if (raw.action === 'merge') {
      const into = entries.get(Number(raw.into));
      if (Number(raw.into) === id || !into) problems.push(`m${id} merges into m${JSON.stringify(raw.into)}, which is not another memory shown`);
      else if (into.action !== 'rule' && into.action !== 'fact') problems.push(`m${id} merges into m${raw.into}, which is itself ${into.action === 'merge' ? 'merged away' : 'dropped'}`);
      else if (into.action !== byId.get(id).type) problems.push(`m${id} is a ${byId.get(id).type} and m${raw.into} would be a ${into.action}: a merge is within one kind`);
      out.push({ id, action: 'merge', into: Number(raw.into), reason: reasonOf(raw.reason) });
    } else if (raw.action === 'drop') {
      if (!reasonOf(raw.reason)) problems.push(`m${id} is dropped without a reason`);
      out.push({ id, action: 'drop', reason: reasonOf(raw.reason) });
    } else problems.push(`m${id}: "${clip(String(raw.action), 20)}" is not rule, fact, merge or drop`);
  }
  return { entries: out, problems };
}

const reasonOf = (raw) => clip(spaced(typeof raw === 'string' ? raw : ''), REASON_MAX);

/** A memory kept exactly as it is: what stands in for a proposal nobody made, one that was refused, and every memory of the user's own. */
const asItIs = (m) => ({ id: m.id, action: 'keep', kind: m.type, topic: m.topic, sentence: m.body });

/**
 * A scope's memories in the order they are read: by kind, and within a kind each after the one it is nearest to in
 * words — so that where the scope does not fit one call, two that may say the same thing are still read together. A
 * merge is within one call; ordered by id, a duplicate filed months after its twin was never seen beside it.
 */
function nearestFirst(rows) {
  const out = [];
  for (const kind of memory.KINDS) {
    const left = rows.filter((m) => m.type === kind);
    while (left.length > 0) {
      const last = out.at(-1);
      const next = last?.type === kind ? left.reduce((best, m) => (overlap(last.body, m.body) > overlap(last.body, best.body) ? m : best)) : left[0];
      out.push(left.splice(left.indexOf(next), 1)[0]);
    }
  }
  return out;
}

/**
 * The candidates in the calls planned for them: a scope at a time, so a merge is always within one; a scope too large
 * for one answer in as few calls as hold it, of even size, not parted between two memories near in words where moving the cut a place or two avoids it.
 * `[{ batch, of }]`, `of` how many calls its scope is read in.
 */
function batchesOf(rows) {
  const planned = [];
  for (const scope of [...new Set(rows.map((m) => m.scope))]) {
    const ordered = nearestFirst(rows.filter((m) => m.scope === scope));
    const calls = Math.ceil(ordered.length / BATCH);
    const size = Math.ceil(ordered.length / calls);
    for (let from = 0; from < ordered.length; ) {
      let to = Math.min(ordered.length, from + size);
      // Not between two that may be one: the pair goes to the next call, while this one keeps something to read.
      for (let moved = 0; moved < 2 && to < ordered.length && to - from > 1 && overlap(ordered[to - 1].body, ordered[to].body) >= NEAR; moved++) to--;
      planned.push({ batch: ordered.slice(from, to), of: calls });
      from = to;
    }
  }
  return planned;
}

/**
 * What asking the model may cost, reckoned before anything is spent: `{ calls, most, likely, atMost }` in dollars,
 * the two prices null for a model with none. `likely` is the calls planned at what an answer was measured to cost.
 * `atMost` is the bound the user is told: every call the run can come to (`most`: each batch, its halves and theirs
 * down to one memory, each asked TRIES times), each sending the system prompt, as many of the batch's longest line
 * as it has memories and the most that is ever sent back to mend an answer, its tokens counted high, and each
 * answered to its limit.
 */
function estimate(model, batches, system) {
  const price = priceOf(model);
  const trees = batches.map(({ batch }) => ({ batch, sizes: halvings(batch.length) }));
  const most = TRIES * trees.reduce((n, t) => n + t.sizes.length, 0);
  if (!price) return { calls: batches.length, most, likely: null, atMost: null };
  const high = (text) => Math.ceil(text.length / CHARS_PER_TOKEN_LOW);
  const around = high(system) + high('x'.repeat(PROBLEMS_MAX + 300));
  const atMost = trees.reduce((usd, { batch, sizes }) => {
    const line = Math.max(...batch.map((m) => high(shownTo(m)) + 1));
    return usd + sizes.reduce((sum, n) => sum + TRIES * ((around + n * line) * price.input + answerLimit(n) * price.output), 0);
  }, 0);
  const likely = batches.reduce((n, { batch }) => n + (estimateTokens(system) + estimateTokens(promptFor(batch, []))) * price.input + batch.length * ANSWER_TOKENS_LIKELY * price.output, 0);
  return { calls: batches.length, most, likely: likely / 1_000_000, atMost: atMost / 1_000_000 };
}
/** A price as it is said: never rounded below what it is. */
const dollars = (usd) => `$${(Math.ceil(usd * 100 - 1e-9) / 100).toFixed(2)}`;

/**
 * What the caps would put away once the plan's memories stand: per scope and kind, the kept ones past the cap, taken
 * from those a pass derived and the user never made their own — a rule never used first, then the least recently
 * used — and only from those that were judged: `unjudged` are the ids the model gave no proposal for. Counted after
 * the sorting, by the kind each was given. `{ archive, over }`: the entries, and a note for each scope still over its
 * cap because the rest are the user's, or were not judged.
 */
function heldToCaps(rows, entries, unjudged) {
  const kept = entries.filter((e) => e.action === 'keep').map((e) => ({ ...rows.get(e.id), type: e.kind }));
  // One that another is merged into stands for both: put away, the merge would have nothing to go into.
  const mergedInto = new Set(entries.filter((e) => e.action === 'merge').map((e) => e.into));
  const groups = new Map();
  for (const m of kept) groups.set(`${m.scope}\n${m.type}`, [...(groups.get(`${m.scope}\n${m.type}`) ?? []), m]);
  const archive = [];
  const over = [];
  for (const group of groups.values()) {
    const [{ scope, type }] = group;
    const extra = group.length - CAP[type];
    if (extra <= 0) continue;
    const used = (m) => m.last_hit_at ?? m.created_at;
    // Least used is a reason to put away what was looked at and kept, never what nobody judged: one the model gave no
    // proposal for may be a rule filed as a fact, a duplicate, or nothing worth keeping — the next plan says.
    const blind = group.filter((m) => unjudged.has(m.id) && !memory.theirs(m)).length;
    const out = group
      .filter((m) => !memory.theirs(m) && !unjudged.has(m.id) && !mergedInto.has(m.id))
      .sort((a, b) => (type === 'rule' ? Number(b.hits === 0) - Number(a.hits === 0) : 0) || (used(a) < used(b) ? -1 : used(a) > used(b) ? 1 : a.id - b.id))
      .slice(0, extra);
    for (const m of out) archive.push({ id: m.id, action: 'archive', reason: `${scopeLabel(scope)} holds more than ${memory.capOf(type)}` });
    if (out.length < extra) {
      over.push(
        blind > 0
          ? `${scopeLabel(scope)} keeps ${group.length - out.length} ${type}s, over the ${CAP[type]} a scope holds: ${blind} of them were given no proposal, and nothing is put away unjudged — sumo memory adopt again, or archive lines by hand`
          : `${scopeLabel(scope)} keeps ${group.length - out.length} ${type}s, over the ${CAP[type]} a scope holds: every one is yours, and nothing of yours is put away by code — sumo forget <id> lets one go`,
      );
    }
  }
  return { archive, over };
}

const quoted = (m) => `"${clip(m.body.replace(/\s+/g, ' ').trim(), SHOWN)}"`;
const keepLine = (e) => `keep m${e.id} ${e.kind} ${e.topic ?? '-'} | ${e.sentence}`;
const YOURS_CHANGED = 'Yours, changed';
const STOOD = '# as they stood (how sumo tells a memory has changed since — leave this line as it is):';

/** The plan as the file holds it: a header that says what it is and how to edit it, then a line a memory under headings. */
function planText({ model, now, rows, entries, suggestions, refused, parted, archive, over, journal }) {
  const mine = (e) => memory.theirs(rows.get(e.id));
  const reworded = (e) => e.sentence !== rows.get(e.id).body;
  const keeps = entries.filter((e) => e.action === 'keep' && !mine(e));
  const yours = entries.filter((e) => e.action === 'keep' && mine(e));
  const merges = entries.filter((e) => e.action === 'merge');
  const drops = entries.filter((e) => e.action === 'drop');
  const section = (title, list, lines) => (list.length === 0 ? [] : ['', `## ${title} — ${list.length}`, ...list.flatMap(lines)]);
  const was = (e) => (reworded(e) ? [`#    was: ${rows.get(e.id).body.replace(/\s+/g, ' ').trim()}`] : []);
  return [
    `# sumo memory adopt — the plan, made ${localDay(now)}${model ? ` with ${model}` : ''}`,
    '#',
    '# Nothing here has been done. To take it: sumo memory adopt --apply <this file>',
    '# It is yours to edit first. One memory a line:',
    '#   keep m12 rule package-manager | The sentence it will say.   rule or fact · its topic, or - · its sentence',
    '#   merge m13 into m12                                          m13 is archived as said by m12, of its kind',
    '#   drop m14 | why                                              archived with that reason — never deleted',
    '#   archive m15 | why                                           put away to hold a scope to its cap',
    '# A line taken out leaves that memory exactly as it is. A line that starts with # is a note.',
    `# What you typed, confirmed or pinned changes — its words, its kind or its topic — only by a line under "${YOURS_CHANGED}".`,
    '# Whatever is merged, dropped or archived is found with sumo search --archived, and sumo confirm <id> brings it back.',
    `# Applying also prunes the journal to its ${JOURNAL_DAYS} days: ${journal.turns} turns and ${journal.replies} replies from before ${localDay(journal.before)} go${journal.unread > 0 ? ` (${journal.unread} of the turns no pass had read)` : ''}.`,
    ...refused.map((r) => `# Not proposed for: ${r}`),
    ...parted.map((p) => `# ${p}`),
    ...over.map((o) => `# Over a cap: ${o}`),
    ...section(`Keep — rules and facts (${keeps.filter(reworded).length} reworded)`, keeps, (e) => [keepLine(e), ...was(e)]),
    ...section('Merge — said twice: one is left, the other archived', merges, (e) => [`merge m${e.id} into m${e.into}`, `#    m${e.id}: ${quoted(rows.get(e.id))} — said by m${e.into}: ${quoted(rows.get(e.into))}`]),
    ...section('Drop — archived with the reason', drops, (e) => [`drop m${e.id} | ${e.reason}`, `#    m${e.id}: ${quoted(rows.get(e.id))}`]),
    ...section('Archived by the caps', archive, (e) => [`archive m${e.id} | ${e.reason}`, `#    m${e.id}: ${quoted(rows.get(e.id))}`]),
    ...section('Yours, kept exactly as they are', yours, (e) => [keepLine(e)]),
    '',
    `## ${YOURS_CHANGED} — your yes covers every line here — 0`,
    ...(suggestions.length > 0 ? ['# Suggested, and not taken: to take one, remove its # and the keep line of that memory above.', ...suggestions.flatMap((s) => [`# ${s.line}`, `#    m${s.id}: ${quoted(rows.get(s.id))}`])] : ['# Nothing was suggested for what is yours.']),
    '',
    `${STOOD} ${[...rows.values()].sort((a, b) => a.id - b.id).map((m) => `m${m.id}=${stoodAs(m)}`).join(' ')}`,
    '',
  ].join('\n');
}

/**
 * A copy of the database as it is, beside the plans: the newest COPIES_KEPT are kept. `sumo backup restore <file>`
 * puts one back, and a purge cleans them as it does every copy (export.mjs).
 */
function copyAside(db, dir, stamp) {
  const file = join(dir, `memory-before-${stamp}.db`);
  db.prepare('VACUUM INTO ?').run(file);
  chmodSync(file, 0o600);
  const copies = readdirSync(dir).filter((name) => /^memory-before-.*\.db$/.test(name)).sort();
  for (const old of copies.slice(0, -COPIES_KEPT)) rmSync(join(dir, old), { force: true });
  return file;
}

/** The adopt folder, made private, and a stamp no two runs of one millisecond share. */
function adoptDir(now) {
  const dir = paths().adopt;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let stamp = now.replace(/[:.]/g, '-');
  for (let n = 2; readdirSync(dir).some((name) => name.includes(stamp)); n++) stamp = `${now.replace(/[:.]/g, '-')}-${n}`;
  return { dir, stamp };
}

/**
 * The dry run. Writes memory as it stands — to read, and as a copy that can be put back — asks the model about the
 * candidates batch by batch, checks every answer, and writes the plan: what `planLines` prints. `say` is told what is
 * about to be spent before the first call is made.
 */
export async function makePlan(db, { now = new Date().toISOString(), say = () => {} } = {}) {
  const all = candidates(db);
  if (all.length === 0) throw new Refusal('nothing to adopt: memory holds no rule or fact yet');
  const { dir, stamp } = adoptDir(now);
  const exported = join(dir, `memory-before-${stamp}.md`);
  writeFileSync(exported, exportMarkdown(db, now), { mode: 0o600 });
  const copy = copyAside(db, dir, stamp);

  const rows = new Map(all.map((m) => [m.id, m]));
  const model = memoryModel(db);
  const asks = model !== 'off' && model !== null;
  const batches = batchesOf(all);
  const system = readFileSync(join(REPO_ROOT, 'prompts', 'adopt.md'), 'utf8').trim();
  const entries = [];
  const suggestions = [];
  const refused = [];
  const failed = new Map();
  const unjudged = new Set();
  let usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const cost = estimate(model, batches, system);
  // What the user is told before a call is made is their consent to it: the most the run can spend, not a guess at it.
  if (asks) {
    const price = cost.atMost === null ? '' : ` — likely about ${dollars(cost.likely)}, at most ${dollars(cost.atMost)} (up to ${cost.most} calls, were every answer to be asked again, in halves, down to one memory)`;
    say(`asking ${model} to read ${all.length} memories in ${cost.calls} call${cost.calls === 1 ? '' : 's'}${price}; nothing is changed by this`);
  } else say(`${model === 'off' ? 'the memory pass is off (memory.model)' : NONE_ASKABLE}: no model is asked, and the plan keeps every memory as it is — only the journal's ${JOURNAL_DAYS} days apply; a scope over its cap stays so, since nothing is put away unjudged`);

  /** One call: `{ read }` when the answer held, else `{ error, cutOff }`. Paid for and in the ledger whatever came back. */
  const ask = async (batch, problems) => {
    const result = await callModel(db, { system, prompt: promptFor(batch, problems), schema: SCHEMA, model, kind: 'adopt', effort: EFFORT, maxTokens: answerLimit(batch.length) });
    usage = { inputTokens: usage.inputTokens + result.usage.inputTokens, outputTokens: usage.outputTokens + result.usage.outputTokens, costUsd: usage.costUsd + result.usage.costUsd };
    const read = result.ok ? readProposals(batch, result.data) : null;
    const wrong = read && read.problems.length > 0;
    logRun(db, { kind: 'scribe', model, result: wrong ? { ...result, ok: false } : result, note: !result.ok ? `adopt: ${result.error}` : wrong ? `adopt: refused — ${read.problems[0]}` : `adopt: ${batch.length} memories read`, now });
    return result.ok ? { read } : { error: result.error, cutOff: result.cutOff === true };
  };
  /**
   * A batch sorted: `[{ batch, entries }]`, or `{ batch, why }` for what got no proposal. An answer with something
   * wrong in it is asked again once, with what was wrong. One still wrong, or cut off at its limit, is asked again in
   * halves, and those in theirs, down to the one memory — fewer memories are a shorter answer, and one bad entry no
   * longer costs its neighbours their proposals. The halving is never given up: `estimate` counted all of it. Only a
   * memory that fails alone gets none, and a batch the model could not be asked about at all (no network, no key).
   */
  const sort = async (batch) => {
    let last = null;
    for (let tries = 0; tries < TRIES; tries++) {
      last = await ask(batch, tries === 0 ? [] : last.read.problems);
      if (last.error || last.read.problems.length === 0) break;
    }
    if (last.read && last.read.problems.length === 0) return [{ batch, entries: last.read.entries }];
    const answered = last.cutOff || Boolean(last.read);
    if (answered && batch.length > 1) {
      const half = Math.ceil(batch.length / 2);
      return [...(await sort(batch.slice(0, half))), ...(await sort(batch.slice(half)))];
    }
    const why = last.read ? `the answer was refused: ${last.read.problems.slice(0, 3).join('; ')}${last.read.problems.length > 3 ? `; and ${last.read.problems.length - 3} more` : ''}` : last.error;
    return [{ batch, why: answered ? `alone, ${why}` : why }];
  };

  for (const { batch } of batches) {
    for (const part of asks ? await sort(batch) : [{ batch, why: null }]) {
      if (part.entries === undefined) {
        // Said once for a scope and a reason, however many calls it was: fifty memories that each failed alone are one line.
        if (part.why !== null) failed.set(`${part.batch[0].scope}\n${part.why}`, [...(failed.get(`${part.batch[0].scope}\n${part.why}`) ?? []), ...part.batch]);
        for (const m of part.batch) unjudged.add(m.id);
        entries.push(...part.batch.map(asItIs));
        continue;
      }
      for (const e of part.entries) {
        const m = rows.get(e.id);
        if (!memory.theirs(m)) {
          entries.push(e);
          continue;
        }
        // What is the user's own stays exactly as it is — words, kind, topic: anything the model would change is a suggestion.
        entries.push(asItIs(m));
        const changes = e.action === 'keep' && (e.sentence !== m.body || e.kind !== m.type || e.topic !== m.topic);
        if (changes) suggestions.push({ id: m.id, line: keepLine(e) });
        if (e.action === 'merge') suggestions.push({ id: m.id, line: `merge m${m.id} into m${e.into}` });
        if (e.action === 'drop') suggestions.push({ id: m.id, line: `drop m${m.id} | ${e.reason}` });
      }
    }
  }
  for (const [key, batch] of failed) {
    // On one line, whatever the model's failure printed: a note in the plan that ran on would be read as its lines.
    const ids = batch.map((m) => m.id).sort((a, b) => a - b);
    refused.push(`${ids.length} memor${ids.length === 1 ? 'y' : 'ies'} of ${scopeLabel(batch[0].scope)} (m${ids[0]}${ids.length > 1 ? `…m${ids.at(-1)}` : ''}), kept as ${ids.length === 1 ? 'it is' : 'they are'} — ${clip(spaced(key.slice(key.indexOf('\n') + 1)), 300)}`);
  }
  // A scope read in several calls: said in the plan, since a merge is only ever proposed within one.
  const parted = asks ? [...new Map(batches.filter((b) => b.of > 1).map(({ batch, of }) => [batch[0].scope, of]))].map(([scope, of]) => `${scopeLabel(scope)} was read in ${of} calls, those nearest in words together: two that say one thing in different words may have been read apart — merge them here by hand`) : [];
  // A merge holds only into a memory the plan still keeps, of the merged one's kind: one of the user's own stayed what it was.
  const keptAs = new Map(entries.filter((e) => e.action === 'keep').map((e) => [e.id, e.kind]));
  for (const [i, e] of entries.entries()) if (e.action === 'merge' && keptAs.get(e.into) !== rows.get(e.id).type) entries[i] = asItIs(rows.get(e.id));
  // One memory to a topic, across every call: said twice in a scope and kind, the first keeps it and the next is left
  // without — what is the user's own before any other, since its topic is not the plan's to take.
  const topics = new Set();
  const theirsFirst = (a, b) => Number(memory.theirs(rows.get(b.id))) - Number(memory.theirs(rows.get(a.id)));
  for (const e of entries.filter((x) => x.action === 'keep' && x.topic !== null).sort(theirsFirst)) {
    const held = `${rows.get(e.id).scope}\n${e.kind}\n${e.topic}`;
    if (topics.has(held)) e.topic = null;
    else topics.add(held);
  }

  const { archive, over } = heldToCaps(rows, entries, unjudged);
  const archived = new Set(archive.map((a) => a.id));
  const final = entries.filter((e) => !archived.has(e.id));
  const journal = pruneJournal(db, { now, dry: true });
  const file = join(dir, `plan-${stamp}.md`);
  writeFileSync(file, planText({ model: asks ? model : null, now, rows, entries: final, suggestions, refused, parted, archive, over, journal }), { mode: 0o600 });
  return { file, exported, copy, rows, entries: final, archive, suggestions, refused, over, journal, usage, asked: asks };
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * A home with no rule or fact in force, or null when there is something to sort: `{ waits, says }`. Where it waits to
 * be adopted (a journal from before, and nothing else) `says` is what adopting it would do — there is no model to ask
 * and no plan to write, and the adoption is the journal's first prune and the mark cleared, on the same yes. Refused
 * as "nothing to adopt", such a home waited for ever: never pruned, never tidied.
 */
export function emptyHome(db, now = new Date().toISOString()) {
  if (candidates(db).length > 0) return null;
  if (!adoptDue(db)) return { waits: false, says: `nothing to adopt: memory holds no rule or fact in force${adoptKnown(db) ? ', and this home is adopted already' : ' yet'}` };
  const old = pruneJournal(db, { now, dry: true });
  return {
    waits: true,
    says: [
      'nothing to sort: memory holds no rule or fact in force, so no model is asked and no plan is written',
      `adopting this home prunes its journal to ${JOURNAL_DAYS} days — ${count(old.turns, 'turn')} and ${count(old.replies, 'reply', 'replies')} older than that would go${old.unread > 0 ? ` (${old.unread} of the turns no pass had read)` : ''} — and from then on the weekly tidy keeps it so`,
    ],
  };
}

/** The adoption of such a home: a copy first, then the journal pruned and the mark cleared, in one transaction. */
export function adoptEmpty(db, now = new Date().toISOString()) {
  const { dir, stamp } = adoptDir(now);
  const copy = copyAside(db, dir, stamp);
  const pruned = tx(db, () => {
    const gone = pruneJournal(db, { now });
    noteAdopted(db, now);
    return gone;
  });
  return [
    `a copy of the database as it was: ${copy} — to undo this: sumo backup restore ${copy}`,
    'adopted: nothing to sort',
    `journal: ${count(pruned.turns, 'turn')} and ${count(pruned.replies, 'reply', 'replies')} older than ${JOURNAL_DAYS} days pruned; from here the weekly tidy keeps it so`,
  ];
}

/** The dry run as a person reads it, in two minutes: the counts, every drop and merge with its reason, and where the rest is. */
export function planLines(plan) {
  const { rows, entries } = plan;
  const keeps = entries.filter((e) => e.action === 'keep');
  const merges = entries.filter((e) => e.action === 'merge');
  const drops = entries.filter((e) => e.action === 'drop');
  const reworded = keeps.filter((e) => e.sentence !== rows.get(e.id).body);
  const rekinded = keeps.filter((e) => e.kind !== rows.get(e.id).type);
  const kinds = (kind) => keeps.filter((e) => e.kind === kind).length;
  const named = (e, more) => `  m${e.id} ${quoted(rows.get(e.id))} — ${more}`;
  return [
    `the plan for ${count(rows.size, 'memory', 'memories')} — nothing has been changed:`,
    `  keep ${keeps.length}: ${count(kinds('rule'), 'rule')}, ${count(kinds('fact'), 'fact')} (${reworded.length} reworded into one clean sentence, ${rekinded.length} moved between rule and fact)`,
    `  merge ${merges.length} · drop ${drops.length} · archived by the caps ${plan.archive.length}`,
    `  yours — typed, confirmed or pinned: ${count(keeps.filter((e) => memory.theirs(rows.get(e.id))).length, 'memory', 'memories')} kept exactly as they are${plan.suggestions.length > 0 ? `; ${count(plan.suggestions.length, 'change')} suggested and not taken (at the end of the plan)` : ''}`,
    `  journal: ${count(plan.journal.turns, 'turn')} and ${count(plan.journal.replies, 'reply', 'replies')} older than ${JOURNAL_DAYS} days would be pruned${plan.journal.unread > 0 ? ` (${plan.journal.unread} of the turns no pass had read)` : ''}`,
    ...plan.refused.map((r) => `  not proposed for ${r}`),
    ...plan.over.map((o) => `  over a cap: ${o}`),
    ...(drops.length > 0 ? ['', 'drop (archived, with the reason — sumo search --archived finds them):', ...drops.map((e) => named(e, e.reason))] : []),
    ...(merges.length > 0 ? ['', 'merge (said twice — one is left, the other archived):', ...merges.map((e) => named(e, `said by m${e.into} ${quoted(rows.get(e.into))}`))] : []),
    ...(plan.archive.length > 0 ? ['', 'archived by the caps (the least used that a pass derived):', ...plan.archive.map((e) => named(e, e.reason))] : []),
    '',
    `the plan, with every sentence as it would read — yours to edit: ${plan.file}`,
    `memory as it stands, to read: ${plan.exported} · and as a copy: ${plan.copy} (sumo backup restore ${plan.copy})`,
    ...(plan.asked ? [`spent: ${plan.usage.inputTokens.toLocaleString('en-US')} tokens in, ${plan.usage.outputTokens.toLocaleString('en-US')} out, $${plan.usage.costUsd.toFixed(4)}`] : []),
    `to take it: sumo memory adopt --apply ${plan.file}`,
  ];
}

const LINE = {
  keep: /^keep m(\d+) (rule|fact) (\S+) \| (.+)$/,
  merge: /^merge m(\d+) into m(\d+)$/,
  drop: /^(drop|archive) m(\d+) \| (.+)$/,
};

/** What of a memory a keep line changes, as a person reads it — or nothing: `a fact, no longer a rule; topic x; reworded: "…"`. */
function changesOf(step, m) {
  return [
    step.kind !== m.type ? `a ${step.kind}, no longer a ${m.type}` : '',
    step.topic !== m.topic ? `topic ${step.topic}` : '',
    step.reworded ? `reworded: "${step.sentence}"` : '',
  ].filter(Boolean);
}

/** Why a memory a plan names is not what the plan was written for, or null: it is checked when the plan is read, and again inside the transaction that applies it. */
function changedSince(db, stood, id) {
  const now = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  if (!stood.has(id)) return `m${id} was not in memory when this plan was made`;
  if (now && stoodAs(now) === stood.get(id)) return null;
  return `m${id} has changed since this plan was made${!now ? ' (it is gone)' : now.state !== 'active' ? ` (it is ${now.state === 'invalid' ? 'forgotten' : now.state} now)` : ' (its words, kind or topic)'}`;
}
const MADE_AGAIN = 'every line was written for the memory it names as it stood then, so the plan is not applied and nothing was changed. Make it again: sumo memory adopt';

/**
 * A plan file read, once, and held against memory as it stands: `{ file, steps, rows, stood, journal }` — or a refusal
 * naming every line that is wrong; nothing of a plan is taken when any of it is. What is returned is what the question
 * is built from and what `applyPlan` makes: the file is never looked at again.
 *
 * Held to: each memory named is as the plan found it (`stoodAs`); what is the user's own changes — words, kind,
 * topic, or by a merge, drop or archive — only under its own heading; a merge stays within one scope and kind and goes
 * into a memory the plan keeps; no topic is held twice in a scope and kind once the plan has been applied; and no
 * scope is grown past its cap.
 */
export function readPlan(db, path) {
  const file = resolve(path);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (cause) {
    throw new UsageError(`${file} cannot be read (${cause.code ?? cause.message}) — sumo memory adopt writes a plan and says where`);
  }
  const line = text.split('\n').find((l) => l.startsWith(STOOD));
  if (line === undefined) throw new UsageError(`${file} is not a plan: it has no "${STOOD.slice(0, 20)}…" line — sumo memory adopt writes one`);
  const stood = new Map([...line.matchAll(/\bm(\d+)=([0-9a-f]{8})\b/g)].map((m) => [Number(m[1]), m[2]]));

  const rows = new Map(candidates(db).map((m) => [m.id, m]));
  const problems = [];
  const stale = [];
  const steps = [];
  const seen = new Set();
  let yours = false;
  for (const [i, raw] of text.split('\n').entries()) {
    const said = raw.trim();
    if (said.startsWith('## ')) yours = said.startsWith(`## ${YOURS_CHANGED}`);
    if (!said || said.startsWith('#')) continue;
    const wrong = (why) => problems.push(`line ${i + 1}: ${why} — ${clip(said, 80)}`);
    const keep = LINE.keep.exec(said);
    const merge = LINE.merge.exec(said);
    const drop = LINE.drop.exec(said);
    if (!keep && !merge && !drop) {
      wrong('not a line of a plan (keep, merge, drop or archive)');
      continue;
    }
    const id = Number((keep ?? merge)?.[1] ?? drop?.[2]);
    const m = rows.get(id);
    // One the plan never saw — filed since, or never there — is not the plan's to change.
    if (!stood.has(id)) {
      wrong(m ? `m${id} was filed after this plan was made` : `m${id} is not a rule or fact in force`);
      continue;
    }
    const changed = changedSince(db, stood, id);
    if (changed) {
      stale.push(changed);
      continue;
    }
    if (seen.has(id)) wrong(`m${id} is on two lines`);
    else {
      seen.add(id);
      const own = memory.theirs(m);
      const notHere = () => wrong(`m${id} is yours — typed, confirmed or pinned — and is changed only under "${YOURS_CHANGED}"`);
      if (keep) {
        const topic = keep[3] === '-' ? m.topic : topicOf(keep[3]);
        const sentence = spaced(keep[4]);
        const step = { id, action: 'keep', kind: keep[2], topic, sentence: m.body, reworded: sentence !== m.body, own };
        if (topic === null && keep[3] !== '-') wrong(`"${keep[3]}" is no topic: two or three lowercase words joined by hyphens, or -`);
        else if (own && !yours && changesOf(step, m).length > 0) notHere();
        else {
          try {
            steps.push(step.reworded ? { ...step, sentence: sentenceOf(sentence) } : step);
          } catch (cause) {
            wrong(cause.message);
          }
        }
      } else if (own && !yours) notHere();
      else if (merge) steps.push({ id, action: 'merge', into: Number(merge[2]), own });
      else steps.push({ id, action: drop[1], reason: reasonOf(drop[3]), own });
    }
  }
  const keeps = new Map(steps.filter((s) => s.action === 'keep').map((s) => [s.id, s]));
  /** A memory as it will stand once the plan is applied, or null when the plan puts it away. One with no line stays as it is. */
  const after = (m) => (keeps.has(m.id) ? { ...m, type: keeps.get(m.id).kind, topic: keeps.get(m.id).topic } : seen.has(m.id) ? null : m);
  for (const s of steps.filter((x) => x.action === 'merge')) {
    const [m, into] = [rows.get(s.id), rows.get(s.into)];
    const stands = into && stood.has(s.into) ? after(into) : null;
    const changed = stood.has(s.into) ? changedSince(db, stood, s.into) : null;
    if (changed) stale.push(changed);
    else if (s.into === s.id || !stands) problems.push(`m${s.id} merges into m${s.into}, which is not a memory this plan keeps`);
    else if (into.scope !== m.scope) problems.push(`m${s.id} merges into m${s.into}, which holds elsewhere (${scopeLabel(into.scope)}): a merge is within one scope`);
    else if (stands.type !== m.type) problems.push(`m${s.id} is a ${m.type} and m${s.into} a ${stands.type}: a merge is within one kind`);
  }
  if (stale.length > 0) throw new Refusal(`${[...new Set(stale)].join('; ')} — ${MADE_AGAIN}`);

  // As memory would stand: one memory to a topic, and no scope grown past its cap.
  const standing = [...rows.values()].map(after).filter(Boolean).sort((a, b) => a.id - b.id);
  const holds = new Map();
  for (const m of standing.filter((x) => x.topic !== null)) {
    const held = `${m.scope}\n${m.type}\n${m.topic}`;
    if (holds.has(held)) problems.push(`m${holds.get(held)} and m${m.id} would both hold the topic ${m.topic} in ${scopeLabel(m.scope)}: one memory to a topic — give one another, or -`);
    else holds.set(held, m.id);
  }
  const tally = (list) => list.reduce((n, m) => n.set(`${m.scope}\n${m.type}`, (n.get(`${m.scope}\n${m.type}`) ?? 0) + 1), new Map());
  const [before, then] = [tally([...rows.values()]), tally(standing)];
  for (const [held, n] of then) {
    const [scope, type] = held.split('\n');
    if (n > CAP[type] && n > (before.get(held) ?? 0)) problems.push(`${scopeLabel(scope)} would hold ${n} ${type}s — over the ${CAP[type]} a scope holds, and more than the ${before.get(held) ?? 0} it has now: a plan may leave a scope over its cap, never grow it past it`);
  }
  if (problems.length > 0) throw new Refusal(`the plan is not applied — nothing was changed:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  return { file, steps, rows, stood, journal: pruneJournal(db, { dry: true }) };
}

/** What a plan would do, counted, with every change to the user's own memories said in full: what the yes is asked about. */
export function planQuestion({ file, steps, rows, journal }) {
  const of = (action) => steps.filter((s) => s.action === action);
  const keeps = of('keep');
  const ownChange = (s) => (s.action === 'keep' ? changesOf(s, rows.get(s.id)).join('; ') : s.action === 'merge' ? `merged into m${s.into}` : `${s.action === 'drop' ? 'dropped' : 'archived'}: ${s.reason}`);
  const changedOwn = steps.filter((s) => s.own && ownChange(s) !== '');
  return [
    `Applying ${file}:`,
    `  keep ${keeps.length} (${keeps.filter((s) => s.reworded).length} reworded, ${keeps.filter((s) => s.kind !== rows.get(s.id).type).length} moved between rule and fact) · merge ${of('merge').length} · drop ${of('drop').length} · archive ${of('archive').length}`,
    `  ${count(rows.size - steps.length, 'memory', 'memories')} with no line: left exactly as ${rows.size - steps.length === 1 ? 'it is' : 'they are'}`,
    ...(changedOwn.length > 0 ? [`  of your own, ${changedOwn.length} changed:`, ...changedOwn.map((s) => `    m${s.id} ${quoted(rows.get(s.id))} — ${ownChange(s)}`)] : ['  of your own: nothing changed']),
    `  journal: ${count(journal.turns, 'turn')} and ${count(journal.replies, 'reply', 'replies')} older than ${JOURNAL_DAYS} days pruned${journal.unread > 0 ? ` (${journal.unread} of the turns no pass had read)` : ''}`,
    'Nothing is deleted from memory: a merge or a drop is an archive, and a copy of the database is made first.',
    'Type yes to apply: ',
  ].join('\n');
}

/**
 * Makes what a plan said when it was read (`readPlan`) — never the file again, which may have changed under the
 * question — all of it or none: one transaction, in which each memory named is held once more to how the plan found
 * it. What is put away goes first, so a topic or a place it held is free. A reworded memory is a new one in the old
 * one's place, so `sumo history` still shows what it said; one only filed anew keeps its row; a merge or a drop is an
 * archive with its reason. Everything left in force counts as looked at now: the next tidy does not put away for its
 * age what an adoption has just left standing. Then the journal is pruned and the home counts as adopted, so the
 * weekly tidy takes over. Returns the lines to print, the restore command first.
 */
export function applyPlan(db, { steps, rows, stood }, { now = new Date().toISOString() } = {}) {
  const { dir, stamp } = adoptDir(now);
  const copy = copyAside(db, dir, stamp);
  const pruned = tx(db, () => {
    const named = [...new Set(steps.flatMap((s) => [s.id, ...(s.action === 'merge' ? [s.into] : [])]))];
    const stale = named.map((id) => changedSince(db, stood, id)).filter(Boolean);
    if (stale.length > 0) throw new Refusal(`${stale.join('; ')} — ${MADE_AGAIN}`);
    const of = (action) => steps.filter((s) => s.action === action);
    for (const s of of('drop')) memory.archive(db, s.id, { reason: `adopt: ${s.reason}`, actor: 'adopt', now });
    for (const s of of('archive')) memory.archive(db, s.id, { reason: 'full', actor: 'adopt', now });
    // A topic that moves from one kept memory to another is let go of first.
    const moving = of('keep').filter((s) => s.topic !== rows.get(s.id).topic || s.kind !== rows.get(s.id).type);
    for (const s of moving) db.prepare('UPDATE memories SET topic = NULL WHERE id = ?').run(s.id);
    const newId = new Map();
    for (const s of of('keep')) {
      const m = rows.get(s.id);
      // Its kind first, in its own row: reworded after that, it takes its own place and no other's.
      memory.relabel(db, s.id, { type: s.kind, topic: s.topic, actor: 'adopt', now });
      if (!s.reworded) continue;
      const { memory: saved } = memory.add(db, {
        type: s.kind, body: s.sentence, project: m.scope === 'global' ? undefined : scopeLabel(m.scope), topic: s.topic ?? undefined, keys: m.keys ?? undefined,
        provenance: m.provenance, pin: m.pinned === 1, supersedes: m.id, edit: true, writtenBy: 'adopt', derivedBy: m.derived_by ?? undefined,
        sourceSession: m.source_session, sourceTurn: m.source_turn, sourceQuote: m.source_quote, saidAt: m.valid_from, now,
      });
      // It is the same memory in other words: how often it was used goes with it.
      db.prepare('UPDATE memories SET hits = ? WHERE id = ?').run(m.hits, saved.id);
      newId.set(m.id, saved.id);
    }
    for (const s of of('merge')) memory.archive(db, s.id, { reason: `merged into m${newId.get(s.into) ?? s.into}`, actor: 'adopt', now });
    db.prepare(`UPDATE memories SET last_hit_at = ? WHERE state = 'active' AND scan_key IS NULL AND type != 'procedure'`).run(now);
    const gone = pruneJournal(db, { now });
    noteAdopted(db, now);
    return gone;
  });
  const of = (action) => steps.filter((s) => s.action === action).length;
  return [
    `a copy of the database as it was: ${copy} — to undo all of this: sumo backup restore ${copy}`,
    `adopted: ${of('keep')} kept (${steps.filter((s) => s.reworded).length} reworded), ${of('merge')} merged, ${of('drop')} dropped, ${of('archive')} archived by the caps`,
    `journal: ${count(pruned.turns, 'turn')} and ${count(pruned.replies, 'reply', 'replies')} older than ${JOURNAL_DAYS} days pruned; from here the weekly tidy keeps it so`,
    'what was merged, dropped or archived is found with: sumo search "<words>" --archived · brought back with: sumo confirm <id>',
  ];
}
