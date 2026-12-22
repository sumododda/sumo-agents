import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ADVISOR_BETA, ADVISOR_SPENT, ADVISOR_SPENT_AT, ADVISOR_STOP_AT, advisorIn, advisorLine, advisorOf, advisorResult, advisorRuns, advisorTool, isAdvisorCall, isAdvisorResult } from './advisor.mjs';
import { anthropicClient, authenticatedRequest, FALLBACK_BETA, loadSdk, resolveAnthropicCredential } from './auth.mjs';
import { describeApiError, effortOn, endpointSpec, laneOf, MODEL_IDS, modelId, modelName, offLine, pickedModel, supportsTools, switched, usableModels } from './catalog.mjs';
import { converseCursor } from './cursor.mjs';
import { getMeta, registerDbCredentials, tx } from './db.mjs';
import { endpointIdentity } from './endpoints.mjs';
import { handleEvent } from './hooks.mjs';
import { ASK_TO_ACCEPT, beat, brief, getJob, goesOn, hasBrief, jobEndpointBindings, noteOutsideRead, planOf, readState, runLockFile, seeHead, settle, stallLine, takeInbox, toldToClose, treeOf } from './jobs.mjs';
import { isJobTool, jobTools, runJobTool } from './jobtools.mjs';
import { takeLock } from './lock.mjs';
import { DECLINED, gateMcp, isMcpTool, mcpReady, runMcpTool, TOOL_SEARCH } from './mcp.mjs';
import { UsageError } from './memory.mjs';
import { noteRewrite, prefixOf } from './cost.mjs';
import { callModel, costOf, logRun, usageOf } from './model.mjs';
import { isRetryableOpenAIError, sendOpenAI } from './openai.mjs';
import { paths, REPO_ROOT } from './paths.mjs';
import { getProject } from './projects.mjs';
import { noteSessionOutside } from './sessions.mjs';
import { CONFIG_DEFAULTS } from './setup.mjs';
import { ASK_TOOL, BASH_TOOL, childEnv, digest, EDITOR_TOOL, INTERRUPTED, killGroup, runTool, sweepKept } from './tools.mjs';
import { changesSince, diffStat, verdictLines } from './verify.mjs';
import { isWebCall, isWebResult, isWebTool, WEB_TOOLS, webResult } from './web.mjs';
import { weighed, weightOf } from './weight.mjs';

// The loop is what makes requests: whatever imports it is about to, so the SDK is loaded with it (auth.mjs loads it
// for no one else). Its error classes are what a failed request is told apart by.
const Anthropic = await loadSdk();

/**
 * The loop every conversation runs in: one request, the policy pipeline over
 * each tool call, one ledger row per response, until the model stops calling
 * tools. A job's brief is its first and only user turn; a chat adds a turn
 * each time the user speaks. Nothing here rewrites history: the context is
 * edited server-side, and the prefix — tools, then system — stays byte-stable.
 */

const MAX_TURNS = 150;
/** Every model always thinks, and the thinking counts toward this: it holds a long turn's thinking and its reply. */
const MAX_OUTPUT_TOKENS = 64_000;
const REQUEST_TIMEOUT_MS = 600_000;
/**
 * How long a reply that has begun may send nothing at all before the request is given up and sent again. The API keeps a
 * stream it is working on alive with `ping` events between the model's words — through long thinking, and through a
 * search or a fetch it runs on its own side — so a minute and a half without one byte is a connection that died without
 * saying so, not a model at work. Counted from the reply's first byte: the wait before it, while a long prompt is read,
 * is the client's own (`REQUEST_TIMEOUT_MS`), since nothing is sent then by a request that is perfectly well.
 */
export const STREAM_IDLE_MS = 90_000;
const BETAS = ['context-management-2025-06-27'];
/** What a tool call is answered with when the reply that made it ended before the call was whole. */
const CUT_OFF = 'not run: the reply was cut off before this call was complete';
/** Said once with those answers, and the conversation goes on: a call too long for one reply can be made in parts. */
const CUT_SHORT = 'Your reply reached the output limit inside that call, so it was not run. Make it again, smaller: a long file in several edits, a long report shorter. A second reply cut off this way ends the run.';
/**
 * A request sent again after the API or the connection gave way, not the request: how many times, and the wait between
 * tries, doubling from the base to the cap. Every try is the loop's — the client's own would be waited on with nothing
 * said, two under each of these — so each is counted down where the work shows, and a nine-minute job does not die of one 529.
 */
export const RETRY = { limit: 6, baseMs: 1000, capMs: 30_000 };
/** The tries a lone request — a summary, a hand-off — gets from the client, in the background: nothing sends it again otherwise. */
export const QUIET_RETRIES = 2;
/** The same call with the same input and the same answer, over and over: said to the model at the third, and the run stopped at the fifth. */
const REPEAT_NUDGE_AT = 3;
const REPEAT_STOP_AT = 5;
/**
 * A wait is not a loop: a command that sleeps and looks again — at a build's log, a server coming up — gets the same answer
 * until the thing it waits on is done, and so does a look at the log of something the conversation left running in the background.
 * The shell's own message for a quiet command says to do exactly that. Such a call is told to wait longer in one go, and is
 * stopped only here: at a minute a look that is forty minutes, and the budget and the clock hold it long before.
 */
const WAIT_STOP_AT = 40;
/**
 * `sleep N` or `wait` where a command stands: at the start of the command or of a line of it, after `;`, `&`, `|` or `(`, or
 * after the `do`, `then` or `else` of a loop that waits (`until grep -q done log; do sleep 5; done`) — never the word in an
 * argument (`grep wait x`, `echo sleep 5`).
 */
