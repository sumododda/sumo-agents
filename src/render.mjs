/**
 * What an agent reads. Terse on purpose: every character here is paid for in
 * a model's context. The readable view for people lives in export.mjs.
 */

import { clip, localDay, localMinute } from './text.mjs';

const TYPE_TAG = { rule: 'rule', fact: 'fact', procedure: 'proc' };
/** A memory's sentence fits its line whole (SENTENCE_MAX in apply.mjs); one from before the limit is clipped, and `sumo show` has the rest. */
const LINE_BODY_MAX = 200;

export function scopeLabel(scope) {
  return scope === 'global' ? 'global' : scope.slice('project:'.length);
}

function tags(m) {
  const parts = [TYPE_TAG[m.type], scopeLabel(m.scope), m.provenance];
  // Stored as invalid; said as what the user did to it.
  if (m.state !== 'active') parts.push(m.state === 'invalid' ? 'forgotten' : m.state);
  if (m.pinned) parts.push('pinned');
  return `[${parts.join('·')}]`;
}

/** One memory, one line: `m12 [rule·simba·stated] never push to main`. */
export function line(m) {
  const what = m.type === 'procedure' ? `"${m.title}"${m.cue ? ` — when: ${m.cue}` : ''}` : clip(m.body, LINE_BODY_MAX);
  return `m${m.id} ${tags(m)} ${what}`;
}

/**
 * Everything about one memory: its sentence in full, and the evidence for it — the user's words it was drawn from,
 * the turn they were typed in and the day. `turnKept` says whether the journal still holds that turn (it keeps thirty
 * days; the quote stays with the memory); `archivedFor` why it was put away.
 */
export function detail(m, { turnKept = true, archivedFor = null } = {}) {
  const out = [`m${m.id} ${tags(m)}${m.type === 'procedure' ? ` "${m.title}"` : ''}`];
  if (m.cue) out.push(`when: ${m.cue}`);
  if (m.gate) out.push(`gate: ${m.gate}   (shell commands matching this wait until these steps have been shown)`);
  if (m.topic) out.push(`topic: ${m.topic}`);
  if (m.keys) out.push(`keys: ${m.keys}   (search terms the writer added — not the user's words)`);
  out.push(`said: ${localDay(m.valid_from)}${m.invalid_at ? ` · until: ${localDay(m.invalid_at)}` : ''}`);
  if (m.superseded_by !== null) out.push(`superseded by: m${m.superseded_by}`);
  if (m.state === 'archived') out.push(`archived: ${archivedFor ?? 'put away'} — sumo confirm m${m.id} brings it back`);
  if (m.source_quote) out.push(`quote: "${m.source_quote}"   (the user's words it was drawn from)`);
  // The turn it was drawn from, as it is opened: the words a memory rests on are one command away while the journal keeps them.
  if (m.source_turn !== null && m.source_turn !== undefined) out.push(turnKept ? `from: t${m.source_turn} (sumo show t${m.source_turn})` : `from: t${m.source_turn}, no longer in the journal — it keeps thirty days`);
  out.push(`written by: ${m.written_by}`, '', m.body);
  return out.join('\n');
}

export function historyLine(m) {
  const span = `${localDay(m.valid_from)} → ${m.invalid_at ? localDay(m.invalid_at) : '          '}`;
  return `m${m.id}  ${span}  ${m.state.padEnd(11)} ${clip(m.type === 'procedure' ? m.title : m.body, LINE_BODY_MAX)}`;
}

/** A memory as a search prints it: its line, and the day it was said. */
export const foundLine = (m) => `${line(m)} · ${localDay(m.valid_from)}`;

const SAID_BY = { turn: 'you said', reply: 'sumo said' };
const AROUND_MAX = 110;
const saidTags = (e) => `[${SAID_BY[e.kind]}${e.project ? `·${e.project}` : ''}]`;

/** A turn or a reply as a search prints it: `t481 [you said·simba] …the part around the words… · 2026-11-02`. */
export const saidLine = (hit) => `${hit.ref} ${saidTags(hit)} ${hit.excerpt} · ${localDay(hit.ts)}`;

/** One turn or reply whole, then what was said around it in its conversation, the one asked for marked. */
export function saidDetail({ entry, around }) {
  // On the user's own clock, as the day on the line that led here is.
  const when = (e) => `${localDay(e.ts)} ${localMinute(e.ts)}`;
  const cut = entry.full_len > entry.text.length ? ` · the first ${entry.text.length} of ${entry.full_len} characters, the rest was not kept` : '';
  const out = [`${entry.ref} ${saidTags(entry)} ${when(entry)} · conversation ${entry.session_id.slice(0, 8)}${cut}`, '', entry.text];
  if (around.length > 1) {
    out.push('', 'around it (sumo show <id> opens one whole):');
    for (const e of around) out.push(`${e === entry ? '>' : ' '} ${e.ref} ${saidTags(e)} ${when(e)} ${clip(e.text, AROUND_MAX)}`);
  }
  return out.join('\n');
}
