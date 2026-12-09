import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sentenceOf, topicOf } from './apply.mjs';
import { NONE_ASKABLE } from './catalog.mjs';
import { tx } from './db.mjs';
import { noteAdopted } from './dream.mjs';
import { backup, exportMarkdown } from './export.mjs';
import { memoryModel } from './ledger.mjs';
import * as memory from './memory.mjs';
import { Refusal, UsageError } from './memory.mjs';
import { callModel, logRun, priceOf } from './model.mjs';
import { paths, REPO_ROOT } from './paths.mjs';
import { scopeLabel } from './render.mjs';
import { JOURNAL_DAYS, pruneJournal } from './sessions.mjs';
import { clip, estimateTokens, localDay, spaced } from './text.mjs';

/**
 * `sumo memory adopt`: memory from before there were rules and facts, carried into the new process. The migration
 * already mapped every memory by code and lost none; this asks the filing model to read them and propose, for each,
 * to keep it as a rule or a fact in one clean sentence with a topic, to merge it into another, or to drop it — and
 * writes that down as a plan. Nothing is changed by the plan being made. `--apply <plan>` makes exactly what that
 * file says, in one transaction, after the user's yes, with a copy of the database made first: a drop is an archive
 * with its reason in the memory's history, never a row deleted, and the journal is pruned to its thirty days then.
 *
 * The model proposes and code decides, here as in the pass: every proposal is checked, a batch that is wrong is
 * refused whole and its memories kept as they are, and what the user wrote, confirmed or pinned is kept as typed —
 * a change to one of those is only ever a suggestion, taken when the user moves it under its own heading.
 */

/** Memories one call reads: what a model answers well at once, each with a sentence to write. */
const BATCH = 40;
/** How often a batch is asked again with what was wrong with its answer, before it is refused. */
const TRIES = 2;
/** What a kept memory is reckoned to cost in the answer, for the estimate said before anything is spent. */
const ANSWER_TOKENS = 60;
const REASON_MAX = 120;
const SHOWN = 90;

/** The memories adoption is about: in force, the user's rather than read off a repository, and not workflows. */
const candidates = (db) => db.prepare(`SELECT * FROM memories WHERE state = 'active' AND scan_key IS NULL AND type != 'procedure' ORDER BY scope, id`).all();

/**
 * Memory as it stands, as one short digest: every rule and fact with what a plan may change or rest on. A plan is
 * made for one digest and applied only to it — memory changed since, by a save, a pass or a forget, is another memory.
 */
function memoryDigest(db) {
  const rows = db.prepare(`SELECT id, type, scope, body, topic, state, pinned, derived_by, superseded_by FROM memories WHERE scan_key IS NULL AND type != 'procedure' ORDER BY id`).all();
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
}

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
          sentence: { type: 'string', description: 'for rule and fact: the memory as one clean sentence; else ""' },
          topic: { type: 'string', description: 'for rule and fact: the one matter it is about, two or three lowercase words joined by hyphens; else ""' },
          into: { type: ['integer', 'null'], description: 'for merge: the id of the memory in this list that says it; else null' },
          reason: { type: 'string', description: 'for drop and merge: why, in a few words; else ""' },
        },
        required: ['id', 'action', 'sentence', 'topic', 'into', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['memories'],
  additionalProperties: false,
};

const shownTo = (m) => `[m${m.id}] (${memory.theirs(m) ? 'theirs' : 'derived'} · ${m.type} · said ${m.valid_from.slice(0, 10)} · ${m.hits === 0 ? 'never used' : `used ${m.hits}×`}) ${m.body.replace(/\s+/g, ' ').trim()}`;
const promptFor = (batch, problems) =>
  [
    `Memories of ${batch[0].scope === 'global' ? 'the user, holding everywhere' : `the project "${scopeLabel(batch[0].scope)}"`} — propose one entry for each:`,
    ...batch.map(shownTo),
    ...(problems.length > 0 ? ['', 'Your last answer was refused. Answer again, whole, with these mended:', ...problems.map((p) => `- ${p}`)] : []),
  ].join('\n');

