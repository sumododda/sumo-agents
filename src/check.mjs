import { NONE_ASKABLE } from './catalog.mjs';
import { getMeta } from './db.mjs';
import { adoptDue, tidyDue } from './dream.mjs';
import { emptyRun, extractorVersion, filingState, memoryModel } from './ledger.mjs';
import { lockHolder, modelStats } from './scribe.mjs';
import { searchAll } from './search.mjs';
import { FINISHED_AFTER_MS, JOURNAL_DAYS, lastHeard, sessionsAwaitingExtraction } from './sessions.mjs';
import { settingOf } from './setup.mjs';
import { STOPWORDS } from './text.mjs';

/**
 * Memory checking itself, so a failure is loud: whether what was heard can be found, whether it is read, whether
 * anything waits where nobody looks. Loaded only by the commands that report — `sumo memory status|check`, `sumo doctor`.
 */

const DAY_MS = 86_400_000;
const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

/** How long ago, in the largest whole unit: `3d ago`, `5h ago`, `just now`. */
function sinceSaid(at, now) {
  const hours = (Date.parse(now) - Date.parse(at)) / 3_600_000;
  if (hours >= 24) return `${Math.floor(hours / 24)}d ago`;
  return hours >= 1 ? `${Math.floor(hours)}h ago` : 'just now';
}

/** How old a project's scan may be before memory health names it. */
const SCAN_STALE_DAYS = 7;
/** A scan this old is a warning, not a note. */
const SCAN_WARN_DAYS = 30;

/** A finished conversation still unread after this long is not waiting its turn: nothing is reading. */
const UNREAD_FAIL_MS = 48 * 3_600_000;
/** This many conversations read in a row with nothing filed is said: one is normal, ten are a model that answers nothing. */
const EMPTY_RUN_WARN = 10;

/**
 * The finished conversations still unread 48 hours after they went quiet, while the writer is on: `{ count, since }`,
 * `since` when the oldest of them finished — its goodbye, or the last thing said or answered in it. A pass is started
 * whenever a session starts or ends, so a conversation waits minutes; thirty once waited for weeks, and one left open
 * for two days waited beside a status that counted it, behind checks that were all ok. Judged by the clock alone: a
 * journal with nothing unread is never at fault for being quiet, and one conversation left unread over a holiday is
 * said — the command that reads it is in the line.
 */
function unreadLong(db, now) {
  if (memoryModel(db) === 'off') return { count: 0, since: null };
  const cutoff = new Date(Date.parse(now) - UNREAD_FAIL_MS).toISOString();
  const answered = db.prepare('SELECT MAX(ts) AS at FROM replies WHERE session_id = ?');
  const quietSince = (s) => {
    if (s.ended_at) return s.ended_at;
    const said = s.last_turn_at ?? s.started_at;
    const reply = answered.get(s.id).at;
    return reply && reply > said ? reply : said;
  };
  const finished = sessionsAwaitingExtraction(db, { now, limit: 1000 }).map(quietSince).filter((at) => at < cutoff).sort();
  return { count: finished.length, since: finished[0] ?? null };
}

/**
 * How memory is doing, as plain values for whoever says it — doctor, the memory status:
 * - `lastAt`: when the user was last heard (`lastHeard` in sessions.mjs), or null;
 * - `filing`: how the memory pass's filing stands (`filingState` in ledger.mjs);
 * - `scans`: active projects whose scan is more than a week old, oldest first, with its age in days;
 * - `unread`: finished conversations left unread for over 48 hours (`unreadLong`);
 * - `emptyRun`: how many conversations read last, in a row, filed nothing (ledger.mjs).
 * `filing` is handed in by a caller that already read it.
 */
export function memoryHealth(db, now = new Date().toISOString(), { filing = filingState(db) } = {}) {
  const scans = db
    .prepare(`SELECT slug, scanned_at FROM projects WHERE status = 'active' AND scanned_at IS NOT NULL ORDER BY scanned_at`)
    .all()
    .map((p) => ({ slug: p.slug, days: Math.floor((Date.parse(now) - Date.parse(p.scanned_at)) / DAY_MS) }))
    .filter((p) => p.days > SCAN_STALE_DAYS);
  return { lastAt: lastHeard(db), filing, scans, unread: unreadLong(db, now), emptyRun: emptyRun(db) };
}

