import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { isAdvisorTool } from './advisor.mjs';
import { getMeta, registerDbCredentials } from './db.mjs';
import { closeTab, openWatchTab, runHerdr } from './herdr.mjs';
import { abandon as abandonJob, acceptInconclusive, afterOf, answer as answerJob, answeredBefore, appendLive, attemptsSettled, atWork, checkAccept, closeNotStarted, endLive, getJob, newJob, parseJobId, questionOf, queuedBehind, reportForModel, reportOf, retry as retryJob, runFollowed, seeHead, seeOutside, settle as settleJob, shellOpen, stallLine, standingOf, startLive, startQueued, stateOf, statusLines, tell as tellJob, treeOf } from './jobs.mjs';
import { runJobTool } from './jobtools.mjs';
import { handleEvent } from './hooks.mjs';
import { assertEndpointBinding, boundEndpoint, COMPACT_INSTRUCTIONS, compactionParams, contextFor, converse, describeFailure, endpointBindingsOf, networkOn, paramsFor, QUIET_RETRIES, restoreEndpointBindings, runJob, runLines, sandboxOn, sendToApi, stopReason, TAMPER_REFUSED, tampersMarker, textOf, thinkingFor, withFallback, withMcp, withServers } from './loop.mjs';
import { logRun, usageOf } from './model.mjs';
import { closeMcp, compactInput, gateMcp, isMcpTool, mcpLines, mcpReady, splitMcpName } from './mcp.mjs';
import { CREDENTIAL_NAMES, EFFORT_MESSAGE_BETA, effortOnly } from './auth.mjs';
import { allModels, assertOn, effortOn, labelOf, laneOf, listedPrice, MODEL_IDS, modelId, modelName, onModels, switched, usableModels } from './catalog.mjs';
import { converseCursor } from './cursor.mjs';
import { takeLock } from './lock.mjs';
import { paths, REPO_ROOT } from './paths.mjs';
import { UsageError } from './memory.mjs';
import { openInBrowser, servePage } from './page.mjs';
import { getProject, projectAt, scratchDir } from './projects.mjs';
import { redact } from './redact.mjs';
import { chooseChatRoute, EFFORTS } from './route.mjs';
import { ADOPT_NOTE, adoptDue } from './dream.mjs';
import { refreshScorecard, scorecardAtStart, scorecardNews, scorecardReport, unaskedLine, WRITING_MS } from './scorecard.mjs';
import { verifyCommands } from './scan.mjs';
import { spawnDetached } from './scribe.mjs';
import { currentProject, describeSaved, findSaved, loadState, lockFile, noteSessionOutside, saveState, savedSessions, sessionLine, shortId, withoutThinking } from './sessions.mjs';
import { ASK_TOOL, backgrounded, BASH_TOOL, cap, capKept, capRedacted, DELEGATE_TOOL, EDITOR_TOOL, INTERRUPTED, JOB_TOOL, nextUndoTurn, runCommand, sessionStarts, undoLast } from './tools.mjs';
import { CONFIG_DEFAULTS } from './setup.mjs';
import { ago, closest } from './text.mjs';
import { changedRegions, colourEnabled, createRenderer, explained, header, pathFrom, prompt, renderBlock, safeForTerminal, styles, tilde, toolView, widthOf, wrap } from './tty.mjs';
import { changesSince, hasCommit, snapshot } from './verify.mjs';
import { isWebTool, sourcesOf, WEB_FETCH_TOOL, WEB_SEARCH_TOOL, WEB_TOOLS } from './web.mjs';
import { weighed, weightOf } from './weight.mjs';

/**
 * The conversation the user has with Sumo: the same loop a job runs in, with
 * the session policy raised in process — the memory block first, a project's
 * card when it comes up, a taught workflow before the command it gates, memory
 * before a question goes to the user, the size of the context said once per
 * band — and the scribe woken when a turn ends. Work is handed to sub-agents
 * with the `delegate` tool: each job runs here, in this process, on its own
 * route and in a context of its own, so the API key never enters a shell; its
 * work is shown as it happens, the user can talk to it while it runs, and its
 * report is the tool's result. Several delegated in one reply run at once.
 */

/** Models that take operator instructions as `role: "system"` messages mid-conversation; the others get them as text in the user turn. */
const SYSTEM_MESSAGES = new Set([MODEL_IDS.haiku, MODEL_IDS.opus, MODEL_IDS.sonnet, MODEL_IDS.fable]);
/** Models whose effort can be changed by a message in the conversation, leaving the cache whole: the same four, with thinking on as it always is here. */
const EFFORT_MESSAGES = SYSTEM_MESSAGES;

// The guide comes with the command, by name, through the prompt hook — the same way it comes when the user's words ask for
// it: from inside a project the tools cannot reach guides/ by a relative path, and the editor is jailed away from it.
const COMMANDS = {
  fix: (args) => ({ text: `Fix this: ${args}`, guide: 'fix' }),
  feature: (args) => ({ text: `Build this: ${args}`, guide: 'feature' }),
  review: (args) => ({ text: `Review this: ${args}`, guide: 'review' }),
};

/** What `/diff` says when the editor has changed nothing: in /undo's own words, since it reads what /undo keeps. */
export const NO_CHANGES = 'nothing to show: the editor has changed no file in this session — changes made through bash are not tracked';

/** What each model is for, as `/model`'s menu says it: the kinds of work the router gives it. */
const MODEL_HINTS = {
  auto: 'the router picks a model and an effort each turn',
  haiku: 'quickest and cheapest: small, mechanical changes',
  sonnet: 'everyday features and fixes',
  opus: 'hard problems: design, a bug with no clear cause',
  fable: 'novel work: new algorithms, deep reviews',
  composer: "Cursor's own coding model, from your plan's pool",
  grok: "xAI's Grok through Cursor, from your plan's pool",
};
/** What `/model`'s menu says of a model: what it is for, or — for one Discover listed — its maker's name for it, the lane, and its price. */
function modelHint(name) {
  if (MODEL_HINTS[name]) return MODEL_HINTS[name];
  const price = listedPrice(name);
  return [labelOf(name) ?? name, laneOf(name) === 'cursor' ? 'through Cursor' : laneOf(name) === 'openai' ? 'through a configured endpoint' : null, price ? `$${price.input}/$${price.output} per million tokens` : 'no price known: never routed to'].filter(Boolean).join(' · ');
}
/** And each effort: how much the model thinks before it acts. */
const EFFORT_HINTS = { low: 'quickest: one spot', medium: 'a few files', high: 'many parts that work together', xhigh: 'more thought still, slower', max: 'the most thought, the slowest' };

/**
 * What the command menu shows, in the order it shows it, each with what it does for the user — and, for /help, what it
 * takes (`args`). The models `/model` offers are the ones that are on as it is typed, each with what it is for and the one
 * in use marked (`inUse`). The effort a model would keep comes first (`effortNow`), so Enter on the open menu keeps it
 * rather than dropping to the lowest.
 */
function commandList(db, { effortNow = () => null, inUse = () => ({}), saved = () => [], running = () => [] } = {}) {
  const efforts = () => {
    const kept = effortNow();
    return EFFORTS.includes(kept) ? [kept, ...EFFORTS.filter((e) => e !== kept)] : EFFORTS;
  };
  const marked = (name, hint, current) => ({ name, hint: `${hint}${name === current ? ' (current)' : ''}` });
  const modelChoices = (given) => {
    const usable = onModels(db);
    const { model, effort } = inUse();
    if (given.length === 0) return ['auto', ...usable].map((name) => marked(name, modelHint(name), model));
    return given.length === 1 && usable.includes(given[0]) ? efforts().map((name) => marked(name, EFFORT_HINTS[name] ?? '', model === 'auto' ? null : effort)) : [];
  };
  return [
    { name: 'fix', args: '<bug>', hint: 'fix a bug: find the cause, change it, check it' },
    { name: 'feature', args: '<what>', hint: 'build something new, with its tests' },
    { name: 'review', args: '<what>', hint: 'have a reviewer look over a change' },
    { name: 'model', args: '[model] [effort]', hint: 'the model and effort: see them, or change them', choices: modelChoices },
    { name: 'memory', hint: 'your memory in the browser: confirm, edit, forget' },
    { name: 'mcp', hint: 'the MCP servers: which are connected, and their tools' },
    { name: 'resume', args: '[id]', hint: 'pick up a saved session where it stopped', choices: (given) => (given.length === 0 ? saved().map((s) => ({ name: shortId(s.id), hint: s.hint })) : []) },
    { name: 'copy', args: '[code] [n]', hint: 'copy the last reply, or its code, to the clipboard', choices: (given) => (given.length === 0 ? ['code'] : []) },
    { name: 'undo', hint: 'put back the files the last turn edited' },
    { name: 'diff', hint: 'what the editor has changed in this session' },
    { name: 'stop', args: '[job]', hint: 'stop a job working in the background', choices: (given) => (given.length === 0 ? running().map((id) => `j${id}`) : []) },
    { name: 'context', hint: 'how full the context is, and what it has cost' },
    { name: 'scorecard', hint: 'fetch the benchmarks routing reads, step by step' },
    { name: 'export', args: '[path]', hint: 'save the conversation as a Markdown file' },
    { name: 'thinking', args: 'on|off', hint: "show or hide the model's thinking as it works", choices: (given) => (given.length === 0 ? ['on', 'off'] : []) },
    { name: 'config', hint: 'every setting, on one page' },
    { name: 'help', hint: 'the commands and the keys' },
    { name: 'handoff', hint: 'start fresh from a hand-off the model writes' },
    { name: 'new', hint: 'start a fresh session (/clear does too)' },
    { name: 'exit', hint: 'leave (/quit does too)' },
  ];
}