/**
 * A batch's answer held to the rules: `{ entries, problems }`. Every memory shown is answered once and no other; a
 * kept one has a sentence that may be stored (`sentenceOf`) and a topic (`topicOf`) no other kept one shares; a merge
 * names a memory of the batch that is itself kept; a drop says why. Any problem refuses the whole answer.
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
      let sentence = null;
      try {
        sentence = sentenceOf(raw.sentence);
      } catch (cause) {
        problems.push(`m${id}: ${cause.message}`);
      }
      if (topic === null) problems.push(`m${id}: "${clip(String(raw.topic ?? ''), 40)}" is no topic — two or three lowercase words joined by hyphens`);
      else if (topics.has(topic)) problems.push(`m${id} and m${topics.get(topic)} share the topic ${topic}: merge one into the other, or name what tells them apart`);
      else topics.set(topic, id);
      out.push({ id, action: 'keep', kind: raw.action, topic, sentence });
    } else if (raw.action === 'merge') {
      const into = entries.get(Number(raw.into));
      if (Number(raw.into) === id || !into) problems.push(`m${id} merges into m${JSON.stringify(raw.into)}, which is not another memory shown`);
      else if (into.action !== 'rule' && into.action !== 'fact') problems.push(`m${id} merges into m${raw.into}, which is itself ${into.action === 'merge' ? 'merged away' : 'dropped'}`);
      out.push({ id, action: 'merge', into: Number(raw.into), reason: reasonOf(raw.reason) });
    } else if (raw.action === 'drop') {
      if (!reasonOf(raw.reason)) problems.push(`m${id} is dropped without a reason`);
      out.push({ id, action: 'drop', reason: reasonOf(raw.reason) });
    } else problems.push(`m${id}: "${clip(String(raw.action), 20)}" is not rule, fact, merge or drop`);
  }
  return { entries: out, problems };
}

const reasonOf = (raw) => clip(spaced(typeof raw === 'string' ? raw : ''), REASON_MAX);

/** A memory kept exactly as it is: what stands in for a proposal nobody made, or one that was refused. */
const asItIs = (m) => ({ id: m.id, action: 'keep', kind: m.type, topic: m.topic, sentence: m.body });

/** The candidates in batches: a scope at a time, so a merge is always within one, and a large scope in several. */
function batchesOf(rows) {
  const batches = [];
  for (const m of rows) {
    const last = batches.at(-1);
    if (last && last[0].scope === m.scope && last.length < BATCH) last.push(m);
    else batches.push([m]);
  }
  return batches;
}

/** What asking the model would cost, reckoned before anything is spent: `{ calls, usd }`, `usd` null for a model with no price. */
function estimate(model, batches, system) {
  const price = priceOf(model);
  const input = batches.reduce((n, batch) => n + estimateTokens(system) + estimateTokens(promptFor(batch, [])), 0);
  const output = batches.reduce((n, batch) => n + batch.length * ANSWER_TOKENS, 0);
  return { calls: batches.length, usd: price ? (input * price.input + output * price.output) / 1_000_000 : null };
}

/**
 * What the caps would put away once the plan's memories stand: per scope and kind, the kept ones past the cap, taken
 * from those a pass derived and the user never made their own — a rule never used first, then the least recently
 * used. `{ archive, over }`: the entries, and a note for each scope still over its cap because the rest are the user's.
 */