/**
 * Memory health said in one line, for doctor and the memory status: `{ ok, fail, label, fix }`. Not ok when
 * conversations have waited two days unread, filing is paused, the last ten conversations read filed nothing, or a
 * project's scan is a month old; `fix` says what to do about each. `fail` is what fails a run of doctor, the status
 * and the check: finished conversations nobody reads. How long ago anything was heard is in the label and is never a
 * fault: the chat records in process, so silence is only the chat not in use.
 */
export function memoryHealthLine(health, now = new Date().toISOString()) {
  const { lastAt, filing, scans, unread = { count: 0, since: null } } = health;
  const empty = (health.emptyRun ?? 0) >= EMPTY_RUN_WARN ? health.emptyRun : 0;
  const parts = [
    lastAt ? `last heard ${sinceSaid(lastAt, now)}` : 'nothing heard yet',
    `${filing.lastOkAt ? `last filed ${sinceSaid(filing.lastOkAt, now)}` : 'nothing filed yet'}${filing.paused ? ', filing paused' : filing.failures > 0 ? `, ${many(filing.failures, 'pass', 'passes')} failed since` : ''}`,
  ];
  if (filing.junkRate !== null) parts.push(`${Math.round(filing.junkRate * 100)}% of what was filed was thrown out`);
  if (unread.count > 0) parts.push(`${many(unread.count, 'finished conversation')} unread for over 48 hours`);
  if (empty > 0) parts.push(`the last ${empty} conversations read filed nothing`);
  if (scans.length > 0) {
    const named = scans.slice(0, 3).map((p) => `${p.slug}, ${p.days}d`).join('; ');
    parts.push(`${many(scans.length, 'project scan')} over ${SCAN_STALE_DAYS} days old (${named}${scans.length > 3 ? '; …' : ''})`);
  }
  const old = scans.filter((p) => p.days > SCAN_WARN_DAYS);
  const fix = [
    unread.count > 0 ? `${many(unread.count, 'finished conversation')} ${unread.count === 1 ? 'has' : 'have'} waited over 48 hours to be read (the oldest since ${unread.since.slice(0, 10)}): sumo memory run reads them, and sumo memory status says whether filing is paused` : null,
    filing.paused ? `filing is paused: ${filing.reason}` : null,
    empty > 0 ? `nothing is the normal answer for one conversation, not for ${empty} in a row: sumo memory show prints what the model is sent` : null,
    old.length > 0 ? `rescan: sumo project rescan ${old[0].slug}${old.length > 1 ? ` (and ${old.length - 1} more)` : ''}` : null,
  ].filter(Boolean).join('; ');
  return { ok: fix === '', fail: unread.count > 0, label: `memory: ${parts.join(' · ')}`, fix };
}

/** The full-text indexes, each over the table it is named for. */
const INDEXES = ['memories_fts', 'user_turns_fts', 'replies_fts'];
/** The newest turns the canary looks through for one with words of its own. */
const CANARY_LOOKS = 20;
/** The words of a turn the canary searches by, and the fewest that make a search of its own. */
const CANARY_WORDS = 6;
const CANARY_MIN = 3;
/** How far down the search's answer the turn may stand: others may hold the same words. */
const CANARY_SHOWN = 50;
/** A backup older than this is said: one is made weekly, at a session's start. */
const BACKUP_STALE_DAYS = 14;
/** A pass still `running` after this long was left by a process that died, and one holding its lock this long is stuck: a batch takes minutes. */
const RUN_DEAD_AFTER_MS = 30 * 60_000;
/** The chat's finished conversations looked at for replies, and how many without one are no accident. */
const REPLY_LOOKS = 10;
const REPLY_MISSING = 3;