const WAITS = /(?:^|[;&|(\n]|(?:^|[;&|(\s])(?:do|then|else)\s)\s*(?:sleep\s+\S|wait(?:\s|;|&|$))/;
/** A look at the log of something this conversation left running: `tail` or `cat` of a file where those logs are kept (`ctx.spill`), while one runs. */
const readsLog = (command, ctx) => (ctx?.background?.size ?? 0) > 0 && Boolean(ctx.spill) && /(?:^|;|&&|\|\||\|)\s*(?:tail|cat)\s/.test(command) && command.includes(`${ctx.spill}/`);
/** A round of two to four calls gone round with the same input and the same answers is a loop too: said and stopped at the same counts. */
const ROUND_SIZES = [2, 3, 4];
/** The calls kept to find a round in: the longest round, gone round as often as it takes to stop it. */
const TRAIL_LENGTH = ROUND_SIZES.at(-1) * WAIT_STOP_AT;
/** The editor's commands that change a file, and how many changes to one file in a run are enough before the model is told to step back. */
const CHANGES = ['str_replace', 'insert', 'create'];
const EDITS_NOTE_AFTER = 10;
/** Calls the user declined in one conversation: a model that keeps asking, or asks for the same thing another way, is stopped here. */
const DECLINE_STOP_AT = 3;
/**
 * Said with the results three requests before the limit: a run that hits it still gets to close or sum up — and a worker
 * room for both of its `finish` calls, the first of which is answered with the check against the task.
 */
const CLOSING_TURNS = 3;
const LAST_TURN = 'This run has three requests left: the turn limit is reached after them. If you have a job, close it with `finish` now — DONE or FAILED, with your report; a worker\'s first DONE is answered with a check against the task, and calling `finish` again goes on to verification. Otherwise say where things stand and what remains.';
/** Said the same way, once, to a job that has spent this much of its budget: it still gets to close before the cap stops it. */
const BUDGET_WARN_AT = 0.8;
const BUDGET_LOW = (spent, usd) =>
  `This job has spent $${spent.toFixed(2)} of its $${usd.toFixed(2)} budget, and is stopped when it reaches it. Close it with \`finish\` now: DONE only if the work is verified, otherwise FAILED with where it stands and what remains. A worker's first DONE is answered with a check against the task; call \`finish\` again to go on.`;
/** Said the same way, once, to a job that has run this much of its time: it still gets to close before the limit stops it. */
const TIME_WARN_AT = 0.8;
const TIME_LOW = (ranMs, limitMs) =>
  `This job has run ${Math.floor(ranMs / 60_000)} of its ${Math.round(limitMs / 60_000)} minutes, and is stopped when it reaches them. Close it with \`finish\` now: DONE only if the work is verified, otherwise FAILED with where it stands and what remains. A worker's first DONE is answered with a check against the task; call \`finish\` again to go on.`;
/**
 * A line of a failed command's output that reads as an error, and how many times the same one comes back in a run before the model
 * is told to look for its cause. What changes from one try to the next — an absolute path, a hex id, a number — does not make it another.
 */
const ERROR_LINE = /error|Error|ERR!|FAIL|failed|Traceback|panic:/;
const ERROR_NOTE_AT = 4;
const ABSOLUTE_PATH = /(?<![\w.~-])\/[^\s'"`:,;()[\]{}<>]+/g;
const HEX_ID = /\b0x[0-9a-f]+\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{6,}\b/gi;
/**
 * Every thirty requests a job's last twelve calls — the tool and its input, cut to 200 characters each — are put to the model that
 * sorts work for routing (`route.model`, else the cheapest that is on), which says whether they go round in circles; a yes is said
 * to the model with why. It costs a few hundred tokens, a row of the ledger each time (`circles`), and holds the turn for twenty
 * seconds at most: a check that is slower, fails, or has no model to ask is skipped without a word.
 */
export const CIRCLES = { every: 30, calls: 12, chars: 200, ms: 20_000 };
const CIRCLES_SYSTEM =
  "You watch a coding agent at work. You are shown its last tool calls, oldest first, one a line: the tool, then its input. Answer with JSON only. stuck: true when the calls go round in circles — the same things tried again and again, or in other words, with nothing new learned and nothing changed — and false when they move forward, however slowly. why: one sentence on what keeps coming back, or on what moves.";
const CIRCLES_SCHEMA = { type: 'object', properties: { stuck: { type: 'boolean' }, why: { type: 'string', maxLength: 200 } }, required: ['stuck', 'why'], additionalProperties: false };

/** The beta under which one request summarizes the conversation server-side, in place of answering it. */
const COMPACT_BETA = 'compact-2026-09-04';
/** Where a job sheds its past rather than stop: the "act" band of the context gauge, where quality is already falling. */
const COMPACT_AT = 150_000;
/** Not again until this many responses after the last summary: a conversation at once too big again is not fixed by another. */
const COMPACT_GAP = 3;
/** What the summary is to keep, told to the summarizer in place of the server's own prompt. */
export const COMPACT_INSTRUCTIONS =
  'Write a hand-off for a model that will carry on this work with nothing else in front of it. Keep, exactly: the task as it was given and what must not change; ' +
  'every decision made and why; what was tried and set aside; what is done, what is in hand, what is blocked; the next step; the files, commands, names, numbers ' +
  'and error text that would be hard to find again; what the user said, close to their words; which checks were run and what they showed. Condense the reasoning to what it concluded.';
const RESUMED = (brief) => `The conversation before this point was summarized above to make room. Carry on from where the summary leaves it: what it says is done is done.${brief ? ` ${brief}` : ''}`;
/** The lines of what a job changed that ride after its summary: git's stat of the tracked files, then the new ones. */
const CHANGED_LINES = 20;

/**
 * The one compaction request: the same conversation, without the context edits (the API takes one or the other) and
 * without what only shapes a reply, asking for the summary instead of an answer. What comes back is sent first in every
 * later request, in place of everything it summarized.
 */
export function compactionParams(params, instructions = COMPACT_INSTRUCTIONS) {
  const { context_management: _edits, stop_sequences: _stops, ...rest } = params;
  return { ...rest, betas: [...new Set([...(params.betas ?? []), COMPACT_BETA])], compaction: { type: 'summarize', instructions } };
}

/** What a job's `state` says of its work, for the line after its summary; nothing when it has nothing to say or fails to. */
function recordedBy(compact) {
  try {
    return compact.state?.() ?? '';
  } catch {
    return '';
  }
}

/**
 * Old tool results are cleared server-side once the context is this big; never rewritten here, so the history stays append-only.
 * Rarely and in big chunks: each clear breaks the cache after the system prompt, and the whole conversation is written to it
 * again at the write price — a small clear that comes back every few requests costs more than the tokens it saves. The last
 * five tool uses stay: the model is working from them. What the user answered stays always: the chat's `ask` and a job's
 * (jobtools.mjs) go by the same name, and a result of either is never cleared.
 */
const CONTEXT_EDITS = [
  { type: 'clear_tool_uses_20250919', trigger: { type: 'input_tokens', value: 100_000 }, keep: { type: 'tool_uses', value: 5 }, clear_at_least: { type: 'input_tokens', value: 40_000 }, exclude_tools: [ASK_TOOL.name] },
];

/** What the API cleared before it answered, for the ledger row: how many tool uses, and how many tokens they held. */
function clearedBy(response) {
  const edits = (response.context_management?.applied_edits ?? []).filter((edit) => edit.cleared_tool_uses > 0);
  if (edits.length === 0) return '';
  const uses = edits.reduce((n, edit) => n + edit.cleared_tool_uses, 0);
  const tokens = edits.reduce((n, edit) => n + (edit.cleared_input_tokens ?? 0), 0);
  return ` cleared ${uses} tool use${uses === 1 ? '' : 's'} (${Math.round(tokens / 1000)}k)`;
}

const promptFile = (name) => readFileSync(join(REPO_ROOT, 'prompts', name), 'utf8').trim();
/**
 * A sub-agent works by the user's coding rules as the chat does: the Coding section of AGENTS.md, read from its one
 * home, without the lines that point at guides — a job is handed its guide in the brief.
 */
export function codingRules() {
  const agents = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8');
  const section = /^## Coding\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(agents)?.[1] ?? '';
  return section.split('\n').filter((l) => l.trim() && !/guides\//.test(l)).join('\n');
}
/** A job's standing instructions at a weight (src/weight.mjs): whole, or lean for a model that stands high — the same for a model every time, so its cache holds. */
export const systemPrompt = (weight = 'full') => [weighed(promptFile('agent.md'), 'prompts/agent.md', weight), `## How the user wants code changed\n${weighed(codingRules(), 'AGENTS.md', weight)}`].join('\n\n');

/**
 * How a model thinks: every model always does, and is asked to say in summary what it thought, so a turn that runs for
 * minutes is not silent on the screen — the thinking itself, and its price, are the same either way. `model` is kept
 * for a model that may one day take none.
 */
export const thinkingFor = (_model) => ({ type: 'adaptive', display: 'summarized' });

/**
 * Whether a model's declined replies are run again on another, server-side: sonnet, opus and fable — haiku's refusals have no
 * fallback, and no other model has been checked to take one. A request that goes on from one answered that way carries the
 * `fallback` block as it came, and is priced on the model that answered.
 */
const FALLS_BACK = new Set([MODEL_IDS.sonnet, MODEL_IDS.opus, MODEL_IDS.fable]);
const fallsBack = (model) => FALLS_BACK.has(modelId(model));

/** A request's fallback set as its model takes it: on, with its beta, or off. The request itself is changed. */
export function withFallback(params, model) {
  const betas = (params.betas ?? []).filter((b) => b !== FALLBACK_BETA);
  if (fallsBack(model)) {
    params.fallbacks = 'default';
    params.betas = [...betas, FALLBACK_BETA];
  } else {
    delete params.fallbacks;
    params.betas = betas;
  }
  return params;
}

/** The model a reply fell back to, when it did: the API answered on another model after the first declined. Null otherwise. */
const fellBackTo = (response) => response.content?.find((b) => b.type === 'fallback')?.to?.model ?? null;

/** The request for a conversation's first turn. */
export function paramsFor({ model, effort, tools, text, system }) {
  const params = {
    model: modelId(model),
    max_tokens: MAX_OUTPUT_TOKENS,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    tools,
    messages: text === undefined ? [] : [{ role: 'user', content: [{ type: 'text', text }] }],
    betas: BETAS,
    context_management: { edits: CONTEXT_EDITS },
  };
  // A Claude model that does not take this effort is asked at the nearest it takes below it (`effortOn`); Cursor's runner does its own.
  if (effort && effort !== 'none') {
    const wanted = laneOf(model) === 'cursor' ? effort : effortOn(model, effort);
    if (wanted !== null) params.output_config = { effort: wanted };
  }
  const thinking = thinkingFor(model);
  if (thinking) params.thinking = thinking;
  return withFallback(params, model);
}

/**
 * Tries a model once, as Discover does each model the API lists: the request a chat's first turn is — adaptive thinking, an
 * effort, the context edits — asking for one word. `{ ok: true }` when it answers; `{ ok: false, refused }` with the API's
 * reason when this credential may not use it (a 400, 403 or 404 — a Claude Code login is refused a model that needs a newer
 * Claude Code); `{ ok: false, error }` when the API could not be asked. What it cost is a ledger row. `send` stands in for
 * the API in tests.
 */
export async function tryClaudeModel(db, name, { send = sendToApi, now = () => new Date().toISOString() } = {}) {
  const params = { ...paramsFor({ model: name, effort: 'low', tools: [], system: 'Answer with one word.', text: 'Say ok.' }), max_tokens: 256 };
  try {
    const response = await send(params, {});
    logRun(db, { kind: 'discover', model: response.model ?? modelId(name), result: { ok: true, usage: usageOf(response.model ?? modelId(name), response.usage) }, note: 'tried by Discover', now: now() });
    return { ok: true };
  } catch (cause) {
    if ([400, 403, 404].includes(cause?.status)) return { ok: false, refused: String(cause.error?.error?.message ?? describeApiError(cause)).replace(/\s+/g, ' ').slice(0, 200) };
    return { ok: false, error: describeApiError(cause) };
  }
}

/**
 * The request for a job: tools by role — the web for the one that looks — the MCP tools behind them, effort by route, the brief as the one user turn.
 * With an `advisor` it may ask that model: the tool, the beta it is under, and the line that says when asking is worth it.
 */
export function jobParams({ job, text, system = systemPrompt(), mcp = [], advisor = null }) {
  const own = [...(job.agent === 'worker' ? [BASH_TOOL, EDITOR_TOOL] : [BASH_TOOL]), ...jobTools(job.agent), ...(job.agent === 'scout' ? WEB_TOOLS : []), ...(advisor ? [advisorTool(advisor)] : [])];
  const params = paramsFor({ model: job.model, effort: job.effort, tools: withMcp(own, mcp), text, system: advisor ? `${system}\n\n${advisorLine(advisor)}` : system });
  return advisor ? { ...params, betas: [...params.betas, ADVISOR_BETA] } : params;
}

/** A conversation's own tools with the MCP ones after them, behind the search tool that finds them; just its own when there are none. */
export const withMcp = (own, mcp) => (mcp.length > 0 ? [...own, TOOL_SEARCH, ...mcp] : own);
/** A system prompt with the line that names the MCP servers, when there are any to name. */
export const withServers = (system, registry, model) => (registry?.hasTools ? `${system}\n\n${registry.describe({ deferred: laneOf(model) !== 'openai' })}` : system);

/**
 * The first of two guards on a job taking its own work unverified: the command as written — `--accept` on a finish,
 * or clearing or setting the SUMO_JOB marker the second guard reads (reading code that names it is fine). `sumo job finish` refuses `--accept` under that marker
 * however the command was spelled. The chat's commands carry a marker of their own, SUMO_TOOL, under which `sumo` refuses what only the
 * user does — the allow list, the configuration, memory written as the user's word — and the same patterns hold it. All of this stops
 * mistakes, not a shell set on getting round them: the shell runs with the user's own access.
 */
// Each part is held to one command, and the marker to where a shell would set it, so a search through code that names
// them (`grep -rn "SUMO_JOB=" src`, `rg "job finish" && grep -- --accept`) is reading, not granting.
const MARKER = 'SUMO_(?:JOB|TOOL)';
/** Clearing or setting a marker, however a shell spells it. */
const MARKER_PATTERNS = [
  // Clearing the marker, however a shell spells it.
  `\\bunset\\b[^;&|\\n]*\\b${MARKER}\\b`,
  `\\benv\\b[^;&|\\n]*(?:\\s-u\\s*|\\s--unset=)["']?${MARKER}\\b`,
  `\\b(?:export\\s+-n|declare\\s+\\+x|typeset\\s+\\+x)\\b[^;&|\\n]*\\b${MARKER}\\b`,
  // Setting it where a command starts: after a separator, a keyword, sudo or eval, inside `sh -c "…"`, behind other assignments.
  // An assignment's value is read as a shell reads a word — an escaped character, a quoted string, or a plain character —
  // so a quote means one thing: where it could also be a character of its own, a long run of them was paired every way there is.
  // The same for sudo's flags: one that takes a value takes the next word only when that word is not a flag itself.
  `(?:^|[;&|(\`{!\\n]|\\$\\(|\\b(?:if|then|else|elif|do|while|until|time|eval|sudo(?:\\s+(?:-[ugCDhpRrTt]\\s+(?!-\\S)\\S+|-\\S+))*)\\s|\\b(?:ba|z|da|k)?sh\\b[^;&|\\n]*\\s-c\\s+["'])\\s*(?:[A-Za-z_]\\w*=(?:\\\\.|"(?:[^"\\\\]|\\\\.)*"|'[^']*'|[^\\s"'\\\\])*\\s+)*["']?${MARKER}=`,
  `\\b(?:export|env|declare|typeset|readonly|local)\\b[^;&|\\n]*?\\s["']?${MARKER}=`,
];
const TAMPERS = new RegExp(MARKER_PATTERNS.join('|'));
const SELF_GRANT = new RegExp([/\bjob\s+finish\b[^;&|\n]*--accept\b/.source, ...MARKER_PATTERNS].join('|'));
/** Whether a command, as written, takes its own work unverified or clears the marker that would stop it; a line continued with `\` is one line. */
export const grantsItself = (command) => SELF_GRANT.test(command.replace(/\\\n/g, ' '));
/** Whether a command, as written, clears or sets the marker that says it is the model's. */
export const tampersMarker = (command) => TAMPERS.test(command.replace(/\\\n/g, ' '));
export const TAMPER_REFUSED = 'Refused: the marker that says this shell is the model\'s is not yours to clear or set. What it holds back, the user does themselves.';
const SELF_GRANT_REFUSED = `Refused: work is never taken unverified on its author's word. ${ASK_TO_ACCEPT}`;

/**
 * How many requests apart a job is told where it stands against its limits — requests, money, time, context — so it paces
 * itself long before the warnings at 80%: a line after the tool results, as the plan is, never a change to what was sent before.
 */
const METER_EVERY = 10;
const METER = (line) => `Where this job stands against its limits, for pacing — nothing to answer: ${line}`;
/** A job's limits, said in its brief before its first request: what ends the run, and that it will be told how far along it is. */
const LIMITS = ({ usd, minutes, compacts }) =>
  `\n\n## Limits\nThis run is stopped at ${MAX_TURNS} requests${usd === null ? '' : `, $${usd.toFixed(2)}`}${minutes === null ? '' : `, ${minutes} minutes`} — whichever comes first${compacts ? ` — and its conversation is summarized past ${COMPACT_AT / 1000}k tokens` : ''}. Every ${METER_EVERY} requests a line says where you stand. Leave room to close with \`finish\`: a run stopped at a limit has reported nothing.`;

/** How many requests apart a job is shown its own plan again, and how. */
const PLAN_EVERY = 10;
const PLAN_AGAIN = (plan) => `Your plan, as your latest checklist note has it — when a step is done, note the list again with it ticked:\n${plan}`;

/** Said once to a job that ended its turn with the job still open: it finished the work but never said so. */
const UNCLOSED = 'You ended without closing the job. Call `finish` now — DONE or FAILED, with your report — or `ask` if you are blocked.';
/** The stops sumo itself makes of a run that is going nowhere. The job is still open after one, and nobody would know how it stands. */
const BRAKES = new Set(['loop', 'max_tokens', 'refusal', 'advisor', 'declined']);
/** Said once to a job a brake stopped: it gets these last requests to close itself, as one near its turn limit does. */
const BRAKED = (why) =>
  `Sumo ${why}. This run is over; it has ${CLOSING_TURNS} requests left, to close the job and nothing else: call \`finish\` now — FAILED, with where things stand and what remains; DONE only if the work is finished and verified — or \`ask\` if only the user can unblock it.`;
/** The call sumo makes for a worker before its first request: the baseline, taken in code instead of costing a turn. */
const BASELINE_FIRST = { type: 'tool_use', id: 'sumo_baseline', name: 'baseline', input: {} };

/**
 * A cache breakpoint rides on the last block of the last message that can carry one, so each turn reads everything
 * before it; the one the turn before left stays too, so what was written then is read for certain — the lookup behind a
 * breakpoint walks back some twenty blocks, and a turn of many calls can put the last one further off than that. Older
 * marks go: the API takes four, and the system prompt has one. An operator message at the tail is plain text with
 * nowhere to put a mark; the turn before it is marked.
 */
export function markTail(messages) {
  const marked = [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content) if (block.cache_control) marked.push(block);
  }
  const tail = messages.findLast((m) => Array.isArray(m.content) && m.content.length > 0)?.content.at(-1) ?? null;
  // A tail marked already (the turn is being sent again) keeps the mark before it too; a new tail keeps only the last one.
  const kept = marked.at(-1) === tail ? marked.slice(-2) : marked.slice(-1);
  for (const block of marked) if (!kept.includes(block)) delete block.cache_control;
  if (tail && !tail.cache_control) tail.cache_control = { type: 'ephemeral' };
}

export const textOf = (content) => content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();

/**
 * Who is listening to the bytes of the request being made: `{ heard, ended }`, set around one `sendToApi` and read by the
 * client's `fetch` below. The SDK drops the API's `ping` events before any listener of its own hears them, so the bytes are
 * the only place a quiet stream can be told from a dead one.
 */
const listening = new AsyncLocalStorage();
/** The client's `fetch`: the reply's body passed on untouched, each piece of it said to whoever listens, and its end. */
async function heardFetch(url, init) {
  const response = await fetch(url, init);
  const listener = listening.getStore();
  if (!listener || !response.body) return response;
  listener.heard();
  const body = response.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        listener.heard();
        controller.enqueue(chunk);
      },
      flush: () => listener.ended(),
    }),
  );
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** A reply that began and then sent nothing for `ms`: a failure of the connection, so the loop sends the request again (`retryable`). */
export const wentSilent = (ms) => new Anthropic.APIConnectionTimeoutError({ message: `the reply stopped arriving: nothing came for ${Math.round(ms / 1000)} s, not even the API's keep-alive` });