function heldToCaps(rows, entries) {
  const kept = entries.filter((e) => e.action === 'keep').map((e) => ({ ...rows.get(e.id), type: e.kind }));
  const groups = new Map();
  for (const m of kept) groups.set(`${m.scope}\n${m.type}`, [...(groups.get(`${m.scope}\n${m.type}`) ?? []), m]);
  const archive = [];
  const over = [];
  const cap = { rule: memory.RULES_MAX, fact: memory.FACTS_MAX };
  for (const group of groups.values()) {
    const [{ scope, type }] = group;
    const extra = group.length - cap[type];
    if (extra <= 0) continue;
    const used = (m) => m.last_hit_at ?? m.created_at;
    const out = group
      .filter((m) => !memory.theirs(m))
      .sort((a, b) => (type === 'rule' ? Number(b.hits === 0) - Number(a.hits === 0) : 0) || (used(a) < used(b) ? -1 : used(a) > used(b) ? 1 : a.id - b.id))
      .slice(0, extra);
    for (const m of out) archive.push({ id: m.id, action: 'archive', reason: `${scopeLabel(scope)} holds more than ${memory.capOf(type)}` });
    if (out.length < extra) over.push(`${scopeLabel(scope)} keeps ${group.length - out.length} ${type}s, over the ${cap[type]} a scope holds: every one is yours, and nothing of yours is put away by code — sumo forget <id> lets one go`);
  }
  return { archive, over };
}

const quoted = (m) => `"${clip(m.body.replace(/\s+/g, ' ').trim(), SHOWN)}"`;
const keepLine = (e) => `keep m${e.id} ${e.kind} ${e.topic ?? '-'} | ${e.sentence}`;
const YOURS_CHANGED = 'Yours, changed';

/** The plan as the file holds it: a header that says what it is and how to edit it, then a line a memory under headings. */
function planText({ digest, model, now, rows, entries, suggestions, refused, archive, over, journal }) {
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
    `# memory: ${digest}`,
    '#',
    '# Nothing here has been done. To take it: sumo memory adopt --apply <this file>',
    '# It is yours to edit first. One memory a line:',
    '#   keep m12 rule package-manager | The sentence it will say.   rule or fact · its topic, or - · its sentence',
    '#   merge m13 into m12                                          m13 is replaced by m12; its history is kept',
    '#   drop m14 | why                                              archived with that reason — never deleted',
    '#   archive m15 | why                                           put away to hold a scope to its cap',
    '# A line taken out leaves that memory exactly as it is. A line that starts with # is a note.',
    `# What you typed, confirmed or pinned is changed only by a line under "${YOURS_CHANGED}".`,
    `# Applying also prunes the journal to its ${JOURNAL_DAYS} days: ${journal.turns} turns and ${journal.replies} replies from before ${localDay(journal.before)} go${journal.unread > 0 ? ` (${journal.unread} of the turns no pass had read)` : ''}.`,
    ...refused.map((r) => `# Not proposed for: ${r}`),
    ...over.map((o) => `# Over a cap: ${o}`),
    ...section(`Keep — rules and facts (${keeps.filter(reworded).length} reworded)`, keeps, (e) => [keepLine(e), ...was(e)]),
    ...section('Merge — said twice, one is left', merges, (e) => [`merge m${e.id} into m${e.into}`, `#    m${e.id}: ${quoted(rows.get(e.id))} — said by m${e.into}: ${quoted(rows.get(e.into))}`]),
    ...section('Drop — archived with the reason', drops, (e) => [`drop m${e.id} | ${e.reason}`, `#    m${e.id}: ${quoted(rows.get(e.id))}`]),
    ...section('Archived by the caps', archive, (e) => [`archive m${e.id} | ${e.reason}`, `#    m${e.id}: ${quoted(rows.get(e.id))}`]),
    ...section('Yours, kept as you typed them', yours, (e) => [keepLine(e)]),
    '',
    `## ${YOURS_CHANGED} — your yes covers every line here — 0`,
    ...(suggestions.length > 0 ? ['# Suggested, and not taken: to take one, remove its # and the keep line of that memory above.', ...suggestions.flatMap((s) => [`# ${s.line}`, `#    m${s.id}: ${quoted(rows.get(s.id))}`])] : ['# Nothing was suggested for what is yours.']),
    '',
  ].join('\n');
}

/**
 * The dry run. Writes an export of memory as it stands, asks the model about the candidates batch by batch, checks
 * every answer, and writes the plan: `{ file, exported, backup, text, entries, rows, ... }` for whoever prints it.
 * `say` is told what is about to be spent before the first call is made.
 */