/** What SQLite says is wrong with a full-text index — its own structure, and against the table it indexes — or null. */
function indexProblem(db, name) {
  try {
    db.exec(`INSERT INTO ${name}(${name}, rank) VALUES ('integrity-check', 1)`);
    return null;
  } catch (cause) {
    return String(cause.message);
  }
}

/** Builds each named index again from its table. */
function rebuildIndexes(db, names) {
  for (const name of names) db.exec(`INSERT INTO ${name}(${name}) VALUES ('rebuild')`);
}

/** The longest words of a text that are its own: no stopword, nothing under four letters, each once. */
function distinctive(text) {
  const found = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(found.filter((w) => w.length >= 4 && !STOPWORDS.has(w)))].sort((a, b) => b.length - a.length).slice(0, CANARY_WORDS);
}

/**
 * The canary: the newest turn of the journal with words of its own must be found by searching those words. It is the
 * whole read path in one look — a turn written, indexed, and found — and it fails when any link is gone.
 */
function canary(db) {
  for (const turn of db.prepare('SELECT id, text FROM user_turns ORDER BY id DESC LIMIT ?').all(CANARY_LOOKS)) {
    const picked = distinctive(turn.text);
    if (picked.length < CANARY_MIN) continue;
    // The one search everyone uses, over the journal alone.
    const found = searchAll(db, picked.join(' '), { turns: true, everywhere: true, limit: CANARY_SHOWN }).conversations.some((hit) => hit.kind === 'turn' && hit.id === turn.id);
    return found
      ? { ok: true, label: `the newest turn (t${turn.id}) is found by its own words`, fix: '' }
      : { ok: false, label: `the newest turn (t${turn.id}) is not found by its own words (${picked.join(' ')})`, fix: 'the search index does not hold what was said — rebuild it: sumo memory check --fix' };
  }
  return { ok: true, label: 'no turn with words of its own to look for yet', fix: '' };
}

/** Whether the weekly backup is being made: one that failed, or is two weeks old with something to lose, is said. */
function backupCheck(db, now) {
  const failed = getMeta(db, 'backup.failed');
  if (failed) return { ok: false, label: `the weekly backup could not be written (${failed})`, fix: 'sumo backup tries again' };
  const last = getMeta(db, 'last_backup');
  const days = (at) => Math.floor((Date.parse(now) - Date.parse(at)) / DAY_MS);
  if (last) {
    const age = days(last);
    return { ok: age <= BACKUP_STALE_DAYS, label: `last backup ${age === 0 ? 'today' : `${age}d ago`}`, fix: 'one is made weekly when a session starts; now: sumo backup' };
  }
  // Never backed up: a failure only once there is something two weeks old to lose.
  const oldest = db.prepare('SELECT MIN(at) AS at FROM (SELECT MIN(created_at) AS at FROM memories UNION ALL SELECT MIN(ts) FROM user_turns)').get().at;
  const owed = oldest !== null && days(oldest) > BACKUP_STALE_DAYS;
  return { ok: !owed, label: owed ? `no backup yet, and memory goes back ${days(oldest)} days` : 'no backup yet (the first is made when a session starts)', fix: 'sumo backup' };
}

/**
 * Conversations with what the user said and nothing the assistant answered, among the last finished ones of sumo's
 * chat — only those from since replies are kept (a turn with a digest is one). One is an interrupted turn; most of
 * them is a chat whose replies do not reach the journal. Conversations Claude Code's hooks once wrote are left out:
 * nothing writes them any more, and nothing could mend one.
 */
function repliesCheck(db, now) {
  const cutoff = new Date(Date.parse(now) - FINISHED_AFTER_MS).toISOString();
  const rows = db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM replies r WHERE r.session_id = s.id) AS answered
       FROM sessions s
       WHERE s.harness = 'sumo'
         AND EXISTS (SELECT 1 FROM user_turns t WHERE t.session_id = s.id AND t.sha IS NOT NULL)
         AND (s.ended_at IS NOT NULL OR COALESCE(s.last_turn_at, s.started_at) < ?)
       ORDER BY s.started_at DESC, s.id DESC LIMIT ?`,
    )
    .all(cutoff, REPLY_LOOKS);
  const missing = rows.filter((r) => !r.answered).length;
  return missing >= REPLY_MISSING && missing * 2 > rows.length
    ? { ok: false, label: `conversations kept without the assistant's replies: ${missing} of the last ${rows.length}`, fix: "the chat's replies are not reaching the journal — logs/hook.log says what failed" }
    : { ok: true, label: rows.length > 0 ? "conversations are kept with the assistant's replies" : 'no finished conversation to look at for replies yet', fix: '' };
}