/** A conversation remembers each endpoint's address and credential reference, including after switching models. */
const endpointBindings = new WeakMap();

export function endpointBindingsOf(params) {
  return { ...endpointBindings.get(params) };
}

export function restoreEndpointBindings(params, bindings) {
  endpointBindings.set(params, Object.fromEntries(Object.entries(bindings ?? {}).map(([slug, identity]) => [slug, typeof identity === 'string' && /^[a-f0-9]{64}$/.test(identity) ? identity : null])));
}

export function assertEndpointBinding(db, model, bindings) {
  if (laneOf(model) !== 'openai') return;
  const spec = endpointSpec(model, db);
  if (!spec || !Object.hasOwn(bindings, spec.slug)) return;
  if (bindings[spec.slug] === null) throw new UsageError(`the saved conversation did not record the address or key of endpoint ${spec.slug} — start a new conversation or switch to a different endpoint or provider`);
  if (bindings[spec.slug] !== endpointIdentity(spec)) throw new UsageError(`the address or key of ${spec.name} changed during this conversation — start a new conversation or switch to a different endpoint or provider`);
}

export function boundEndpoint(db, params, owner = params) {
  if (laneOf(params.model) !== 'openai') return null;
  const off = offLine(db, params.model);
  if (off) throw new UsageError(off);
  const bindings = endpointBindingsOf(owner);
  assertEndpointBinding(db, params.model, bindings);
  const spec = endpointSpec(params.model);
  bindings[spec.slug] = endpointIdentity(spec);
  endpointBindings.set(owner, bindings);
  return spec;
}

/**
 * The default transport: streamed, so a long turn never trips the HTTP timeout; the text and the thinking said as they come,
 * and each block of the reply as it ends. The client sends nothing again by itself: the loop does, where the wait is
 * counted on the screen. A request nothing sends again — a summary, a hand-off — asks for the client's quiet `retries`.
 * A reply that has begun and then sends no byte for `idleMs` is dropped and fails as a connection does (`wentSilent`), for
 * the loop to send again; `onAlive` hears every piece that does arrive, the API's keep-alives included.
 */
export async function sendToApi(params, { onText, onThinking, onBlock, onAlive, signal, retries = 0, idleMs = STREAM_IDLE_MS, endpoint = null } = {}) {
  if (laneOf(params.model) === 'openai') {
    const spec = endpoint ?? endpointSpec(params.model);
    if (!spec) throw new UsageError(`${params.model} is no longer configured — add it under API endpoints in sumo config`);
    if (spec.ok === false) throw new UsageError(`${params.model} needs to be checked again in sumo config`);
    return sendOpenAI(params, spec, { onText, onThinking, onBlock, onAlive, signal, retries, idleMs, timeoutMs: REQUEST_TIMEOUT_MS });
  }
  // Endpoint reasoning cannot be replayed on the Messages API; a summary written through an endpoint is ordinary text there.
  if (params.messages.some((message) => Array.isArray(message.content) && message.content.some((block) => block.openai))) {
    params = { ...params, messages: params.messages.flatMap((message) => {
      if (!Array.isArray(message.content) || !message.content.some((block) => block.openai)) return [message];
      const content = message.content.filter((block) => !(block.type === 'thinking' && block.openai)).map((block) => block.type === 'compaction' && block.openai ? { type: 'text', text: block.content } : block);
      return content.length > 0 ? [{ ...message, content }] : [];
    }) };
  }
  const credential = resolveAnthropicCredential();
  const client = anthropicClient({ timeout: REQUEST_TIMEOUT_MS, maxRetries: retries, fetch: heardFetch }, credential);
  const silence = new AbortController();
  let timer = null;
  const listener = {
    heard() {
      onAlive?.();
      clearTimeout(timer);
      timer = setTimeout(() => silence.abort(), idleMs);
    },
    // A body that ended is not a silence: what follows it is the client's wait before a quiet retry, or nothing.
    ended: () => clearTimeout(timer),
  };
  try {
    return await listening.run(listener, () => {
      const stream = client.beta.messages.stream(authenticatedRequest(params, credential), { signal: signal ? AbortSignal.any([signal, silence.signal]) : silence.signal });
      if (onText) stream.on('text', onText);
      if (onThinking) stream.on('thinking', (delta, snapshot) => onThinking(delta, snapshot));
      if (onBlock) stream.on('contentBlock', onBlock);
      return stream.finalMessage();
    });
  } catch (cause) {
    // The user's stop wins: a turn they ended is interrupted, whatever the stream was doing.
    if (silence.signal.aborted && !signal?.aborted) throw wentSilent(idleMs);
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether a failed request may simply be sent again: the API or the connection gave way, not the request. An error the
 * API sent down an open stream has no status, only a type; a 4xx is the request's own fault, except being told to wait.
 */
export function retryable(cause) {
  if (isRetryableOpenAIError(cause)) return true;
  if (!(cause instanceof Anthropic.APIError) || cause instanceof Anthropic.APIUserAbortError) return false;
  if (cause instanceof Anthropic.APIConnectionError) return true;
  if (cause.status === undefined) return ['overloaded_error', 'api_error', 'rate_limit_error'].includes(cause.type ?? cause.error?.error?.type);
  return cause.status === 408 || cause.status === 409 || cause.status === 429 || cause.status >= 500;
}

/** How long to wait before the next try: what the API asked for, when it said; else doubling from the base, a quarter of jitter, under the cap. */
export function retryDelay(cause, attempt, { baseMs, capMs } = RETRY, random = Math.random) {
  const header = (name) => cause?.headers?.get?.(name) ?? null;
  const asked = header('retry-after-ms') !== null ? Number(header('retry-after-ms')) : header('retry-after') !== null ? Number(header('retry-after')) * 1000 : NaN;
  if (Number.isFinite(asked) && asked > 0 && asked <= capMs * 2) return Math.round(asked);
  return Math.round(Math.min(capMs, baseMs * 2 ** (attempt - 1)) * (0.75 + random() * 0.5));
}

/** What went wrong with a request, in one short line: the status and the API's own words, not the JSON they came in. */
/** The API's refusal of a conversation too big for the model to take whole: a 400 that says so. */
const overflowed = (cause) => cause?.status === 400 && /prompt is too long|context.length|context window|maximum context/i.test(describeFailure(cause));

export function describeFailure(cause) {
  if (cause instanceof Anthropic.APIError && (cause.error?.error?.message || cause.type)) {
    const type = cause.type ?? cause.error?.error?.type ?? null;
    return [cause.status, type, cause.error?.error?.message].filter(Boolean).join(' ');
  }
  return String(cause?.message ?? cause);
}

/** Waits `ms`, or until the signal says stop; true when it was the signal. */
const pause = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve(true);
    const stop = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve(false);
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });

/**
 * The most pictures the answers to a conversation's calls come to hold: a request takes a hundred in all, and the ones the
 * user pastes are theirs to send. A picture stays in the conversation, so one too many would be refused with every request after it.
 */
export const PICTURES_MAX = 80;
const isPicture = (block) => block?.type === 'image';
const picturesIn = (messages) =>
  messages.reduce((sum, m) => sum + (Array.isArray(m.content) ? m.content.reduce((n, b) => n + (isPicture(b) ? 1 : b.type === 'tool_result' && Array.isArray(b.content) ? b.content.filter(isPicture).length : 0), 0) : 0), 0);
const tooManyPictures = (held) => `\n(not shown after all: this conversation already holds ${held} pictures, and a request takes few more — say what you need from this one in words, or read it another way in the shell)`;
/** Said in place of a picture the API refused, in the answer it came with: never sent, so nothing of the conversation is changed by it. */
const pictureRefused = (why) => `(the API refused this picture, so it is not shown: ${why} — do not view it again as it is)`;

/**
 * Answers as they join the conversation: one whose tool had a picture to show (`pictures`, by call) carries it after its
 * words, as the API takes one inside an answer. Done last, so everything that reads or adds to an answer before reads words.
 */
export function withPictures(results, pictures, messages) {
  if (pictures.size === 0) return results;
  let held = picturesIn(messages);
  return results.map((r) => {
    const images = pictures.get(r.tool_use_id);
    pictures.delete(r.tool_use_id);
    if (!images || r.is_error || typeof r.content !== 'string') return r;
    if (held + images.length > PICTURES_MAX) return { ...r, content: `${r.content}${tooManyPictures(held)}` };
    held += images.length;
    return { ...r, content: [{ type: 'text', text: r.content }, ...images.map(({ mediaType, data }) => ({ type: 'image', source: { type: 'base64', media_type: mediaType, data } }))] };
  });
}

/**
 * The pictures of the last message's answers put into words, when a request was refused over one: true when there were any.
 * That message has never been accepted, so this edits nothing the model was told; without it the picture would fail every request to come.
 */
function withoutPictures(messages, why) {
  const last = messages.at(-1);
  if (last?.role !== 'user' || !Array.isArray(last.content)) return false;
  let taken = false;
  last.content = last.content.map((b) => {
    if (b.type !== 'tool_result' || !Array.isArray(b.content) || !b.content.some(isPicture)) return b;
    taken = true;
    return { ...b, content: b.content.map((c) => (isPicture(c) ? { type: 'text', text: pictureRefused(why) } : c)) };
  });
  return taken;
}

/** One tool call and its answer as one string, so a call made again with the same answer is seen to be the same. */
const sameAs = (call, result) => `${call.name}\n${JSON.stringify(call.input ?? {})}\n${result.content}`;
/**
 * How many times the last calls went round the same two to four calls, in the same order with the same input and the same
 * answers, when a round has just come to an end; null otherwise. A round whose answers change is work going on — a wait and a
 * look, again — and is not one. Nor is one call made again, or a shorter round twice: that is the repeat's to count.
 */
function roundOf(trail) {
  for (const size of ROUND_SIZES) {
    const round = trail.slice(-size);
    if (round.length < size || [1, 2].some((d) => d < size && size % d === 0 && round.every((key, i) => key === round[i % d]))) continue;
    let run = size;
    while (run < trail.length && trail.at(-1 - run) === trail.at(-1 - run + size)) run++;
    if (run >= 2 * size && run % size === 0) return { size, rounds: run / size };
  }
  return null;
}
/**
 * What the conversation holds after a reply: what its last pass read and wrote. A reply the API made in several passes —
 * the model asked the advisor, and went on — counts every pass at the top of its usage, and so the conversation more than once.
 */
function contextOf(model, usage) {
  const last = usageOf(model, usage?.iterations?.findLast((entry) => entry.type === 'message') ?? usage);
  return last.inputTokens + last.outputTokens;
}
const waitedAgain = (count) => `\n[sumo: the same answer ${count} times in a row. If you are waiting on something, wait longer in one call — a longer \`sleep\` before you look — rather than look again at once; at ${WAIT_STOP_AT} the run is stopped.]`;
const repeated = (count) => `\n[sumo: this is the same call with the same answer, ${count} times in a row — doing it again changes nothing. Do something else, or stop and say what blocks you.]`;
const roundAgain = ({ size, rounds }) => `\n[sumo: these ${size} calls, with the same input and the same answers in the same order, ${rounds} times in a row — going round them again changes nothing. Do something else, or stop and say what blocks you.]`;
const editedOften = (path, count) => `\n[sumo: this is change ${count} to ${path} in this run — step back: view the whole region you are changing, then make it right in one edit.]`;
const errorAgain = (count, line) => `\n[sumo: this error has come back ${count} times in this run: "${line.slice(0, 200)}" — step back and find its cause rather than trying another variation.]`;
const inCircles = (count, why) => `\n[sumo: your last ${count} calls look to be going round in circles: ${why.slice(0, 200)} — step back and find what blocks you, or stop and say so.]`;

/** The first line of a command's output that reads as an error, as it came and with what changes from one try to the next taken out; null when none does. */
function errorOf(output) {
  const line = String(output).split('\n').find((l) => ERROR_LINE.test(l))?.trim();
  if (!line) return null;
  return { line, key: line.replace(ABSOLUTE_PATH, '<path>').replace(HEX_ID, '<id>').replace(/\d+/g, 'N').replace(/\s+/g, ' ') };
}

/** What `promise` comes to, or null when it fails, takes longer than `ms`, or the user says stop first; no timer is left behind either way. */
function within(promise, ms, signal) {
  return new Promise((resolve) => {
    const done = (value) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', skip);
      resolve(value);
    };
    const skip = () => done(null);
    const timer = setTimeout(skip, ms);
    signal?.addEventListener('abort', skip, { once: true });
    if (signal?.aborted) skip();
    promise.then(done, skip);
  });
}

/** What an inbox hands over, as blocks: the user's words — or, as `{ event }`, something that happened and is nobody's words: said as it is. */
export const heardFrom = (inbox) => (inbox?.() ?? []).map((said) => ({ type: 'text', text: typeof said === 'string' ? `The user says, while you work: ${said}` : said.event }));

/**
 * What a conversation's tool results are watched for, on Claude (`converse`) and on Cursor (src/cursor.mjs) alike. `mark` takes a
 * round of calls and their results (tool_result blocks), adds to a result what the model is told of it — the same call again and
 * again, a round gone round, a file changed too often, an error come back — and says whether to stop: going round, or declined
 * too often. `circles` puts the last calls to the sorting model every so many requests; `notes` are said after the results — near
 * the budget, near the time limit, near the turn limit (at that request, or with `past`, at the first one past it); `reminder` is
 * the caller's plan; `outOfTurns`, the turn limit. With a `meter` — `{ every, say }` — what `say()` answers is among the notes
 * every so many requests, once a request: where a job stands against its limits.
 */
export function roundWatch({ ctx = null, budget = null, clock = null, circling = null, remind = null, meter = null, now }) {
  /** The last call made and answered, and how many times in a row it has been exactly that. */
  const repeat = { key: null, count: 0 };
  /** The last calls made, by name and input, to find a round in; and how many times the editor changed each file. */
  const trail = [];
  /** Beside each of them, whether it was a wait. */
  const waited = [];
  const edited = new Map();
  /** How many times each error has come back from a failed command, and the last calls made, as the sorting model is shown them. */
  const errors = new Map();
  const recent = [];
  let declined = 0;
  let toldLast = false;
  /** The request the meter was last said at: on Cursor the notes are asked for with every call, and it is said once a request. */
  let meteredAt = 0;
  // How long a job has run, from the start of its run.
  const ranMs = () => Date.parse(now()) - clock.from;
  return {
    get toldLast() {
      return toldLast;
    },
    mark(calls, results) {
      // A call made again and again with the same answer is going nowhere: the model is told so, and then stopped. So is a round of
      // a few calls gone round with the same answers. A file changed again and again is said once, and the run goes on; so is the
      // same error back from failed commands, try after try, whatever else the commands did.
      let looping = false;
      let waiting = false;
      for (const [i, call] of calls.entries()) {
        // Kept as a digest: forty rounds of answers are not held whole to be compared.
        const key = digest(sameAs(call, results[i]));
        const error = call.name === BASH_TOOL.name && results[i].is_error ? errorOf(results[i].content) : null;
        const waits = call.name === BASH_TOOL.name && (WAITS.test(String(call.input?.command ?? '')) || readsLog(String(call.input?.command ?? ''), ctx));
        repeat.count = key === repeat.key ? repeat.count + 1 : 1;
        repeat.key = key;
        if (repeat.count >= (waits ? WAIT_STOP_AT : REPEAT_STOP_AT)) [looping, waiting] = [true, waits];
        else if (waits ? repeat.count === REPEAT_NUDGE_AT || repeat.count % 10 === 0 : repeat.count >= REPEAT_NUDGE_AT) results[i] = { ...results[i], content: `${results[i].content}${waits ? waitedAgain(repeat.count) : repeated(repeat.count)}` };
        trail.push(key);
        waited.push(waits);
        if (trail.length > TRAIL_LENGTH) [trail, waited].forEach((kept) => kept.shift());
        const round = roundOf(trail);
        // A round with a wait in it — sleep, then look — is a wait too.
        const patient = round !== null && waited.slice(-round.size).some(Boolean);
        if (round && round.rounds >= (patient ? WAIT_STOP_AT : REPEAT_STOP_AT)) [looping, waiting] = [true, patient];
        else if (round && (patient ? round.rounds === REPEAT_NUDGE_AT || round.rounds % 10 === 0 : round.rounds >= REPEAT_NUDGE_AT)) results[i] = { ...results[i], content: `${results[i].content}${patient ? waitedAgain(round.rounds) : roundAgain(round)}` };
        if (call.name === EDITOR_TOOL.name && CHANGES.includes(call.input?.command) && !results[i].is_error) {
          const path = resolve(ctx?.cwd ?? '', String(call.input.path));
          const count = (edited.get(path) ?? 0) + 1;
          edited.set(path, count);
          if (count === EDITS_NOTE_AFTER + 1) results[i] = { ...results[i], content: `${results[i].content}${editedOften(path, count)}` };
        }
        if (error) {
          const count = (errors.get(error.key) ?? 0) + 1;
          errors.set(error.key, count);
          if (count === ERROR_NOTE_AT) results[i] = { ...results[i], content: `${results[i].content}${errorAgain(count, error.line)}` };
        }
        if (circling) {
          recent.push(`${call.name} ${JSON.stringify(call.input ?? {})}`.slice(0, circling.chars));
          if (recent.length > circling.calls) recent.shift();
        }
      }
      // A model the user has said no to, again and again: each no is final, and three of them end the conversation.
      declined += results.filter((r) => r.content === DECLINED).length;
      return { looping, waiting, declined: declined >= DECLINE_STOP_AT };
    },
    // Every so many requests a job's last calls are put to the sorting model — never for longer than its cap; a yes rides on the last answer, with why.
    async circles(turns, results, signal) {
      // Not at none: the Cursor lane counts a request when it ends, and its first results come while the count is still 0.
      if (circling && turns > 0 && turns % circling.every === 0 && recent.length > 0) {
        const why = await within(Promise.resolve().then(() => circling.ask([...recent], signal)), circling.ms, signal);
        if (typeof why === 'string' && why.trim()) results[results.length - 1] = { ...results.at(-1), content: `${results.at(-1).content}${inCircles(recent.length, why.trim())}` };
      }
    },
    notes(turns, spent, { past = false } = {}) {
      const low = budget !== null && !budget.warned && spent() >= budget.usd * BUDGET_WARN_AT ? [{ type: 'text', text: BUDGET_LOW(spent(), budget.usd) }] : [];
      if (low.length > 0) budget.warned = true;
      const late = clock !== null && !clock.warned && ranMs() >= clock.ms * TIME_WARN_AT ? [{ type: 'text', text: TIME_LOW(ranMs(), clock.ms) }] : [];
      if (late.length > 0) clock.warned = true;
      const at = MAX_TURNS - CLOSING_TURNS;
      const last = !toldLast && (past ? turns >= at : turns === at) ? [{ type: 'text', text: LAST_TURN }] : [];
      if (last.length > 0) toldLast = true;
      const stands = meter !== null && turns > 0 && turns % meter.every === 0 && turns !== meteredAt ? [{ type: 'text', text: METER(meter.say()) }] : [];
      if (stands.length > 0) meteredAt = turns;
      return [...stands, ...low, ...late, ...last];
    },
    // What the caller keeps in the model's view — a job's plan, from runJob — goes last with the results, when it has something to say.
    reminder: (turns) => remind?.(turns),
    outOfTurns: (turns) => turns >= MAX_TURNS,
  };
}