export async function makePlan(db, { now = new Date().toISOString(), say = () => {} } = {}) {
  const all = candidates(db);
  if (all.length === 0) throw new Refusal('nothing to adopt: memory holds no rule or fact yet');
  const dir = paths().adopt;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = now.replace(/[:.]/g, '-');
  const exported = join(dir, `memory-before-${stamp}.md`);
  writeFileSync(exported, exportMarkdown(db, now), { mode: 0o600 });
  const copy = backup(db, new Date(now)).file;

  const rows = new Map(all.map((m) => [m.id, m]));
  const batches = batchesOf(all);
  const model = memoryModel(db);
  const system = readFileSync(join(REPO_ROOT, 'prompts', 'adopt.md'), 'utf8').trim();
  const entries = [];
  const suggestions = [];
  const refused = [];
  let usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const asks = model !== 'off' && model !== null;
  if (asks) {
    const cost = estimate(model, batches, system);
    say(`asking ${model} to read ${all.length} memories in ${cost.calls} call${cost.calls === 1 ? '' : 's'}${cost.usd === null ? '' : ` — ${cost.usd < 0.01 ? 'under $0.01' : `about $${cost.usd.toFixed(2)}`}`}; nothing is changed by this`);
  } else say(`${model === 'off' ? 'the memory pass is off (memory.model)' : NONE_ASKABLE}: no model is asked, and the plan keeps every memory as it is — only the caps and the journal's ${JOURNAL_DAYS} days apply`);

  for (const batch of batches) {
    let read = asks ? { entries: [], problems: ['not asked yet'] } : { entries: batch.map(asItIs), problems: [] };
    let error = null;
    for (let tries = 0; asks && tries < TRIES && read.problems.length > 0; tries++) {
      const result = await callModel(db, { system, prompt: promptFor(batch, tries === 0 ? [] : read.problems), schema: SCHEMA, model, kind: 'adopt' });
      usage = { inputTokens: usage.inputTokens + result.usage.inputTokens, outputTokens: usage.outputTokens + result.usage.outputTokens, costUsd: usage.costUsd + result.usage.costUsd };
      read = result.ok ? readProposals(batch, result.data) : { entries: [], problems: [result.error] };
      error = result.ok ? null : result.error;
      logRun(db, { kind: 'scribe', model, result: result.ok && read.problems.length > 0 ? { ...result, ok: false } : result, note: read.problems.length > 0 ? `adopt: refused — ${read.problems[0]}` : `adopt: ${batch.length} memories read`, now });
      // A model that cannot be asked is not asked again in the same words.
      if (error) break;
    }
    if (read.problems.length > 0) {
      refused.push(`${batch.length} memories of ${scopeLabel(batch[0].scope)} (m${batch[0].id}…m${batch.at(-1).id}), kept as they are — ${error ?? `the answer was refused: ${read.problems.slice(0, 3).join('; ')}${read.problems.length > 3 ? `; and ${read.problems.length - 3} more` : ''}`}`);
      entries.push(...batch.map(asItIs));
      continue;
    }
    for (const e of read.entries) {
      const m = rows.get(e.id);
      // What is the user's own keeps its words: the kind and the topic are taken, anything more is a suggestion.
      if (!memory.theirs(m)) entries.push(e);
      else {
        entries.push(e.action === 'keep' ? { ...e, sentence: m.body } : asItIs(m));
        if (e.action === 'keep' && e.sentence !== m.body) suggestions.push({ id: m.id, line: keepLine(e) });
        if (e.action === 'merge') suggestions.push({ id: m.id, line: `merge m${m.id} into m${e.into}` });
        if (e.action === 'drop') suggestions.push({ id: m.id, line: `drop m${m.id} | ${e.reason}` });
      }
    }
  }
  // A merge into a memory that, being the user's, was kept as typed still holds; one into a memory no longer kept does not.
  const keptIds = new Set(entries.filter((e) => e.action === 'keep').map((e) => e.id));
  for (const [i, e] of entries.entries()) if (e.action === 'merge' && !keptIds.has(e.into)) entries[i] = asItIs(rows.get(e.id));

  const { archive, over } = heldToCaps(rows, entries);
  const archived = new Set(archive.map((a) => a.id));
  const final = entries.filter((e) => !archived.has(e.id) && !(e.action === 'merge' && archived.has(e.into)));
  const journal = pruneJournal(db, { now, dry: true });
  const text = planText({ digest: memoryDigest(db), model: asks ? model : null, now, rows, entries: final, suggestions, refused, archive, over, journal });
  const file = join(dir, `plan-${stamp}.md`);
  writeFileSync(file, text, { mode: 0o600 });
  return { file, exported, backup: copy, rows, entries: final, archive, suggestions, refused, over, journal, usage, asked: asks };
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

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
    `  yours — typed, confirmed or pinned: ${count(keeps.filter((e) => memory.theirs(rows.get(e.id))).length, 'memory', 'memories')} kept as typed${plan.suggestions.length > 0 ? `; ${count(plan.suggestions.length, 'change')} suggested and not taken (at the end of the plan)` : ''}`,
    `  journal: ${count(plan.journal.turns, 'turn')} and ${count(plan.journal.replies, 'reply', 'replies')} older than ${JOURNAL_DAYS} days would be pruned${plan.journal.unread > 0 ? ` (${plan.journal.unread} of the turns no pass had read)` : ''}`,
    ...plan.refused.map((r) => `  not proposed for ${r}`),
    ...plan.over.map((o) => `  over a cap: ${o}`),
    ...(drops.length > 0 ? ['', 'drop (archived, with the reason — sumo search --archived finds them):', ...drops.map((e) => named(e, e.reason))] : []),
    ...(merges.length > 0 ? ['', 'merge (said twice — one is left):', ...merges.map((e) => named(e, `said by m${e.into} ${quoted(rows.get(e.into))}`))] : []),
    ...(plan.archive.length > 0 ? ['', 'archived by the caps (the least used that a pass derived):', ...plan.archive.map((e) => named(e, e.reason))] : []),
    '',
    `the plan, with every sentence as it would read — yours to edit: ${plan.file}`,
    `memory as it stands, to read: ${plan.exported} · and as a copy: ${plan.backup} (sumo backup restore ${plan.backup})`,
    ...(plan.asked ? [`spent: ${plan.usage.inputTokens.toLocaleString('en-US')} tokens in, ${plan.usage.outputTokens.toLocaleString('en-US')} out, $${plan.usage.costUsd.toFixed(4)}`] : []),
    `to take it: sumo memory adopt --apply ${plan.file}`,
  ];
}