/**
 * Every check of the memory layer, each `{ name, ok, label, fix }`: the three full-text indexes (SQLite's own
 * integrity-check, against the tables they index), the canary, the backup, passes left running, replies missing from
 * conversations, and how filing stands. `sumo memory check` prints them and exits 1 when one fails; `sumo doctor`
 * carries them. `fix: true` rebuilds an index that fails before judging. `filing` is handed in by a caller that
 * already read it.
 */
export function memoryCheck(db, now = new Date().toISOString(), { fix = false, filing = filingState(db) } = {}) {
  const checks = [];
  const check = (name, { ok, label, fix: how = '' }) => checks.push({ name, ok, label, fix: ok ? '' : how });

  for (const name of INDEXES) {
    let problem = indexProblem(db, name);
    let rebuilt = false;
    if (problem && fix) {
      rebuildIndexes(db, [name]);
      rebuilt = true;
      problem = indexProblem(db, name);
    }
    check(`index:${name}`, { ok: problem === null, label: `search index ${name}${rebuilt && !problem ? ' (rebuilt)' : ''}${problem ? `: ${problem}` : ''}`, fix: rebuilt ? 'rebuilding it did not mend it — sumo backup restore puts the newest backup back' : 'rebuild it: sumo memory check --fix' });
  }

  check('canary', canary(db));

  check('backup', backupCheck(db, now));

  const dead = db.prepare(`SELECT COUNT(*) AS n, MIN(started_at) AS since FROM extractions WHERE status = 'running' AND started_at < ?`).get(new Date(Date.parse(now) - RUN_DEAD_AFTER_MS).toISOString());
  // A lock a live pass has held past any batch's time: every pass after it is turned away while it holds on.
  const stuck = ['scribe', 'dream'].map(lockHolder).find((h) => h && Date.parse(now) - h.since > RUN_DEAD_AFTER_MS);
  check('passes', {
    ok: dead.n === 0 && !stuck,
    label: stuck
      ? `the memory pass has been held by process ${stuck.pid} for ${Math.floor((Date.parse(now) - stuck.since) / 60_000)} minutes`
      : dead.n === 0 ? 'no memory pass was left unfinished' : `${many(dead.n, 'memory pass', 'memory passes')} left running by a process that died (since ${dead.since?.slice(0, 16)})`,
    fix: stuck ? `a pass takes minutes: if process ${stuck.pid} is stuck, end it (kill ${stuck.pid}) and the next pass takes over` : 'sumo memory run reads those conversations again',
  });

  check('replies', repliesCheck(db, now));

  const empty = emptyRun(db);
  const said = [
    filing.failures > 0 ? `${many(filing.failures, 'pass', 'passes')} failed in a row` : null,
    filing.quarantined > 0 ? `${many(filing.quarantined, 'turn')} set aside after failing three times` : null,
    filing.junkRate !== null ? `${Math.round(filing.junkRate * 100)}% of what was filed was thrown out` : null,
    empty >= EMPTY_RUN_WARN ? `the last ${empty} conversations read filed nothing` : null,
  ].filter(Boolean);
  check('filing', { ok: !filing.paused, label: `filing ${filing.paused ? 'is paused' : 'is on'}${said.length > 0 ? ` — ${said.join(', ')}` : ''}`, fix: filing.reason ?? '' });

  return checks;
}