/** A job is run with `delegate`, never from the shell: there it would be an agent in a shell of its own, holding no credential. */
const JOB_RUN = /(?:^|[\n;&|(`]|\$\()\s*(?:\w+=\S*\s+|nohup\s+|exec\s+)*sumo\s+job\s+(run|new)\b/;

/**
 * Operator text for the model, placed so the cached prefix is untouched: a
 * system message where the model takes one, a text block otherwise. The API
 * accepts a mid-conversation system message only right after a user message,
 * so one that would follow the assistant's own turn goes as text too.
 */
export function injection(text, model, messages = []) {
  const afterUser = messages.at(-1)?.role === 'user';
  return SYSTEM_MESSAGES.has(model) && afterUser ? { role: 'system', content: text } : asText(text);
}

const asText = (text) => ({ role: 'user', content: [{ type: 'text', text: `<sumo>\n${text}\n</sumo>` }] });
/** Something that happened — a background job's report — as a block of a user turn: labelled as an event, never wrapped as operator text. */
const eventBlock = (text) => ({ type: 'text', text: `<event>\n${text}\n</event>` });

/**
 * Automated turns in a row — a report read, which delegates, which reports — after which no new job is made until the user
 * speaks. Reports are still read as they come, and open jobs are still continued, answered and stopped: only new work waits.
 */
const UNWATCHED_TURNS = 3;
/** Jobs at work here at once: each report can start a turn, and each turn can delegate again. */
const MAX_JOBS = 4;
/** Jobs queued here behind others at once: they are not at work, and count toward this bound of their own. */
const MAX_QUEUED = 12;
/** About how much of a job's report the chat's model is given; the rest is a command away, and the screen shows it whole. */
const REPORT_TOKENS = 1500;
/** What every event the jobs raise opens with, so the model never reads one as the user's words. */
const AUTOMATED = 'An automated event, not a message from the user:';
/** How a job's question is answered, said with the question: the rule is the tool's, and stands here where it is needed. */
const HOW_TO_ANSWER = (id) =>
  `To answer: the job tool — action answer, job ${id}, text. Answer yourself only when memory or the code settles it, and say what you looked at (sumo search, the repository). ` +
  "What is the user's to decide goes to them first with the ask tool; pass their answer on with from_user.";
/** What the model is told of a question a job asks again after it was answered: it is not answered twice by the same hand. */
const CAME_BACK = (id, before) =>
  `It was answered before (by ${before.by === 'model' ? 'you' : 'the user'}): ${before.text}\n` +
  'The same question came back, so another answer of yours settles nothing: put it to the user with the ask tool, saying it came back after that answer, ' +
  `and pass on what they say with the job tool — action answer, job ${id}, text, from_user. Or stop it: action stop or abandon.`;
const HOW_TO_ACCEPT = (id, kind) =>
  `Its DONE could not be verified (${kind}), and it asks for the work to be taken as it stands. Yours to take only when no check exists for the project, or the only thing in the way is ` +
  `somebody else's commits that changed tests during its run — and you checked: the job tool — action accept, job ${id}, kind no_check or others_commits, evidence. Anything else is the user's: the ask tool.`;

/** One line per tool call, so the user can watch the work: the command, or the edit and its file. */
export function describeCall(call) {
  if (call.name === BASH_TOOL.name) return `$ ${String(call.input?.command ?? '').split('\n')[0].slice(0, 120)}`;
  if (call.name === DELEGATE_TOOL.name) return call.input?.job !== undefined ? `delegate j${call.input.job}` : `delegate ${call.input?.agent ?? 'worker'} — ${call.input?.title ?? ''}`;
  if (call.name === JOB_TOOL.name) return `job ${call.input?.action ?? ''}${call.input?.job !== undefined ? ` j${call.input.job}` : ''}`;
  if (call.name === EDITOR_TOOL.name) return `${call.input?.command ?? 'edit'} ${tilde(call.input?.path ?? '')}${Array.isArray(call.input?.view_range) ? `:${call.input.view_range.join('-')}` : ''}`;
  if (isMcpTool(call.name)) {
    const { server, tool } = splitMcpName(call.name);
    return `${server} · ${tool}(${compactInput(call.input)})`;
  }
  if (call.name === WEB_SEARCH_TOOL.name) return `search: ${String(call.input?.query ?? '').slice(0, 120)}`;
  if (call.name === WEB_FETCH_TOOL.name) return `fetch: ${String(call.input?.url ?? '').slice(0, 120)}`;
  if (isAdvisorTool(call)) return `advisor: ${call.input?.asked ?? ''}`;
  return call.name;
}

/**
 * The branch a directory's repository is on, read from its HEAD — no process is started for it. A worktree's `.git` is a
 * file that names where its HEAD is. A detached head is the start of its commit; a directory in no repository has none.
 */
function branchOf(dir) {
  for (let at = resolve(dir); ; at = dirname(at)) {
    const git = join(at, '.git');
    try {
      let home = git;
      try {
        home = resolve(at, /^gitdir: (.+)$/m.exec(readFileSync(git, 'utf8'))[1]);
      } catch (cause) {
        if (cause.code !== 'EISDIR') throw cause;
      }
      const head = readFileSync(join(home, 'HEAD'), 'utf8').trim();
      return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? head.slice(0, 8);
    } catch {
      if (dirname(at) === at) return null;
    }
  }
}

/** The session's route for the screen's margins: `opus · high`, `haiku`, or on auto what the router last chose — and, when the conversation stayed where it was against the router's pick, why in a few words (`kept: follow-up`). */
export function routeLine(session) {
  const dot = ({ model, effort }) => (effort && effort !== 'none' ? `${model} · ${effort}` : model);
  if (session.model !== 'auto') return dot(session);
  return session.routed ? `auto → ${dot(session.routed)}${session.routed.kept ? ` · kept: ${session.routed.kept}` : ''}` : 'auto';
}

/**
 * What the model is told of its route on auto: it cannot see the request it is sent in, and asked which model it was, it
 * guessed ("Claude Opus, default effort", on haiku at low). Said as operator text with a turn, never in the system prompt:
 * the route changes, and the prompt is the cached prefix. A conversation taken off auto is told once more, or the last
 * route it heard would stand.
 */
function routeNote({ model, effort }, auto) {
  const name = labelOf(model) ?? model;
  const id = modelId(model);
  return `<route>You are running on ${name}${id === name ? '' : ` (${id})`}${effort && effort !== 'none' ? ` at ${effort} effort` : ''}${auto ? ', picked by the router for this turn: it may change from turn to turn' : ', set by the user'}. Asked which model or effort you are, this is the answer.</route>`;
}

/** A route as the screen says it: the model, and the effort when it has one. */
export const routeOf = ({ model, effort }) => (effort && effort !== 'none' ? `${model}/${effort}` : model);

/**
 * What `/model` was given: a model that is on, a model and an effort, or `auto`. The model alone keeps
 * the effort in hand. Anything else is said back, and nothing changes.
 */
function parseRoute(args, current, db) {
  const known = allModels(db);
  const matched = known.filter((name) => args === name || (args.startsWith(name) && /^\s/.test(args.slice(name.length)))).sort((a, b) => b.length - a.length)[0];
  const [model, effort, ...rest] = matched ? [matched, ...args.slice(matched.length).trim().split(/\s+/).filter(Boolean)] : args.split(/\s+/).filter(Boolean);
  if (model === 'auto') {
    if (effort) throw new UsageError('auto takes no effort — the router picks it each turn');
    return { model: 'auto', effort: null };
  }
  if (!known.includes(model)) throw new UsageError(`no such model "${model}" — one of: auto, ${onModels(db).join(', ')}`);
  assertOn(db, model);
  if (rest.length > 0) throw new UsageError(`/model takes a model and an effort, not "${args}"`);
  if (effort !== undefined && !EFFORTS.includes(effort)) throw new UsageError(`no such effort "${effort}" — one of: ${EFFORTS.join(', ')}`);
  const kept = current.effort && current.effort !== 'none' ? current.effort : CONFIG_DEFAULTS['chat.effort'];
  return { model, effort: effort ?? kept };
}

/**
 * What a job looks like while it works — on the terminal of `sumo job run`, and in the record `sumo job watch` shows:
 * the job's line, each call with the first line of what came back under it, and what the job says drawn as the chat
 * draws a reply, set in under its line. `clean` is done to the words before they are drawn: a wrapped line must not
 * break a secret apart where the redaction after it would no longer see it whole.
 */
export function jobPrinter(write, s, { width = 98, clean = (text) => text, cwd = null } = {}) {
  // Each call as the chat names it — Bash(npm test), Read(src/cart.js) — a file from the project the job works in.
  const at = () => (typeof cwd === 'function' ? cwd() : cwd);
  return {
    onStart: (job) => write(`⏺ ${s.bold(`j${job.id}`)} ${job.agent} · ${routeOf(job)} — ${job.title}\n`),
    onTool: (call) => {
      const view = toolView(call, null, { cwd: at() });
      // One line, and where more was cut away, the ellipsis that says so.
      const [first, ...rest] = clean(view.detail).split('\n');
      const line = first.length > 160 ? `${first.slice(0, 159)}…` : rest.length > 0 && !first.endsWith('…') ? `${first} …` : first;
      write(`  ⏺ ${s.bold(view.title)}(${line})\n`);
    },
    onRetry: (r) => write(`  ${s.dim(retryLine(r))}\n`),
    onCompact: (c) => write(`  ${s.dim(compactLine(c))}\n`),
    // A stall is said where the work is followed, in the colour of what wants a look; and that it passed, when it does.
    onStall: (stall) => write(`  ${s.yellow(`stalled: ${stallLine(stall)}`)}\n`),
    onRevive: () => write(`  ${s.dim('showing life again')}\n`),
    onResult: (call, result) => {
      // The line that says how it went, as the chat's screen would show it: what a command printed first, a read's size, an edit's first change.
      const first = toolView(call, { content: String(result.content ?? ''), isError: Boolean(result.isError), edit: result.edit, picture: result.picture }, { cwd: at() }).lines[0]?.text ?? '';
      // A failure has its mark: the record is written without colour, so the colour alone would say nothing.
      write(`    ⎿  ${result.isError ? `${s.red('✗')} ` : ''}${s.dim(clean(first).slice(0, 160))}\n`);
    },
    onTurn: (response) => {
      const text = textOf(response.content);
      if (!text) return;
      const drawn = [];
      const reply = createRenderer((t) => drawn.push(t), s, { width });
      reply.write(clean(text));
      reply.flush();
      write(`${drawn.join('').split('\n').map((l) => (l ? `  ${l}` : l)).join('\n')}\n`);
    },
  };
}

/** A request being sent again, in one line: which try, how long until it, and why. */
export const retryLine = ({ attempt, limit, delayMs, reason }) => `retrying in ${Math.max(1, Math.round(delayMs / 1000))}s (${attempt} of ${limit}) — ${reason}`;
/** A conversation summarized to make room, in one line: how big it had grown. */
export const compactLine = ({ before }) => `the conversation was summarized at ${Math.round(before / 1000)}k tokens to make room, and goes on from the summary`;
const kilo = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

/**
 * `/context`: how full the context is — against the size where it is time to start afresh, with the word for its band — and
 * what the session has used, by who asked and on which model. Markdown, drawn as a reply is.
 */
export function contextReport({ contextTokens = 0, rows = [], turns = 0, calls = 0 }) {
  const full = Math.min(1, contextTokens / CONTEXT_FULL);
  const bar = `${'█'.repeat(Math.round(full * 20))}${'░'.repeat(20 - Math.round(full * 20))}`;
  const band = contextTokens >= CONTEXT_FULL ? 'very large — /handoff now, or /new; the memory brings the thread back' : contextTokens >= CONTEXT_LARGE ? 'large — every request reads all of it again; /handoff or /new when the piece in hand is done' : 'room to spare';
  const cost = rows.reduce((sum, row) => sum + row.cost, 0);
  const lines = [`**Context** ${kilo(contextTokens)} tokens · \`${bar}\` ${Math.round(full * 100)}% of ${kilo(CONTEXT_FULL)} · ${band}`, '', `**This session** ${turns} turn${turns === 1 ? '' : 's'} · ${calls} tool call${calls === 1 ? '' : 's'} · $${cost.toFixed(2)}`];
  if (rows.length === 0) return [...lines, '', 'No request has been made yet.'].join('\n');
  return [...lines, '', '| Who | Model | Requests | In | Cached | Out | Cost |', '|---|---|--:|--:|--:|--:|--:|', ...rows.map((row) => `| ${row.kind} | ${row.model} | ${row.requests} | ${kilo(row.input)} | ${kilo(row.cached)} | ${kilo(row.output)} | $${row.cost.toFixed(2)} |`)].join('\n');
}

/** A session past its budget, in one line: what it has cost, how to start afresh, and how to move the line. */
const budgetLine = (cost) => `this session has cost $${cost.toFixed(2)} — /new starts a fresh one; Spend notice, on the settings page (/config), changes when this is said`;

/** How often a chat looks for the end of a scorecard being written in the background. */
const CARD_LOOK_MS = 5_000;
/** Where the context is large enough that quality drops, and where it is time for /handoff: the bands the session is told about. */
const CONTEXT_LARGE = 60_000;
const CONTEXT_FULL = 150_000;

/** The session log, one JSON line per message, the shape the scribe reads assistant replies from and the gauge reads usage from. */
function logLine(file, entry) {
  appendFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
}

function configured(db, key) {
  return getMeta(db, `config.${key}`) ?? CONFIG_DEFAULTS[key];
}

function isCheck(command) {
  if (/[;&|<>\n`$]/.test(command) || /(?:^|\s)(?:--help|--version|-h|--collect-only)(?:\s|$)/.test(command)) return false;
  return /^(?:node\s+--test|(?:python3?\s+-m\s+)?pytest|python3?\s+-m\s+unittest|go\s+test|cargo\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check|lint|typecheck)|make\s+(?:test|check)|test\s+-[efs]\s+\S+)(?:\s|$)/.test(command);
}

/** The chat's own tools, in a fixed order so its cached prefix never moves; the MCP servers' come after them. */
export const CHAT_TOOLS = [BASH_TOOL, EDITOR_TOOL, DELEGATE_TOOL, JOB_TOOL, ASK_TOOL, ...WEB_TOOLS];
/**
 * The chat's system prompt: AGENTS.md — whole, or at the lean weight a model that stands high is given (src/weight.mjs).
 * The guides it names are read from wherever the chat was started: their paths are made absolute, or the model goes
 * looking for them.
 */
export const chatSystem = (weight = 'full') => weighed(readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8'), 'AGENTS.md', weight).trim().replaceAll(/(?<![\w/])guides\//g, `${join(REPO_ROOT, 'guides')}/`);

/**
 * One chat session's state and policy, apart from the terminal, so it can be
 * driven by tests with canned responses. `say(text)` is one user turn;
 * `interrupt()` stops the one in progress. `watch` is told each tool call, its
 * result, and the running totals, for a screen that shows the work — and, for
 * a job run here, the job as it starts, its calls and results (marked with its
 * id), what it says, and its end. `tell(text)` talks to the job running here;
 * `tell(text, id)` to any open job, through its inbox on disk if it runs
 * elsewhere. Inside Herdr (`env`), each job also gets a tab that shows its work,
 * opened through `herdr` — both swapped in tests. `route` is the router asked
 * for each turn's model when the model is `auto`. `approve` puts an MCP call
 * that is not on the allow list to the user — the chat's own, or a job's run
 * here — and answers `once`, `always` or `no`; without it such a call is refused.
 * `ask` puts a question of the model's to the user, with its options, and
 * answers `{ label }` for the one picked or `{ text }` for words of their own —
 * anything else is no answer; without it the model is told nobody is there.
 * With `background`, a delegated job does not hold the turn: `delegate` answers
 * at once, the job runs beside the conversation with a stop of its own, and its
 * report reaches the model later as an automated event — with its next request
 * if it is at work, else in a turn of its own (`wake`), which whoever watches
 * starts when told `job-report`.
 */
export function createChat(db, { model, effort, resume: resumeRef = null, cwd = process.cwd(), send = sendToApi, cursorSdk = null, out = () => {}, activity = () => {}, watch = () => {}, herdr = runHerdr, env = process.env, route = chooseChatRoute, approve = null, ask = null, background = false, now = () => new Date().toISOString() } = {}) {
  // A route the chat was started with holds through a resumed session; one it was not, the saved session brings back.
  const given = { model: model !== undefined, effort: effort !== undefined };
  const initial = resumeRef === null || given.model ? null : loadState(findSaved(db, resumeRef, { now: now() }).id);
  model ??= initial?.model ?? configured(db, 'chat.model');
  // A first chat on an endpoint-only setup has no Anthropic model to start on.
  if (!given.model && initial === null && getMeta(db, 'config.chat.model') === null && !onModels(db).includes(model)) {
    model = onModels(db).find((name) => laneOf(name) === 'openai') ?? model;
  }
  // A model the user turned off is not chatted on, however the chat came to be on it; auto reads the switches each turn.
  // A full API id is that model too (claude-opus-5-5 is opus), switched off or on with it.
  const named = modelName(model);
  if (named !== 'auto' && switched(db, named)) assertOn(db, named, 'pick another Model there');
  effort ??= model === 'auto' ? null : configured(db, 'chat.effort');
  /** On auto, the route the last turn ran on; null otherwise. */
  let routed = null;
  /** On auto, the route the model was last told it runs on (`routeOf`): told with the first turn, and again only when it changes. */
  let told = null;
  const own = CHAT_TOOLS;
  /** The MCP servers of this process, once connected: their tools join the request, deferred, and their names the system prompt. */
  let registry = null;
  /** Whether the servers' tools have joined the requests: once, at the first turn after they connected. */
  let joined = false;
  /** The look, every few seconds, for the end of a scorecard being written in the background (`scorecardUnasked`). */
  let cardWatch = null;
  let mcpCredentialCount = CREDENTIAL_NAMES.length;
  let connecting = mcpReady().then((r) => {
    registry = r;
  });
  const toolsNow = () => withMcp(own, registry?.tools() ?? []);
  // By the model in force (src/weight.mjs): the same text for a model every time, so a chat that comes back to one finds its cache.
  const systemNow = (by = params.model) => withServers(chatSystem(weightOf(db, by)), registry, by);
  let sessionId;
  let params;
  let savedBindingCount = 0;
  let transcript;
  let lastContext = 0;
  /** What this session has done, for /context: the turns the user typed and the tools the model called, on any model. */
  let counts = { turns: 0, calls: 0 };
  let project = null;
  let stopper = null;
  /** The file that says this session is open here, until it ends. */
  let lock = null;
  /** Whether there is anything to save yet: a session nobody has spoken to is not kept. */
  let spoken = false;
  /** Said to the model with the next turn: that the session was picked up again, or that /undo put files back. */
  let note = null;
  /** The files the model has viewed or written in this session, as they stood then: an edit to one changed on disk since says so. */
  let seen = new Map();
  /** The files outside the project the user let the editor change for the rest of this session. */
  let opened = new Set();
  /** Whether the screen has said what this session cost: once a session, when it first passes `chat.budget`. */
  let costSaid = false;
  /** The jobs running here, each with what the user has said to it that it has not read yet. */
  const jobs = new Map();
  /** The projects a worker is running in: two in one working tree overwrite each other. */
  const workers = new Set();
  /** What the user said to the chat while it worked, not read yet: it goes in with the model's next request of the same turn. */
  const steers = [];
  /**
   * The jobs at work in the background, each with the call it runs under: `{ ids, abort, claim }` — the stop that is its own
   * (Esc stops the chat's turn, not the work handed off), and, once the model has stopped it, who takes its end in place of a report.
   */
  const stops = new Map();
  /** The background jobs' runs, so a chat that closes can wait for the ones it stopped to let go. */
  const runs = new Set();
  /** The jobs the user stopped: their end is said, and wakes nothing. */
  const stoppedByUser = new Set();
  /** What background jobs reported and the model has not read yet: `{ id, text, quiet }`. */
  const reports = [];
  /** Turns nobody typed since the user last spoke: past UNWATCHED_TURNS no new job is made. And the jobs made since they spoke. */
  let woken = 0;
  let madeUnwatched = 0;
  /** The jobs run or answered here since the user last spoke: past UNWATCHED_TURNS none of them is run or answered again unasked. */
  const ranUnwatched = new Set();
  /**
   * Where each repository this chat works in stood at its last look, and whether a shell command of the chat's own or of a
   * job it runs could have run since (`seeOutside`, src/jobs.mjs): what shows a commit to be nobody's here. `shells` holds
   * those commands in flight, each by its call; `leftRunning` says the chat's own shell left one in the background — nothing
   * here hears it end, so from then on this process never shows itself at rest.
   */
  const looks = new Map();
  const shells = new Set();
  let leftRunning = false;
  /** The jobs made here to follow others and not started yet, each with how its delegate call is answered if that still waits (`settle`). */
  const queue = new Map();
  /** The jobs whose delegate call is still at work here — the job, then whatever follows it unasked: a job waiting for one of them waits for the call. */
  const atCall = new Set();
  /** The short names the model gave its jobs in this session, for `after`. */
  const keys = new Map();
  /** Delegate calls are made one after another, in the order given, however many a reply holds. */
  let making = Promise.resolve();
  /** A count that orders what happened: when each job's question reached this chat, and when the user last spoke. */
  let tick = 0;
  let spokeAt = -1;
  const askedAt = new Map();
  /** The chat is closing: nothing more is started, and what is queued is left as it is, to be picked up again. */
  let closing = false;
  /** The memory page, once /memory has asked for it: the promise of its address. */
  let page = null;
  const ledger = { kind: 'chat', sessionId: null };
  // What /model with a model and no effort keeps: the effort in hand, or the configured one.
  // Worked out as setRoute and parseRoute do: off auto, the effort kept is the user's configured one.
  const others = () => savedSessions(db, { now: now(), except: sessionId ?? null });
  const commands = commandList(db, {
    effortNow: () => {
      const kept = effort ?? configured(db, 'chat.effort');
      return kept && kept !== 'none' ? kept : CONFIG_DEFAULTS['chat.effort'];
    },
    inUse: () => ({ model, effort }),
    saved: () => others().map((s) => ({ id: s.id, hint: describeSaved(s, now()) })),
    running: () => [...stops.keys(), ...queue.keys()],
  });

  const emit = (text) => out(text);
  /** The conversation as the model in hand can take it: one that takes no operator messages is sent them as text. The history itself is left alone, so a model that does take them still reads it from its cache. */
  const sendAs = (p, options) => {
    // Save a new destination before sending it any history, even if the process dies before the reply.
    if (options?.endpoint && Object.keys(endpointBindingsOf(params)).length > savedBindingCount) persist();
    return send(SYSTEM_MESSAGES.has(p.model) ? p : { ...p, messages: p.messages.filter((m) => !effortOnly(m)).map((m) => (m.role === 'system' ? asText(m.content) : m)) }, options);
  };

  /** Older sessions recorded a model name but did not pin its endpoint. Keep any such destination blocked until a fresh session. */
  function savedEndpointBindings(saved) {
    const bindings = { ...saved.endpointBindings };
    const used = db.prepare("SELECT DISTINCT model FROM model_runs WHERE session_id = ? AND kind = 'chat' AND model LIKE 'openai/%'").all(saved.id).map(({ model }) => model);
    if (saved.endpointBindings === undefined) used.push(saved.model, saved.routed?.model);
    for (const name of used.filter((name) => laneOf(name) === 'openai')) {
      const slug = name.split('/')[1];
      if (slug && !Object.hasOwn(bindings, slug)) Object.defineProperty(bindings, slug, { value: null, enumerable: true });
    }
    return bindings;
  }

  const busy = (id) => (holder) => `session ${shortId(id)} is open in another terminal (process ${holder})`;

  /**
   * A fresh session, or a saved one picked up again (`saved`, with its lock already `held`). A fresh one carries
   * nothing over but the route: it has read nothing yet, and no card has named a project in it. A resumed one carries
   * its whole conversation, the size it had reached, and its route unless the chat was started with one; the memory
   * block it opened with is already its first turn, so the one made now is not sent again.
   */
  function start(source, saved = null, held = null, bindings = {}) {
    sessionId = saved?.id ?? randomUUID();
    mkdirSync(join(paths().logs, 'sessions'), { recursive: true, mode: 0o700 });
    lock = held ?? takeLock(lockFile(sessionId), busy(sessionId));
    ledger.sessionId = sessionId;
    lastContext = saved?.contextTokens ?? 0;
    counts = { turns: 0, calls: 0 };
    costSaid = false;
    told = null;
    project = null;
    seen = new Map();
    opened = new Set();
    keys.clear();
    // What an earlier session saw is not this one's to vouch for: its looks begin again.
    looks.clear();
    spoken = Boolean(saved);
    transcript = join(paths().logs, 'sessions', `${sessionId}.jsonl`);
    const block = handleEvent(db, 'session-start', { session_id: sessionId, cwd, transcript_path: transcript, source }, now());
    if (saved && !given.model) {
      model = saved.model;
      routed = saved.routed ?? null;
      if (!given.effort) effort = saved.effort;
    }
    params = paramsFor({ model: model === 'auto' ? (routed?.model ?? CONFIG_DEFAULTS['chat.model']) : model, effort: model === 'auto' ? routed?.effort : effort, tools: toolsNow(), system: systemNow(model === 'auto' ? (routed?.model ?? CONFIG_DEFAULTS['chat.model']) : model), text: saved ? undefined : block });
    restoreEndpointBindings(params, bindings);
    savedBindingCount = Object.keys(bindings).length;
    // What jobs reported that this session had not read comes back with it; a fresh session has read nothing, and is owed nothing.
    reports.splice(0, reports.length, ...(saved?.pending ?? []));
    if (saved) {
      params.messages = withoutThinking(saved.messages);
      note = `resumed: this session was saved ${ago(saved.savedAt, now())} and picked up again now, in ${cwd}. Carry on where it stopped; memory may have changed since this session's first block — search it before assuming.`;
    }
    return block;
  }

  /**
   * `/resume <id>`: a saved session picked up where it stopped, in place of this one, which ends. Everything is checked
   * before anything changes: the id names one session, it can be read, its model is on, and no other terminal has it.
   */
  function resume(ref) {
    const found = findSaved(db, ref, { now: now(), except: sessionId ?? null });
    const saved = loadState(found.id);
    if (!saved) throw new UsageError(`the saved session ${shortId(found.id)} is gone`);
    // Its model is checked as the chat's own was: a full API id is that model too, and one turned off since is not chatted on.
    const named = modelName(saved.model);
    if (!given.model && named !== 'auto' && switched(db, named)) assertOn(db, named, '/model <name>');
    const bindings = savedEndpointBindings(saved);
    const selected = given.model ? model : saved.model === 'auto' ? saved.routed?.model : saved.model;
    assertEndpointBinding(db, selected, bindings);
    const held = takeLock(lockFile(found.id), busy(found.id));
    if (sessionId) end();
    start('resume', saved, held, bindings);
    return `resumed ${sessionLine(found, now())} — the first reply pays one uncached turn`;
  }

  /** The session kept where nothing can say a failure: a save that fails here is tried again after the next turn. */
  function keepQuietly() {
    try {
      persist();
    } catch {
      // Said, if it still fails, by the save after the next turn.
    }
  }

  /** The session as it stands, kept after every turn. A save that fails is said as the turn's error: the turn itself went fine. */
  function persist() {
    if (!spoken) return;
    try {
      const endpointBindings = endpointBindingsOf(params);
      saveState({ id: sessionId, messages: params.messages, model, effort, routed, cwd, contextTokens: lastContext, now: now(), endpointBindings, pending: reports.filter((report) => !report.stall).map(({ id, quiet, text, asks }) => ({ id, quiet, text, asks })) });
      savedBindingCount = Object.keys(endpointBindings).length;
    } catch (cause) {
      throw new UsageError(`the session could not be saved: ${cause.message}`);
    }
  }

  /**
   * The request from here on goes to this model at this effort, thinking as that model does; the conversation so far stays.
   * On the same model, a new effort is said in the conversation — a system message with no content, carrying the effort — so
   * the cached history is not written again, as changing the request's own effort would have it. A model switch writes it
   * again whichever way, so there the request's own effort changes; one said earlier in the conversation would outrank it,
   * so when one was, the new effort is said again too.
   */
  function apply({ model: m, effort: e }) {
    const id = modelId(m);
    // A Claude model that does not take this effort is asked at the nearest it takes below it; Cursor's runner does its own.
    const wanted = e && e !== 'none' ? (laneOf(m) === 'cursor' ? e : effortOn(m, e)) : null;
    const switched = params.model !== id;
    const spoken = params.messages.some(effortOnly);
    // Cursor is never sent the conversation's effort messages: on its models the effort in force is the request's own.
    const inForce = (laneOf(params.model) !== 'claude' ? null : params.messages.findLast(effortOnly)?.output_config.effort) ?? params.output_config?.effort ?? null;
    if (switched) {
      params.model = id;
      // The standing instructions at the weight this model is given: a switch writes the cache again whichever way.
      params.system[0].text = systemNow();
      if (wanted) params.output_config = { effort: wanted };
      else delete params.output_config;
      const thinking = thinkingFor(m);
      if (thinking) params.thinking = thinking;
      else delete params.thinking;
      withFallback(params, m);
    }
    if (wanted === inForce && !(switched && spoken)) return;
    if (wanted && EFFORT_MESSAGES.has(id) && params.messages.length > 0 && (!switched || spoken)) {
      params.messages.push({ role: 'system', content: [], output_config: { effort: wanted } });
      if (!params.betas.includes(EFFORT_MESSAGE_BETA)) params.betas = [...params.betas, EFFORT_MESSAGE_BETA];
    } else if (!switched) {
      if (wanted) params.output_config = { effort: wanted };
      else delete params.output_config;
    }
  }

  /**
   * `/model`: with nothing, says the route; with `auto`, a model, or a model and an effort,
   * sets it for the turns from here on and says what it is now. A bad one is thrown and changes nothing.
   */
  function setRoute(args) {
    if (args.trim()) {
      // Off auto there is no effort in hand: the one kept is the user's configured one.
      const next = parseRoute(args.trim(), { model, effort: effort ?? configured(db, 'chat.effort') }, db);
      ({ model, effort } = next);
      routed = null;
      if (model !== 'auto') apply(next);
      persist();
    }
    return model === 'auto' ? `auto${routed ? ` → ${routeOf(routed)}` : ''}` : routeOf({ model, effort });
  }

  const event = (name, payload) => handleEvent(db, name, { session_id: sessionId, cwd, transcript_path: transcript, ...payload }, now());

  /** Where this session's turns keep what the editor changed, for /undo. */
  const undoDir = () => join(paths().logs, 'undo', sessionId);

  /**
   * The project the work is in: the one whose card came in last; before any has, the one the chat was started in; else none
   * (tools then run in scratch).
   */
  function workspace() {
    const slug = currentProject(db, sessionId) ?? projectAt(db, cwd);
    if (slug && project?.slug !== slug) project = getProject(db, slug);
    const ctx = contextFor(project ?? { path: scratchDir() }, { sandbox: sandboxOn(db), network: networkOn(db) });
    // The shell is told which conversation it is run from: "the user's latest message" is then this chat's, not whichever chat spoke last.
    if (sessionId) ctx.env.SUMO_SESSION = sessionId;
    return ctx;
  }

  /**
   * A question for the user. Memory is read first, and holds it back once if it may hold the answer. Then it waits on
   * the user: a pick is told to the model and kept in the transcript, never as a turn; what they typed instead is their words, kept as a turn is.
   */
  async function askUser(input) {
    const line = (v) => safeForTerminal(String(v ?? '')).replace(/\s+/g, ' ').trim();
    const question = safeForTerminal(String(input.question ?? '')).trim();
    const options = (Array.isArray(input.options) ? input.options : []).map((o) => ({ label: line(o?.label ?? o), ...(line(o?.detail) ? { detail: line(o.detail) } : {}) }));
    if (!question || options.length < 2 || options.length > 4 || options.some((o) => !o.label)) return { content: 'not asked: give `question` and 2–4 `options`, each with a `label`.', isError: true };
    const gate = event('pre-tool', { tool_name: ASK_TOOL.name, tool_input: { question } });
    if (gate) return { content: JSON.parse(gate).deny, isError: true };
    if (!ask) return { content: 'not asked: nobody is here to answer. Decide it yourself and say what you assumed, or end your turn on the question.', isError: true };
    const stopped = new Promise((resolve) => stopper.signal.addEventListener('abort', () => resolve('no'), { once: true }));
    const answer = await Promise.race([ask({ question, options, signal: stopper.signal }), stopped]);
    const picked = options.find((o) => o.label === answer?.label);
    // A pick is the user's decision in the MODEL's words — the question and the option are both its own — so it is no
    // turn of theirs: kept as one, the model wrote "the user's latest message" itself, and the memory pass cited it.
    // The transcript holds the pick, as this tool's result. Only what they typed is a turn.
    if (picked) spoke();
    if (picked) return { content: `The user chose: ${picked.label}` };
    const text = typeof answer?.text === 'string' ? answer.text.trim() : '';
    if (text) spoke();
    if (!text) return { content: 'no answer: the user turned the question away. Do not ask it again; decide it yourself and say what you assumed, or carry on another way.', isError: true };
    const brought = event('prompt', { prompt: text, context_tokens: lastContext });
    noteGuides(brought);
    logLine(transcript, { type: 'user', message: { role: 'user', content: redact(text).text } });
    return { content: `The user answered: ${text}${brought ? `\n<sumo>\n${brought}\n</sumo>` : ''}` };
  }

  /** The workflow gate, the cheap-model passes, `delegate`, `job` and `ask`; anything else is the tool's own business. */
  async function beforeTool(call) {
    if (call.name === DELEGATE_TOOL.name) return delegate(call.input ?? {}, call.id);
    if (call.name === JOB_TOOL.name) return jobTool(call.input ?? {}, call.id);
    if (call.name === ASK_TOOL.name) return askUser(call.input ?? {});
    if (isMcpTool(call.name)) return gateMcp(call, { approve, signal: stopper.signal });
    if (call.name !== BASH_TOOL.name) return null;
    const command = String(call.input?.command ?? '');
    if (tampersMarker(command)) return { content: TAMPER_REFUSED, isError: true };
    const gate = event('pre-tool', { tool_name: 'bash', tool_input: { command } });
    if (gate) return { content: JSON.parse(gate).deny, isError: true };
    const job = JOB_RUN.exec(command);
    if (job) return { content: `jobs are not ${job[1] === 'new' ? 'made' : 'run'} from the shell: use the delegate tool${job[1] === 'run' ? ' (only `job` for one already made)' : ''}`, isError: true };
    return null;
  }

  /**
   * `delegate`: a job is made from the brief, or an open one picked up, and run here on its own route. The chat waits
   * for its report — or, working in the background, is answered at once and reads the report when it comes. Calls in
   * one reply run side by side, but a worker has its project's working tree to itself — in a git project, a second one
   * is given a worktree of its own. Several `attempts` run side by side too, and are answered for once, together.
   * With `after`, the job is made and queued: code starts it when every job it names has closed DONE (`advance`).
   * `callId` is the delegate call's own, so a screen can show the job under the call that started it.
   *
   * The calls of one reply all arrive at once; each is made after the one before it, in the order given, so a call can
   * name an earlier one's `key`, and each is counted against the jobs already at work. Only the making waits its turn:
   * the work itself runs beside the rest.
   */
  function delegate(input, callId = null) {
    const made = making.then(() => prepare(input, callId));
    making = made.then(() => {}, () => {});
    return made.then(({ answer }) => answer);
  }

  /** The user has spoken — a message, a word while the chat worked, an answer to a question put to them: what counts turns nobody typed starts again. */
  function spoke() {
    spokeAt = tick++;
    woken = 0;
    madeUnwatched = 0;
    ranUnwatched.clear();
  }

  /** The reports the model is about to read, taken off the list. A job's question among them is on the screen and before the model from this moment: what the user says after it can be their answer to it. */
  function read() {
    const taken = reports.splice(0);
    for (const report of taken) for (const id of report.asks ?? []) askedAt.set(id, tick++);
    return taken;
  }

  /** The calls that run a command which could commit: the shell, and an MCP server's tool. Sumo's own checks, an edit, a note cannot. */
  const runsShell = (call) => call.name === BASH_TOOL.name || isMcpTool(call.name);
  /** Whether a shell command of this chat's — its own, or one of a job it runs, a worker's left in the background among them — is running, or may be. */
  const shellBusy = () => shells.size > 0 || leftRunning || [...jobs.keys()].some((id) => shellOpen(db, id));
  /** A look at every repository this chat has worked in (`seeOutside`): what landed since the last one, with no such command running, was nobody's here. */
  function look() {
    for (const [root, last] of looks) looks.set(root, seeOutside(db, sessionId, root, last, shellBusy()));
  }
  /** A repository joins the ones looked at: from here on, not before. */
  function track(root) {
    if (!looks.has(root)) looks.set(root, seeOutside(db, sessionId, root, null, shellBusy()));
  }
  /** Around every shell command of the chat's or of a job's here, named by its call (`key`): a look before it runs and a look once it has. */
  function shellBegins(root, key) {
    if (root) track(root);
    shells.add(key);
    look();
  }
  function shellEnds(key) {
    shells.delete(key);
    look();
  }

  /** What is said to a new job past the turns nobody typed. */
  const NOT_MADE = () =>
    `not made: the user has not spoken since ${madeUnwatched} job${madeUnwatched === 1 ? '' : 's'} ago — ${woken} turns in a row were started by reports, not by them. ` +
    'Tell them where things stand — what is done, what is left — and wait for their word before starting new work. An open job not run or answered since they spoke can still be continued or answered, once; any can be stopped.';
  /** What is said to a continuation or an answer of the model's own, past the turns nobody typed, for a job already run or answered since the user spoke. */
  const UNWATCHED = (id) =>
    `not done: j${id} has already been run or answered since the user last spoke, and ${woken} turns in a row were started by reports, not by them — each run spends afresh. ` +
    'Tell them where things stand and wait for their word. Reports are still read; status, stop and tell still work.';

  /** Places among the jobs at work promised to calls still being made: counted with the jobs at work, so nothing started meanwhile takes them. */
  let reserved = 0;

  /**
   * A place among the jobs at work, and a worker's claim on a working tree it shares, taken before a run begins: `begun`
   * once its jobs are at work and counted as such, `release` when the run is over or never began.
   */
  function hold(agent, slug, shared, asked = 1) {
    if (jobs.size + reserved + asked > MAX_JOBS) throw new UsageError(`${[...jobs.keys()].map((j) => `j${j}`).join(', ') || 'jobs just delegated'} are at work already — ${MAX_JOBS} at once is the most; wait for a report`);
    const claimed = agent === 'worker' && shared;
    if (claimed && workers.has(slug)) throw new UsageError(`a worker is already running in ${slug} — two in one working tree overwrite each other; wait for its report, or queue this one behind it with \`after\``);
    if (claimed) workers.add(slug);
    reserved += asked;
    let promised = asked;
    const begun = () => {
      reserved -= promised;
      promised = 0;
    };
    return {
      begun,
      release: () => {
        begun();
        if (claimed) workers.delete(slug);
      },
    };
  }

  /** The jobs an `after` names: job numbers, or keys given to earlier calls of this session. */
  function afterIds(list) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) throw new UsageError('`after` is a list: job numbers, or keys given earlier');
    const ids = list.map((each) => {
      const said = String(each).trim();
      if (keys.has(said)) return keys.get(said);
      if (/^j?\d+$/.test(said)) return parseJobId(said);
      throw new UsageError(`\`after\` names "${said}", which is no job number and no key given earlier in this session${keys.size > 0 ? ` — the keys so far: ${[...keys.keys()].join(', ')}` : ''}`);
    });
    return [...new Set(ids)];
  }

  /** One delegate call, made: the job picked up or created, and begun or queued. What comes back holds the call's answer, which may be a long way off. */
  async function prepare(input, callId) {
    // A job closed from a terminal since the last look may have freed a queued one: seen before this call is judged.
    advance();
    if (input.job !== undefined && input.job !== null) {
      const job = getJob(db, parseJobId(input.job));
      // A closed job is tried again, as `sumo job retry` tries one: a new job a step up, with what the attempt before it found
      // (`retry`, src/jobs.mjs — a failed one, or a done one a review found wanting). New work, like any job made.
      if (job.status !== 'running' && job.status !== 'needs_input') {
        if (woken > UNWATCHED_TURNS) throw new UsageError(NOT_MADE());
        const held = hold(job.agent, job.project, !hasCommit(getProject(db, job.project).path));
        let again;
        try {
          activity(`briefing a ${job.agent}…`);
          again = await retryJob(db, job.id, { now: now() });
        } catch (cause) {
          held.release();
          advance();
          throw cause;
        }
        madeUnwatched++;
        return { answer: launch(again.job.id, [], again.warnings, callId, held) };
      }
      if (woken > UNWATCHED_TURNS && ranUnwatched.has(job.id)) throw new UsageError(UNWATCHED(job.id));
      if (jobs.has(job.id) || atCall.has(job.id)) throw new UsageError(`j${job.id} is at work here already — its report comes when it ends`);
      if (queue.has(job.id)) throw new UsageError(`j${job.id} is queued here already — it starts once the jobs it waits for have closed DONE`);
      // One left queued by a chat that closed is queued here again: code starts it as it would have.
      if (job.queued && job.status === 'running') {
        if (queue.size >= MAX_QUEUED) throw new UsageError(`${queue.size} jobs are queued here already — ${MAX_QUEUED} is the most; wait for some to start`);
        return enqueue(job, callId, []);
      }
      return { answer: launch(job.id, [], [], callId, hold(job.agent, job.project, treeOf(db, job.id) === null)) };
    }
    // Reports are always read; what stops after a run of turns nobody typed is new work — and a second run or answer for a job (`UNWATCHED`).
    if (woken > UNWATCHED_TURNS) throw new UsageError(NOT_MADE());
    const asked = [2, 3].includes(input.attempts) ? input.attempts : 1;
    const agent = input.agent ?? 'worker';
    const project = getProject(db, input.project ?? '');
    if (!project) throw new UsageError(`no project "${input.project ?? ''}" — the delegate call names one by its slug`);
    const key = typeof input.key === 'string' ? input.key.trim() : '';
    if (/^j?\d+$/.test(key)) throw new UsageError(`"${key}" reads as a job number — a key is a short name, like "api" or "tests"`);
    if (keys.has(key)) throw new UsageError(`the key "${key}" is j${keys.get(key)}'s already — give this job another`);
    const after = afterIds(input.after);
    if (after.length > 0 && queue.size >= MAX_QUEUED) throw new UsageError(`${queue.size} jobs are queued here already — ${MAX_QUEUED} is the most; wait for some to start`);
    // A queued job takes its place, and a worker its claim on the tree, when it starts — not now.
    const held = after.length === 0 ? hold(agent, project.slug, !hasCommit(project.path), asked) : null;
    let made;
    try {
      activity(`briefing a ${agent}…`);
      // A model the user named for this job is the job's route: nothing is routed, and the policy moves nothing ("I can't
      // pick the model for this job": the chat, Nov 2026, while every job ran on opus at high effort).
      let named;
      if (typeof input.model === 'string' && input.model.trim()) {
        const route = parseRoute([input.model, input.effort].filter(Boolean).join(' '), { model: 'auto', effort: 'medium' }, db);
        if (route.model === 'auto') throw new UsageError('a job runs on one model: name it, or leave `model` out and the router picks');
        // Whether the work is risky is still the router's to say (`newJob`): a model named must not switch its review off.
        named = { model: route.model, effort: route.effort, reason: 'the user named the model' };
      }
      made = await newJob(db, { project: project.slug, title: input.title, agent, task: input.task, guide: input.guide, reviews: input.reviews ?? undefined, testsMayChange: Boolean(input.tests_may_change), attempts: input.attempts ?? 1, route: named, after, now: now() });
    } catch (cause) {
      held?.release();
      // The place it held is free again: what waited for one is looked at.
      advance();
      throw cause;
    }
    madeUnwatched += made.jobs?.length ?? 1;
    if (key) keys.set(key, made.job.id);
    if (!held) return enqueue(made.job, callId, made.warnings, made.noCheck);
    return { answer: launch(made.job.id, (made.jobs ?? []).slice(1).map((job) => job.id), made.warnings, callId, held, made.noCheck) };
  }

  /**
   * One delegate call's work, begun: the job, the attempts beside it, and whatever follows it unasked, under one stop.
   * What comes back is the call's answer — the report, or in the background a line that says it is running, with `said`
   * (what the model should know now and not only with the report: that the project has no check). When the work is
   * over, whatever was queued behind it is looked at again (`advance`).
   */
  function launch(id, siblings, warnings, callId, held, said = null) {
    const own = background ? new AbortController() : null;
    const signal = own?.signal ?? stopper.signal;
    let begun;
    const started = new Promise((resolve) => (begun = resolve));
    const ids = [id, ...siblings];
    const handle = { ids, abort: () => own.abort(), claim: null, byModel: false };
    // A job made to follow this one — its retry, or its review — is at work under the same call, and stopped with it.
    const follow = (next) => {
      ids.push(next);
      ranUnwatched.add(next);
      if (own) stops.set(next, handle);
    };
    atCall.add(id);
    for (const each of ids) ranUnwatched.add(each);
    const work = (siblings.length === 0 ? runFollowedHere(id, warnings, { signal, callId, begun }, follow) : runAttempts(ids, warnings, { signal, callId, begun })).finally(() => {
      held.release();
      atCall.delete(id);
    });
    // Its jobs are at work now, and counted as that.
    held.begun();
    if (!own) {
      return work.then(
        (result) => {
          advance();
          // With no background the call's answer is where the model reads a job's question.
          for (const each of ids) if (getJob(db, each).status === 'needs_input') askedAt.set(each, tick++);
          return result;
        },
        (cause) => {
          advance();
          throw cause;
        },
      );
    }
    // In the background. A job that cannot start says so as the call's own answer; one that has started answers later.
    // Attempts share one stop: stopping one stops them all.
    for (const each of ids) stops.set(each, handle);
    return (async () => {
      const first = await Promise.race([started, work.then(() => null, (cause) => ({ cause }))]);
      if (first?.cause) {
        for (const each of ids) stops.delete(each);
        advance();
        throw first.cause;
      }
      const run = work
        .then((result) => result, (cause) => ({ content: `j${id} stopped on an error: ${cause.message}`, isError: true }))
        .then((result) => {
          for (const each of ids) stops.delete(each);
          runs.delete(run);
          const quiet = ids.filter((each) => stoppedByUser.delete(each)).length > 0;
          // Stopped before it got to DONE, what was queued behind it is not started. A chat that is closing leaves the queue as it is.
          const halted = (quiet || handle.byModel) && !closing && standingOf(db, id).state !== 'done';
          const closed = halted ? closeBehind(id, `it waited for j${id}, which was stopped`, { say: !handle.claim, quiet }) : [];
          if (handle.claim) {
            advance();
            return handle.claim({ result, closed });
          }
          // Its own report first, then what its end starts or closes: a job closed because this one failed is said after the failure.
          reports.push({ id, quiet, asks: ids.filter((each) => getJob(db, each).status === 'needs_input'), text: `${AUTOMATED} ${ids.map((each) => `j${each}`).join(', ')} ${ids.length === 1 ? 'has' : 'have'} reported.\n${result.content}${stillBehind(id)}` });
          // Kept with the session as soon as it comes: a chat closed before the next message still has it when picked up again.
          keepQuietly();
          advance();
          watch({ type: 'job-report', job: id, result, quiet });
        });
      runs.add(run);
      const job = getJob(db, id);
      const beside = siblings.length === 0 ? '' : `, with ${siblings.map((each) => `j${each}`).join(' and ')} beside it: attempts at the same task, reported on together`;
      return {
        content:
          `j${id} is running in the background (${job.agent} · ${routeOf(job)} — ${job.title})${beside}. Its report will reach you later, as an automated event marked as ` +
          'not from the user: with your next request if you are still at work, otherwise in a turn of its own. Until then you know nothing of what it found — ' +
          `do not guess its result, and do not do its work yourself. Carry on with what does not depend on it, or end your turn and say it is running.${said ? `\n${said}` : ''}`,
      };
    })();
  }

  /** What is said, with a job's report, of the jobs still queued behind it when it ended open — on a question, a limit, an error: they wait, and nothing starts them but its DONE. */
  function stillBehind(id) {
    if (closing || standingOf(db, id).state !== 'open') return '';
    const behind = queuedBehind(db, id).map((job) => `j${job.id}`);
    return behind.length === 0 ? '' : `\n\nStill queued behind j${id}, not started: ${behind.join(', ')}. ${behind.length === 1 ? 'It starts' : 'They start'} by code once j${id} closes DONE — answer or continue it — or stop ${behind.length === 1 ? 'it' : 'them'} with the job tool.`;
  }

  /** A queued job's news — it was closed as not started, or it could not be run: the answer of its delegate call if that still waits, else an automated event. */
  function tellQueued(id, entry, result, quiet = false) {
    if (entry && !entry.answered) return entry.settle(result);
    reports.push({ id, quiet, text: `${AUTOMATED} ${result.content}` });
    keepQuietly();
    watch({ type: 'job-report', job: id, result, quiet });
  }

  /** Jobs closed as not started (`closeNotStarted`), taken off this chat's queue and said: to the model unless `say` is off — the caller says it — and on the screen either way. */
  function notStarted(closed, { say = true, quiet = false } = {}) {
    for (const { id, line } of closed) {
      const entry = queue.get(id);
      queue.delete(id);
      const result = { content: `${line}. Nothing of it ran; decide whether it is still wanted: delegate it again once what it waited for is done.`, isError: true };
      if (say || (entry && !entry.answered)) tellQueued(id, entry, result, quiet);
      else watch({ type: 'job-report', job: id, result, quiet: true });
    }
    return closed.map(({ line }) => line);
  }

  /** Closes what is queued behind a job as not started, and what is queued behind those: the lines that say so. */
  const closeBehind = (id, why, options) => notStarted(queuedBehind(db, id).flatMap((job) => closeNotStarted(db, job.id, why, now())), options);

  /** A job made to follow others, or picked up still queued: on this chat's queue, and started at once if nothing is left to wait for. */
  function enqueue(job, callId, warnings, said = null) {
    let settle;
    const ended = new Promise((resolve) => (settle = resolve));
    const entry = { callId, settle, warnings, said, answered: false };
    queue.set(job.id, entry);
    advance();
    // Started or closed at once; or, with no background, the call waits for the job as any delegate call does.
    if (!queue.has(job.id) || !background) return { answer: ended };
    entry.answered = true;
    const standing = afterOf(job).map((dep) => standingOf(db, dep));
    const idle = standing.filter((s) => s.state === 'open' && !jobs.has(s.by) && !atCall.has(s.id) && !queue.has(s.id)).map((s) => `j${s.id} is open but not at work here (${s.status}) — continue it with \`delegate\` and \`job\`, or j${job.id} waits for good`);
    return {
      answer: Promise.resolve({
        content: [
          ...warnings,
          `j${job.id} is queued after ${standing.map((s) => `j${s.id}`).join(', ')} (${job.agent} · ${routeOf(job)} — ${job.title}). Code starts it once ${standing.length === 1 ? 'that job has' : 'each of them has'} closed DONE, with ` +
            `${standing.length === 1 ? 'its report' : 'their reports'} in its brief; if one fails, is abandoned or is stopped, j${job.id} is closed as not started and you are told. Nothing for you to do until then.`,
          ...idle,
        ].join('\n'),
      }),
    };
  }

  /**
   * The graph is code's to move. Each job queued here is looked at again — whenever a call's work ends, a job is queued or
   * one is stopped: started once every job it waits for has closed DONE and there is a place for it; closed as not
   * started when one of them closed any other way; left alone while one is still open. A job whose call is still at
   * work here is not judged yet, whatever its row says: a first attempt that FAILED may be retried under the same call.
   * With no background, a job that cannot start while nothing here is at work would hold its call for good: its call is
   * answered, and it stays queued, to be picked up again.
   */
  function advance() {
    if (closing) return;
    for (const [id, entry] of [...queue]) {
      // Closed a moment ago, with the job it was queued behind.
      if (!queue.has(id)) continue;
      const job = getJob(db, id);
      if (!job.queued || job.status !== 'running') {
        // Started or closed from a shell meanwhile: no longer this chat's to start.
        queue.delete(id);
        tellQueued(id, entry, { content: `j${id} is no longer queued here: ${job.status === 'running' ? 'it was started elsewhere' : `it is ${job.status}`} — sumo job show ${id}`, isError: true });
        continue;
      }
      const deps = afterOf(job);
      if (deps.some((dep) => atCall.has(dep) || jobs.has(dep) || queue.has(dep))) continue;
      let held = null;
      if (deps.every((dep) => standingOf(db, dep).state === 'done')) {
        try {
          held = hold(job.agent, job.project, !hasCommit(getProject(db, job.project).path));
        } catch {
          // No place yet, or a worker is in its tree: it starts when one frees.
          continue;
        }
      }
      let begun;
      try {
        begun = startQueued(db, id, now());
      } catch (cause) {
        begun = { closed: [], error: cause.message };
      }
      if (begun.started && held) {
        queue.delete(id);
        const answer = launch(id, [], [...entry.warnings, ...begun.warnings], entry.callId, held, entry.said);
        const failed = (cause) => ({ content: `j${id} stopped on an error: ${cause.message}`, isError: true });
        if (!entry.answered) answer.then(entry.settle, (cause) => entry.settle(failed(cause)));
        else {
          reports.push({ id, quiet: true, text: `${AUTOMATED} j${id} was started: every job it waited for has closed DONE.` });
          answer.catch((cause) => tellQueued(id, null, failed(cause)));
        }
        continue;
      }
      held?.release();
      if (begun.closed?.length > 0) notStarted(begun.closed);
      else if (begun.error || begun.elsewhere) {
        queue.delete(id);
        tellQueued(id, entry, { content: begun.elsewhere ? `j${id} is no longer queued here: it was started elsewhere — sumo job show ${id}` : `j${id} could not be started: ${begun.error}`, isError: true });
      }
    }
    if (background || jobs.size > 0 || atCall.size > 0 || reserved > 0) return;
    for (const [id, entry] of [...queue]) {
      queue.delete(id);
      const open = afterOf(getJob(db, id)).map((dep) => standingOf(db, dep)).filter((s) => s.state !== 'done');
      entry.settle({ content: `j${id} is still queued: ${open.map((s) => `j${s.id} is ${s.status}`).join(', ')}, and nothing here is at work on ${open.length === 1 ? 'it' : 'them'}. Continue or answer ${open.length === 1 ? 'that job' : 'those'} first, then \`delegate\` with job ${id}: it starts once ${open.length === 1 ? 'it has' : 'they have'} closed DONE.` });
    }
  }

  /**
   * `job`: what the model does with the jobs it handed off — where they stand, a stop, a line said to one, an answer to
   * one's question, and a DONE that could not be verified taken on its evidence, in the two cases that is its to take.
   */
  async function jobTool(input, callId = null) {
    const action = String(input.action ?? '');
    if (action === 'status') {
      advance();
      const at = [jobs.size > 0 && `at work here: ${[...jobs.keys()].map((j) => `j${j}`).join(', ')} (${MAX_JOBS} at most)`, queue.size > 0 && `queued here: ${[...queue.keys()].map((j) => `j${j}`).join(', ')}`].filter(Boolean);
      return { content: capRedacted([...statusLines(db), ...(at.length > 0 ? [at.join(' · ')] : [])].join('\n')) };
    }
    if (!['stop', 'tell', 'answer', 'accept', 'abandon'].includes(action)) throw new UsageError('`action` is one of: status, stop, tell, answer, accept, abandon');
    if (input.job === undefined || input.job === null) throw new UsageError(`${action} needs \`job\`: the job's number`);
    const id = parseJobId(input.job);
    const job = getJob(db, id);
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (action === 'stop') return stopForModel(job);
    if (action === 'abandon') return abandonForModel(job);
    if (action === 'tell') {
      if (!text) throw new UsageError('tell needs `text`: the line for the job');
      if (job.queued) throw new UsageError(`j${id} has not started — nothing reads a message yet; it will have the reports of the jobs it waits for`);
      if (job.status === 'needs_input') throw new UsageError(`j${id} waits on a question — answer it: action answer`);
      // Marked as the model's own: a job must never take the chat's model for the user.
      if (jobs.has(id)) jobs.get(id).push({ event: FROM_MODEL(text) });
      else tellJob(db, id, text, now(), { from: 'model' });
      return { content: `told j${id} — it reads this with its next request, as from you and not from the user${jobs.has(id) ? '' : '; it is not at work here, and reads it when it next makes one'}` };
    }
    if (action === 'answer') {
      if (!text) throw new UsageError('answer needs `text`: the answer, whole');
      if (job.status !== 'needs_input') throw new UsageError(`j${id} is ${job.queued ? 'queued' : job.status} — it is not waiting for an answer`);
      // Asked a moment ago, its run is still letting go of what it holds: answered now, it could not be run again.
      if (jobs.has(id) || atCall.has(id)) throw new UsageError(`j${id} has asked, and its run here is still ending — answer it when its report has reached you`);
      // The user's own answer is one they gave: after the question reached this chat, they typed, steered or answered an ask.
      const relayed = input.from_user === true;
      // A question this chat never put before the model — from an earlier session, or before it was picked up again — was
      // never on the user's screen here either: it is shown now, and nothing they said before this counts as its answer.
      if (relayed && !askedAt.has(id)) {
        askedAt.set(id, tick++);
        throw new UsageError(`from_user says this answer is the user's, but j${id}'s question had not been shown in this chat until now. It asks: ${questionOf(db, id)}\nPut that to the user with the ask tool, then pass their answer on.`);
      }
      // The same question, come back after its answer: the model's word was given once, and a second one is no more to the job.
      if (!relayed && job.waits === 'repeat') throw new UsageError(`j${id} asks the same question again, after ${answeredBefore(id, questionOf(db, id))?.by === 'model' ? 'your' : "the user's"} answer to it: a second answer of yours is not taken. Put it to the user with the ask tool, saying the question came back, and pass their answer on with from_user — or abandon the job.`);
      // A turn of the model's own may answer once: past the turns nobody typed, a job already run or answered since the user spoke waits for them.
      if (!relayed && woken > UNWATCHED_TURNS && ranUnwatched.has(id)) throw new UsageError(UNWATCHED(id));
      if (relayed && spokeAt < askedAt.get(id)) throw new UsageError(`from_user says this answer is the user's, but they have said nothing since j${id} asked. Put the question to them with the ask tool first — or, if memory or the code settles it, answer without from_user and say what you looked at.`);
      // Its place is taken before the answer is written: an answer given and a job left where it stood helps nobody.
      const held = hold(job.agent, job.project, treeOf(db, id) === null);
      try {
        answerJob(db, id, text, now(), { by: relayed ? 'relayed' : 'model' });
      } catch (cause) {
        held.release();
        throw cause;
      }
      askedAt.delete(id);
      const recorded = `j${id} was answered — recorded as ${relayed ? "the user's answer, passed on by you" : "your answer, not the user's"}`;
      let resumed;
      try {
        resumed = await launch(id, [], [], callId, held);
      } catch (cause) {
        // The answer stands in its record either way: said, so it is not given twice.
        return { content: `${recorded} — but it could not be run again: ${cause.message}. Its brief carries the answer: \`delegate\` with job ${id} to continue it.`, isError: true };
      }
      return background ? { ...resumed, content: `${recorded} — and resumed.\n${resumed.content}` } : resumed;
    }
    return acceptForModel(job, input);
  }

  /** What a job reads of a line the chat's model sent it. */
  const FROM_MODEL = (text) => `The chat's model — not the user — says, while you work: ${text}`;

  /** `job` stop: a job at work in the background ends where it is, and its end is the call's answer; one still queued is closed as not started. */
  async function stopForModel(job) {
    const { id } = job;
    if (job.queued && job.status === 'running') {
      const lines = notStarted(closeNotStarted(db, id, "the chat's model stopped it before it started", now()), { say: false });
      advance();
      return { content: lines.join('\n') };
    }
    const handle = stops.get(id);
    if (!handle) throw new UsageError(`j${id} is not at work in the background here${job.status === 'running' || job.status === 'needs_input' ? ` — it is open (${job.status === 'needs_input' ? 'waiting on a question' : 'not being run'}); to close it for good: action abandon` : ` — it is ${job.status}`}`);
    // Not the user's stop: its end is not quiet — it comes back here, as this call's answer.
    handle.byModel = true;
    const ended = new Promise((resolve) => (handle.claim = resolve));
    handle.abort();
    const interrupted = new Promise((resolve) => stopper.signal.addEventListener('abort', () => resolve(null), { once: true }));
    const end = await Promise.race([ended, interrupted]);
    if (!end) {
      // The turn was interrupted while it wound down: its end comes as a report instead.
      handle.claim = null;
      return { content: `j${id} is stopping; its end will reach you as a report.` };
    }
    return {
      content: capRedacted(
        [
          `j${id} was stopped by you where it stood${handle.ids.length > 1 ? ` (with ${handle.ids.filter((each) => each !== id).map((each) => `j${each}`).join(', ')}, under the same call)` : ''}. It can be picked up again from its notes: \`delegate\` with \`job\`.`,
          ...end.closed,
          '',
          end.result.content,
        ].join('\n'),
      ),
      isError: Boolean(end.result.isError),
    };
  }

  /**
   * `job` abandon: an open job that nothing is working on is closed for good, as `sumo job abandon` closes one — its
   * notes and report kept, a worktree of its own settled with its change kept as a patch, and what was queued behind it
   * closed as not started. Said on the screen as a report is.
   */
  async function abandonForModel(job) {
    const { id } = job;
    if (jobs.has(id) || atCall.has(id) || atWork(id)) throw new UsageError(`j${id} is at work — stop it first (action stop), then abandon it`);
    const behind = abandonJob(db, id, now());
    // Queued here itself, its delegate call may still be waiting on it.
    const own = queue.get(id);
    queue.delete(id);
    const lines = notStarted(behind, { say: false });
    const settled = await settleJob(db, id, now(), { approve: approve && ((ask) => approve({ ...ask, job: id })) });
    const result = { content: capRedacted([`j${id} "${job.title}" is abandoned: closed for good, its notes and report kept — sumo job show ${id}`, ...lines, ...settled].join('\n')) };
    if (own && !own.answered) own.settle({ ...result, isError: true });
    askedAt.delete(id);
    advance();
    watch({ type: 'job-report', job: id, result, quiet: true });
    return result;
  }

  /**
   * `job` accept: the model takes a worker's DONE that code left open as inconclusive. The checks are run again first, as
   * the job's own `verify` runs them — in a process of its own, in the job's sandbox — so the verdict it is judged on is
   * of the tree as it stands; who may be taken, and on what, is `acceptInconclusive`'s to say (src/jobs.mjs).
   */
  async function acceptForModel(job, input) {
    const { id } = job;
    if (jobs.has(id) || atCall.has(id)) throw new UsageError(`j${id} is at work here — wait for it to stop before its work is taken`);
    // Whatever would refuse it without a look at the checks is said before minutes are spent running them.
    checkAccept(db, id, input);
    activity(`running j${id}'s checks again…`);
    // Commits that landed while it waited were nobody's shell command of the job's: seen as that before the checks judge the tree.
    seeHead(db, id, { shell: false });
    // And this chat's own look: a commit is shown to be nobody's here only when it landed with no shell command of the chat's running.
    track(getProject(db, job.project).path);
    look();
    const ctx = contextFor(getProject(db, job.project), { jobId: id, sandbox: sandboxOn(db), network: networkOn(db), tree: treeOf(db, id)?.path });
    // The verdict taken is the one this run of the checks gives: one recorded before now is not it, whatever the run printed.
    const since = new Date().toISOString();
    const ran = await runJobTool({ id: `accept-${id}-${tick++}`, name: 'verify', input: {} }, { job, ctx, signal: stopper.signal });
    if (stopper.signal.aborted) throw new UsageError(`j${id} was not accepted: the turn was interrupted while its checks ran`);
    // `sumo job verify` exits 0 whatever the verdict: anything else is a run of the checks that gave none.
    if (ran.isError) throw new UsageError(`j${id} was not accepted: its checks could not be run again — ${ran.content.split('\n')[0]}. That stays the user's to decide: put it to them with the ask tool.`);
    const { learned } = acceptInconclusive(db, id, { ...input, session: sessionId, since }, now());
    const settled = await settleJob(db, id, now(), { approve: approve && ((ask) => approve({ ...ask, job: id })) });
    askedAt.delete(id);
    advance();
    return {
      content: capRedacted(
        [
          `j${id} is closed DONE — accepted by you without verification (${input.kind}), not by the user and not by the checks. Your evidence is written into its report, under a heading that says so: sumo job show ${id}`,
          `Tell the user it was taken this way, and on what evidence.`,
          ...learned.applied.map((l) => `learned: ${l}`),
          ...settled,
        ].join('\n'),
      ),
    };
  }

  /** Attempts at one task, run side by side and answered for once, when all have ended: what was kept first, then how each went. */
  async function runAttempts(ids, warnings, options) {
    const ended = await Promise.allSettled(ids.map((each) => runHere(each, [], options)));
    const kept = attemptsSettled(db, ids[0]) ?? ['Not every attempt closed, so none was picked or brought back yet.'];
    const each = ended.map((e, i) => (e.status === 'fulfilled' ? e.value.content : `j${ids[i]} stopped on an error: ${e.reason?.message}`));
    return { content: capRedacted([[...warnings, `Attempts ${ids.map((j) => `j${j}`).join(', ')}:`, ...kept].join('\n'), ...each].join('\n\n')) };
  }

  /**
   * One job run here, and what follows it unasked — a retry one step up of a first attempt that failed, a review of
   * risky work done (`runFollowed`, src/jobs.mjs) — answered for once. A retry stands in for the attempt that failed,
   * after the line that says so; a review comes after the work it judged. `onFollow` hears each job made, before it runs.
   */
  async function runFollowedHere(id, warnings, options, onFollow) {
    const ran = await runFollowed(db, id, (each, said = warnings) => runHere(each, said, options), { signal: options.signal, onFollow, now });
    if (ran.length === 1) return ran[0].result;
    let parts = [];
    let shown = [];
    let job = null;
    for (const step of ran) {
      // The attempt that failed is one line now; its report is a command away.
      if (step.kind === 'retry') [parts, shown, job] = [[], [], null];
      parts.push([step.line, step.result?.content ?? (step.error ? `j${step.id} stopped on an error: ${step.error}` : '')].filter(Boolean).join('\n'));
      shown.push([step.line, step.result?.job?.report].filter(Boolean).join('\n'));
      job ??= step.result?.job ?? null;
    }
    return { content: parts.join('\n\n'), job: job && { ...job, report: shown.join('\n\n') } };
  }

  /** One job, run here to its end: watched as it works, written down for `sumo job watch`, and answered with how it went and what it reported. */
  async function runHere(id, warnings, { signal, callId, begun }) {
    const inbox = [];
    jobs.set(id, inbox);
    const began = Date.now();
    // Where its repository stands is looked at from now on (`seeOutside`): around each of its shell commands, and after every other call.
    let root = null;
    try {
      root = getProject(db, getJob(db, id).project).path;
      track(root);
    } catch {
      // A project that is gone has nothing to look at; the run says so itself.
    }
    // Its work is written down as it happens, for `sumo job watch` — in a Herdr tab of its own, or any terminal —
    // and without its secrets, through the same redaction as what the model sees.
    const record = (t) => appendLive(id, redact(t).text);
    const live = jobPrinter(record, styles(false), { clean: (t) => redact(t).text, cwd: () => getProject(db, getJob(db, id)?.project ?? '')?.path ?? null });
    // The Herdr tab opened to watch it, closed once the run is over however it ended, or as soon as its watcher never started.
    let tab = null;
    const tabStart = new AbortController();
    const shutTab = () => {
      if (tab) closeTab(herdr, tab);
      tab = null;
    };
    let ended = [];
    try {
      const outcome = await runJob(db, id, {
        send,
        signal,
        approve,
        inbox: () => inbox.splice(0),
        onStart: (job) => {
          startLive(id);
          live.onStart(job);
          const opened = env.HERDR_ENV
            ? watchTab(job, tabStart.signal, (reason) => {
                shutTab();
                watch({ type: 'tab-failed', job: job.id, reason: `${reason}, so it is closed` });
              })
            : null;
          tab = opened?.tab ?? null;
          watch({ type: 'job', job, call: callId, tab: opened });
          begun();
        },
        onTool: (call) => {
          live.onTool(call);
          if (runsShell(call)) shellBegins(root, `j${id}:${call.id}`);
          activity(`j${id} ${describeCall(call)}`);
          watch({ type: 'tool', call, job: id });
        },
        onResult: (call, result) => {
          live.onResult(call, result);
          if (runsShell(call)) shellEnds(`j${id}:${call.id}`);
          else look();
          watch({ type: 'result', call, result, job: id });
        },
        onTurn: (response, totals) => {
          live.onTurn(response, totals);
          overBudget();
        },
        onThinking: (_delta, snapshot) => watch({ type: 'thinking', job: id, text: snapshot }),
        onRetry: (r) => {
          live.onRetry(r);
          watch({ type: 'retry', job: id, ...r });
        },
        onCompact: (c) => {
          live.onCompact(c);
          watch({ type: 'compact', job: id, ...c });
        },
        // No sign of life for ten minutes: written where the job is followed, shown on its row, and — in the background, where the
        // model is free to act — said to it once, as a report is. In a call that waits for the job there is nobody to tell but the screen.
        onStall: (stall) => {
          live.onStall(stall);
          if (background) reports.push({ id, stall: true, quiet: false, text: `${AUTOMATED} ${STALLED(stall)}` });
          watch({ type: 'stall', job: id, ...stall });
        },
        // It showed life again: a stall the model has not read yet is no longer news.
        onRevive: () => {
          live.onRevive();
          unstall(id);
        },
      });
      ended = runLines(outcome);
      const report = reportOf(id);
      // Model-written, like any tool output: redacted before it reaches the chat's context, and cut to fit there. `job` is how it went, for the screen only.
      const { job, turns, totals } = outcome;
      // Stopped on a question: it reaches the model as the job asked it, whole, with how it is answered — not only the user's screen.
      const question = job.status === 'needs_input' ? questionOf(db, id) : '';
      const before = question && job.waits === 'repeat' ? answeredBefore(id, question) : null;
      const how = before ? CAME_BACK(id, before) : job.waits?.startsWith('accept:') ? HOW_TO_ACCEPT(id, job.waits.slice(7)) : HOW_TO_ANSWER(id);
      const asks = question ? [`j${id} asks${before ? ' again, after it was answered' : ''}: ${question}`, how, ''] : [];
      return {
        content: capRedacted([...asks, ...warnings, ...ended, ...(report ? ['', reportForModel(report, id, REPORT_TOKENS)] : [])].join('\n')),
        job: { id, status: job.status, seconds: Math.round((Date.now() - began) / 1000), turns, toolCalls: totals.toolCalls, costUsd: totals.costUsd, model: job.model, effort: job.effort, report: report ? redact(report).text : '' },
      };
    } catch (cause) {
      ended = [cause.message];
      throw cause;
    } finally {
      jobs.delete(id);
      // Its end is the news now: a stall nobody read is not said after it.
      unstall(id);
      // Its run is over, and its last shell command with it: the look every later one is measured from.
      look();
      endLive(id, ended.map((l) => redact(l).text));
      tabStart.abort();
      shutTab();
      watch({ type: 'job-end', job: id });
    }
  }

  /** What the chat's model is told of a job that stalled: what it was doing, that nothing has ended it, and what it can do. */
  const STALLED = (stall) =>
    `${stallLine(stall)}. It is still open and nothing has ended it: it may be waiting on something that will never come. With the job tool you can ` +
    '`stop` it (it can be picked up again from its notes), `tell` it something (read only if it makes another request), or leave it — `status` shows ' +
    'it and its limits. This is said once: again only if it shows life and then stalls again.';
  /** A stall not yet read by the model, taken back: the job showed life again, or ended. */
  const unstall = (id) => {
    for (let i = reports.length - 1; i >= 0; i--) if (reports[i].stall && reports[i].id === id) reports.splice(i, 1);
  };

  /**
   * Stops a job for the user: one at work in the background ends where it is, and its end is said to the model with whatever
   * comes next — quietly, since the user knows; what was queued behind it is closed as not started when it has ended. One
   * still queued is closed as not started now. False when the job is neither.
   */
  function stop(id) {
    if (queue.has(id)) {
      notStarted(closeNotStarted(db, id, 'you stopped it before it started', now()), { quiet: true });
      advance();
      return true;
    }
    const own = stops.get(id);
    if (!own) return false;
    stoppedByUser.add(id);
    own.abort();
    return true;
  }

  /**
   * The chat is closing: the jobs still at work are stopped — each can be picked up again from its notes — and waited for, so
   * none is cut off mid-write. What is queued stays queued and open: nothing starts it once the chat is gone, and nothing
   * closes it — `delegate` with its `job` picks it up again.
   */
  async function settle() {
    closing = true;
    for (const id of [...stops.keys()]) stop(id);
    await Promise.allSettled([...runs]);
  }

  /**
   * A turn nobody typed: what background jobs have reported since the model last looked, put to it as an automated event.
   * Null when nothing is waiting — a job the user stopped waits for the next message instead.
   */
  async function wake() {
    if (waiting() === 0) return null;
    // A turn that only tells of a stall is a look at a job, not a job reporting: it does not count toward the turns after which new work waits for the user.
    if (reports.some((report) => !report.stall)) woken++;
    return say(read().map((r) => r.text).join('\n\n'), '', [], { automated: true });
  }

  /**
   * How many reports wait for a turn of their own. A report is never left unread: it is put to the model at once when the
   * chat is idle, however many such turns ran in a row — what a long run of them stops is new jobs, and a second run or
   * answer for a job already run or answered since the user spoke (`UNWATCHED_TURNS`).
   */
  const waiting = () => reports.filter((r) => !r.quiet).length;

  /** The job's tab in Herdr, showing its work: its pane and tab, or why there is none — the job runs here either way. `onFail` hears why a watcher never started in it. */
  function watchTab(job, signal, onFail) {
    try {
      return openWatchTab(herdr, { job, project: getProject(db, job.project), env, signal, onFail });
    } catch (cause) {
      return { error: cause.message };
    }
  }

  /**
   * Something for a job. Without an id: the one job running here, or false when there is none, so the caller can
   * treat the words as its own; with several running, it must be named. With an id: that job, through its inbox on
   * disk if it is not running here; a job that is not open is refused. What comes back is the job it reached.
   */
  function tell(text, id) {
    if (id === undefined || id === null) {
      if (jobs.size === 0) return false;
      if (jobs.size > 1) throw new UsageError(`${[...jobs.keys()].map((j) => `j${j}`).join(', ')} are running — name the one: @j<id> …`);
      [id] = jobs.keys();
    }
    if (jobs.has(id)) jobs.get(id).push(text);
    else tellJob(db, id, text, now());
    return id;
  }

  /**
   * A turn that ended before the model answered left its operator message unanswered. The API takes one only where the model
   * answers next, past any other system messages beside it — an effort said after it does not shelter it — so before anything
   * follows it, it becomes text. A request with one stranded was refused, or sent it as this same text to a model that takes
   * none, so no reply rests on what changes; a session saved stranded is mended here too. An effort said alone may stand anywhere, and stays.
   */
  function settleTail() {
    let next = null;
    for (let i = params.messages.length - 1; i >= 0; i--) {
      const m = params.messages[i];
      if (m.role !== 'system') next = m.role;
      else if (!effortOnly(m) && next !== 'assistant') {
        params.messages[i] = asText(m.content);
        next = 'user';
      }
    }
  }

  /**
   * One turn. `text` is what the model is sent; `said` is what the user typed of it — for a slash command, the words after the command — and is all that memory keeps as theirs.
   * `images` go before the words, each under the label the text names it by: `{ label, mediaType, data }`, the data in base64.
   * `guide` is the one a slash command named, which rides in whether or not the words would have brought it.
   */
  async function say(text, said = text, images = [], { automated = false, guide = null } = {}) {
    try {
      const outcome = await turn(text, said, images, automated, guide);
      persist();
      return outcome;
    } finally {
      // What was said too late to be read in this turn is the caller's to send as a turn of its own, not this one's to keep.
      steers.length = 0;
    }
  }

  /**
   * What was said while the turn worked, handed to the model with its next request. Each is the user's own words, so it is
   * kept as a turn is — stored, logged, and able to bring a project's card in with it — and whoever watches is told it was read.
   */
  function heard() {
    const said = steers.splice(0);
    if (said.length > 0) spoke();
    if (said.length > 0) watch({ type: 'heard', said });
    return [
      ...said.map((text) => {
        const brought = event('prompt', { prompt: text, context_tokens: lastContext });
        noteGuides(brought);
        logLine(transcript, { type: 'user', message: { role: 'user', content: redact(text).text } });
        return brought ? `${text}\n<sumo>\n${brought}\n</sumo>` : text;
      }),
      // What a background job reported while the model worked: read now, as something that happened, not as the user's words.
      ...read().map((report) => ({ event: report.text })),
    ];
  }

  /** Takes back something said while the turn worked, if the model has not read it yet. */
  function unsteer(text) {
    const at = steers.lastIndexOf(text);
    if (at === -1) return false;
    steers.splice(at, 1);
    return true;
  }

  /** The screen is told which guide rode in: one dim line, so the user knows the model was handed a way of working. */
  function noteGuides(brought) {
    for (const [, name] of brought.matchAll(/^<guide (\w+)>/gm)) watch({ type: 'guide', name });
  }

  async function turn(text, said, images, automated = false, guide = null) {
    stopper = new AbortController();
    registerDbCredentials(db);
    if (mcpCredentialCount !== CREDENTIAL_NAMES.length) {
      mcpCredentialCount = CREDENTIAL_NAMES.length;
      connecting = mcpReady().then((r) => { registry = r; });
      joined = false;
    }
    if (model !== 'auto' && laneOf(model) === 'openai') {
      try { assertOn(db, model); } catch (cause) { return { stop: 'error', error: cause.message, text: '' }; }
    }
    const unchecked = new Set();
    let beforeShell;
    let shellRoot;
    const watchShell = (call) => {
      if (call.name !== BASH_TOOL.name) return;
      const { cwd } = workspace();
      if (beforeShell === undefined || shellRoot !== cwd) {
        shellRoot = cwd;
        beforeShell = snapshot(cwd);
      }
    };
    const declared = () => verifyCommands(workspace().cwd).map((c) => c.command);
    // Only completed, foreground checks can cover prior edits. If the project declares none,
    // recognise direct invocations of a test runner or file assertion. Compound commands can mask their exit status.
    const noteResult = (call, result) => {
      if (result?.isError) return;
      if (call.name === BASH_TOOL.name && (unchecked.size > 0 || beforeShell)) {
        const command = String(call.input?.command ?? '').trim();
        const checks = declared();
        if (checks.includes(command) || (checks.length === 0 && isCheck(command))) {
          unchecked.clear();
          beforeShell = undefined;
        }
        return;
      }
      if (call.name !== EDITOR_TOOL.name || call.input?.command === 'view' || !call.input?.path) return;
      const { cwd: root } = workspace();
      const path = resolve(root, String(call.input.path));
      if (path.startsWith(`${root}${sep}`)) unchecked.add(path);
    };
    // The servers connect while the first turn is typed; the first request waits for them, and Esc does not. Their tools
    // join the request then — even when something else, /mcp, already waited for them to connect.
    if (!joined) {
      const stopped = new Promise((resolve) => stopper.signal.addEventListener('abort', () => resolve('stopped'), { once: true }));
      if ((await Promise.race([connecting, stopped])) === 'stopped') return { stop: 'interrupted', error: null, text: '' };
      params.tools = toolsNow();
      params.system[0].text = systemNow();
      joined = true;
      if (registry.servers().length > 0 || registry.error) watch({ type: 'mcp', servers: registry.servers(), error: registry.error });
    }
    // On auto the router names this turn's model first; a router that cannot answer refuses the turn, and nothing of it reaches the conversation.
    // A turn nobody typed runs on the route the last one had: there is no message to size it by.
    if (model === 'auto' && !(automated && routed)) {
      let chosen;
      try {
        workspace();
        // Esc is heard while the router thinks: the turn ends now, and the router's late answer is let go unread.
        // The route in hand goes with the turn: the conversation holds it unless the pick scores more (`holdRoute`, src/route.mjs).
        // A session nobody has spoken in yet holds nothing: after /new the first turn is sized as a first turn is.
        const routing = route(db, { project, text, current: spoken ? routed : null, contextTokens: lastContext, sessionId, now: now() });
        routing.catch(() => {});
        const stopped = new Promise((resolve) => stopper.signal.addEventListener('abort', () => resolve(null), { once: true }));
        chosen = await Promise.race([routing, stopped]);
      } catch (cause) {
        return { stop: 'error', error: cause.message, text: '' };
      }
      // Stopped while the router was still choosing: nothing has been sent, and nothing of the turn is kept.
      if (stopper.signal.aborted) return { stop: 'interrupted', error: null, text: '' };
      routed = chosen;
      apply(routed);
      logLine(transcript, { type: 'route', ...routed, reason: routed.reason && redact(routed.reason).text });
      watch({ type: 'route', ...routed });
    }
    settleTail();
    // A resumed session is told so with its first turn. An automated turn is a report itself: nothing in it is the user's, so nothing of it is kept as theirs.
    // On auto so is the route, when it is not the one the model was last told: operator text after the conversation so far, so nothing cached is written again.
    const on = model === 'auto' ? routed : told ? { model, effort } : null;
    const running = on && routeOf(on) !== told ? routeNote(on, model === 'auto') : null;
    const injected = [note, ...(automated ? [] : [event('prompt', { prompt: said, context_tokens: lastContext, guide })]), running].filter(Boolean).join('\n');
    noteGuides(injected);
    note = null;
    if (running) told = routeOf(on);
    if (!automated) spoke();
    // What closed while nobody here was running it — a job finished from a terminal — may have freed a queued one.
    advance();
    const pictures = images.flatMap(({ label, mediaType, data }) => [{ type: 'text', text: label }, { type: 'image', source: { type: 'base64', media_type: mediaType, data } }]);
    // What background jobs reported while nobody was looking rides in with the message, as blocks of its own: an event in the user's turn,
    // never operator text — a report repeats what a page or a file said, and that is nobody's instruction.
    const events = read().map((r) => eventBlock(r.text));
    const at = params.messages.push(automated ? { role: 'user', content: [eventBlock(text)] } : { role: 'user', content: [...pictures, { type: 'text', text }, ...events] }) - 1;
    spoken = true;
    if (!automated) counts.turns++;
    if (injected) params.messages.push(injection(injected, params.model, params.messages));
    // The log keeps what memory keeps: the user's words without their secrets — and an event as an event.
    logLine(transcript, automated ? { type: 'event', text: redact(text).text } : { type: 'user', message: { role: 'user', content: redact(text).text } });

    // What the editor changes in this turn is kept for /undo in one folder, however many requests the turn takes.
    const undoFolder = nextUndoTurn(undoDir());
    let continued = false;
    // The turn's model, by its name: on Cursor's, the loop is Cursor's (src/cursor.mjs), with this chat's tools, approvals and
    // undo folder; its web search is unseen there, so the session given it is taken to have read the web, as a search here would mark it.
    const onCursor = laneOf(params.model) === 'cursor';
    if (onCursor && params.tools.some(isWebTool)) noteSessionOutside(db, sessionId, 'web_search');
    for (;;) {
      const outcome = await (onCursor ? cursorTurn : converse)(db, params, {
        send: sendAs,
        // A command the sandbox kept from writing is put to the user as an MCP call off the allow list is, for one run outside it;
        // so is a change to a file outside the project, once or for the session.
        ctx: { ...workspace(), seen, opened, undo: undoFolder, approve },
        ledger,
        beforeTool,
        concurrent: (call) => call.name === DELEGATE_TOOL.name,
        signal: stopper.signal,
        inbox: heard,
        onOutput: (call, chunk) => watch({ type: 'output', call, chunk }),
        onText: emit,
        onThinking: (_delta, snapshot) => watch({ type: 'thinking', text: snapshot }),
        onRetry: (r) => {
          activity(retryLine(r));
          watch({ type: 'retry', ...r });
        },
        onTool: (call) => {
          counts.calls++;
          if (runsShell(call)) shellBegins(workspace().cwd, call.id);
          if (call.name === BASH_TOOL.name && backgrounded(String(call.input?.command ?? '')) !== null) leftRunning = true;
          watchShell(call);
          activity(describeCall(call));
          watch({ type: 'tool', call });
          // A page or an MCP server read here: what this conversation says from now on may be what it was told.
          if (isWebTool(call) || isMcpTool(call.name)) noteSessionOutside(db, sessionId, call.name);
        },
        onResult: (call, result) => {
          noteResult(call, result);
          if (runsShell(call)) shellEnds(call.id);
          watch({ type: 'result', call, result });
        },
        onTurn: (response, totals) => {
          lastContext = totals.contextTokens;
          const content = response.content.filter((b) => b.type === 'text').map((b) => ({ type: 'text', text: redact(b.text).text }));
          logLine(transcript, { type: 'assistant', message: { role: 'assistant', model: response.model ?? params.model, usage: response.usage, content } });
          watch({ type: 'usage', totals });
          overBudget();
          // What the reply rests on, said under it: the pages it cites.
          const sources = sourcesOf(response.content);
          if (sources.length > 0) watch({ type: 'sources', sources });
        },
      });
      // Pictures the API refused would ride along with every later turn and be refused again: a turn refused before the model saw it keeps only its words.
      // Only a refusal of the request itself (a 4xx); a rate limit, an overload or a dropped connection says nothing against the pictures.
      const rejected = outcome.status >= 400 && outcome.status < 500 && outcome.status !== 429;
      if (outcome.stop === 'error' && rejected && pictures.length > 0 && !params.messages.slice(at + 1).some((m) => m.role === 'assistant')) params.messages[at].content = [{ type: 'text', text }, ...events];
      // Stopped by the user: the turn still ended, so the scribe is woken, but nothing is asked of memory and nothing continues.
      if (outcome.stop === 'interrupted') {
        event('stop', { stop_hook_active: true });
        return outcome;
      }
      // The check before the user, and memory before the user: a turn ending on an edit nothing checked, or on a question
      // memory can answer, is told so and continued, once. Only a turn the model ended itself: after an error or a cut-off
      // reply the turn is simply over, and the scribe still hears of it.
      const asked = outcome.stop === 'end_turn';
      if (asked && beforeShell) {
        const { tracked, created, fingerprint } = changesSince(shellRoot, beforeShell);
        if (fingerprint !== beforeShell.fingerprint) {
          for (const name of [...tracked.map((file) => file.to ?? file.path), ...created]) unchecked.add(resolve(shellRoot, name));
        }
      }
      const edited = [...unchecked].map((path) => relative(workspace().cwd, path));
      const checks = declared();
      // The reply goes with the event either way, for the journal: also the one a continued turn ends on, which asks nothing more.
      const held = event('stop', asked && !continued ? { last_assistant_message: outcome.text, stop_hook_active: false, edited, checks } : { last_assistant_message: outcome.text, stop_hook_active: true });
      if (!held) return outcome;
      const { context } = JSON.parse(held);
      if (context.includes('<check>')) watch({ type: 'check', edited, checks });
      params.messages.push(injection(context, params.model, params.messages));
      continued = true;
    }
  }

  /**
   * `/undo`: the files the editor changed in the last turn that changed any, put back as they were before it — one it
   * created is deleted — and the model told so with its next turn. Another walks back one turn more. The shell's changes
   * are not seen, so they are not undone.
   */
  function undo() {
    const done = undoLast(undoDir());
    if (!done) return 'nothing to undo: the editor has changed no file in this session — changes made through bash are not tracked';
    if (done.blocked) return done.blocked;
    const { cwd: at } = workspace();
    const names = (list) => {
      const shown = list.map((path) => pathFrom(path, at));
      return shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
    };
    const what = [done.restored.length > 0 && `restored ${names(done.restored)}`, done.deleted.length > 0 && `deleted ${names(done.deleted)}, which that turn created`].filter(Boolean).join('; ');
    note = [note, `the user ran /undo: ${what}. View a file again before you edit it.`].filter(Boolean).join('\n');
    return `undid the last turn that changed files: ${what} — changes made through bash are not tracked, so they stay`;
  }

  /**
   * `/diff`: every file the editor has changed in this session, as it stood before the first turn that touched it
   * (`before`, null for one the session created) and as it is now (`now`, null for one that is gone) — read from what
   * /undo keeps of each file's start (src/tools.mjs `sessionStarts`), so a turn undone is no longer in it and a turn /undo
   * has let go still is; `over` is the size of a file too large for its start to be kept, which has no `before`. The shell's
   * changes are not seen, as /undo does not see them.
   */
  function changes() {
    const now = (file) => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return null;
      }
    };
    return sessionStarts(undoDir())
      .map((start) => ({ ...start, now: now(start.target) }))
      .filter((change) => change.over !== undefined || change.before !== change.now);
  }

  /**
   * `/handoff`: the model writes a hand-off of this session — the task, what is done, what was tried, the files and
   * the next step, by the instructions a job's compaction summarizes under — and a fresh session starts with it as its
   * first note, so a piece in hand survives the start. The request is this session's last; the session is then kept,
   * as /new keeps it, and the new one begins. A hand-off that cannot be had leaves this session as it is.
   */
  async function handoff() {
    if (!spoken) throw new UsageError('nothing to hand off: nothing has been said in this session — /new starts fresh');
    stopper = new AbortController();
    settleTail();
    const row = (model, result, said) => logRun(db, { kind: 'chat', model, result, note: said, now: now(), sessionId });
    // A hand-off is a request to the API, which has no Cursor model: a conversation on Cursor is handed off by Sonnet, or the
    // strongest Claude model on. Cursor's calls are in the conversation as calls (src/cursor.mjs), so it reads what was done.
    const claude = usableModels(db);
    const writer = claude.includes('sonnet') ? 'sonnet' : claude.at(-1) ?? onModels(db).find((name) => laneOf(name) === 'openai');
    if (laneOf(params.model) === 'cursor' && !writer) throw new UsageError('no API model is on to write the hand-off — turn one on in sumo config');
    const by = laneOf(params.model) === 'cursor' ? withFallback({ ...params, model: modelId(writer) }, writer) : params;
    let summary;
    try {
      summary = await sendAs(compactionParams(by, COMPACT_INSTRUCTIONS), { signal: stopper.signal, retries: QUIET_RETRIES, endpoint: boundEndpoint(db, by, params) });
    } catch (cause) {
      const why = describeFailure(cause).slice(0, 200);
      row(by.model, { ok: false, usage: usageOf(by.model, cause?.usage ?? null) }, `hand-off: ${why}`);
      if (stopper.signal.aborted) throw new UsageError('the hand-off was stopped: this session goes on');
      throw new UsageError(`no hand-off could be written: ${why} — /new starts fresh; the memory brings the thread back`);
    }
    const block = summary.content.find((b) => b.type === 'compaction' && b.content);
    const answered = summary.model ?? by.model;
    row(answered, { ok: Boolean(block), usage: usageOf(answered, summary.usage) }, block ? 'hand-off' : 'hand-off: no summary came back');
    if (!block) throw new UsageError('no hand-off came back from the model — /new starts fresh; the memory brings the thread back');
    const text = redact(String(block.content)).text.trim();
    const from = shortId(sessionId);
    end();
    const opening = start('handoff');
    note = `hand-off: the session before this one (${from}) ended with this hand-off, written by the model that worked it. Carry on from where it leaves off: what it says is done is done.\n\n${text}`;
    return { block: opening, text, from };
  }

  /** `! <command>`: the user runs it themselves, where the model would be refused; the model sees what it printed. */
  async function shellRun(command) {
    stopper = new AbortController();
    const { cwd: where, spill } = workspace();
    const run = await runCommand(command, { cwd: where, env: process.env, signal: stopper.signal });
    // How it ended, when not well, as the model's own shell says it: a failure that printed nothing is not "(no output)".
    const failed = Boolean(run.error) || run.stopped !== null || run.status !== 0;
    const ended = (text) => [text, run.stopped === 'interrupted' ? `(${INTERRUPTED})` : failed ? `(exit ${run.status ?? run.signal})` : ''].filter(Boolean).join('\n');
    const output = run.error ?? ended(cap(run.output.trimEnd(), undefined, run.omitted).toWellFormed());
    // The user sees what their command printed; the model is given what a tool would have given it — without secrets, well-formed,
    // and when it is cut, the whole of it kept where the model's shell can read it.
    const told = run.error ?? ended(capKept(run.output.trimEnd(), { dir: spill, omitted: run.omitted, whole: run.whole }).toWellFormed());
    settleTail();
    params.messages.push({ role: 'user', content: [{ type: 'text', text: `I ran \`${redact(command).text}\` myself:\n${told || '(no output)'}` }] });
    spoken = true;
    persist();
    return { output, failed };
  }
  const shell = async (command) => (await shellRun(command)).output;

  /**
   * A slash command is a sentence the user did not have to type; unknown ones are said back. A path is not one: the word
   * after the slash stands alone — and so does a word no command is near, when a sentence follows it.
   */
  function expand(line) {
    const m = /^\/(\w+)(?:\s+(.*))?$/s.exec(line);
    if (!m) return { text: line };
    const [, name, args = ''] = m;
    // Words after a command that takes none are not dropped: `/new and then fix the login` would start over and lose the rest.
    const alone = name === 'exit' || name === 'quit' || name === 'new' || name === 'clear' || name === 'memory' || name === 'undo' || name === 'context' || name === 'handoff' || name === 'config' || name === 'scorecard' || name === 'diff' || name === 'help';
    if (alone && args.trim()) return { error: `/${name} takes nothing after it, so nothing was done — send /${name} alone, and the rest as a message of its own` };
    if (name === 'exit' || name === 'quit') return { control: 'quit' };
    if (name === 'new' || name === 'clear') return { control: 'new' };
    if (name === 'memory' || name === 'undo' || name === 'diff' || name === 'context' || name === 'handoff' || name === 'config' || name === 'scorecard') return { control: name };
    if (name === 'model' || name === 'resume' || name === 'mcp' || name === 'copy' || name === 'help' || name === 'stop' || name === 'export' || name === 'thinking') return { control: name, args: args.trim() };
    const make = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
    // With nothing after it there is nothing to ask the model for: "Fix this: " alone would spend a turn on a guess.
    if (make && !args.trim()) return { ...make(''), said: '', error: `/${name} needs ${commands.find((c) => c.name === name).args} after it, so nothing was sent` };
    if (make) return { ...make(args.trim()), said: args.trim() };
    // A command mistyped is answered with the one it is closest to, two keys off at most; one close to none, with them all.
    const close = closest(name, commands.map((c) => c.name));
    // A word near no command with a sentence after it is a sentence that starts with a path: `/tmp is full, why?` is sent as it is.
    if (!close && args.trim()) return { text: line };
    return { error: close ? `no command /${name} — did you mean /${close}?` : `no command /${name} — one of: ${commands.map((c) => `/${c.name}`).join(' ')}` };
  }

  /**
   * One request of a turn on a Cursor model, answered as `converse` answers: the chat's own callbacks for the tools and the words,
   * and, after each request to the model, what `onTurn` does on Claude — the context gauge and the cost notice. The reply is
   * written to the transcript once the run ends, as a reply on Claude is.
   */
  async function cursorTurn(_db, turnParams, options) {
    const outcome = await converseCursor(db, turnParams, {
      ...options,
      onUsage: (totals) => {
        lastContext = totals.contextTokens;
        watch({ type: 'usage', totals });
        overBudget();
      },
      now,
      sdk: cursorSdk,
    });
    if (outcome.text) logLine(transcript, { type: 'assistant', message: { role: 'assistant', model: turnParams.model, content: [{ type: 'text', text: redact(outcome.text).text }] } });
    return outcome;
  }

  /**
   * `/scorecard`: the scorecard routing reads, written again by the strongest Claude model on from the benchmarks it reads on
   * the web (src/scorecard.mjs). Its searches, its pages and its calls to write the file go to `onTool` and `onResult` as a
   * turn's calls do, and `interrupt()` stops it; what was saved comes back as a table. The conversation is told nothing: what
   * to route by is not the conversation's.
   */
  async function scorecard({ onTool = null, onResult = null } = {}) {
    stopper = new AbortController();
    const result = await refreshScorecard(db, { send: sendAs, signal: stopper.signal, onTool, onResult, now });
    return scorecardReport(db, result, EFFORTS);
  }

  /**
   * As the chat opens on a screen: with no scorecard to read, one is written in the background by a sumo of its own, which
   * outlives this chat (src/scorecard.mjs, `route.scorecard`). Said through `watch`, as a `note`: that it started, and once
   * how it ended, with what it cost — looked for every `lookMs` until then, and no longer than a writing may take; or why
   * none is being written.
   */
  /** As the chat opens on a home that waits to be adopted: said once, as a note, with the command. */
  function adoptUnasked() {
    if (adoptDue(db)) watch({ type: 'note', text: ADOPT_NOTE });
  }

  function scorecardUnasked({ lookMs = CARD_LOOK_MS } = {}) {
    const say = (text) => watch({ type: 'note', text });
    const news = scorecardNews(db);
    if (news) say(news);
    const standing = scorecardAtStart(db, now());
    if (standing.line && !news) say(standing.line);
    // A stand-in marks a hermetic run: nothing there is to reach the API by itself.
    const starts = standing.write && !env.SUMO_AGENTS_MODEL_CMD;
    if (starts) {
      // This chat is on a terminal, so it is the user's — whatever its shell inherited. The sumo it starts has no terminal, and
      // with CLAUDECODE=1 passed on would take itself for Claude Code's model at a shell, and refuse the writing just announced.
      const { CLAUDECODE: _harness, ...own } = process.env;
      spawnDetached(['scorecard', 'write', '--unasked'], own);
      say(unaskedLine(db));
    }
    if (!starts && !standing.writing) return;
    const until = Date.now() + WRITING_MS;
    cardWatch = setInterval(() => {
      const ended = scorecardNews(db);
      if (ended) say(ended);
      // A writing that died says nothing: past the time one may take, nobody is waited for.
      if (ended || Date.now() > until) clearInterval(cardWatch);
    }, lookMs);
    cardWatch.unref();
  }

  /** `/mcp`: the servers as `sumo mcp` lists them. They connect once, while the first turn is typed, so an early look waits for them. */
  async function mcp() {
    await connecting;
    return mcpLines(registry);
  }

  /** `/memory`: one page per chat, on this chat's store, gone when the chat is; asked for again, it is opened again. */
  async function memoryPage() {
    page ??= servePage(db, { unref: true }).catch((cause) => {
      page = null;
      throw cause;
    });
    const { url } = await page;
    openInBrowser(url);
    return `your memory, in the browser: ${url}`;
  }

  /** Where the work is, for the screen's margin: the directory the tools run in, the project's name for it, and the branch it is on. */
  function where() {
    const { cwd: at } = workspace();
    return { cwd: at, name: project?.slug ?? basename(at), branch: branchOf(at) };
  }

  /** What this session's requests have used so far, the jobs it delegated included: by the kind of conversation and the model, dearest first. */
  const usage = () =>
    sessionId
      ? db
          .prepare(
            `SELECT kind, model, COUNT(*) AS requests, COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output,
                    COALESCE(SUM(cache_read_tokens), 0) AS cached, COALESCE(SUM(cost_usd), 0) AS cost
               FROM model_runs WHERE session_id = ? GROUP BY kind, model ORDER BY cost DESC`,
          )
          .all(sessionId)
      : [];

  /** What this session's requests have cost so far, the jobs it delegated included: the ledger's own sum. */
  const spent = () => (sessionId ? db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM model_runs WHERE session_id = ?').get(sessionId).cost : 0);

  /**
   * The session's cost said to the user the first time it passes `chat.budget` — on the screen, where a retry is said,
   * and never to the model: what to spend is the user's to weigh. Asked after every reply, a delegated job's included.
   */
  function overBudget() {
    const budget = Number(configured(db, 'chat.budget'));
    if (costSaid || !(budget > 0)) return;
    const cost = spent();
    if (cost < budget) return;
    costSaid = true;
    activity(budgetLine(cost));
    watch({ type: 'budget', text: budgetLine(cost) });
  }

  function end() {
    // Kept as it stands, reports not yet read with it, before the session is let go.
    if (sessionId) keepQuietly();
    event('session-end', {});
    clearInterval(cardWatch);
    if (lock) rmSync(lock, { force: true });
    lock = null;
  }

  return {
    start,
    say,
    handoff,
    interrupt: () => stopper?.abort(),
    /** Said to the chat while it works: read with the model's next request of this turn. */
    steer: (text) => void steers.push(text),
    unsteer,
    wake,
    stop,
    settle,
    /** The jobs at work in the background, by id. */
    running: () => [...stops.keys()],
    /** The jobs queued here behind others, by id; and, of those, the ones waiting for a given job. */
    queued: () => [...queue.keys()],
    behind: (id) => queuedBehind(db, id).map((job) => job.id),
    /** How many background jobs have reported and wait for a turn to read them. */
    waiting,
    where,
    spent,
    usage,
    tell,
    shell,
    undo,
    changes,
    shellRun,
    scorecard,
    scorecardUnasked,
    adoptUnasked,
    expand,
    memoryPage,
    mcp,
    route: setRoute,
    resume,
    /** The sessions that can be picked up, one line each, newest first. */
    saved: () => others().map((s) => sessionLine(s, now())),
    end,
    commands,
    /** How this chat's MCP servers connected, for the settings page: each one's name, whether it is up, its tools. */
    mcpServers: () => (registry && !registry.error ? registry.servers() : []),
    get sessionId() {
      return sessionId;
    },
    /** Whether anything has been said in this session: one nobody spoke to is not kept, and there is nothing to pick up again. */
    get spoken() {
      return spoken;
    },
    get model() {
      return model;
    },
    get effort() {
      return effort;
    },
    get routed() {
      return routed;
    },
    get params() {
      return params;
    },
    /** What a job at work here is doing right now, and where it stands against its limits (`stateOf`); null when nothing says. */
    jobState(id) {
      // Asked at every draw of the job's row: a job that cannot be read is a row that says less, never a screen that fails.
      try {
        const { kind, line, short, meter } = stateOf(db, getJob(db, id));
        return kind === 'running' ? null : { kind, line, short, meter };
      } catch {
        return null;
      }
    },
    get contextTokens() {
      return lastContext;
    },
    /** The turns typed and the tools called in this session. */
    get counts() {
      return { ...counts };
    },
  };
}