/**
 * Runs one conversation from its current messages until the model stops
 * calling tools. `send` is the transport (canned in tests); `beforeTool` may
 * refuse a call or answer it itself, which is how the workflow gate and the
 * chat's `delegate` work; the calls `concurrent` picks run at the same time. Totals and the stop reason come back; the
 * messages are mutated in place, so a chat can keep going from them. `signal`
 * is the user saying stop: the request is dropped, a running command is
 * killed, and every tool call still gets a result, so the history stays one
 * the API takes. `inbox` hands over what the user said to this conversation
 * while it worked: it is read with the next request, behind the tool results,
 * and a conversation about to end is given one more request to answer it.
 * `onOutput` is handed what a shell command prints, as it prints it.
 * `budget` is a job's cap in dollars — `usd`, what an earlier run of the
 * same job `spent`, and whether it was `warned`: told once near it, and
 * nothing more is sent once it is reached. The chat has none. `clock` is a
 * job's limit in time the same way — `ms`, the run's start `from` by the
 * conversation's own `now`, and `warned`. `circling` is a job's look, every
 * `every` requests, at whether its last calls go round in circles: `ask` is
 * handed them and answers why, or null. `remind` is asked, with the request
 * count, at each round of tool results, for a text to say after them — or nothing.
 * `toldLast` comes back true when the conversation was told it had three requests left.
 * `closed` is asked after each round of tool calls whether what the conversation
 * was for is over — a job that closed itself — and nothing more is sent once it
 * is: the stop is `closed`. `maxTurns` is how many requests this run may make.
 * With `resumeCut`, a reply cut off at the output limit inside a tool call is told
 * so and the conversation goes on, once — a job has nobody there to say "go on".
 * `onRequest` hears each request as it is sent — its number, again on every try —
 * and `onAlive` every piece of a reply as it arrives: what a job's pulse is kept by.
 * `meter` — `{ every, say }` — is a job's line on where it stands against its limits,
 * said with the tool results every so many requests (`roundWatch`).
 */