/** What memory holds, counted: the rules and facts in force, what is put away, and the journal. */
function held(db) {
  const n = (sql) => db.prepare(sql).get().n;
  const of = (type) => n(`SELECT COUNT(*) AS n FROM memories WHERE state = 'active' AND scan_key IS NULL AND type = '${type}'`);
  return `${many(of('rule'), 'rule')} · ${many(of('fact'), 'fact')} · ${n(`SELECT COUNT(*) AS n FROM memories WHERE state = 'archived'`)} archived · journal: ${many(n('SELECT COUNT(*) AS n FROM user_turns'), 'turn')}, kept ${JOURNAL_DAYS} days`;
}

/** The pass's own requests in the ledger of model runs, named as the status says them. */
const HALVES = { scribe: 'filing', dream: 'tidying' };
/** A status line: its label in a column of its own, so the values stand in one. */
const LABEL_WIDTH = 11;
const row = (label, value) => `${label.padEnd(LABEL_WIDTH)}${value}`;

/**
 * `sumo memory status`: one screen that says how memory stands now — when the user was last heard; the model the pass
 * runs on, picked or the cheapest that is on; what waits; whether filing is on, and why not; the last tidy; what the
 * pass has spent. The lines carry `exitCode: 1` when finished conversations have waited two days unread.
 */
export async function memoryStatus(db, now = new Date().toISOString()) {
  const filing = filingState(db);
  const health = memoryHealthLine(memoryHealth(db, now, { filing }), now);
  const model = memoryModel(db);
  // Said as it is in force: the model picked on the settings page, or the cheapest that is on while none is.
  const picked = settingOf(db, 'memory.model') === model;
  const runsOn = model === 'off' ? `off: nothing is filed by itself; what is said stays in the journal for ${JOURNAL_DAYS} days (sumo search --turns)` : model === null ? `none — ${NONE_ASKABLE}` : `${model}, ${picked ? 'as picked' : 'the cheapest that is on'} (Memory › Filed by, on the settings page)`;
  const version = extractorVersion(db);
  const finished = sessionsAwaitingExtraction(db, { now, limit: 1000 }).length;
  const tidied = db.prepare(`SELECT MAX(ts) AS at FROM model_runs WHERE kind = 'dream' AND ok = 1`).get()?.at ?? null;
  const sweep = getMeta(db, 'dream.last_tidy');
  const failedAt = getMeta(db, 'memory.tidy_failed_at');
  const day = (at) => (at ? at.slice(0, 10) : 'never');
  // The ledger holds every request; the pass's own are its filing and its tidying, named so.
  const spent = modelStats(db)
    .filter((l) => /^(scribe|dream): /.test(l))
    .map((l) => l.replace(/^(scribe|dream)/, (kind) => HALVES[kind]));
  const lines = [
    `${health.ok ? 'ok  ' : health.fail ? 'FAIL' : 'warn'}  ${health.label}${health.fix ? ` — ${health.fix}` : ''}`,
    row('model', `${runsOn} · extractor ${version}`),
    row('holds', held(db)),
    // Memory from before there were rules and facts: nothing is put away or pruned until its plan has been seen and taken.
    ...(adoptDue(db) ? [row('adopt', 'memory from before waits to be adopted: sumo memory adopt shows the plan — until it is taken nothing is archived for its age and the journal is not pruned')] : []),
    row('waiting', `${many(finished, 'finished conversation')} to read · ${many(filing.quarantined, 'quarantined turn')}`),
    row('filing', filing.paused ? `paused — ${filing.reason}` : filing.failures > 0 ? `on — failed ${many(filing.failures, 'time')} in a row, pauses at three` : 'on'),
    row('last tidy', `${day(tidied)} · weekly sweep: ${day(sweep)}${tidyDue(db, now) ? ' — due: the next pass tidies' : ''}`),
    ...(failedAt ? [row('failing', `the last tidy, at ${failedAt.slice(0, 16)}; tried again by itself six hours on, or now: sumo memory run --tidy`)] : []),
    ...(spent.length > 0 ? [row('spent', spent[0]), ...spent.slice(1).map((l) => row('', l))] : []),
  ];
  // Conversations nobody reads fail the status, as they fail doctor and the check: a script can act on it.
  return health.fail ? Object.assign(lines, { exitCode: 1 }) : lines;
}