/** The chat on a real terminal: the screen in ui.mjs, loaded only here so no other `sumo` command pays for it. */
async function screen(db, { model, effort, resume }) {
  const { runUi } = await import('./ui.mjs');
  const events = new EventEmitter();
  const session = createChat(db, {
    model,
    effort,
    resume,
    // On the screen a delegated job does not hold the turn: the user goes on working, and the report is read when it comes.
    background: true,
    out: (t) => events.emit('text', t),
    watch: (e) => events.emit(e.type, e),
    // A call waiting on the user's word goes to the screen, which answers it with a key.
    approve: (ask) => new Promise((resolve) => events.emit('approve', { ...ask, resolve })),
    // So does a question of the model's: its options are shown, and a pick or what is typed in the box answers it.
    ask: (question) => new Promise((resolve) => events.emit('ask', { ...question, resolve })),
  });
  // Once the screen listens for notes: how the scorecard stands, and one written in the background when there is none.
  events.on('newListener', function listening(name) {
    if (name !== 'note') return;
    events.off('newListener', listening);
    setImmediate(() => {
      session.scorecardUnasked();
      session.adoptUnasked();
    });
  });
  try {
    await runUi({ session, events, resume, notify: configured(db, 'chat.notify') !== 'off', motion: configured(db, 'chat.screen') === 'full', plain: configured(db, 'chat.screen') === 'plain' }).waitUntilExit();
    // The way back in, said as the screen closes: the command that picks this session up again, and what it cost.
    if (session.spoken) {
      const s = styles(colourEnabled());
      const cost = session.spent();
      process.stdout.write(farewell({ id: shortId(session.sessionId), cost, columns: process.stdout.columns || 80 }, s));
    }
  } finally {
    // Jobs still at work in the background are stopped with the chat, and let go of what they hold before it closes.
    await session.settle();
    session.end();
    await closeMcp();
  }
  return 0;
}