export async function converse(db, params, { send = sendToApi, ctx, ledger, beforeTool = null, concurrent = null, onText = null, onThinking = null, onTool = null, onOutput = null, onResult = null, onTurn = null, onRequest = null, onAlive = null, onRetry = null, onCompact = null, inbox = null, signal = null, retry = RETRY, compact = null, budget = null, clock = null, circling = null, remind = null, meter = null, closed = null, maxTurns = MAX_TURNS, resumeCut = false, now = () => new Date().toISOString() }) {
  const totals = { inputTokens: 0, outputTokens: 0, costUsd: 0, toolCalls: 0, contextTokens: 0 };
  let turns = 0;
  let stop = 'max_turns';
  /** Whether a reply was already cut off inside a tool call and the conversation went on: once a run. */
  let cutShort = false;
  // The pictures a round's calls viewed, by call, until their answers join the conversation.
  const pictures = new Map();
  /** What the API said with a refusal: the category, when it gave one. */
  let stopDetail = null;
  let text = '';
  let compactedAt = -Infinity;
  /** Whether the conversation was summarized because the model would no longer take it whole: once a run. */
  let shedForLength = false;
  let toldLast = false;
  // The ledger names the model that answered: with a fallback that is not always the one asked for.
  const log = (result, note, model = params.model) => logRun(db, { kind: ledger.kind, model, result, note, now: now(), jobId: ledger.jobId ?? null, sessionId: ledger.sessionId ?? null });
  const heard = () => heardFrom(inbox);
  const failedRequest = (cause) => {
    const usage = usageOf(params.model, cause?.usage ?? null);
    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
    totals.costUsd += usage.costUsd;
    return { ok: false, usage };
  };
  const interrupted = (result = { ok: false, usage: usageOf(params.model, null) }) => {
    if (result) log(result, `turn ${turns}: interrupted`);
    return { turns, stop: 'interrupted', error: null, text, totals, toldLast };
  };
  const watch = roundWatch({ ctx, budget, clock, circling, remind, meter, now });
  // What a job has spent, over this run and the one before it.
  const costSoFar = () => (budget?.spent ?? 0) + totals.costUsd;
  const overBudget = () => budget !== null && costSoFar() >= budget.usd;
  // How long a job has run, from the start of its run.
  const ranMs = () => Date.parse(now()) - clock.from;
  const overTime = () => clock !== null && ranMs() >= clock.ms;
  // A search, a fetch or a question to the advisor runs on the API's side, inside the request: its call and what came back are blocks of
  // the reply. Each is said as any call and its answer are — as it streams, or from the whole reply when nothing streamed — and once: a
  // paused turn's answer comes with the next reply. One the request ended on is answered here, so nothing is left running on the screen.
  const hosted = { said: new Set(), open: new Map() };
  // Whom this conversation may ask, how many times it has, and whether it was told that is enough.
  const advisor = { name: advisorIn(params.tools), asked: 0, told: false };
  const onBlock = (block) => {
    if ((isWebCall(block) || isAdvisorCall(block)) && !hosted.said.has(block.id)) {
      hosted.said.add(block.id);
      if (isAdvisorCall(block)) advisor.asked++;
      // The advisor's call names nobody: the screen is given who was asked, on a copy — the block itself goes back as it came.
      const call = isAdvisorCall(block) ? { ...block, input: { asked: advisor.name } } : block;
      hosted.open.set(block.id, call);
      totals.toolCalls++;
      onTool?.(call);
    } else if ((isWebResult(block) || isAdvisorResult(block)) && hosted.open.has(block.tool_use_id)) {
      const call = hosted.open.get(block.tool_use_id);
      hosted.open.delete(block.tool_use_id);
      onResult?.(call, isWebResult(block) ? webResult(block) : advisorResult(block));
    }
  };
  const endHosted = () => {
    for (const call of hosted.open.values()) onResult?.(call, { content: 'not finished: the request ended first', isError: true });
    hosted.open.clear();
  };
  /**
   * The conversation so far summarized server-side, and the run gone on from the summary. A summary that cannot be had
   * costs nothing but its request: the run goes on as it was. True when the summary stands in place of the history;
   * 'interrupted' when the user stopped it.
   */
  async function shed() {
    compactedAt = turns;
    try {
      const summary = await send(compactionParams(params, compact.instructions), { signal, retries: QUIET_RETRIES, endpoint: boundEndpoint(db, params) });
      const block = summary.content.find((b) => b.type === 'compaction' && b.content);
      const by = summary.model ?? params.model;
      const spent = usageOf(by, summary.usage);
      totals.inputTokens += spent.inputTokens;
      totals.outputTokens += spent.outputTokens;
      totals.costUsd += costOf(by, summary.usage ?? {});
      log({ ok: Boolean(block), usage: spent }, `turn ${turns} compaction${block ? '' : ': no summary came back'}`, by);
      if (!block) return false;
      ledger.cleared = true;
      // A job's own record of its work rides after the line, from code and not from the summary; whatever cannot be read is left out.
      params.messages = [{ role: 'assistant', content: summary.content }, { role: 'user', content: [{ type: 'text', text: [RESUMED(compact.brief), recordedBy(compact)].filter(Boolean).join('\n\n') }] }];
      onCompact?.({ turns, before: totals.contextTokens, summary: block.content });
      return true;
    } catch (cause) {
      const result = failedRequest(cause);
      log(result, `turn ${turns} compaction: ${signal?.aborted ? 'interrupted' : describeFailure(cause).slice(0, 200)}`);
      if (signal?.aborted) return 'interrupted';
      return false;
    }
  }

  while (turns < maxTurns) {
    if (signal?.aborted) return interrupted();
    // A job that has spent its budget sends nothing more: the last round it made is answered, and the run ends there.
    if (overBudget()) {
      stop = 'budget';
      break;
    }
    // So does one that has run its time.
    if (overTime()) {
      stop = 'time';
      break;
    }
    turns++;
    markTail(params.messages);
    let response;
    // The same request, sent again while the API or the connection is the trouble; nothing of a failed try is kept.
    for (let attempt = 0; ; ) {
      if (overBudget()) return { turns, stop: 'budget', error: null, text, totals, toldLast };
      if (overTime()) return { turns, stop: 'time', error: null, text, totals, toldLast };
      onRequest?.(turns);
      try {
        registerDbCredentials(db);
        response = await send(params, { onText, onThinking, onBlock, onAlive, signal, endpoint: boundEndpoint(db, params) });
        break;
      } catch (cause) {
        endHosted();
        const result = failedRequest(cause);
        if (signal?.aborted) return interrupted(result);
        const why = describeFailure(cause).slice(0, 200);
        if (overBudget()) {
          log(result, `turn ${turns}: ${why} — budget reached`);
          return { turns, stop: 'budget', error: null, text, totals, toldLast };
        }
        if (attempt < retry.limit && retryable(cause)) {
          attempt++;
          const delayMs = retryDelay(cause, attempt, retry);
          log(result, `turn ${turns}: try ${attempt} of ${retry.limit} again in ${delayMs} ms — ${why}`);
          onRetry?.({ attempt, limit: retry.limit, delayMs, reason: why });
          if (await pause(delayMs, signal)) return interrupted(null);
          continue;
        }
        // Refused over a picture a call just viewed (cut short, or of a kind it will not read): sent again with that said in its place.
        // Once at most for a round: the pictures are gone from it after this.
        if (cause?.status === 400 && /image/i.test(why) && withoutPictures(params.messages, why)) {
          log(result, `turn ${turns}: ${why} — sent again without the picture`);
          markTail(params.messages);
          continue;
        }
        // A conversation the model no longer takes whole is summarized, once, and sent again from the summary; refused again, the run ends as any error ends it.
        if (compact && overflowed(cause) && !shedForLength) {
          shedForLength = true;
          log(result, `turn ${turns}: ${why} — summarizing to go on`);
          const shedding = await shed();
          if (shedding === 'interrupted') return interrupted(null);
          if (shedding) {
            markTail(params.messages);
            continue;
          }
        } else log(result, `turn ${turns}: ${why}`);
        return { turns, stop: 'error', error: describeFailure(cause).slice(0, 300), status: cause.status ?? null, text, totals, toldLast };
      }
    }
    const served = response.model ?? params.model;
    const usage = usageOf(served, response.usage);
    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
    totals.costUsd += costOf(served, response.usage ?? {});
    totals.contextTokens = contextOf(served, response.usage);
    log({ ok: true, usage }, `turn ${turns} ${response.stop_reason}${clearedBy(response)}${fellBackTo(response) ? ` fell back from ${params.model}` : ''}`, served);
    // Why this request wrote its context again, if it did, on its row: the API clearing tool uses before it answered is one reason.
    noteRewrite(db, ledger, { at: Date.parse(now()), model: served, prefix: prefixOf(params), usage, cleared: clearedBy(response) !== '' });
    // What the advisor read and wrote is not in the reply's own count: it is paid at the advisor's price, and has a row under its name.
    for (const run of advisorRuns(response.usage)) {
      const spent = usageOf(run.model, run);
      totals.inputTokens += spent.inputTokens;
      totals.outputTokens += spent.outputTokens;
      totals.costUsd += spent.costUsd;
      log({ ok: true, usage: spent }, `turn ${turns} advisor`, run.model);
    }

    // A refused reply is not kept: what streamed before the refusal is not an answer, and its calls were never made. Why, when the
    // API says — the category the classifiers put it in — is said with the stop.
    const refused = response.stop_reason === 'refusal';
    if (refused) stopDetail = response.stop_details?.category ?? null;
    // A reply with nothing in it is not kept either: the API refuses an empty message once anything follows it.
    if (response.content.length > 0 && !refused) params.messages.push({ role: 'assistant', content: response.content });
    if (!refused) text = textOf(response.content) || text;
    for (const block of response.content) onBlock(block);
    onTurn?.(response, totals);
    if (overTime()) {
      stop = 'time';
      break;
    }
    // The API paused a long turn of its own accord: the reply so far is kept, and the turn simply goes on.
    if (response.stop_reason === 'pause_turn') continue;
    if (response.stop_reason === 'end_turn') {
      const said = heard();
      if (said.length > 0) {
        params.messages.push({ role: 'user', content: said });
        continue;
      }
    }
    const calls = refused ? [] : response.content.filter((b) => b.type === 'tool_use');
    if (response.stop_reason !== 'tool_use') {
      // A reply cut off inside a tool call still carries the call; it is not run, and it is answered like any other.
      const unrun = calls.map((call) => ({ type: 'tool_result', tool_use_id: call.id, content: CUT_OFF, is_error: true }));
      // Cut off at the output limit, the model is told so and makes the call again, smaller — once: a second cut ends the run as the first used to.
      if (resumeCut && calls.length > 0 && response.stop_reason === 'max_tokens' && !cutShort) {
        cutShort = true;
        params.messages.push({ role: 'user', content: [...unrun, { type: 'text', text: CUT_SHORT }] });
        continue;
      }
      if (calls.length > 0) params.messages.push({ role: 'user', content: unrun });
      stop = response.stop_reason;
      break;
    }

    totals.toolCalls += calls.length;
    const answer = async (call) => {
      registerDbCredentials(db);
      if (overTime()) return { type: 'tool_result', tool_use_id: call.id, content: 'not run: the job reached its time limit', is_error: true };
      if (signal?.aborted) return { type: 'tool_result', tool_use_id: call.id, content: 'not run: interrupted by the user', is_error: true };
      // A call that follows `finish` or `ask` in the same reply: the job closed with the call before it, and an edit made now
      // would change the tree a DONE was just verified on, or go on working while the user is asked.
      if (closed?.()) return { type: 'tool_result', tool_use_id: call.id, content: 'not run: the job is closed — nothing runs after the `finish` or `ask` that closed it', is_error: true };
      onTool?.(call);
      let out;
      try {
        out = (await beforeTool?.(call)) ?? (isMcpTool(call.name) ? await runMcpTool(call, { signal, spill: ctx?.spill }) : await runTool(call, ctx, { signal, onOutput: onOutput && ((chunk) => onOutput(call, chunk)) }));
      } catch (cause) {
        // A call that is not answered makes the next request invalid; a failure is an answer.
        out = { content: `the tool failed: ${cause.message}`, isError: true };
      }
      // A picture's bytes are the conversation's alone: whoever draws or keeps the answer is handed its words.
      const { images = null, ...told } = out;
      onResult?.(call, images ? told : out);
      if (images?.length > 0) pictures.set(call.id, images);
      return { type: 'tool_result', tool_use_id: call.id, content: out.content, is_error: Boolean(out.isError) };
    };
    // Calls that may overlap (delegated jobs) all start now; the rest run one at a time, in order, beside them.
    const started = new Map(calls.filter((call) => concurrent?.(call)).map((call) => [call.id, answer(call)]));
    const pending = [];
    for (const call of calls) pending.push(started.get(call.id) ?? (await answer(call)));
    const results = await Promise.all(pending);
    // A picture a call viewed joins its answer where the answer joins the conversation.
    const joined = () => withPictures(results, pictures, params.messages);
    if (signal?.aborted) {
      params.messages.push({ role: 'user', content: joined() });
      stop = 'interrupted';
      break;
    }
    // What the conversation was for is over — a job closed itself with `finish`, or stopped on a question with `ask`: nothing more is
    // sent. A request more would only buy the model's goodbye, and after `ask` it went on working while the user was still being asked.
    if (closed?.()) {
      params.messages.push({ role: 'user', content: joined() });
      stop = 'closed';
      break;
    }
    // The advisor asked again and again is the same, and its tool cannot be taken away: the model is told so once, and then stopped.
    const marked = watch.mark(calls, results);
    if (marked.looping || advisor.asked >= ADVISOR_STOP_AT || marked.declined) {
      params.messages.push({ role: 'user', content: joined() });
      stop = marked.looping ? 'loop' : marked.declined ? 'declined' : 'advisor';
      if (marked.looping && marked.waiting) stopDetail = 'waiting';
      break;
    }
    await watch.circles(turns, results, signal);
    const enough = advisor.asked >= ADVISOR_SPENT_AT && !advisor.told ? [{ type: 'text', text: ADVISOR_SPENT }] : [];
    if (enough.length > 0) advisor.told = true;
    const notes = watch.notes(turns, costSoFar);
    if (watch.toldLast) toldLast = true;
    params.messages.push({ role: 'user', content: [...joined(), ...heard(), ...enough, ...notes] });

    // What the caller keeps in the model's view — a job's plan, from runJob — goes last with these results, when it has something to say.
    const reminder = watch.reminder(turns);
    if (reminder) params.messages.at(-1).content.push({ type: 'text', text: reminder });

    // Past the band where the work must either stop or shed its past: the conversation so far is summarized server-side, here, at the
    // end of a tool round, and goes on from the summary. A summary that cannot be had costs nothing but its request: the run goes on as it was.
    if (compact && !overBudget() && !overTime() && totals.contextTokens >= compact.at && turns - compactedAt >= COMPACT_GAP) {
      if ((await shed()) === 'interrupted') return interrupted(null);
    }
  }

  endHosted();
  return { turns, stop, stopDetail, error: null, text, totals, toldLast };
}

/**
 * The tool context for work inside one project: its directory, the jail around it, an environment without the secrets,
 * where the whole of a command's output goes when the model is shown only its ends — the job's own folder, or the logs —
 * and whether its shell runs in the OS sandbox, and reaches past this machine there. A job given a worktree of its own (`tree`)
 * works there and only there: the project's own files belong to another worker.
 */
export function contextFor(project, { jobId = null, sandbox = true, network = true, tree = null } = {}) {
  // Every command is marked as the model's, and a job's as its own: what only the user may do — change the allow list or the
  // configuration, take work unverified, write memory as if they had said it — is refused where it is read, however it was spelled.
  const env = { ...childEnv(), SUMO_TOOL: '1', ...(jobId === null ? {} : { SUMO_JOB: String(jobId) }) };
  const spill = jobId === null ? join(paths().logs, 'output') : join(paths().jobs, String(jobId), 'output');
  // Where outputs are kept is tidied as a process first learns of it: what a closed job left there is a week old some day, and nothing else comes by.
  sweepKept();
  const root = tree ?? project.path;
  return { cwd: root, roots: [root, ...(jobId === null ? [] : [join(paths().jobs, String(jobId))])], env, spill, sandbox, network };
}

/**
 * The user's switches for the model's shell, read once a process and kept. The database stays writable from that shell —
 * the sumo commands the model runs write it — so a model could change them there: a change takes effect at the next
 * start, never in the session that is running — nor in the jobs a chat already open starts, which run in its process.
 */
let shellSwitches = null;
const shellSwitch = (db, key) => {
  shellSwitches ??= Object.fromEntries(['shell.sandbox', 'shell.network'].map((k) => [k, getMeta(db, `config.${k}`) ?? CONFIG_DEFAULTS[k]]));
  return shellSwitches[key];
};

/** Whether the model's shell runs in the OS sandbox: on, unless the user turned it off. */
export const sandboxOn = (db) => shellSwitch(db, 'shell.sandbox') !== 'off';
/** Whether the sandboxed shell reaches past this machine: on, unless the user turned it off. */
export const networkOn = (db) => shellSwitch(db, 'shell.network') !== 'off';

/**
 * Runs a job to the end of its conversation. Returns what happened, never
 * throws for anything the model did; a job that is not open is refused up front.
 * The job closes itself with its `finish` tool; one that stops with the job
 * still open is told so once.
 * `onStart` is told the job once it is known to be runnable; the other
 * callbacks and `inbox` are the conversation's own, for a caller that watches.
 * What `sumo job tell` left on disk is read with the caller's inbox, so a job
 * can be spoken to from any shell wherever it runs. `approve` is how an MCP
 * call not on the allow list reaches the user; without one, such a call is
 * refused with the way to allow it. It also puts a command the sandbox kept
 * from writing to them, for one run outside it. What the job left running in
 * the background ends with it, before anything is settled. A job that closed has its worktree, if it
 * was given one, settled before the run returns (`settle`, src/jobs.mjs): what
 * became of it is in `settled`, and in the report.
 * While it runs, what it is doing is kept where every reader finds it (`beat`,
 * `stateOf`, src/jobs.mjs), and a run that shows no sign of life is marked
 * stalled, written to the ledger, and said to `onStall` — once; `onRevive`
 * hears it show life again. `stall` is how that is looked at, for tests: `{ lookMs, sleptMs }`.
 */