const LINE = {
  keep: /^keep m(\d+) (rule|fact) (\S+) \| (.+)$/,
  merge: /^merge m(\d+) into m(\d+)$/,
  drop: /^(drop|archive) m(\d+) \| (.+)$/,
};

/**
 * A plan file read and held against memory as it stands: `{ steps, counts, yours }`, or a refusal naming every line
 * that is wrong — nothing of a plan is taken when any of it is. Refused outright when memory has changed since the
 * plan was made (its digest), since every line was written for the memory of that moment.
 */
export function readPlan(db, path) {
  const file = resolve(path);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (cause) {
    throw new UsageError(`${file} cannot be read (${cause.code ?? cause.message}) — sumo memory adopt writes a plan and says where`);
  }
  const digest = /^# memory: ([0-9a-f]{16})$/m.exec(text)?.[1];
  if (!digest) throw new UsageError(`${file} is not a plan: it has no "# memory: …" line — sumo memory adopt writes one`);
  if (digest !== memoryDigest(db)) throw new Refusal(`memory has changed since this plan was made, so it is not applied: every line was written for memory as it stood then. Make it again: sumo memory adopt`);

  const rows = new Map(candidates(db).map((m) => [m.id, m]));
  const problems = [];
  const steps = [];
  const seen = new Set();
  let yours = false;
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line.startsWith('## ')) yours = line.startsWith(`## ${YOURS_CHANGED}`);
    if (!line || line.startsWith('#')) continue;
    const wrong = (why) => problems.push(`line ${i + 1}: ${why} — ${clip(line, 80)}`);
    const keep = LINE.keep.exec(line);
    const merge = LINE.merge.exec(line);
    const drop = LINE.drop.exec(line);
    const id = Number((keep ?? merge)?.[1] ?? drop?.[2]);
    const m = rows.get(id);
    if (!keep && !merge && !drop) wrong('not a line of a plan (keep, merge, drop or archive)');
    else if (!m) wrong(`m${id} is not a rule or fact in force`);
    else if (seen.has(id)) wrong(`m${id} is on two lines`);
    else {
      seen.add(id);
      const own = memory.theirs(m);
      const notHere = () => wrong(`m${id} is yours — typed, confirmed or pinned — and is changed only under "${YOURS_CHANGED}"`);
      if (keep) {
        const topic = keep[3] === '-' ? m.topic : topicOf(keep[3]);
        const sentence = spaced(keep[4]);
        const reworded = sentence !== m.body;
        if (topic === null && keep[3] !== '-') wrong(`"${keep[3]}" is no topic: two or three lowercase words joined by hyphens, or -`);
        else if (reworded && own && !yours) notHere();
        else {
          try {
            steps.push({ id, action: 'keep', kind: keep[2], topic, sentence: reworded ? sentenceOf(sentence) : m.body, reworded, own });
          } catch (cause) {
            wrong(cause.message);
          }
        }
      } else if (own && !yours) notHere();
      else if (merge) steps.push({ id, action: 'merge', into: Number(merge[2]), own });
      else steps.push({ id, action: drop[1], reason: reasonOf(drop[3]), own });
    }
  }
  const kept = new Set(steps.filter((s) => s.action === 'keep').map((s) => s.id));
  for (const s of steps.filter((x) => x.action === 'merge')) {
    const into = rows.get(s.into);
    // A memory with no line of its own is kept as it is, and may be merged into.
    const stands = into && (kept.has(s.into) || !seen.has(s.into));
    if (s.into === s.id || !stands) problems.push(`m${s.id} merges into m${s.into}, which is not a memory this plan keeps`);
    else if (into.scope !== rows.get(s.id).scope) problems.push(`m${s.id} merges into m${s.into}, which holds elsewhere (${scopeLabel(into.scope)}): a merge is within one scope`);
  }
  if (problems.length > 0) throw new Refusal(`the plan is not applied — nothing was changed:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  return { file, steps, rows, journal: pruneJournal(db, { dry: true }) };
}

/** What a plan would do, counted, with every change to the user's own memories said in full: what the yes is asked about. */
export function planQuestion({ file, steps, rows, journal }) {
  const of = (action) => steps.filter((s) => s.action === action);
  const keeps = of('keep');
  const changedOwn = steps.filter((s) => s.own && (s.action !== 'keep' || s.reworded));
  return [
    `Applying ${file}:`,
    `  keep ${keeps.length} (${keeps.filter((s) => s.reworded).length} reworded, ${keeps.filter((s) => s.kind !== rows.get(s.id).type).length} moved between rule and fact) · merge ${of('merge').length} · drop ${of('drop').length} · archive ${of('archive').length}`,
    `  ${count(rows.size - steps.length, 'memory', 'memories')} with no line: left exactly as ${rows.size - steps.length === 1 ? 'it is' : 'they are'}`,
    ...(changedOwn.length > 0 ? [`  of your own, ${changedOwn.length} changed:`, ...changedOwn.map((s) => `    m${s.id} ${quoted(rows.get(s.id))} — ${s.action === 'keep' ? `reworded: "${s.sentence}"` : s.action === 'merge' ? `merged into m${s.into}` : `${s.action === 'drop' ? 'dropped' : 'archived'}: ${s.reason}`}`)] : ['  of your own: nothing reworded, merged or dropped']),
    `  journal: ${count(journal.turns, 'turn')} and ${count(journal.replies, 'reply', 'replies')} older than ${JOURNAL_DAYS} days pruned${journal.unread > 0 ? ` (${journal.unread} of the turns no pass had read)` : ''}`,
    'Nothing is deleted from memory: a drop is an archive, and a copy of the database is made first.',
    'Type yes to apply: ',
  ].join('\n');
}

/**
 * Makes what a plan says, all of it or none: one transaction. A reworded memory is a new one in the old one's place,
 * so `sumo history` still shows what it said; one only filed anew keeps its row; a merge is a supersede; a drop is an
 * archive with its reason. What is kept counts as used now. Then the journal is pruned and the home counts as adopted,
 * so the weekly tidy takes over.
 * Returns the lines to print, the restore command first.
 */
export function applyPlan(db, plan, { now = new Date().toISOString() } = {}) {
  const copy = backup(db, new Date(now)).file;
  const done = tx(db, () => {
    // Held against memory once more, inside the transaction: nothing may have changed between the question and the yes.
    const { steps, rows } = readPlan(db, plan.file);
    const newId = new Map();
    for (const s of steps.filter((x) => x.action === 'keep')) {
      const m = rows.get(s.id);
      if (!s.reworded) {
        memory.relabel(db, s.id, { type: s.kind, topic: s.topic, actor: 'adopt', now });
        continue;
      }
      const { memory: saved } = memory.add(db, {
        type: s.kind, body: s.sentence, project: m.scope === 'global' ? undefined : scopeLabel(m.scope), topic: s.topic ?? undefined, keys: m.keys ?? undefined,
        provenance: m.provenance, pin: m.pinned === 1, supersedes: m.id, edit: true, writtenBy: 'adopt', derivedBy: m.derived_by ?? undefined,
        sourceSession: m.source_session, sourceTurn: m.source_turn, sourceQuote: m.source_quote, saidAt: m.valid_from, now,
      });
      // It is the same memory in other words: how often it was used goes with it.
      db.prepare('UPDATE memories SET hits = ? WHERE id = ?').run(m.hits, saved.id);
      newId.set(m.id, saved.id);
    }
    // What the user's yes kept is wanted as of now: its sixty days start here, or the next tidy would put away for its
    // age what they have just chosen to keep.
    const kept = db.prepare('UPDATE memories SET last_hit_at = ? WHERE id = ?');
    for (const s of steps.filter((x) => x.action === 'keep')) kept.run(now, newId.get(s.id) ?? s.id);
    for (const s of steps.filter((x) => x.action === 'merge')) memory.supersede(db, s.id, newId.get(s.into) ?? s.into, now, { actor: 'adopt' });
    for (const s of steps.filter((x) => x.action === 'drop')) memory.archive(db, s.id, { reason: `adopt: ${s.reason}`, actor: 'adopt', now });
    for (const s of steps.filter((x) => x.action === 'archive')) memory.archive(db, s.id, { reason: 'full', actor: 'adopt', now });
    const pruned = pruneJournal(db, { now });
    noteAdopted(db, now);
    return { steps, pruned };
  });
  const of = (action) => done.steps.filter((s) => s.action === action).length;
  return [
    `a copy of the database as it was: ${copy} — to undo all of this: sumo backup restore ${copy}`,
    `adopted: ${of('keep')} kept (${done.steps.filter((s) => s.reworded).length} reworded), ${of('merge')} merged, ${of('drop')} dropped, ${of('archive')} archived by the caps`,
    `journal: ${count(done.pruned.turns, 'turn')} and ${count(done.pruned.replies, 'reply', 'replies')} older than ${JOURNAL_DAYS} days pruned; from here the weekly tidy keeps it so`,
    'what was dropped or archived is found with: sumo search "<words>" --archived · brought back with: sumo confirm <id>',
  ];
}