/**
 * The way back in, said as the screen closes: the command that picks the session up again, and what it cost — two short
 * lines, each with its margin, folded to the window under it: a narrow one never has them back at the edge.
 */
export function farewell({ id, cost, columns }, s) {
  const said = wrap(`picks this session up again${cost >= 0.005 ? ` · it cost $${cost.toFixed(2)}` : ''}`, Math.max(20, columns - 3));
  return `\n${s.dim(`  sumo chat --resume ${id}`)}\n${said.split('\n').map((row) => s.dim(`  ${row}`)).join('\n')}\n\n`;
}

/**
 * The terminal. With a keyboard and a screen it is the full-screen chat; piped,
 * it is plain lines: a header, the prompt with the model in it, the reply
 * rendered as it streams, tool lines dim, errors red, a rule between turns.
 */
export async function chat(db, { model, effort, resume = null, send, input = process.stdin, output = process.stdout, errors = process.stderr } = {}) {
  if (input.isTTY && output.isTTY) return screen(db, { model, effort, resume });
  const rl = createInterface({ input, output });
  // Every line is a turn. Lines that arrive while one is being answered wait here for theirs; a question would hear only the next.
  const lines = rl[Symbol.asyncIterator]();
  const s = styles(colourEnabled(output));
  const width = widthOf(output);
  // Piped in is not piped out: what the model or a command prints may reach a terminal, and only colour gets through to it.
  // A carriage return redraws a progress bar in place; as plain lines each redraw is a line of its own, not run into the next.
  const write = (t) => output.write(safeForTerminal(String(t).replace(/\r(?!\n)/g, '\n')));
  /** Whether a turn failed: the chat then exits 1, so a script that piped into it can tell. */
  let failed = false;
  /** A turn that failed, said where failures go — stderr — in the screen's own words, with what to do and what came back under it. */
  const failure = (message) => {
    const { text, detail } = explained(message);
    const e = styles(colourEnabled(errors));
    errors.write(`${e.red(safeForTerminal(text))}\n${detail ? `${e.dim(`  ${safeForTerminal(detail)}`)}\n` : ''}`);
    failed = true;
  };
  // A line of code is written whole: the terminal wraps it, and a copy has it as it was written.
  const reply = createRenderer(write, s, { width, whole: true });
  const session = createChat(db, {
    model,
    effort,
    resume,
    send,
    out: (t) => reply.write(t),
    activity: (line) => {
      reply.flush();
      write(`\n${s.dim(`  › ${line}`)}\n`);
    },
    // Piped, nobody answers a question: one of the model's is not asked, an MCP call not on the allow list is refused, and a server that failed is said.
    watch: (e) => {
      if (e.type === 'retry' && e.job === undefined) return write(`${s.dim(`  › ${retryLine(e)}`)}\n`);
      // The call that waits for the job holds the model: whoever reads this terminal is the one to be told.
      if (e.type === 'stall') return write(`${s.yellow(`  › stalled: ${stallLine(e)} — sumo job show ${e.job} says where it got to`)}\n`);
      if (e.type === 'sources') return write(`\n${e.sources.map((page) => s.dim(`  ⎿  ${safeForTerminal(`${page.title} — ${page.url}`).replace(/\s+/g, ' ')}`)).join('\n')}\n`);
      if (e.type !== 'mcp') return;
      if (e.error) write(`${s.red(`mcp: ${e.error}`)}\n`);
      for (const server of e.servers.filter((x) => !x.ok)) write(`${s.red(`mcp ${server.name}: ${server.error}`)}\n`);
    },
  });
  const rule = () => write(`\n${s.dim('─'.repeat(width))}\n\n`);
  /** A line under what the user typed, as a tool's result is drawn: what a command did. */
  const result = (text) => write(`${s.dim(`  ⎿  ${text}`)}\n`);
  /** The header, then the memory block of a fresh session or the line that says what a resumed one is. */
  const show = (block, after = '') => {
    write(`${header({ route: routeLine(session), cwd: process.cwd() }, s)}\n\n`);
    if (block) write(`${renderBlock(block, s, { width })}\n`);
    if (after) result(after);
    rule();
  };
  if (resume) show('', session.resume(resume));
  else show(session.start('startup'));
  try {
    for (;;) {
      write(prompt({ route: routeLine(session), contextTokens: session.contextTokens }, s));
      const next = await lines.next();
      if (next.done) break;
      const line = next.value.trim();
      if (!line) continue;
      // What a line cannot do is said in red, and the next line is read: a refused command does not end the chat.
      try {
        if (line.startsWith('!')) {
          if (!line.slice(1).trim()) {
            result('nothing to run — the command goes after the !');
            continue;
          }
          const ran = await session.shellRun(line.slice(1).trim());
          write(`${(ran.failed ? s.red : s.dim)(ran.output)}\n`);
          rule();
          continue;
        }
        const { text, said, guide, control, args, error } = session.expand(line);
        if (error) {
          write(`${s.red(error)}\n`);
          continue;
        }
        if (control === 'quit') break;
        if (control === 'new') {
          session.end();
          write('\n');
          show(session.start('new'));
          continue;
        }
        if (control === 'handoff') {
          const handed = await session.handoff();
          write(`${s.dim(handed.text)}\n\n`);
          show(handed.block, `handed off from ${handed.from}: the hand-off rides in with your next message`);
          continue;
        }
        if (control === 'resume') {
          if (!args) {
            const saved = session.saved();
            write(`${s.dim(saved.length > 0 ? saved.map((l) => `  ${l}`).join('\n') : '  no saved sessions')}\n`);
            continue;
          }
          const resumed = session.resume(args);
          write('\n');
          show('', resumed);
          continue;
        }
        if (control === 'diff') {
          // Piped, each file in a line with what it gained and lost; the screen draws the lines themselves.
          const lines = (text) => (text ? text.replace(/\n$/, '').split('\n').length : 0);
          const changed = session.changes();
          result(changed.length === 0 ? NO_CHANGES : changed.map((c) => `${pathFrom(c.path, session.where().cwd)} — ${c.over !== undefined ? (c.past.bound === 'session' ? "not compared: the session's starts were full before it was first changed" : 'too large for its start to be kept, so not compared') : c.before === null ? `created, ${lines(c.now)} lines` : c.now === null ? `deleted, ${lines(c.before)} lines` : (({ regions, over: most, added, removed }) => (regions === null ? `changed, by more than ${most} lines` : `changed, +${added} −${removed}`))(changedRegions(c.before, c.now))}`).join('\n     '));
          continue;
        }
        if (control === 'model' || control === 'memory' || control === 'mcp' || control === 'undo') {
          result(control === 'model' ? session.route(args) : control === 'undo' ? session.undo() : control === 'mcp' ? (await session.mcp()).join('\n     ') : await session.memoryPage());
          continue;
        }
        if (control === 'context') {
          reply.write(contextReport({ contextTokens: session.contextTokens, rows: session.usage(), ...session.counts }));
          reply.flush();
          write('\n');
          continue;
        }
        // The rest belong to the screen — a clipboard, a pager, jobs under the box — and are never sent to the model as words.
        if (control) {
          result(`/${control} is for the chat on a terminal screen`);
          continue;
        }
        write('\n');
        const outcome = await session.say(text, said, [], { guide });
        reply.flush();
        if (outcome.stop === 'error') failure(outcome.error);
        if (stopReason(outcome.stop)) write(`\n${s.dim(stopReason(outcome.stop, outcome.stopDetail))}\n`);
        rule();
      } catch (cause) {
        reply.flush();
        write(`${s.red(cause.message)}\n`);
      }
    }
  } finally {
    session.end();
    rl.close();
    await closeMcp();
  }
  return failed ? 1 : 0;
}