export async function runJob(db, id, { send = sendToApi, cursorSdk = null, now, signal = null, onStart = null, onTool = null, onResult = null, onTurn = null, onThinking = null, onRetry = null, onCompact = null, onStall = null, onRevive = null, stall = {}, inbox = null, approve = null } = {}) {
  const job = getJob(db, id);
  if (job.status !== 'running' && job.status !== 'needs_input') throw new UsageError(`j${id} is ${job.status} — only a running job can be run`);
  // Queued behind other jobs, it has no brief and no start yet: it is started first (`startQueued`, src/jobs.mjs), never run as it is.
  if (job.queued) throw new UsageError(`j${id} is queued — it starts once the jobs it waits for have closed DONE: sumo job show ${id}`);
  if (!job.model) throw new UsageError(`j${id} has no route — it was created before routing existed; create it again`);
  // A model a later Discover no longer lists is refused as one switched off is, with the way out.
  const off = job.model && switched(db, modelName(job.model)) ? offLine(db, modelName(job.model), 'abandon it and create it again') : null;
  if (off) throw new UsageError(`j${id} cannot run: ${off}`);
  if (laneOf(job.model) === 'openai' && !supportsTools(job.model)) throw new UsageError(`j${id} cannot run: ${job.model} does not support tool calls — choose a model that can run jobs`);
  const bindings = jobEndpointBindings(db, job);
  const project = getProject(db, job.project);
  const tree = treeOf(db, id);
  if (tree && !existsSync(tree.path)) throw new UsageError(`j${id}'s worktree, ${tree.path}, no longer exists — abandon it and create it again`);
  // A start that died before its brief was written left a job with nothing to tell it what to do: it is not run on nothing.
  if (!hasBrief(id)) throw new UsageError(`j${id} has no brief — its start was cut off before one was written, and there is nothing to run it on. Abandon it and delegate the work again (the job tool, action abandon; from a terminal: sumo job abandon ${id})`);
  // Whom this job may ask, by the setting and the switches as they are now: the next model up that is on, or nobody.
  const advisor = laneOf(job.model) === 'claude' && (getMeta(db, 'config.jobs.advisor') ?? CONFIG_DEFAULTS['jobs.advisor']) === 'on' ? advisorOf(job.model, usableModels(db)) : null;
  // What this job may spend, by the setting as it is now; shared by both runs, so the second goes on from what the first spent.
  const usd = jobBudget(db);
  const budget = usd === null ? null : { usd, spent: 0, warned: false };
  // How long it may run, the same way: from the start of this run, which both of its conversations share. A job run again — resumed
  // with an answer, say — counts from its own start, as its budget does: nothing of an earlier `sumo job run` is carried over.
  const minutes = jobMinutes(db);
  const clock = minutes === null ? null : { ms: minutes * 60_000, from: Date.parse(now?.() ?? new Date().toISOString()), warned: false };
  const lock = tx(db, () => takeRunLock(id));
  const heard = () => [...(inbox?.() ?? []), ...takeInbox(id)];
  /** What the run is doing right now and where it stands against its limits, for every reader; made as the run begins, below. */
  let pulse = null;
  // Whoever is there is asked with the job named, and while they are, the job waits on them and on nothing else: never a stall.
  const asks =
    approve &&
    (async (ask) => {
      pulse?.asking(`${ask.server} · ${ask.tool}`);
      try {
        return await approve({ ...ask, job: id });
      } finally {
        pulse?.asked();
      }
    });
  // A command the sandbox blocked is put to the user with the job named, as its MCP calls are; its background commands are its own to end.
  const ctx = { ...contextFor(project, { jobId: id, sandbox: sandboxOn(db), network: networkOn(db), tree: tree?.path }), approve: asks, opened: new Set(), background: new Set() };
  // The workflow gate holds a job's commands as it holds the chat's: once per session for this job, which has a context of its own,
  // and with the job's own project in scope whether or not its card came up in the session.
  // A call on Cursor is handed its run's own signal, which also ends when that run does; on Claude, the job's.
  const gate = (call, { signal: until = signal } = {}) => {
    // Where the branch stands is looked at before each call: a commit that lands while no shell command of the job's ran is somebody
    // else's, and what it changed is not judged as the job's (`seeHead`, src/jobs.mjs).
    if (job.agent === 'worker') {
      const edits = call.name === EDITOR_TOOL.name && CHANGES.includes(call.input?.command) && typeof call.input?.path === 'string' ? [resolve(ctx.cwd, call.input.path)] : [];
      seeHead(db, id, { shell: call.name === BASH_TOOL.name || ctx.background.size > 0, edits });
    }
    if (isJobTool(call)) return runJobTool(call, { job, ctx, signal: until });
    if (isMcpTool(call.name)) return gateMcp(call, { approve: asks, signal: until, job: id });
    if (call.name !== BASH_TOOL.name) return null;
    if (grantsItself(String(call.input?.command ?? ''))) return { content: SELF_GRANT_REFUSED, isError: true };
    // A job created where no session had begun is still gated, under a session of its own: it holds no turns, only what was shown.
    const held = handleEvent(db, 'pre-tool', { session_id: job.session_id ?? `job:j${id}`, agent_id: `j${id}`, project: job.project, cwd: ctx.cwd, tool_name: 'bash', tool_input: { command: String(call.input?.command ?? '') } }, now?.());
    return held ? { content: JSON.parse(held).deny, isError: true } : null;
  };
  const deadline = new AbortController();
  let timer;
  // Node timers accept at most a signed 32-bit delay.
  function arm(ms) {
    const delay = Math.min(ms, 2_147_483_647);
    timer = setTimeout(() => ms > delay ? arm(ms - delay) : deadline.abort(), delay);
    timer.unref?.();
  }
  if (clock) {
    arm(clock.ms);
    signal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  }
  let cancelSetup;
  try {
    // Run again, it goes on: a DONE refused as unverifiable before this run is no longer the work to take (`goesOn`, src/jobs.mjs).
    goesOn(db, id);
    // The registry is shared by other conversations. Stop waiting for it when this job ends.
    const stopped = new Promise((resolve) => {
      cancelSetup = () => resolve(null);
      if (signal?.aborted) cancelSetup();
      else signal?.addEventListener('abort', cancelSetup, { once: true });
    });
    const registry = await Promise.race([mcpReady(), stopped]);
    signal?.removeEventListener('abort', cancelSetup);
    onStart?.(job);
    const ledger = { kind: job.agent, jobId: id, sessionId: job.session_id };
    pulse = beat(id, {
      limits: { requests: MAX_TURNS, usd, ms: clock?.ms ?? null },
      ...(now ? { now: () => Date.parse(now()) } : {}),
      ...stall,
      // Nobody may be there to hear it: the ledger holds that it happened, and when, beside the requests around it.
      onStall: (stall) => {
        logRun(db, { kind: ledger.kind, model: modelId(job.model), result: { ok: false, usage: usageOf(modelId(job.model), null) }, note: stallLine(stall), now: now?.() ?? new Date().toISOString(), jobId: id, sessionId: ledger.sessionId });
        onStall?.(stall);
      },
      onRevive,
    });
    // Each call begun and answered is the pulse's to know before whoever watches hears of it.
    const begun = (call) => {
      pulse.tool(call.name, call.name === BASH_TOOL.name ? String(call.input?.command ?? '') : null);
      onTool?.(call);
    };
    const answered = (call, result) => {
      pulse.done();
      onResult?.(call, result);
    };
    const onCursor = laneOf(job.model) === 'cursor';
    // A worker's baseline is taken here, before its first request, instead of costing it a turn to ask: the project's checks as they
    // stand, run in the job's sandbox by the same command the `baseline` tool runs, and shown to whoever watches as that call. Its
    // brief then carries what they found. One that cannot be taken — files already changed, as in a run picked up again — is said there too.
    let baselined = '';
    if (job.agent === 'worker') {
      seeHead(db, id, { shell: false });
      const record = readState(db, id);
      if (record && !record.baseline && job.status === 'running' && !signal?.aborted) {
        begun(BASELINE_FIRST);
        const taken = await runJobTool(BASELINE_FIRST, { job, ctx, signal });
        answered(BASELINE_FIRST, taken);
        if (!(readState(db, id)?.baseline?.length > 0)) baselined = `\n\n## Baseline\n${taken.content}`;
      }
    }
    // Its limits are said before its first request, and where it stands against them as it goes (`METER`): one learned of at 80% is met too late to plan for.
    const params = jobParams({ job, text: `${brief(db, id)}${LIMITS({ usd, minutes, compacts: !onCursor })}${baselined}`, system: withServers(systemPrompt(weightOf(db, job.model)), registry, job.model), mcp: registry?.tools(), advisor });
    restoreEndpointBindings(params, bindings);
    // A job that outgrows the context is summarized and goes on; its brief is on disk for whatever the summary left out, and what code
    // recorded of its work is said after the summary.
    const compact = { at: COMPACT_AT, instructions: COMPACT_INSTRUCTIONS, brief: `Your brief, whole, is printed by: sumo job brief ${id}`, state: () => jobWork(db, id, ctx.cwd) };
    const circling = { ...CIRCLES, ask: (calls, signal) => circlingWhy(db, calls, id, signal) };
    // The job's plan — the latest checklist among its notes — is put back in front of it every so often, as the notes have it then.
    const remind = (turns) => {
      const plan = turns % PLAN_EVERY === 0 ? planOf(id) : null;
      return plan && PLAN_AGAIN(plan);
    };
    // A call that reaches past the machine — a search, a fetch, an MCP server — is written down: what the job then says it
    // learned is held for the user, not filed as fact.
    // So is the conversation the job reports to: its report reaches the chat, and what the chat says after it may be what
    // a page told the job.
    const told = (call) => {
      if (isWebTool(call) || isMcpTool(call.name)) {
        noteOutsideRead(db, id, call.name);
        noteSessionOutside(db, job.session_id, call.name);
      }
      begun(call);
    };
    // On a Cursor model the loop is Cursor's (src/cursor.mjs): Sumo's tools, gate and caps the same, and its web search unseen —
    // so a job given it (a scout, as on Claude) is taken to have read the web before it starts, and what it learns is held for
    // the user, as above. A worker or a reviewer is given none, and is not marked.
    if (onCursor && params.tools.some(isWebTool)) {
      noteOutsideRead(db, id, 'web_search');
      noteSessionOutside(db, job.session_id, 'web_search');
    }
    // The job closes itself — `finish` — or stops on a question — `ask`: either way its status is no longer `running`, and the conversation ends there.
    // A run started on a job still waiting for its answer goes on as it always did: only a change from how it began ends it.
    const stillRunning = () => getJob(db, id).status === 'running';
    const closed = () => {
      const { status } = getJob(db, id);
      return status !== 'running' && (status !== 'needs_input' || job.status === 'running');
    };
    // What an earlier conversation of this run made and spent: the meter counts the run, not the conversation.
    const prior = { turns: 0, usd: 0 };
    let asked = 0;
    const meter = { every: METER_EVERY, say: () => pulse.meter() };
    const watched = {
      onTool: told,
      onResult: answered,
      onOutput: () => pulse.printed(),
      onAlive: () => pulse.alive(),
      meter,
    };
    const run = (maxTurns = MAX_TURNS) =>
      onCursor
        ? converseCursor(db, params, {
            ...watched,
            onRequest: (turn) => pulse.request(prior.turns + turn),
            onUsage: (totals, turns) => pulse.spent({ requests: prior.turns + turns, usd: prior.usd + totals.costUsd, context: totals.contextTokens }),
            ctx, ledger, beforeTool: gate, signal, budget, clock, circling, remind, closed, inbox: heard, now, sdk: cursorSdk,
          })
        : converse(db, params, {
            ...watched,
            onRequest: (turn) => pulse.request((asked = prior.turns + turn)),
            onTurn: (response, totals) => {
              pulse.spent({ requests: asked, usd: prior.usd + totals.costUsd, context: totals.contextTokens });
              onTurn?.(response, totals);
            },
            onRetry: (retry) => {
              pulse.retry(retry);
              onRetry?.(retry);
            },
            send, now, signal, onThinking, onCompact, compact, budget, clock, circling, remind, closed, maxTurns, resumeCut: true, inbox: heard, beforeTool: gate, ctx, ledger,
          });
    /** The conversation gone on with `text` said to it, and both runs counted as one. On Claude the text joins the last answers, where there are any: two turns of the user's in a row say nothing more. */
    const again = async (text, maxTurns) => {
      const last = params.messages.at(-1);
      if (!onCursor && last?.role === 'user' && Array.isArray(last.content)) last.content.push({ type: 'text', text });
      else params.messages.push({ role: 'user', content: [{ type: 'text', text }] });
      Object.assign(prior, { turns: outcome.turns, usd: outcome.totals.costUsd });
      if (budget) budget.spent = prior.usd;
      const more = await run(maxTurns);
      const totals = Object.fromEntries(Object.keys(more.totals).map((k) => [k, k === 'contextTokens' ? more.totals[k] : outcome.totals[k] + more.totals[k]]));
      return { ...more, turns: outcome.turns + more.turns, text: more.text || outcome.text, totals, toldLast: outcome.toldLast || more.toldLast };
    };
    let outcome = await run();
    if (outcome.stop === 'end_turn' && stillRunning()) outcome = await again(UNCLOSED);
    // A brake stopped it with the job still open: it is given what a job near its turn limit is given — a few requests to close itself,
    // FAILED with a report — so the job does not stand `running` until somebody closes it by hand. Why it was stopped stays the run's stop.
    if (BRAKES.has(outcome.stop) && stillRunning() && !signal?.aborted) {
      const { stop, stopDetail } = outcome;
      const last = await again(BRAKED(stopReason(stop, stopDetail)), CLOSING_TURNS);
      outcome = ['error', 'interrupted', 'budget', 'time'].includes(last.stop) ? last : { ...last, stop, stopDetail };
    }
    if (deadline.signal.aborted && signal.reason === deadline.signal.reason) outcome.stop = 'time';
    // Kept for what follows the job: one told here to close near a limit is not retried past it (`followUp`, src/jobs.mjs).
    toldToClose(db, id, budget?.warned ? 'budget' : (clock?.warned || outcome.stop === 'time') ? 'time' : outcome.toldLast ? 'turns' : null);
    // What it left running in the background goes before its worktree is settled: still running, it would write into a tree being
    // brought back and removed, or be there when the change lands in the project.
    for (const group of ctx.background) killGroup(group);
    // The run's last look at the branch: what is committed from here on, with the job at rest, is nobody's shell command.
    if (job.agent === 'worker') seeHead(db, id, { shell: false });
    pulse.closing();
    // With whoever is there to ask: a change that holds guarded files is theirs to allow (`applyTree`, src/jobs.mjs).
    const settled = await settle(db, id, now?.(), { approve: asks });
    return { ...outcome, job: getJob(db, id), settled };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancelSetup);
    for (const group of ctx.background) killGroup(group);
    // Before the lock goes: a reader that finds the run gone must not find its pulse still there.
    pulse?.end();
    rmSync(lock, { force: true });
  }
}

/** What one job may spend, in dollars, by the setting: none at 0, the default for anything that is not a number. */
export function jobBudget(db) {
  const raw = String(getMeta(db, 'config.jobs.budget') ?? CONFIG_DEFAULTS['jobs.budget']).trim();
  const asked = raw === '' ? NaN : Number(raw);
  const usd = Number.isFinite(asked) && asked >= 0 ? asked : Number(CONFIG_DEFAULTS['jobs.budget']);
  return usd > 0 ? usd : null;
}

/** How long one job may run, in minutes, by the setting: none at 0, the default for anything that is not a whole number. */
export function jobMinutes(db) {
  const raw = String(getMeta(db, 'config.jobs.minutes') ?? CONFIG_DEFAULTS['jobs.minutes']).trim();
  const minutes = /^\d+$/.test(raw) ? Number(raw) : Number(CONFIG_DEFAULTS['jobs.minutes']);
  return minutes > 0 ? minutes : null;
}

/**
 * What code recorded of a job's work, said after its summary so the summary is not the only word on it: the files changed since the
 * job began, in twenty lines at most; the last time the checks ran and what they found; and the notes the job kept. Each part that
 * cannot be read is left out without a word; empty when none can.
 */
function jobWork(db, id, root) {
  const parts = [];
  const record = readState(db, id);
  let changes = null;
  if (record?.snap) {
    try {
      changes = changesSince(root, record.snap);
      // git's stat is its files, a line of "..." past the count, and the totals; the new files fill what is left, the last line saying how many did not fit.
      const stat = diffStat(root, record.snap, CHANGED_LINES - 3).split('\n').filter(Boolean);
      const created = changes.created.map((f) => ` new file: ${f}`);
      const room = CHANGED_LINES - stat.length - 1;
      const listed = stat.length + created.length > CHANGED_LINES ? [...stat, ...created.slice(0, room), ` … and ${created.length - room} more new files`] : [...stat, ...created];
      parts.push(`Changed since the job began:\n${listed.length > 0 ? listed.join('\n') : ' nothing yet'}`);
    } catch {
      changes = null;
    }
  }
  const verdict = record?.verdict;
  if (verdict?.checks) {
    try {
      const moved = changes !== null && verdict.fingerprint !== changes.fingerprint;
      parts.push(`The checks last ran at ${verdict.at} and ${verdict.ok ? 'passed' : 'did not pass'}${moved ? ', on files that have changed since' : ''}:\n${verdictLines(verdict).map((l) => `- ${l}`).join('\n')}`);
    } catch {
      // Left out.
    }
  }
  try {
    const notes = readFileSync(join(paths().jobs, String(id), 'notes.md'), 'utf8').split(/^### /m).filter((n) => n.trim()).map((n) => n.replace(/^[^\n]*\n/, '').trim()).filter(Boolean);
    if (notes.length > 0) parts.push(`Your notes so far:\n${notes.map((n) => `- ${n}`).join('\n')}`);
  } catch {
    // None kept, or none to read.
  }
  return parts.join('\n\n');
}

/** Why the sorting model finds a job's last calls going round in circles, or null: when it does not, answers outside its shape, or cannot be asked. */
async function circlingWhy(db, calls, jobId, signal = null) {
  const model = pickedModel(db, 'route.model');
  if (model === null) return null;
  // One request, cancelled a moment before the turn gives up on it (`CIRCLES.ms`) and when the run is stopped: a question
  // left open, or sent again, ran on behind the job, held the process after it was over and lost its row to a closed database.
  const cap = AbortSignal.timeout(Math.max(1, CIRCLES.ms - Math.min(1000, CIRCLES.ms / 4)));
  const result = await callModel(db, { system: CIRCLES_SYSTEM, prompt: calls.join('\n'), schema: CIRCLES_SCHEMA, model, kind: 'circles', timeoutMs: CIRCLES.ms, retries: 0, signal: signal ? AbortSignal.any([signal, cap]) : cap });
  logRun(db, { kind: 'circles', model, result, note: result.ok ? 'ok' : result.error, now: new Date().toISOString(), jobId });
  const { stuck, why } = result.ok ? (result.data ?? {}) : {};
  return stuck === true && typeof why === 'string' && why.trim() ? why.replace(/\s+/g, ' ').trim() : null;
}

/** One run per job: two would drive two agents over the same tree. */
const takeRunLock = (id) => takeLock(runLockFile(id), (holder) => `j${id} is already being run (process ${holder}) — wait for it, or stop it there`);

/** Why a conversation ended, when it was neither the model finishing nor the user stopping it nor an error; null otherwise. Said to a chat as to a job. `detail` is the refusal's category, when the API gave one. */
export function stopReason(stop, detail = null) {
  if (stop === 'refusal') return `stopped: the model declined to continue${detail ? ` (${detail})` : ''}`;
  if (stop === 'max_tokens') return 'stopped: a reply hit the output limit';
  if (stop === 'model_context_window_exceeded') return 'stopped: the conversation no longer fits in the model\'s context';
  if (stop === 'max_turns') return `stopped: ${MAX_TURNS} turns without an end`;
  if (stop === 'loop' && detail === 'waiting') return `stopped: the same wait, with the same answer, was made ${WAIT_STOP_AT} times in a row`;
  if (stop === 'loop') return `stopped: the same call, or the same round of calls, was made ${REPEAT_STOP_AT} times in a row`;
  if (stop === 'budget') return 'stopped: the job reached its budget — Jobs › Budget, on the settings page (sumo config), sets it; 0 for none';
  if (stop === 'time') return 'stopped: the job reached its time limit — Jobs › Time limit, on the settings page (sumo config), sets it; 0 for none';
  if (stop === 'advisor') return `stopped: the advisor was asked ${ADVISOR_STOP_AT} times`;
  if (stop === 'declined') return `stopped: the user declined ${DECLINE_STOP_AT} calls`;
  return null;
}

/** What `sumo job run` prints: whether the job closed itself, and what the run cost. */
export function runLines(outcome) {
  const { job, turns, stop, totals } = outcome;
  const closed = job.status === 'done' ? 'DONE' : job.status === 'failed' ? 'FAILED' : job.status === 'needs_input' ? 'NEEDS_INPUT' : 'never closed';
  const lines = [
    `STATUS: ${closed} — j${job.id}`,
    `${turns} turn${turns === 1 ? '' : 's'}, ${totals.toolCalls} tool calls, ${totals.inputTokens} tokens in, ${totals.outputTokens} out, $${totals.costUsd.toFixed(4)} on ${job.model}/${job.effort}`,
  ];
  if (stop === 'error') lines.push(`stopped: ${outcome.error}`);
  if (stop === 'interrupted') lines.push(INTERRUPTED);
  if (stop === 'max_turns') lines.push(`stopped: ${MAX_TURNS} turns without closing the job`);
  else if (stopReason(stop, outcome.stopDetail)) lines.push(stopReason(stop, outcome.stopDetail));
  if (closed === 'never closed') lines.push(`close it yourself from its report: sumo job show ${job.id}`);
  if (outcome.text) lines.push(...outcome.text.split('\n').slice(-6));
  return lines;
}
