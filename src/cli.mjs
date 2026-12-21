import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { createInterface } from 'node:readline';
import { applyOps, legacyPick, turnOf } from './apply.mjs';
import { card } from './card.mjs';
import { allModels, cursorKeyIn, endpointSpec, knownModel, laneOf, modelCredentialAvailable, modelId, modelLines, onModels, usableJobModels } from './catalog.mjs';
import { getMeta, openDb } from './db.mjs';
import { backup, damaged, exportJson, exportMarkdown, liveDatabase, purgeFromBackups, purgeRowFromBackups, restoreCandidate, restoreHint, restoreLines, restoreQuestion } from './export.mjs';
import { resolveAnthropicCredential } from './auth.mjs';
import { costLines, costReport } from './cost.mjs';
import * as jobs from './jobs.mjs';
import * as memory from './memory.mjs';
import { NeedsCredential, Refusal, UsageError } from './memory.mjs';
import { prime } from './prime.mjs';
import * as projects from './projects.mjs';
import { detail, foundLine, historyLine, line, saidDetail, saidLine, scopeLabel } from './render.mjs';
import { adoptDue } from './dream.mjs';
import { passLines as memoryPassLines, runMemoryPass } from './keeper.mjs';
import { buildBundle, outcomeLines } from './scribe.mjs';
import { searchAll } from './search.mjs';
import { findSaved, journalEntry, loadState, taskEndedNudge } from './sessions.mjs';
import { asks, clip, closest, LINE_ENDS, localDay, saysAs } from './text.mjs';
import { heldBy } from './lock.mjs';
import { paths, VERSION } from './paths.mjs';
import { CHAT_EFFORTS, config, doctor, leftSpool, makePrivate, positiveInteger, reportOf, settingOf, setup, uninstall, uninstallPlan, uninstallQuestion } from './setup.mjs';
import { colourEnabled, safeForTerminal, styles } from './tty.mjs';
import { verdictLines } from './verify.mjs';

const DOCS = 'https://github.com/sumododda/sumo-agents/wiki';
const ISSUES = 'https://github.com/sumododda/sumo-agents/issues';

const HELP = `sumo — one chat across your projects, memory that lasts, and jobs checked before they say done

  sumo chat [--model M] [--effort E] [--resume [id]]   talk, with this memory behind it
  sumo search <query> [--project S] [--archived]       the facts remembered · --turns: what was said
  sumo add rule|fact "<text>" [--project S]            how you want it done · something true to know
  sumo learn "<title>" --cue "<action>"                a workflow, its steps on stdin · sumo gate
  sumo show|history|confirm|reject|forget|pin|unpin <id>   sumo supersede <old> <new>
  sumo memory [run|status|check|adopt|show]            the page · the pass that files and tidies
  sumo project add <path> [--slug S] [--alias A]...    show · list · rescan · alias · archive
  sumo job new --project S --title T [--agent A]       a job, its task on stdin
        by id: run · watch · tell · note · ask · answer · show · brief · baseline · verify · changes
        finish <id> --status DONE|FAILED · abandon · retry · list [--all] · stats
  sumo prime · sumo version                            the block a session starts with · which sumo
  sumo export [--json] · sumo backup [restore [file]] · sumo cost [--days N] [--project S]
  sumo config                                          every setting, on one page; /config in a chat
  sumo models · sumo mcp [tools <name>]                the API models · the MCP servers, as set
  sumo scorecard [write]                               what routing reads · written again
  sumo route explain <kind> <surface> [--risky]        the route code would pick, and why
  sumo setup · sumo uninstall · sumo doctor [--fix] [--report] · sumo completion zsh

Scope is global plus --project; other projects stay hidden without --everywhere.
Exit: 0 done · 1 not done or failed · 2 the command line was wrong · 4 needs an Anthropic credential
Every option: sumo help <command> · the docs: ${DOCS}
A bug: sumo doctor --report, redacted, to ${ISSUES}
`;

const LEARN_USAGE = `sumo learn "<short title>" --cue "<the action, in plain words: create a PR>" [--gate '<regex>'] [--project S] <<'EOF'
1. first step
2. second step
EOF
(the steps come on stdin, or from --from-file <path>.
 --cue   brings the steps in with the user's message when they ask for the thing.
 --gate  a regular expression over the shell command; a match waits until the steps have been shown,
         e.g. --gate 'gh(-axi)? pr create|glab mr create'. Without it, the cue's words are matched.)`;

/**
 * Shown by `sumo <command> --help` and whenever a command is called wrongly. An agent's first
 * guess at a command is often wrong; the reply has to be enough to get the second one right.
 */
const USAGE = {
  chat: 'sumo chat [--model auto|<model>] [--effort <effort>] [--resume [id]]    (piped: plain lines, the memory block first; --resume picks a saved session up, the newest without an id)',
  search: `sumo search <query> [--project S] [--type T] [--since <YYYY-MM-DD|Nd>] [--before <YYYY-MM-DD>]
one search, of the facts remembered: one line each with its id (m12), the best first, in about
300 tokens — what does not fit is counted. Rules are not searched: every session starts with them.
every word is looked for first; only when nothing holds them all, any word. sumo show <id> opens
any line whole, with the words it was drawn from.
  --project S    that project's facts beside the global ones; other projects are only counted
  --everywhere   every project's
  --type T       rule or workflow instead of facts
  --archived     what was put away — unused for 60 days, by a full scope, or dropped by sumo memory
                 adopt. Finding one sumo put away by itself brings it back; one you dropped comes
                 back with sumo confirm <id>
  --all          every state: forgotten, replaced and archived too
  --turns        the journal instead: what you said (t481), what sumo answered (r3) — kept 30 days
  --since        said or changed since that day, or in the last N days (7d)
  --before       said before that day (your own days, as this machine's clock has them — the
                 days every line here is dated in)
  -n N           at most N lines, the best first (8 unless said)
  --json         one object for a script: {memories, conversations, more, moreConversations,
                 elsewhere, loose}`,
  add: `sumo add rule|fact "<one sentence>" [--project S] [--topic T] [--pin] [--supersedes ID] [--observed]
a rule is how you want things done: every session starts with every rule, whole. a fact is
something true that the code cannot say: found by search when it is needed.
what you add is kept as you typed it.
a scope — everything, or one project — holds 30 rules and 50 facts: past that a memory the pass
derived is archived to make room, never one of yours; with only yours left, the new one waits
until you have let one go.
preference is still read as rule, and decision and gotcha as fact, with a line saying so.
from the model's shell in sumo's chat, only the user's whole latest message, saved as typed, is theirs; anything else, and anything saved from another harness's shell, is held for them
a workflow (steps to repeat) is saved with sumo learn instead:
${LEARN_USAGE}`,
  learn: LEARN_USAGE,
  show: 'sumo show <id> [--json]    (m12 a memory: its sentence, the words of yours it was drawn from, the turn and the day; t481 something you said, r3 something sumo answered — whole, with what was said around it)',
  history: 'sumo history <id> [--json]    (every version of a memory, the newest last; --json: {history})',
  supersede: "sumo supersede <old-id> <new-id>    (from the model's shell, replacing a memory of the user's own is put to them first)",
  gate: "sumo gate <workflow-id> '<regex over the shell command>'    |    sumo gate <workflow-id> off    (from the model's shell, changing the gate of a workflow the user taught is put to them first)",
  forget: 'sumo forget <id> [--purge [--yes]]    (from the model\'s shell, letting go of a memory of the user\'s own is put to them first; --purge erases it for good, from every backup, with the turns and replies that say it whole — listed first; it asks, or --yes. One turn or reply: sumo forget --purge t12)',
  confirm: "sumo confirm <id>    (a memory that waits becomes yours; an archived one comes back. From the model's shell in sumo's chat: only after the user's whole latest message is a yes, or the thing itself — one yes, one memory. From another harness's shell it is refused: the user runs it at their own terminal)",
  pin: 'sumo pin <id>    (a pinned rule comes first in the block, and a pinned memory is never archived — for its age, or to make room in a full scope; sumo unpin <id> lets it go. The user\'s to run: not from the model\'s shell)',
  unpin: "sumo unpin <id>    (the user's to run, as sumo pin is: not from the model's shell)",
  reject: "sumo reject <id>    (drops a memory that waits for the user's yes; from the model's shell too, when they said no)",
  memory: `sumo memory [run [--tidy] | status | check [--fix] | adopt [--apply <plan> [--yes]] | show]    (no argument serves the page on this machine and opens it; Ctrl-C stops it)
        run: reads the conversations not yet read — also one still going on, and when filing is paused — and tidies when a week has gone by, or now with --tidy: facts unused for 60 days are archived, the journal is pruned to 30 days, topics and search terms filled in (--auto is how a session runs it: finished conversations only, nothing while paused)
        adopt: carries memory from before there were rules and facts into the new process. Alone it changes nothing: it writes memory as it stands to a file, asks the filing model (cents: the most it can cost is said first, and is a bound) to sort every memory — keep as a rule or a fact in one clean sentence, merge, or drop with the reason — and writes the plan to a file, printing where. --apply <plan> does exactly what that file says — read once, when the question is put — after showing the counts and taking a typed yes (--yes with no terminal), a copy of the database made first, beside the plan: a merge or a drop is an archive (found by a search of what was archived, brought back by sumo confirm <id>), nothing is deleted, and the journal is pruned to 30 days. Refused, naming it, if a memory the plan names has changed since the plan was made; one filed meanwhile does not matter.
               the plan is yours to edit, one memory a line: "keep m12 rule <topic> | <sentence>" · "merge m13 into m12" · "drop m14 | <why>" · "archive m15 | <why>". A line taken out leaves that memory as it is; a merge stays within one kind and scope, and no topic is held twice; what you typed, confirmed or pinned keeps its words, kind and topic unless a line under "Yours, changed" says otherwise
        status: when you were last heard, the model in use, what waits, whether filing is on
        check: the search indexes, the newest turn found by search, the backup, passes left unfinished — exit 1 when one fails; --fix rebuilds an index that fails`,
  project: `sumo project add <path> [--slug S] [--alias A]...
sumo project show <name> | list [--all] [--json] | rescan <name> | alias <name> <alias> | archive <name>   (add it again to bring it back)`,
  job: `sumo job new --project S --title T [--agent scout|worker|reviewer]   (task on stdin)
        [--guide fix|feature|review|none]   carry guides/<name>.md into the brief (unsaid: what the title and goal ask for)
        [--reviews <id>]                 reviewer: judge that job's change (default: what is uncommitted)
        [--tests-may-change]             worker: this task is allowed to edit tests that already exist
        [--attempts 2|3]                 worker: that many attempts, each in a worktree of its own; the best verified one is kept
sumo job brief|show|abandon <id>                  show says what a queued job waits for ("after: j12 (running)"), and of one at work what it
                              is doing now and its meter ("now: model: request 12 (48s)", "meter: req 12/150 · $0.41/$10.00 · 7/60 min");
                              abandon closes what was queued behind the job too, as not started
sumo job run <id>             runs the job here, in Sumo's own loop, on its route; it closes itself as its brief says
                              then, unasked: a first attempt that failed is retried one step up, risky work done is reviewed (jobs.review)
                              a job queued in the chat behind others (delegate's \`after\`) starts only once they have closed DONE
sumo job watch <id>           what a job at work is doing, as it does it — run in the chat (a Herdr tab shows this) or by sumo job run
                              in another terminal; while it prints nothing,
                              every minute what it waits on and its meter — and that it has stalled, after ten minutes with no sign of life
sumo job note|ask|answer|tell <id>                               (text on stdin; tell: a message a running job reads next)
        [--from-file <path>]             the text from a file, wherever it is read from stdin: new, note, ask, answer, tell, finish
sumo job baseline <id>        the project's checks, before the work
sumo job verify <id>          the same checks now, judged against the baseline
sumo job changes <id>         everything the job changed, as one file
sumo job finish <id> --status DONE|FAILED [--accept "<why>"]     (report on stdin)
sumo job retry <id>           a failed job, or a done one reviewed with important >= 3, routed afresh
sumo job stats [--project S] [--json]  jobs, done, failed, reviewed, avg important, and what a job took — per role and model/effort
sumo job list [--all] [--json]         open jobs, each with its state: running, stopped, needs_input, queued after j12, not started;
                              one at work with what it waits on, since when — the model, a command, a check, you — or that it has stalled, and its meter`,
  prime: 'sumo prime [--budget N]',
  cost: 'sumo cost [--days N] [--project S] [--json]    what the requests cost, by kind and model: fresh input, cache reads, cache writes and output; then the cache rewrites — context written again while the cache should still have held it',
  apply: 'sumo apply <ops.json>    (a file of the memory pass\'s operations, {"ops": [...]}, through the rules the pass is held to)',
  export: 'sumo export [--json | --md]    (every memory, as Markdown — --md, and what is printed unsaid — or as one JSON object)',
  backup: 'sumo backup [restore [file] [--yes]]    (restore: the newest copy, or the one named, put back, the one there kept aside; over a database that is fine it asks first, or --yes)',
  models: 'sumo models    every model Sumo knows: on or off, its API id, and why, then the scorecard routing reads — switched on and off, discovered and scored, on the settings page (sumo config)',
  scorecard: `sumo scorecard          (what routing reads: when the scorecard was written and from what, each model's score and cost per task at each effort, and whether jobs and auto go by it)
sumo scorecard write    (the strongest Claude model that is on reads the benchmarks on the web and writes it again — minutes, $5 at most; what it searches and reads is said as it goes, then what was saved and what it cost. With none to read, a chat has one written by itself: Routing › Scorecard, on the settings page, sumo config)`,
  route: `sumo route explain <kind> <surface> [--risky]    the route code would pick for work sorted so, for a worker's first attempt and for a turn on auto, and why — the router is not asked, no job is made, no project's record weighed
        kind: mechanical | routine | hard | novel · surface: one spot | a few files | many interacting parts`,
  mcp: `sumo mcp [list] [--json]        every server: where it is, its tools or why it failed, what may run unasked; --json: {servers}
sumo mcp tools <name>           the server's tools, one a line
        added, removed and allowed on the settings page: /config in the chat, or sumo config`,
  setup: 'sumo setup [--bin-dir DIR] [--no-link]    (makes the home, the database and the sumo command, and asks the API which models this login can use; run again, it changes nothing that is set)',
  uninstall: 'sumo uninstall [--yes] [--discard-memory]    (removes what setup made — the home\'s own files, its sumo links — after copying the memory out beside the home; asks first, or --yes)',
  doctor: 'sumo doctor [--fix] [--report]    (--fix: make the files of the home private · --report: version, checks, settings, MCP server names, the last crash and the logs\' tails — redacted, printed here, sent nowhere)',
  config: 'sumo config [key] [--json]    every setting on one page, at a terminal — the arrows change one, it is saved as it changes, Esc closes it; with a key, --json or no terminal, the settings printed',
  completion: 'sumo completion zsh    (the script that completes sumo\'s commands, their subcommands and their options in zsh. Once: sumo completion zsh > ~/.zfunc/_sumo, with ~/.zfunc on $fpath before compinit runs — or, in ~/.zshrc after compinit: source <(sumo completion zsh))',
};

/** A usage text as `--help` prints it: a line too wide for the terminal (100 columns at most, or piped) goes on, indented, below. */
function wrapped(text, width = Math.min(process.stdout.columns || 100, 100)) {
  return text
    .split('\n')
    .flatMap((line) => {
      if (line.length <= width) return [line];
      const lead = line.match(/^ */)[0];
      const indent = `${lead}    `;
      const lines = [];
      let current = lead;
      for (const word of line.trimStart().split(/ +/)) {
        const joined = current.trim() === '' ? `${current}${word}` : `${current} ${word}`;
        if (joined.length > width && current.trim() !== '') {
          lines.push(current);
          current = `${indent}${word}`;
        } else current = joined;
      }
      return [...lines, current];
    })
    .join('\n');
}


/**
 * Who runs this command: the model's shell carries SUMO_TOOL, a job's SUMO_JOB too. Under either, what only the user does is
 * refused — the allow list, the switches and the configuration — and a job writes no memory at all. The chat may still remember
 * for the user, held to what the user typed: a statement none of their recent words say is kept unconfirmed, for them to say yes to.
 */
const fromTool = () => Boolean(process.env.SUMO_TOOL || process.env.SUMO_JOB || fromClaudeCode());
/**
 * Run by another harness's model: Claude Code's Bash tool sets CLAUDECODE=1 and gives a command no terminal. That
 * shell is the model's as much as sumo's own chat's is — it once saved a guess as stated, retired the user's rule and
 * pinned its own memory, every rule above passing it by. And sumo hears nothing said there: the journal takes the
 * user's turns from sumo's chat alone, so from that shell nothing can be shown to be the user's words — no save is
 * theirs at once, and no yes of theirs counts. A user typing in a terminal has one, and no such sign; what they type
 * after `!` in Claude Code has neither, and is taken for the model's: their way is a terminal of their own, or sumo's chat.
 */
const fromClaudeCode = () => process.env.CLAUDECODE === '1' && !process.stdin.isTTY && !process.env.SUMO_TOOL && !process.env.SUMO_JOB;
/** Said where that shell is refused or held: how the user does it. */
const OUTSIDE_SUMO = "sumo hears nothing said outside its own chat, so no yes typed in this conversation can count: the user runs it in a terminal of their own";
/** What `sumo hook <event>` says now, on stderr: the lines an older sumo had the user add to Claude Code's settings still run it. */
const HOOK_GONE = "sumo: sumo hook was removed — sumo no longer hears Claude Code, and nothing was kept. Take the sumo hook lines out of the \"hooks\" in ~/.claude/settings.json (or the project's .claude/settings.json)";
const fromJob = () => process.env.SUMO_JOB || null;
/** A count with its noun: `1 turn`, `3 replies`. */
const counted = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Typed by the user at a terminal: no model's shell, and a terminal at both ends — another harness's tool runs without one. */
const byUser = () => (!fromTool() && process.stdin.isTTY && process.stdout.isTTY ? 'user' : undefined);
const OWNER_ONLY = "Refused: the model's shell does not change what the user controls — the MCP allow list, the models and the settings. The user changes them on the settings page: /config in the chat, or sumo config at a terminal";
/** Where a command that set something by name went: the settings page, the one way a setting changes now. */
const ON_THE_PAGE = (what) => `${what} is set on the settings page now — sumo config at a terminal, or /config in the chat`;
const jobWrites = () => `Refused: j${fromJob()} runs this command, and a job never writes memory. Put what you learned in your report; the user, or the chat, decides what is kept.`;
/** The conversation this shell was run from, when it says: sumo's own chat names it (SUMO_SESSION). */
const shellSession = () => process.env.SUMO_SESSION || null;
/**
 * The user's latest message in the conversation the model's shell is run from: the one the chat names, else the one
 * that spoke last. From another harness's shell there is none: no turn in the journal was said in that conversation,
 * and the newest one there is another conversation's.
 */
function latestTurn(db) {
  if (fromClaudeCode()) return null;
  const session = shellSession();
  return db.prepare('SELECT id, session_id, ts, text FROM user_turns WHERE (? IS NULL OR session_id = ?) ORDER BY ts DESC, id DESC LIMIT 1').get(session, session) ?? null;
}
/**
 * The user's latest message, when it is what the memory says — whole, as typed (`saysAs`) — and they have not let
 * that statement go since; else null. So a memory the model files as the user's is theirs, and is kept with the turn
 * it was said in. Never an older message, another conversation's, or a part of one: what a sentence means depends on
 * what was said beside it and after it, and only their whole latest message has neither.
 */
function saidByUser(db, text) {
  const turn = latestTurn(db);
  return turn && saysAs(text, turn.text) && !legacyPick(db, turn) && !memory.letGoSince(db, text, turn.ts) ? turn : null;
}
/**
 * Whether retiring this memory is the user's to approve: asked from the model's shell, of a memory that is their own
 * writing (`usersOwn`). The model's own guess and what the pass derived are let go as before.
 */
const theirsToRetire = (db, id) => fromTool() && memory.usersOwn(memory.get(db, id));
/**
 * What is said then, the last line as the chat reads it (tools.mjs puts it to the user on the screen, and runs the
 * command as theirs on a yes); with nobody there it is the refusal, and names what the user would run.
 */
function TO_APPROVE(db, id, command, what, noun = 'memory') {
  const lines = [`m${id} is the user's own ${noun}, and ${what} is theirs to say`];
  // From another harness's shell no screen of sumo's can ask, and no yes typed there is heard: the request is written
  // down, so sumo's chat asks it at its next start, and the refusal says what the user runs. A refusal that says "ask
  // the user" has to leave a way for their yes to count.
  if (fromClaudeCode()) {
    memory.askRetire(db, id, command);
    lines.push(`${OUTSIDE_SUMO} — ${command} — or answers in sumo's chat, which asks them when it next starts. Tell them so; running it again from here changes nothing`);
  }
  return [...lines, `held for the user to approve: ${command}`];
}
/** Whether a conversation was asked a thing: by its block or a card. */
const askedIn = (db, session, what) => db.prepare('SELECT 1 FROM session_injections WHERE session_id = ? AND slug = ?').get(session, what) !== undefined;
/** Ranking is the user's: what comes first on a card and in the block is not the model's to arrange. */
const PIN_IS_THEIRS = (how) => new Refusal(`pinning is the user's to do — what comes first is theirs to rank: ${how}${fromClaudeCode() ? ', in a terminal of their own' : ''}`);
const HELD = (id) =>
  fromClaudeCode()
    ? `held as unconfirmed: sumo hears nothing said outside its own chat, so nothing saved from this shell is shown to be the user's words. Tell them: it is theirs to confirm in a terminal of their own, or in sumo's chat, which asks them — sumo confirm m${id}, or sumo reject m${id}`
    : `held as unconfirmed: nothing the user typed lately says this, so it is theirs to confirm — sumo confirm m${id}, or sumo reject m${id}`;
/** Said under it, on a line of its own (the chat reads the line above as it is): how the model saves what is theirs at once. */
const AS_TYPED = "only the user's whole latest message, saved as typed, is theirs at once — anything else is asked";
/** The docs say "workflow", the store says "procedure"; whoever types either means the same thing. */
const WORKFLOW_NAMES = ['workflow', 'procedure'];

/** value: flags that take an argument; bool: flags that don't; max: the most words it takes. Anything else is a typo and says so. */
const COMMANDS = {
  search: { value: ['project', 'type', 'n', 'since', 'before'], bool: ['everywhere', 'all', 'archived', 'turns', 'json'], run: runSearch },
  add: { value: ['project', 'topic', 'supersedes'], bool: ['pin', 'observed'], run: runAdd },
  learn: { value: ['project', 'cue', 'gate', 'from-file'], bool: [], run: runLearn },
  gate: { value: [], bool: [], max: 2, run: runGate },
  show: { value: [], bool: ['json'], max: 1, run: runShow },
  history: { value: [], bool: ['json'], max: 1, run: (db, { args, flags }) => (flags.json ? asJson({ history: memory.history(db, memory.parseId(args[0])).map(plainMemory) }) : memory.history(db, memory.parseId(args[0])).map(historyLine)) },
  supersede: { value: [], bool: [], max: 2, run: runSupersede },
  forget: { value: [], bool: ['purge', 'yes'], max: 1, run: runForget },
  confirm: { value: [], bool: [], max: 1, run: runConfirm },
  pin: { value: [], bool: [], max: 1, run: (db, { args }) => runPin(db, args, true) },
  unpin: { value: [], bool: [], max: 1, run: (db, { args }) => runPin(db, args, false) },
  reject: { value: [], bool: [], max: 1, run: (db, { args }) => [`rejected ${line(memory.reject(db, memory.parseId(args[0]), undefined, { actor: fromTool() ? 'model-shell' : 'user' }))}`] },
  memory: { value: ['apply'], bool: ['tidy', 'auto', 'fix', 'yes'], run: runMemoryCommand },
  project: { value: ['slug'], multi: ['alias'], bool: ['all', 'json'], run: runProject },
  job: { value: ['project', 'title', 'agent', 'status', 'from-file', 'guide', 'reviews', 'accept', 'attempts'], bool: ['all', 'tests-may-change', 'json'], run: runJob },
  prime: { value: ['budget'], bool: [], max: 0, run: (db, { flags }) => [forPerson(prime(db, { session: shellSession(), budget: flags.budget === undefined ? undefined : positiveInteger(flags.budget, '--budget needs a positive number') }))] },
  scribe: { value: [], bool: [], run: renamed },
  cost: { value: ['days', 'project'], bool: ['json'], max: 0, run: (db, { flags }) => (flags.json ? (o) => asJson({ cost: costReport(db, o) }) : (o) => costLines(db, o))({ days: flags.days === undefined ? undefined : positiveInteger(flags.days, '--days needs a positive number'), project: flags.project }) },
  dream: { value: [], bool: [], run: renamed },
  apply: { value: [], bool: [], max: 1, run: runApply },
  export: { value: [], bool: ['json', 'md'], max: 0, run: runExport },
  backup: { value: [], bool: ['yes'], run: runBackup },
  models: { value: [], bool: [], run: runModels },
  // `--unasked` is how a chat starts a writing by itself: never offered, and nothing is written unless one is due.
  scorecard: { value: [], bool: ['unasked'], gone: ['unasked'], max: 1, run: runScorecard },
  route: { value: [], bool: ['risky'], run: runRoute },
  // The flags the retired `mcp add` took are still read, so that it is told where adding went rather than that a flag is unknown.
  mcp: { value: ['url'], multi: ['env', 'header'], bool: ['from-claude', 'json'], gone: ['url', 'env', 'header', 'from-claude'], run: runMcp },
};

/** The options of the commands `main` runs itself, before the database is opened: read by `parse` there, and offered by `sumo completion`. */
const OWN_OPTIONS = {
  // `--no-model` skipped a download setup no longer makes, and is still taken so a script that says it goes on working.
  setup: { value: ['bin-dir'], bool: ['no-link', 'no-model'], gone: ['no-model'] },
  uninstall: { value: [], bool: ['yes', 'discard-memory'] },
  chat: { value: ['model', 'effort'], bool: ['resume'] },
  doctor: { value: [], bool: ['fix', 'report'] },
  config: { value: [], bool: ['json'] },
};

/**
 * `sumo completion zsh`: a script for zsh, written from the tables the commands are read by, so what it offers is what
 * runs — every command `sumo help <command>` knows, each one's subcommands, then its options. A retired name (`renamed`)
 * and a flag read only to say where a command went (`gone`) are not offered. File names follow where a command takes a path.
 */
function zshCompletion() {
  const names = [...new Set([...Object.keys(USAGE), 'help', 'version'])].filter((name) => COMMANDS[name]?.run !== renamed).sort();
  const optionsOf = (name) => {
    const spec = COMMANDS[name] ?? OWN_OPTIONS[name] ?? { value: [], bool: [] };
    const taken = [...spec.value, ...(spec.multi ?? []), ...spec.bool].filter((o) => !spec.gone?.includes(o)).sort();
    return [...taken.map((o) => (o === 'n' ? '-n' : `--${o}`)), ...(Object.hasOwn(USAGE, name) ? ['--help'] : [])];
  };
  const PATHS = ['project', 'apply', 'backup', 'setup', 'learn', 'memory'];
  const rows = names.map((name) => {
    const subs = name === 'help' ? Object.keys(USAGE).sort() : name === 'completion' ? ['zsh'] : (SUBCOMMANDS[name] ?? []);
    const parts = [subs.length > 0 ? `(( CURRENT == 3 )) && compadd -- ${subs.join(' ')}` : '', optionsOf(name).length > 0 ? `compadd -- ${optionsOf(name).join(' ')}` : '', PATHS.includes(name) ? '_files' : ''].filter(Boolean);
    return `    ${name}) ${parts.join('; ') || ':'} ;;`;
  });
  return `#compdef sumo
# Written by sumo ${VERSION || 'unknown'}: sumo completion zsh. Written again after an upgrade, it knows the new commands.
_sumo() {
  if (( CURRENT == 2 )); then
    compadd -- ${names.join(' ')}
    return
  fi
  case $words[2] in
${rows.join('\n')}
  esac
}
if [[ $funcstack[1] == _sumo ]]; then _sumo "$@"; else compdef _sumo sumo; fi
`;
}

/**
 * At a terminal, text written for a model reads as text for a person: the tags that mark it — <sumo-memory>, <project …>
 * — become words. Piped — to a script, another harness or the model — it is exactly what the model reads.
 */
function forPerson(text) {
  if (!process.stdout.isTTY) return text;
  return text
    .replace(/^<sumo-memory>\n?/m, () => 'What a session starts with:\n')
    .replace(/^<project ([^>\s]+)( \(archived\))?> /m, (_, slug, archived = '') => `${slug}${archived} · `)
    .replace(/\n?<\/(?:sumo-memory|project)>\s*$/, () => '');
}

/** What `--json` prints: one object, its lists named, for a script to read; nothing else on stdout. */
const asJson = (value) => [JSON.stringify(value, null, 2)];
/** A memory as a script sees it: the stored row, without what ranking added to it. */
const plainMemory = ({ rank, score, ...row }) => row;

/** Memory a job's shell never writes: it reports, and the user or the chat decides. */
const JOB_NEVER = ['add', 'learn', 'gate', 'supersede', 'forget', 'confirm', 'reject', 'pin', 'unpin', 'apply'];
/** What the model's shell never changes, by command and the subcommands that change something. */
const OWNER_COMMANDS = new Map([
  ['mcp', (args) => ['add', 'remove', 'allow', 'revoke'].includes(args[0])],
  ['models', (args) => ['enable', 'disable', 'discover'].includes(args[0])],
  ['backup', (args) => args[0] === 'restore'],
]);

function parse(argv, spec) {
  const args = [];
  const flags = {};
  const nameOf = (token) => (token.startsWith('--') ? token.slice(2) : token === '-n' ? 'n' : null);
  const names = [...spec.value, ...(spec.multi ?? []), ...spec.bool];
  const spelled = (o) => (o === 'n' ? '-n' : `--${o}`);
  // One of this command's own flags where a value belongs means the value was left out — `--topic --pin` is not a topic.
  const isFlag = (token) => names.includes(nameOf(token.split('=')[0]));
  for (let i = 0; i < argv.length; i++) {
    let token = argv[i];
    if (token === '--') {
      args.push(...argv.slice(i + 1));
      break;
    }
    // `--days=7` is `--days 7`, and `-n5` is `-n 5`, as everywhere else on the command line.
    let given;
    if (/^--[^=]+=/.test(token)) [token, given] = [token.slice(0, token.indexOf('=')), token.slice(token.indexOf('=') + 1)];
    else if (/^-n(?:=.*|\d+)$/.test(token) && spec.value.includes('n')) [token, given] = ['-n', token.replace(/^-n=?/, '')];
    const name = nameOf(token);
    if (name === null && /^-[A-Za-z]+$/.test(token)) {
      // `-p` is not a word of the query: a short flag nobody here takes is a mistake to say, not text to search for.
      const meant = names.filter((o) => o !== 'n' && o.startsWith(token[1].toLowerCase()));
      const hint = meant.length === 1 ? `did you mean --${meant[0]}?` : 'options are spelled out (--project, --type, …)';
      throw new UsageError(`unknown option ${token} — ${hint} To mean it as text, quote the whole value or put it after --`);
    }
    if (name === null) {
      args.push(token);
    } else if (spec.bool.includes(name)) {
      if (given !== undefined) throw new UsageError(`${token} takes no value — leave out =${given}`);
      flags[name] = true;
    } else if (spec.value.includes(name) || spec.multi?.includes(name)) {
      if (given === undefined && (i + 1 >= argv.length || isFlag(argv[i + 1]))) throw new UsageError(`${token} needs a value`);
      const value = given ?? argv[++i];
      if (spec.multi?.includes(name)) (flags[name] ??= []).push(value);
      else flags[name] = value;
    } else {
      // Said with the one it most likely meant, or the ones it does take, so the next try is the right one.
      // The ones read only to say where a retired command went (`gone`) are not offered: they do nothing any more.
      const live = names.filter((o) => !spec.gone?.includes(o));
      const near = closest(name, live);
      const takes = live.length > 0 ? `takes ${[...live].sort().map(spelled).join(', ')}` : 'takes none';
      throw new UsageError(`unknown option ${token} — ${near ? `did you mean ${spelled(near)}? It ${takes}` : `this command ${takes}`}`);
    }
  }
  return { args, flags };
}

/** The words that follow a command and pick what it does: what a mistyped one is measured against, and what `sumo completion` offers. */
const SUBCOMMANDS = {
  project: ['add', 'show', 'list', 'rescan', 'alias', 'archive'],
  job: ['new', 'list', 'run', 'watch', 'tell', 'note', 'ask', 'answer', 'show', 'brief', 'baseline', 'verify', 'changes', 'finish', 'abandon', 'retry', 'stats'],
  memory: ['run', 'status', 'check', 'adopt', 'show'],
  mcp: ['list', 'tools'],
  backup: ['restore'],
  route: ['explain'],
  scorecard: ['write'],
};
/**
 * The most words each of them takes after its own name, where that is not one — an id, a name, a path. A word more is
 * refused, never dropped: `sumo job abandon 3 4` must not abandon j3 and say nothing of j4. A surface is as many words as it is.
 */
const SUB_WORDS = {
  project: { list: 0, alias: 2 },
  job: { new: 0, list: 0, stats: 0 },
  memory: { run: 0, status: 0, check: 0, adopt: 0, show: 0 },
  mcp: { list: 0 },
  route: { explain: Infinity },
  scorecard: { write: 0 },
};
/**
 * The options each of them has a use for — '' is the command with no subcommand. One given to another is refused with
 * where it goes, never read and dropped: `sumo job list --project other` listed every project's jobs as if it had been asked to.
 */
const SUB_FLAGS = {
  job: { new: ['project', 'title', 'agent', 'from-file', 'guide', 'reviews', 'tests-may-change', 'attempts'], list: ['all', 'json'], stats: ['project', 'json'], finish: ['status', 'accept', 'from-file'], note: ['from-file'], ask: ['from-file'], answer: ['from-file'], tell: ['from-file'] },
  memory: { run: ['tidy', 'auto'], check: ['fix'], adopt: ['apply', 'yes'] },
  project: { add: ['slug', 'alias'], list: ['all', 'json'] },
  backup: { restore: ['yes'] },
  mcp: { '': ['json'], list: ['json'] },
  route: { explain: ['risky'] },
};
/** The subcommands an option goes with, as a command line names them: `sumo mcp [list]`, `sumo job list and sumo job stats`. */
function goesWith(command, flag) {
  const homes = Object.keys(SUB_FLAGS[command]).filter((sub) => SUB_FLAGS[command][sub].includes(flag));
  if (homes.includes('')) return `sumo ${command}${homes.length === 2 ? ` [${homes.find(Boolean)}]` : ''}`;
  return homes.length <= 2 ? homes.map((sub) => `sumo ${command} ${sub}`).join(' and ') : `sumo ${command} ${homes.join(', ')}`;
}
/** The commands whose words are ids, and which of their words: one too long to be a number held whole is said back as it was typed. */
const ID_WORDS = { show: [0], history: [0], supersede: [0, 1], forget: [0], confirm: [0], reject: [0], pin: [0], unpin: [0], gate: [0], job: [1] };
const ID_FLAGS = { add: ['supersedes'], job: ['reviews'] };
const ID_KINDS = { m: 'memory', t: 'turn', r: 'reply', j: 'job' };

/**
 * A subcommand that is none of the command's: named, with the one it is nearest to or the ones there are — the whole
 * usage, and no word of what was wrong, sends nobody to the letter they got wrong. With no subcommand at all, the usage.
 */
function noSuch(command, sub) {
  if (sub === undefined) return new UsageError(`usage: ${USAGE[command]}`);
  const near = closest(sub, SUBCOMMANDS[command]);
  return new UsageError(`unknown ${command} command "${sub}" — ${near ? `did you mean "${near}"? See: sumo help ${command}` : `one of: ${SUBCOMMANDS[command].join(', ')} · see: sumo help ${command}`}`);
}

function need(args, count, command) {
  if (args.length < count) throw new UsageError(`usage: ${USAGE[command]}`);
}

/**
 * Asked at a terminal before what cannot be taken back, or what loses work: true only when one of `answers` is typed.
 * `--yes` is the answer given up front; with no terminal and no --yes there is nobody to ask, and nothing is done.
 */
async function confirmed(flags, why, question, answers) {
  if (flags.yes) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new UsageError(`${why}, so it asks first — run it in a terminal, or add --yes`);
  const { createInterface: asker } = await import('node:readline/promises');
  const rl = asker({ input: process.stdin, output: process.stdout });
  try {
    // What it is about first, then the question on a line of its own: readline redraws only the last line.
    const said = question.split('\n');
    const asked = said.pop();
    if (said.length > 0) process.stdout.write(`${said.join('\n')}\n`);
    // Ctrl-C or Ctrl-D at the question is a no.
    const typed = await rl.question(asked).catch(() => '');
    return answers.includes(typed.trim().toLowerCase());
  } finally {
    rl.close();
  }
}

const DAY_MS = 86_400_000;

/**
 * A day as typed after --since or --before: 2026-10-01 is the start of that day on the user's own calendar, the day
 * every date memory shows is in (`localDay`). Where `back` allows it, 7d is that many days back from now.
 */
function dayFlag(raw, flag, { back = false } = {}) {
  if (raw === undefined) return undefined;
  const days = back ? /^(\d+)d$/.exec(raw) : null;
  const time = days && Number(days[1]) > 0 ? new Date(Date.now() - Number(days[1]) * DAY_MS) : null;
  if (time && !Number.isNaN(time.getTime())) return time.toISOString();
  // A day that does not exist, 2026-02-30, would roll over into the next month: it is a typo, and said as one.
  // With no zone written, a time is read as this machine's: midnight where the user is.
  const day = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00.000`) : null;
  if (day && !Number.isNaN(day.getTime()) && localDay(day) === raw) return day.toISOString();
  throw new UsageError(`${flag} takes a day (YYYY-MM-DD)${back ? ' or a number of days back (7d)' : ''}, not "${raw}"`);
}

/** How many lines a loose match shows: enough to see what it is, not a list to read as an answer. */
const LOOSE_SHOWN = 3;
/** What a search answers in, in tokens: its lines whole, the best first, and what does not fit counted. */
const SEARCH_BUDGET = 300;

function runSearch(db, { args, flags }) {
  need(args, 1, 'search');
  const limit = flags.n === undefined ? undefined : positiveInteger(flags.n, '-n needs a positive number');
  const since = dayFlag(flags.since, '--since', { back: true });
  const before = dayFlag(flags.before, '--before');
  for (const other of ['type', 'archived', 'all']) if (flags.turns && flags[other]) throw new UsageError(`--${other} is about memories, and --turns searches the journal instead — use one of the two`);
  if (flags.archived && flags.all) throw new UsageError('--all already shows what was archived, with every other state — use one of the two');
  const asked = args.join(' ');
  const kind = WORKFLOW_NAMES.includes(flags.type) ? 'procedure' : (memory.OLD_KINDS[flags.type] ?? flags.type);

  const { memories, conversations, more, moreSaid, elsewhere, loose, prefix, allElsewhere, byWord, didYouMean, rules, archived, revived } = searchAll(db, asked, {
    project: flags.project,
    type: kind,
    everywhere: flags.everywhere,
    all: flags.all,
    archived: flags.archived,
    turns: flags.turns,
    since,
    before,
    limit,
    budget: SEARCH_BUDGET,
  });

  const said = conversations.map(({ rank, ...hit }) => hit);
  if (flags.json) {
    // What the next search can be made of, each named only when there is something to say: the object a script reads stays as it was.
    const hints = { loose, ...(prefix ? { prefix } : {}), ...(Object.keys(allElsewhere).length > 0 ? { allWordsElsewhere: allElsewhere } : {}), ...(byWord.length > 0 ? { byWord } : {}), ...(didYouMean.length > 0 ? { didYouMean } : {}), ...(rules > 0 ? { rules } : {}), ...(archived > 0 ? { archived } : {}), ...(revived.length > 0 ? { revived } : {}) };
    return asJson(flags.turns ? { conversations: said, moreConversations: moreSaid, elsewhere } : { memories: memories.map(plainMemory), conversations: said, more, moreConversations: moreSaid, elsewhere, ...hints });
  }
  const places = (counts) => Object.entries(counts).map(([scope, n]) => `${scopeLabel(scope)} (${n})`).join(', ');
  const there = Object.keys(allElsewhere).map(scopeLabel);
  // Said under whatever is shown: the next search made from this one.
  const hints = [];
  if (byWord.length > 0) hints.push(`lines here holding each word: ${byWord.map((w) => `${w.word} ${w.lines}`).join(' · ')}`);
  if (didYouMean.length > 0) hints.push(`did you mean: ${didYouMean.map((w) => `${w.meant} (for "${w.word}")`).join(', ')}? Nothing was searched for in its place`);
  // Every word together, in a project not searched: that is where the answer is, and a count of any-word matches hid it.
  if (there.length > 0) hints.push(`all the words: ${places(allElsewhere)} — search there with --project ${there[0]}`);
  else if (Object.keys(elsewhere).length > 0) hints.push(`matches in other projects, not shown: ${places(elsewhere)} — add --project <name> or --everywhere`);
  // Where else every word stands: among the rules, which the block already carries, and among what was put away.
  if (rules > 0) hints.push(`${counted(rules, 'rule')} hold${rules === 1 ? 's' : ''} these words — rules are in the block every session starts with: --type rule`);
  if (archived > 0) hints.push(`${archived} archived hold${archived === 1 ? 's' : ''} these words: --archived`);
  if (revived.length > 0) hints.push(`brought back into force, being found: ${revived.map((id) => `m${id}`).join(', ')}`);

  // The same words said in turn after turn are one line, with how many times.
  const once = [];
  for (const hit of said) {
    const same = once.find((o) => o.hit.excerpt === hit.excerpt && o.hit.kind === hit.kind);
    if (same) same.times++;
    else once.push({ hit, times: 1 });
  }
  const lines = [...memories.map(foundLine), ...once.map(({ hit, times }) => `${saidLine(hit)}${times > 1 ? ` (said ${times} times)` : ''}`)];
  const rest = more + moreSaid;
  // A loose match says so before anything it shows, and shows little: read last, the warning came after eight lines taken for an answer.
  if (loose) {
    const unshown = lines.length - LOOSE_SHOWN + rest;
    return ['a loose match: no line holds two of these words — not an answer to rely on', ...lines.slice(0, LOOSE_SHOWN), ...(unshown > 0 ? [`… ${unshown} more, as loose`] : []), ...hints];
  }
  const out = [...lines];
  // A list cut short says so: by the lines asked for, or by the budget — narrower words are what finds the rest.
  if (rest > 0) out.push(`… ${rest} more did not fit — narrow the words`);
  // An explicit "nothing" is an answer: it is what lets an agent say "not in memory" instead of guessing.
  if (lines.length === 0) out.push(flags.turns ? `nothing in the journal for: ${asked}` : `nothing ${flags.archived ? 'archived' : kind === 'rule' ? 'among the rules' : kind === 'procedure' ? 'among the workflows' : 'in memory'} for: ${asked}`);
  // Found by how a word starts, not by the word: said, so "qwen" finding "Qwen3-4B" is not read as the word itself.
  else if (prefix) out.unshift(`no line holds ${asked.includes(' ') ? 'these words' : `"${asked}"`} as typed — these hold words that start with ${asked.includes(' ') ? 'them' : 'it'}:`);
  return [...out, ...hints];
}

/** One line of a search, whole: a memory (m12), or a turn (t481) or a reply (r3) with what was said around it. */
function runShow(db, { args, flags }) {
  const said = journalEntry(db, args[0]);
  if (said) return flags.json ? asJson({ [said.entry.kind]: said.entry, around: said.around }) : [saidDetail(said)];
  const row = memory.get(db, memory.parseId(args[0]));
  // What a held memory would take the place of on a yes: whoever asks the user shows them both (`heldForUser`, src/tools.mjs).
  const waits = row.state === 'unconfirmed' ? memory.waitsToReplace(db, row.id) : null;
  if (flags.json) return asJson({ memory: row, ...(waits ? { waitsToReplace: waits.id } : {}) });
  const turnKept = row.source_turn === null || db.prepare('SELECT 1 FROM user_turns WHERE id = ?').get(row.source_turn) !== undefined;
  return [detail(row, { turnKept, archivedFor: memory.archivedFor(db, row.id) })];
}

function savedLines({ memory: saved, similar, redacted, archived, topicTaken }) {
  const out = [`saved ${line(saved)}`];
  // One memory to a topic in a scope: named for one another memory holds, of either kind, it is kept as typed, without it.
  if (topicTaken) out.push(`topic ${topicTaken.topic} is m${topicTaken.id}'s: saved without a topic`);
  // One in, one out: said, with how the one put away is found again.
  if (archived) out.push(`${scopeLabel(saved.scope)} already held ${memory.capOf(saved.type)}: m${archived}, which the pass derived, was archived to make room — sumo search --archived finds it`);
  if (redacted > 0) out.push(`redacted ${redacted} secret-looking value${redacted === 1 ? '' : 's'} before storing`);
  if (similar.length > 0) {
    out.push(`similar — if m${saved.id} replaces one: sumo supersede <old-id> m${saved.id}`);
    for (const m of similar) out.push(`  ${line(m)}`);
  }
  return out;
}

function runAdd(db, { args, flags }) {
  need(args, 2, 'add');
  if (fromJob()) throw new Refusal(jobWrites());
  const [typed, ...text] = args;
  if (WORKFLOW_NAMES.includes(typed)) throw new UsageError(`a workflow has a title and steps, so it is saved with sumo learn, not sumo add:\n${LEARN_USAGE}`);
  // The kinds from before there were two are still taken, each as the kind it became, and said so.
  const type = memory.OLD_KINDS[typed] ?? typed;
  if (!memory.KINDS.includes(type)) throw new UsageError(`unknown kind "${typed}" — rule (how you want things done) or fact (something true to know); for a workflow: sumo learn`);
  const lines = runAddAs(db, type, text, flags);
  return type === typed ? lines : [...lines, `"${typed}" is read as ${type}: memory has two kinds now, rule and fact`];
}

function runAddAs(db, type, text, flags) {
  const body = text.join(' ');
  if (flags.pin && fromTool()) throw PIN_IS_THEIRS('save it without --pin, and they run sumo pin <id>');
  // From the model's shell, the user's word is checked against the user's words: what they never typed is held for
  // them (`held_for = 'shell'`) and asked about in the block, never active and never dropped unseen.
  // Said in a turn, it is kept with that turn: forgotten later, the pass that reads the conversation does not file it again.
  // The same sentence again is the memory already there: a second copy is a second line of every block.
  const replaces = flags.supersedes === undefined ? undefined : memory.parseId(flags.supersedes);
  const actor = fromTool() ? 'model-shell' : 'user';
  const known = memory.sameStatement(db, { type, body, project: flags.project });
  if (known) {
    // Named as replacing another: the one already there replaces it, and no second copy is made to do so.
    // The same sentence is one memory whatever its kind: filed as the other, it is said how to file it anew.
    const other = known.type === type ? '' : ` (it is a ${known.type}: to make it a ${type}, sumo forget m${known.id}, then add it again)`;
    if (replaces === undefined || replaces === known.id) return [`already known as ${line(known)} — nothing was added${other}`];
    if (theirsToRetire(db, replaces)) return [`already known as ${line(known)} — nothing was added`, ...TO_APPROVE(db, replaces, `sumo supersede m${replaces} m${known.id}`, 'putting another in its place')];
    memory.supersede(db, replaces, known.id, undefined, { actor });
    return [`already known as ${line(known)} — nothing was added; it now replaces m${replaces}`];
  }
  const said = fromTool() ? saidByUser(db, body) : null;
  const held = fromTool() && !said;
  const waits = memory.sameStatement(db, { type, body, project: flags.project, which: 'held' });
  // Nor is a guess saved again a second question: the one that waits is named — and given what it is now said to
  // replace, for their yes to make so.
  if (waits && held) {
    if (replaces !== undefined) memory.replaceOnYes(db, waits.id, replaces, { actor });
    return [`already held as ${line(waits)} — it waits for the user's yes (sumo confirm m${waits.id})${replaces === undefined ? '' : `, and then replaces m${replaces}`}; nothing was added`];
  }
  // A guess they said no to is not put to them again: only a message of theirs saying it makes it theirs.
  const refused = held ? memory.sameStatement(db, { type, body, project: flags.project, which: 'rejected' }) : null;
  if (refused) return [`the user rejected this as ${line(refused)} — nothing was added; it is theirs to say`];
  // The user has said it since — in a turn, or by typing this very command: the copy that waited is theirs now, kept
  // with the turn it was said in, and no second one is made beside it.
  if (waits) {
    const kept = memory.confirm(db, waits.id, { byUser: !fromTool(), sourceSession: said?.session_id, sourceTurn: said?.id, replace: (old) => !theirsToRetire(db, old.id) });
    const named = replaces !== undefined && replaces !== kept.id && kept.replaced !== replaces && kept.unreplaced !== replaces;
    const asked = [kept.unreplaced, named && theirsToRetire(db, replaces) ? replaces : null].filter(Boolean);
    const also = named && !asked.includes(replaces) ? memory.supersede(db, replaces, kept.id, undefined, { actor }) : null;
    // Both, when it waited to replace one and is now named as replacing another.
    const replaced = [kept.replaced, also ? replaces : null].filter(Boolean).map((old) => `m${old}`);
    return [
      `confirmed ${line(kept)} — ${fromTool() ? 'the user has said it since' : 'it is yours now'}; nothing was added${replaced.length > 0 ? `; it now replaces ${replaced.join(' and ')}` : ''}`,
      ...asked.flatMap((old) => TO_APPROVE(db, old, `sumo supersede m${old} m${kept.id}`, 'putting another in its place')),
    ];
  }
  const saved = memory.add(db, {
    type,
    body,
    sourceSession: said?.session_id,
    sourceTurn: said?.id,
    project: flags.project,
    topic: flags.topic,
    pin: flags.pin,
    // Theirs at once, from the model's shell, is what they said — not that it replaces a rule of theirs: that is asked.
    supersedes: replaces !== undefined && !held && theirsToRetire(db, replaces) ? undefined : replaces,
    provenance: flags.observed ? 'observed' : 'stated',
    heldFor: held ? 'shell' : undefined,
    // The conversation the shell was run from, also before anything was said in it: a yes in another is no yes to this.
    heldIn: held ? shellSession() ?? latestTurn(db)?.session_id : undefined,
    writtenBy: byUser(),
  });
  if (replaces !== undefined && !held && saved.memory.superseded_by === null && memory.get(db, replaces).state === 'active' && fromTool()) {
    return savedLines(saved).concat(TO_APPROVE(db, replaces, `sumo supersede m${replaces} m${saved.memory.id}`, 'putting another in its place'));
  }
  const stays = saved.waitsToReplace ? [`m${saved.waitsToReplace} stays as it is: a memory that waits replaces nothing until the user says yes (sumo confirm m${saved.memory.id})`] : [];
  // Its scope is full of what only the user may let go: it waits, and the line says how to choose.
  // On a home that waits to be adopted the scope may hold more than its cap, and what makes room is the adoption.
  if (saved.full && adoptDue(db)) {
    const holds = db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE scope = ? AND type = ? AND state = 'active' AND scan_key IS NULL`).get(saved.memory.scope, type).n;
    return savedLines(saved).concat(`held: ${scopeLabel(saved.memory.scope)} holds ${holds} ${type}s, over the ${memory.capOf(type).split(' ')[0]} a scope holds, each one the user's own — this home waits to be adopted: sumo memory adopt sorts them and makes room (or they let one go: sumo forget <id>), then sumo confirm m${saved.memory.id}`);
  }
  if (saved.full) return savedLines(saved).concat(`held: ${scopeLabel(saved.memory.scope)} already holds ${memory.capOf(type)}, each one the user's own, and nothing of theirs is put away by code — they let one go (sumo forget <id>, or the memory page: sumo memory), then sumo confirm m${saved.memory.id}`);
  return savedLines(saved).concat(held ? [HELD(saved.memory.id), ...(fromClaudeCode() ? [] : [AS_TYPED])] : [], stays);
}

function runLearn(db, { args, flags }) {
  need(args, 1, 'learn');
  if (fromJob()) throw new Refusal(jobWrites());
  const body = fromFile(flags) ?? (process.stdin.isTTY ? '' : readStdin());
  if (!body.trim()) throw new UsageError('no steps given — pipe them in, or use --from-file <path>');
  const title = args.join(' ');
  const held = fromTool() && !saidByUser(db, [title, flags.cue ?? '', body].join(' '));
  const saved = memory.add(db, { type: 'procedure', title, cue: flags.cue, gate: flags.gate, body, project: flags.project, heldFor: held ? 'shell' : undefined, writtenBy: byUser() });
  return savedLines(saved).concat(flags.gate ? [`gates shell commands matching: ${flags.gate}`] : [], held ? [HELD(saved.memory.id)] : []);
}

/** `sumo pin` and `sumo unpin`: the user's alone — from the model's shell it is said what they would run. */
function runPin(db, args, pinned) {
  const id = memory.parseId(args[0]);
  if (fromTool()) throw PIN_IS_THEIRS(`they run sumo ${pinned ? 'pin' : 'unpin'} m${id}`);
  return [`${pinned ? 'pinned' : 'unpinned'} ${line(memory.setPinned(db, id, pinned, { actor: 'user' }))}`];
}

function runGate(db, { args }) {
  need(args, 2, 'gate');
  const id = memory.parseId(args[0]);
  const words = args[1] === 'off' ? null : args.slice(1).join(' ');
  // What a workflow the user taught holds back is theirs to change: from the model's shell it is put to them, as a retirement is.
  if (theirsToRetire(db, id)) throw new Refusal(TO_APPROVE(db, id, `sumo gate m${id} ${words ?? 'off'}`, 'changing what it gates', 'workflow').join('\n'));
  const saved = memory.setGate(db, id, words, { actor: fromTool() ? 'model-shell' : 'user' });
  // Asked from another harness's shell and now done by the user: the gate changed, the workflow stands, so the request is spent here.
  if (!fromTool()) memory.retireAnswered(db, id, `sumo gate m${id} ${words ?? 'off'}`);
  return [saved.gate ? `${line(saved)}\ngates shell commands matching: ${saved.gate}` : `${line(saved)}\nno gate — its cue words are matched instead`];
}

function runSupersede(db, { args }) {
  need(args, 2, 'supersede');
  const [from, to] = [memory.parseId(args[0]), memory.parseId(args[1])];
  if (from !== to && theirsToRetire(db, from) && memory.get(db, to).state === 'active') throw new Refusal(TO_APPROVE(db, from, `sumo supersede m${from} m${to}`, 'putting another in its place').join('\n'));
  const old = memory.supersede(db, from, to, undefined, { actor: fromTool() ? 'model-shell' : 'user' });
  return [`superseded ${line(old)}`];
}

/**
 * A reply that says yes to the question put, and nothing else: the whole turn is the yes — "yes", "ok, keep that",
 * "yep, correct". An "ok" that opens the next order ("ok now run the tests") answers no question, and once let the
 * model's shell confirm a guess of its own; so did "thanks" and "please", which are courtesies.
 */
const YES = /(?:yes|yep|yeah|yup|y|correct|right|that['’]?s right|confirm(?:ed)?(?: (?:it|that))?|ok(?:ay)?|sure|true|exactly|agreed?|keep (?:it|that)|do (?:it|that))/.source;
const AFFIRMS = new RegExp(`^\\s*${YES}(?:[\\s,.!]+${YES})*[\\s.!]*$`, 'i');

/**
 * A memory held for the user made theirs. One the model's shell saved without the user's words (`held_for = 'shell'`,
 * a guess) is confirmed from the chat's shell only once the user has spoken since it was made, and said yes, or said
 * the thing itself: a model may not add a guess and vouch for it in one go, nor a page tell it to. From another
 * harness's shell never: no yes said there is heard. One held because its conversation read the web or an MCP server
 * only the user confirms (memory.confirm).
 */
function runConfirm(db, { args }) {
  const id = memory.parseId(args[0]);
  // An archived memory is brought back. One the user dropped is theirs to bring back; one sumo put away by itself anyone may.
  if (memory.get(db, id).state === 'archived') {
    if (fromTool() && !memory.putAwayByItself(db, id)) throw new Refusal(`m${id} was dropped by the user (${memory.archivedFor(db, id)}): bringing it back is theirs — they run sumo confirm m${id}`);
    const back = memory.revive(db, id, { actor: fromTool() ? 'model-shell' : 'user' });
    return [`brought back ${line(back)}`, ...(back.archived ? [`m${back.archived}, which the pass derived, was archived to make room`] : [])];
  }
  let yes = null;
  if (fromTool()) {
    const row = memory.get(db, id);
    // Their whole latest message, typed since it was held, in a conversation the question was put in — its block or a
    // card asked about it: the yes, or the thing itself. A yes typed where nobody asked answers something else.
    const turn = latestTurn(db);
    const where = memory.heldIn(db, id);
    // What the model's shell saved is also answered in the conversation it was saved in — where the model asks — and one
    // saved before conversations were written on a save names none. What the pass held is asked only by a block or a card.
    const savedHere = row.held_for === 'shell' && (where === null || where === turn?.session_id);
    const here = turn && (savedHere || askedIn(db, turn.session_id, `asked:m${id}`));
    const since = turn && turn.ts > row.created_at && here ? turn.text.trim() : null;
    // One line, and no question: "yes？" is not a yes, nor is the thing itself asked.
    const plain = since !== null && !LINE_ENDS.test(since) && !asks(since);
    const itself = plain && saysAs(row.body, since);
    if (row.state === 'unconfirmed' && row.held_for !== 'outside' && fromClaudeCode()) {
      throw new Refusal(`m${id} waits for the user's yes, and ${OUTSIDE_SUMO} — sumo confirm m${id}, or sumo reject m${id} — or answers in sumo's chat, which asks them`);
    }
    if (row.state === 'unconfirmed' && row.held_for !== 'outside' && !(plain && (AFFIRMS.test(since) || itself))) {
      throw new UsageError(`m${id} waits for the user's yes, and they have not said it since it was made: ask them first (the ask tool), then sumo confirm m${id} — or they confirm it on the memory page, /memory`);
    }
    // One yes, one thing: a yes that confirmed one guess, or let one retirement through, answers no other question.
    if (row.state === 'unconfirmed' && row.held_for !== 'outside' && !itself) {
      const was = memory.yesTo(db, turn.id);
      if (was !== null && was !== id) throw new UsageError(`one yes answers one question: that yes was to m${was} — ask about m${id}`);
      yes = turn.id;
    }
  }
  // A statement the pass held because it would take the place of the user's own was asked about as that — both
  // shown — so their yes is to the replacement. A guess of the model's own that names what it replaces is not.
  const asReplacement = memory.get(db, id).held_for === 'own';
  const kept = memory.confirm(db, id, { byUser: !fromTool(), yes, replace: (old) => asReplacement || !theirsToRetire(db, old.id) });
  return [`confirmed ${line(kept)}`, ...(kept.replaced ? [`m${id} now replaces m${kept.replaced}`] : []), ...(kept.unreplaced ? TO_APPROVE(db, kept.unreplaced, `sumo supersede m${kept.unreplaced} m${id}`, 'putting another in its place') : [])];
}

/** One turn or reply as a purge lists it: its id, its day, the start of its words. */
const SAID_SHOWN = 100;
const saidRow = (mark, row) => `  ${mark}${row.id} · ${localDay(row.ts)} · ${clip(row.text, SAID_SHOWN)}`;
const MENTIONS = 'other mentions may remain — find them: sumo search "<words>" --turns, erase one: sumo forget --purge t12';
const stillIn = (failed) => (failed.length > 0 ? [`still in ${failed.length} backup${failed.length === 1 ? '' : 's'} that could not be cleaned — delete ${failed.length === 1 ? 'it' : 'them'} by hand: ${failed.join(' ')}`] : []);
/** A spool left by an older sumo may say what is purged, and is searched by nothing: said, with how to be rid of it. */
const unsearched = () => [
  ...(leftSpool() ? [`not searched: the spool left from when sumo heard Claude Code, which nothing reads now — delete it: rm -r ${leftSpool()}`] : []),
  // The plans and exports sumo memory adopt wrote hold memory as it read then.
  ...(existsSync(paths().adopt) ? [`not searched: the plans and the readable exports sumo memory adopt wrote (its database copies were cleaned) — delete them: rm -r ${paths().adopt}`] : []),
];
const fromCopies = (cleaned) => (cleaned > 0 ? `, and from ${cleaned} backup${cleaned === 1 ? '' : 's'}` : '');

/**
 * `sumo forget --purge t12`: one turn or reply erased for good, from the database and the backups — shown
 * first, its id typed back. How a mention that a memory's purge left behind is taken out.
 */
async function purgeSaid(db, entry, flags) {
  const mark = `${entry.kind === 'turn' ? 't' : 'r'}${entry.id}`;
  const shown = `${saidRow(entry.kind === 'turn' ? 't' : 'r', entry).trimStart()}\nErase ${mark} for good, from every backup too? Type ${mark} to confirm: `;
  if (!(await confirmed(flags, `erasing ${mark} for good cannot be undone`, shown, [mark]))) throw new Error(`nothing was erased — the answer was not ${mark}`);
  const cites = memory.purgeRow(db, entry);
  const { cleaned, failed } = purgeRowFromBackups(entry);
  return [
    `purged ${mark} — erased, not recoverable${fromCopies(cleaned)}`,
    ...cites.map((id) => `m${id} was drawn from it and still holds its words: sumo forget m${id} --purge erases it too`),
    ...stillIn(failed),
    ...unsearched(),
  ];
}

async function runForget(db, { args, flags }) {
  need(args, 1, 'forget');
  // A turn or a reply by its id: never merely forgotten — the journal has no history to keep it in — only erased.
  const entry = /^[tr]\d+$/i.test(args[0]) ? args[0].toLowerCase() : null;
  if (entry && !flags.purge) throw new UsageError(`${entry} is a turn or a reply, which is erased or kept: sumo forget --purge ${entry} erases it for good. A memory is forgotten by its id, like m12`);
  // Erased for good, from the backups too: only the user decides that. A forget without --purge keeps the history.
  if (flags.purge && fromTool()) {
    throw new Refusal(entry ? `erasing a turn or a reply for good is the user's to do: they run sumo forget --purge ${entry} themselves` : `erasing a memory for good is the user's to do: they run sumo forget ${args[0]} --purge themselves. sumo forget ${args[0]} stops it being true and keeps its history`);
  }
  if (entry) return purgeSaid(db, journalEntry(db, entry).entry, flags);
  const id = memory.parseId(args[0]);
  if (flags.purge) {
    // Seen before it goes: the memory as it stands, each turn and reply that goes with it, and its id typed back — the strongest yes, for what no backup brings back.
    const reach = memory.purgeReach(db, memory.get(db, id));
    const with_ = [reach.turns.length > 0 ? counted(reach.turns.length, 'turn') : '', reach.replies.length > 0 ? counted(reach.replies.length, 'reply', 'replies') : ''].filter(Boolean);
    const going = with_.length > 0 ? [`with it go ${with_.join(' and ')} that say${reach.turns.length + reach.replies.length === 1 ? 's' : ''} it:`, ...reach.turns.map((r) => saidRow('t', r)), ...reach.replies.map((r) => saidRow('r', r))] : [];
    const shown = [line(memory.get(db, id)), ...going, `Erase m${id} for good, from every backup too? Type m${id} to confirm: `].join('\n');
    if (!(await confirmed(flags, `erasing m${id} for good cannot be undone`, shown, [`m${id}`, String(id)]))) throw new Error(`nothing was erased — the answer was not m${id}`);
  }
  if (!flags.purge && theirsToRetire(db, id)) throw new Refusal(TO_APPROVE(db, id, `sumo forget m${id}`, 'letting it go').join('\n'));
  const gone = memory.forget(db, id, { purge: flags.purge, actor: fromTool() ? 'model-shell' : 'user' });
  if (!flags.purge) return [`forgot ${line(gone)}`];
  const { cleaned, failed } = purgeFromBackups(gone);
  const turns = gone.erased_turns.length;
  const echoes = gone.erased_replies.length;
  // Said as it was done: the sentence it cites, then whatever else of the journal said it whole.
  const cited = gone.erased_source !== null;
  const more = turns - (cited ? 1 : 0);
  const went = cited
    ? `, with the sentence it came from${more > 0 ? ` and ${more} more turn${more === 1 ? ' that says it' : 's that say it'}` : ''}${echoes > 0 ? ` and ${counted(echoes, 'reply', 'replies')} of sumo's that said it back` : ''}`
    : turns + echoes > 0 ? `, with ${[turns > 0 ? counted(turns, 'turn') : '', echoes > 0 ? counted(echoes, 'reply', 'replies') : ''].filter(Boolean).join(' and ')} that say${turns + echoes === 1 ? 's' : ''} it`
    : '';
  return [
    `purged m${gone.id} — erased, not recoverable${went}${fromCopies(cleaned)}${cited || turns + echoes > 0 ? '' : "; no sentence of the user's was tied to it — sumo search --turns finds one if it is there"}`,
    // Each row that went, as the question listed them: with --yes this is the only place they are said.
    ...gone.erased_turns.map((r) => saidRow('t', r)),
    ...gone.erased_replies.map((r) => saidRow('r', r)),
    ...stillIn(failed),
    ...unsearched(),
    // Only what says the memory whole went with it: a conversation that mentions part of it is the user's to find and judge.
    MENTIONS,
  ];
}

function runProject(db, { args, flags }) {
  const [sub, ...rest] = args;
  if (flags.json && sub !== 'list') throw new UsageError('--json goes with sumo project list');
  switch (sub) {
    case 'add': {
      need(rest, 1, 'project');
      // An empty path is this folder to the file system, and nobody typed "" to mean that.
      if (!rest[0].trim()) throw new UsageError(`project add needs a path, and "${rest[0]}" is none — sumo project add <path>`);
      const { project, created, restored, changes } = projects.addProject(db, rest[0], { slug: flags.slug, aliases: flags.alias });
      const rescanned = `rescanned (${changes.added} new, ${changes.updated} changed, ${changes.removed} gone)`;
      const summary = created ? `registered ${project.slug}` : restored ? `${project.slug} is back from the archive — ${rescanned}` : `${project.slug} was already registered — ${rescanned}`;
      // A name asked for a project that has one already is said to be unused, not dropped without a word.
      const kept = !created && flags.slug !== undefined && flags.slug !== project.slug ? [`--slug is for a new project: this one keeps the name ${project.slug} (an alias adds a name: --alias ${flags.slug})`] : [];
      return [summary, ...kept, card(db, project.slug)];
    }
    case 'show':
      need(rest, 1, 'project');
      return [forPerson(card(db, rest[0]))];
    case 'list': {
      const all = projects.listProjects(db, { includeArchived: flags.all });
      if (flags.json) return asJson({ projects: all.map((p) => ({ ...p, aliases: projects.aliasesOf(db, p.slug) })) });
      if (all.length === 0) {
        // None in use is not none at all: archived ones are said, with how to see them.
        const archived = flags.all ? 0 : projects.listProjects(db, { includeArchived: true }).length;
        return [archived > 0 ? `no active projects — ${archived} archived: sumo project list --all` : 'no projects registered — sumo project add <path>'];
      }
      return all.map((p) => {
        const aliases = projects.aliasesOf(db, p.slug);
        return `${p.slug}  ${p.path}${aliases.length ? `  (also: ${aliases.join(', ')})` : ''}${p.status === 'archived' ? '  [archived]' : ''}`;
      });
    }
    case 'rescan': {
      need(rest, 1, 'project');
      const changes = projects.rescan(db, rest[0]);
      return [`rescanned: ${changes.added} new, ${changes.updated} changed, ${changes.removed} gone`, card(db, rest[0])];
    }
    case 'alias': {
      need(rest, 2, 'project');
      const project = projects.getProject(db, rest[0]);
      return [`${projects.addAlias(db, project.slug, rest[1])} now means ${project.slug}`];
    }
    case 'archive':
      need(rest, 1, 'project');
      return [`archived ${projects.archive(db, rest[0])} — its memories are kept, it just stops coming up`];
    default:
      throw noSuch('project', sub);
  }
}

/**
 * Everything on stdin. Read in pieces: a pipe another process left non-blocking answers EAGAIN while its writer is
 * still writing, and `readFileSync(0)` gives up there — a brief over the pipe's buffer was lost on a loaded machine.
 */
function readStdin() {
  const chunks = [];
  const buffer = Buffer.alloc(65536);
  for (;;) {
    let read;
    try {
      read = readSync(0, buffer, 0, buffer.length, null);
    } catch (error) {
      if (error.code === 'EAGAIN') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        continue;
      }
      if (error.code === 'EOF') break;
      throw error;
    }
    if (read === 0) break;
    chunks.push(Buffer.from(buffer.subarray(0, read)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Long text comes on stdin so one allow rule (`Bash(sumo *)`) covers every job command; --from-file is the fallback. */
function stdinText(flags) {
  return fromFile(flags) ?? (process.stdin.isTTY ? '' : readStdin());
}

/**
 * The text `--from-file` names, or null when the flag was not given. A path that is none, a file that is not there,
 * cannot be read or holds nothing is a usage error said before anything is written — and never a reason to read
 * stdin instead: `--from-file ""` asked for a file.
 */
function fromFile(flags) {
  const path = flags['from-file'];
  if (path === undefined) return null;
  if (!path.trim()) throw new UsageError('--from-file needs the path of a file');
  if (path === '-') throw new UsageError('--from-file takes the path of a file — text on stdin is read when --from-file is not given');
  // Opened once, without waiting — a pipe with nobody writing would be waited on for ever, and a device has no end —
  // then judged and read through that one descriptor: looked at by name and opened by name, it could be another file by then.
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (cause) {
    // A socket cannot be opened at all (ENXIO, EOPNOTSUPP): said as what it is.
    const what = cause.code === 'ENOENT' ? 'no such file' : cause.code === 'ENXIO' || cause.code === 'EOPNOTSUPP' ? null : (cause.code ?? cause.message);
    throw new UsageError(what === null ? `--from-file ${path} is not a file: it is a socket` : `--from-file ${path} cannot be read: ${what}`);
  }
  let text;
  try {
    const kind = fstatSync(fd);
    if (kind.isDirectory()) throw new UsageError(`--from-file ${path} cannot be read: it is a folder`);
    if (!kind.isFile()) throw new UsageError(`--from-file ${path} is not a file: it is a ${kind.isFIFO() ? 'pipe' : kind.isSocket() ? 'socket' : 'device'}`);
    text = readFileSync(fd, 'utf8');
  } catch (cause) {
    if (cause instanceof UsageError) throw cause;
    throw new UsageError(`--from-file ${path} cannot be read: ${cause.code ?? cause.message}`);
  } finally {
    closeSync(fd);
  }
  if (!text.trim()) throw new UsageError(`--from-file ${path} is empty`);
  return text;
}

/** The lines `new` and `retry` both print: the job, its route, and exactly what to start it with. Several attempts are one line each. */
function createdLines(job, warnings, attempts = null) {
  if (attempts) {
    return [
      ...attempts.map((a) => `created ${jobs.jobLine(a, 'not started')}`),
      ...warnings,
      `route: ${job.model}/${job.effort} — ${job.route_reason}`,
      `run each: ${attempts.map((a) => `sumo job run ${a.id}`).join(' · ')} — once all have closed, the best verified one is brought back`,
    ];
  }
  return [
    `created ${jobs.jobLine(job, 'not started')}`,
    ...warnings,
    `route: ${job.model}/${job.effort} — ${job.route_reason}`,
    `run it: sumo job run j${job.id}   (append & to carry on without waiting for it) — inside the chat: delegate with job j${job.id}`,
  ];
}

/** A job's own tab in Herdr: it says it is working, and a line typed into the tab is a message to the job. `herdr` is herdr.mjs, loaded by the run. */
function tabBegins(db, job, print, herdr) {
  print?.(job);
  herdr.reportAgent(herdr.runHerdr, process.env, { job, state: 'working', message: job.title });
  if (process.stdin.isTTY) {
    const typed = createInterface({ input: process.stdin });
    typed.on('line', (line) => {
      if (!line.trim()) return;
      try {
        jobs.tell(db, job.id, line);
      } catch (cause) {
        // A job that has closed itself can still be saying its last words; a line it cannot take is said back, not thrown at the run.
        process.stdout.write(`${cause.message}\n`);
      }
    });
    process.stdin.unref();
  }
}
function tabEnds(job, status, herdr) {
  process.stdin.pause();
  herdr.reportAgent(herdr.runHerdr, process.env, { job, state: job.status === 'needs_input' ? 'blocked' : 'idle', message: status });
  herdr.closeJobTab(herdr.runHerdr, process.env);
}

/** How long a job's run lock may stand free with no end written before the process running it is taken for gone: a run lets its lock go a moment before its end is written. */
const GONE_MS = 5000;

/**
 * `sumo job watch <id>`: what a job running in the chat is doing, as it does it — what its Herdr tab shows, and
 * what any terminal can show. A line typed here is said to the job. Ends with how the run ended.
 */
async function watchJob(db, id) {
  const herdr = await import('./herdr.mjs');
  try {
    return await watchRun(db, id, herdr);
  } catch (cause) {
    // A watcher that ends before its run does — a job this home does not know, one never started — still closes the tab sumo
    // opened for it: left at a shell prompt, that tab outlived every such job.
    herdr.closeJobTab(herdr.runHerdr, process.env);
    throw cause;
  }
}

/** How often a watcher says again what a job that prints nothing is doing: the request or the check it waits on, and for how long. */
const STATE_SAID_MS = 60_000;

async function watchRun(db, id, herdr) {
  const job = jobs.getJob(db, id);
  if (!existsSync(jobs.liveFile(id)) && job.status !== 'running' && job.status !== 'needs_input') {
    herdr.closeJobTab(herdr.runHerdr, process.env);
    return [`j${id} is ${job.status} — nothing is running`];
  }
  // A job made but never started has no record to follow: that is said, not waited on for ever. A run starting this
  // moment writes its record within a few seconds, or holds its lock while it gets there.
  for (let waited = 0; !existsSync(jobs.liveFile(id)); waited += 250) {
    if (waited >= 5000 && heldBy(jobs.runLockFile(id)) === null) throw new Error(`j${id} has not started — run it: sumo job run j${id}, or in the chat: delegate with job j${id}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  // The record opens with the job's own line, so nothing is printed for it here.
  tabBegins(db, job, undefined, herdr);
  let at = 0;
  // A character split across two reads is held until its other half arrives.
  const decoder = new StringDecoder('utf8');
  // The chat running the job holds its run lock: free for a while with no end written, that chat is gone — closed
  // or crashed — and nothing will write the end, so the watch ends here rather than waiting for ever.
  let free = 0;
  // A check that runs for minutes, or a request that waits, prints nothing meanwhile: every minute the watcher says what the
  // job is doing and for how long — and that it has stalled, when it has.
  let stateSaid = Date.now();
  for (;;) {
    // Looked at before reading, so nothing written before the end is missed.
    const ended = existsSync(jobs.endFile(id));
    const before = at;
    at = copyFrom(jobs.liveFile(id), at, decoder);
    if (ended) break;
    free = heldBy(jobs.runLockFile(id)) === null ? free + 250 : 0;
    if (free >= GONE_MS) break;
    if (at !== before) stateSaid = Date.now();
    else if (Date.now() - stateSaid >= STATE_SAID_MS) {
      const doing = jobs.doingLine(db, id);
      if (doing) process.stdout.write(safeForTerminal(`  … ${doing}\n`));
      stateSaid = Date.now();
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const lines = existsSync(jobs.endFile(id))
    ? safeForTerminal(readFileSync(jobs.endFile(id), 'utf8')).trimEnd().split('\n')
    : [`j${id} stopped without an end: the process running it is gone — sumo job show j${id} says where it got to`];
  tabEnds(jobs.getJob(db, id), lines[0], herdr);
  return lines;
}

/** Writes what a file gained since `at`, and says where it ends now. A file not there yet has gained nothing. */
function copyFrom(file, at, decoder) {
  let fd;
  try {
    fd = openSync(file, 'r');
  } catch {
    return at;
  }
  try {
    const size = fstatSync(fd).size;
    // A run that began again starts its record afresh: read it from the top.
    const from = size < at ? 0 : at;
    if (size > from) {
      const chunk = Buffer.alloc(size - from);
      readSync(fd, chunk, 0, chunk.length, from);
      // What a job wrote is shown, never obeyed: colours pass, every other escape is dropped.
      process.stdout.write(safeForTerminal(decoder.write(chunk)));
    }
    return size;
  } finally {
    closeSync(fd);
  }
}

/** A job closed from a shell has its worktree settled here — unless it is the job's own shell, whose run settles it once the run ends. */
const settleHere = (db, id) => (process.env.SUMO_JOB === String(id) ? [] : jobs.settle(db, id));

async function runJob(db, { args, flags }) {
  const [sub, rawId] = args;
  if (flags.json && sub !== 'list' && sub !== 'stats') throw new UsageError('--json goes with sumo job list and sumo job stats');
  if (sub === 'new') {
    if (!flags.project) throw new UsageError(`usage: ${USAGE.job}`);
    // 2 or 3 as written: read as a number, "1", "2.0", "0x2" and " 3" were each taken for a count nobody typed.
    if (flags.attempts !== undefined && !/^[23]$/.test(flags.attempts)) throw new UsageError('--attempts is 2 or 3');
    const { job, jobs: attempts, warnings } = await jobs.newJob(db, {
      project: flags.project,
      title: flags.title,
      agent: flags.agent,
      task: stdinText(flags),
      guide: flags.guide,
      reviews: flags.reviews === undefined ? undefined : jobs.parseJobId(flags.reviews),
      testsMayChange: Boolean(flags['tests-may-change']),
      attempts: flags.attempts === undefined ? 1 : Number(flags.attempts),
    });
    return createdLines(job, warnings, attempts);
  }
  if (sub === 'list') {
    // A list has no status to set: read and dropped, `--status DONE` would look like a filter that found everything.
    if (flags.status !== undefined) throw new UsageError('--status goes with sumo job finish — sumo job list [--all] lists them');
    const all = jobs.listJobs(db, { all: flags.all });
    if (flags.json) return asJson({ jobs: [...all], more: all.more });
    if (all.length === 0) return [flags.all ? 'no jobs yet — sumo job new --project <name> --title <what> starts one' : 'no open jobs'];
    return [...all.map((job) => `${jobs.jobLine(job, job.shown)}${job.activity ? `   — ${job.activity}` : ''}${job.meter ? ` · ${job.meter}` : ''}`), ...(all.more > 0 ? [`… ${all.more} older — sumo job show <id> for one of them`] : [])];
  }
  if (sub === 'stats') {
    return flags.json ? asJson({ routes: jobs.stats(db, { project: flags.project, rows: true }) }) : jobs.stats(db, { project: flags.project });
  }
  if (sub === 'retry') {
    if (rawId === undefined) throw new UsageError('sumo job retry needs a job id, like j17 — sumo job list shows them');
    const { job, warnings } = await jobs.retry(db, jobs.parseJobId(rawId));
    return createdLines(job, warnings);
  }
  if (!['brief', 'note', 'ask', 'answer', 'tell', 'finish', 'show', 'abandon', 'baseline', 'verify', 'changes', 'run', 'watch'].includes(sub)) {
    throw noSuch('job', sub);
  }
  if (rawId === undefined) throw new UsageError(`sumo job ${sub} needs a job id, like j17 — sumo job list shows them`);
  // An answer and a message reach a job as the user's own words: a job's shell, or text it read, never speaks for the user.
  if ((sub === 'tell' || sub === 'answer') && process.env.SUMO_JOB) {
    throw new Refusal(`Refused: j${process.env.SUMO_JOB} runs this command, and only the user answers or tells a job. Ask instead: the ask tool.`);
  }
  const id = jobs.parseJobId(rawId);
  switch (sub) {
    case 'brief':
      return [jobs.brief(db, id)];
    case 'run': {
      // The job runs here, in Sumo's own loop, on the route the router chose; it closes itself the way its brief says.
      // On a terminal the work is shown as it happens — the lines a Herdr pane shows; piped, only how it ended.
      // One queued behind jobs still open is not run, whoever asks: said before anything else is, with what would start it.
      const open = jobs.getJob(db, id).queued ? jobs.afterOf(jobs.getJob(db, id)).map((dep) => jobs.standingOf(db, dep)).filter((s) => s.state === 'open') : [];
      if (open.length > 0) throw new Refusal(`j${id} is queued: ${open.map((s) => `j${s.id} is ${s.status}`).join(', ')} — it starts once ${open.length === 1 ? 'that has' : 'those have'} closed DONE: sumo job run j${open[0].by}`);
      // A job on a Cursor model is run with Cursor's key, and needs no other; one on Claude, with an Anthropic credential.
      const jobModel = jobs.getJob(db, id).model ?? '';
      if (laneOf(jobModel) === 'cursor') {
        if (!cursorKeyIn()) throw new NeedsCredential(`j${id} not started — it is routed to a Cursor model and this shell has no CURSOR_API_KEY: export it first`);
      } else if (laneOf(jobModel) === 'openai') {
        const spec = endpointSpec(jobModel, db);
        if (!spec) throw new Refusal(`j${id} not started — ${jobModel} is no longer configured in sumo config`);
        if (!modelCredentialAvailable(jobModel)) throw new NeedsCredential(`j${id} not started — export ${spec.keyEnv} in the shell that runs sumo`);
      } else if (!resolveAnthropicCredential()) {
        throw new NeedsCredential(`j${id} not started — this shell has no Anthropic credential. Inside the chat, the delegate tool runs it; in a terminal, export CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY first`);
      }
      // One queued behind other jobs is started first, now that they have all closed DONE; had one closed any other way,
      // it is closed as not started, with whatever was queued behind it.
      const begun = jobs.startQueued(db, id);
      if (begun.closed) throw new Refusal(begun.closed.map(({ line }) => line).join('\n') || `j${id} could not be started`);
      if (begun.elsewhere) throw new Refusal(`j${id} was started elsewhere a moment ago — sumo job show ${id}`);
      // The run's own machinery, loaded only for a run: the loop brings the SDK, and no other command needs any of it.
      const [{ jobPrinter }, { runJob: runJobLoop, runLines }, herdr, { redact }] = await Promise.all([import('./chat.mjs'), import('./loop.mjs'), import('./herdr.mjs'), import('./redact.mjs')]);
      // What the model and its commands print reaches this terminal as text only: no escape of theirs titles the window or writes the clipboard.
      const shown = process.stdout.isTTY ? jobPrinter((t) => process.stdout.write(safeForTerminal(t)), styles(colourEnabled())) : {};
      // And it is written down as it happens, without its secrets, as a job run in the chat is: `sumo job watch` follows it from
      // any terminal, and with nobody at this one — piped, in a script — a stall is still on record.
      const followed = (each) => {
        const record = jobPrinter((t) => jobs.appendLive(each, redact(t).text), styles(false), { clean: (t) => redact(t).text });
        return Object.fromEntries(Object.keys(record).map((heard) => [heard, (...said) => (record[heard](...said), shown[heard]?.(...said))]));
      };
      // Ctrl-C stops the run the way Esc stops one in the chat: what it started is stopped, and how it ended is still said.
      const stop = new AbortController();
      const interrupt = () => stop.abort();
      process.once('SIGINT', interrupt);
      // What follows the job unasked — a retry one step up of a first attempt that failed, a review of risky work done — runs
      // here after it, the same way, and each is said in turn. The job's tab is the first one's: what is typed there goes to it.
      let ran;
      let last;
      try {
        ran = await jobs.runFollowed(
          db,
          id,
          async (each, warnings = []) => {
            const watch = followed(each);
            // The record is this run's from the moment it starts: one refused before that — the job is being run elsewhere — writes
            // nothing into the record of the run that holds it.
            let started = false;
            let ended = [];
            try {
              last = await runJobLoop(db, each, {
                ...watch,
                signal: stop.signal,
                onStart: (job) => {
                  jobs.startLive(each);
                  started = true;
                  if (process.stdout.isTTY && each === id) tabBegins(db, job, watch.onStart, herdr);
                  else watch.onStart(job);
                },
              });
              ended = runLines(last);
              return [...warnings, ...ended, ...last.settled];
            } catch (cause) {
              ended = [cause.message];
              throw cause;
            } finally {
              if (started) jobs.endLive(each, ended.map((line) => redact(line).text));
            }
          },
          { signal: stop.signal },
        );
      } finally {
        process.off('SIGINT', interrupt);
      }
      const lines = ran.flatMap((step) => [...(step.line ? ['', step.line] : []), ...(step.result ?? []), ...(step.error ? [`j${step.id} stopped on an error: ${step.error}`] : [])]).map(safeForTerminal);
      tabEnds(last.job, runLines(last)[0], herdr);
      return lines;
    }
    case 'show':
      return [jobs.show(db, id)];
    case 'watch':
      return watchJob(db, id);
    case 'note':
      jobs.note(db, id, stdinText(flags));
      return [`noted on j${id}`];
    case 'ask':
      jobs.ask(db, id, stdinText(flags));
      return [`STATUS: NEEDS_INPUT — j${id}. Stop now; you will be resumed with the answer.`];
    case 'answer':
      jobs.answer(db, id, stdinText(flags));
      return [`answered j${id}. Continue it: delegate with job j${id}, or sumo job run j${id} in a terminal   (the brief now carries the answer)`];
    case 'tell':
      jobs.tell(db, id, stdinText(flags));
      return [`told j${id} — it reads it with its next request`];
    case 'abandon': {
      // What was queued behind it is closed with it, as not started: said here, a line each.
      const behind = jobs.abandon(db, id);
      // A task just ended: if the session is already big, this is the cheapest moment to start a fresh one.
      return [`abandoned j${id}`, ...behind.map(({ line }) => line), ...(await settleHere(db, id)), ...[taskEndedNudge(db)].filter(Boolean)];
    }
    case 'baseline':
      return jobs.baseline(db, id);
    case 'verify': {
      const verdict = jobs.verifyJob(db, id);
      return [verdict.ok ? `j${id} would be accepted as DONE:` : `j${id} would be REFUSED as DONE:`, ...verdictLines(verdict).map((l) => `  ${l}`)];
    }
    case 'changes': {
      const { file, files } = jobs.changes(db, id);
      return [`${files} file${files === 1 ? '' : 's'} changed — ${file}`];
    }
    default: {
      // Taking work unverified is the user's call: never granted from inside a job's own shell, whatever the command looked like.
      if (flags.accept !== undefined && process.env.SUMO_JOB) {
        throw new Refusal(`Refused: j${process.env.SUMO_JOB} runs this command, and work is never taken unverified on its author's word. ${jobs.ASK_TO_ACCEPT}`);
      }
      const { job, learned, verdict, unverified } = jobs.finish(db, id, { status: String(flags.status ?? '').toUpperCase(), report: stdinText(flags), accept: flags.accept });
      // A worker's plain DONE means the checks agreed; the verdict is in the report. Only the exceptions are said here.
      return [
        `STATUS: ${job.status === 'done' ? 'DONE' : 'FAILED'}${unverified ? ' (UNVERIFIED — taken without running the checks)' : ''} — j${id}`,
        ...(verdict?.flags ?? []).map((f) => `  look at: ${f}`),
        ...learned.applied.map((l) => `  ${l}`),
        ...(await settleHere(db, id)),
        ...[taskEndedNudge(db)].filter(Boolean),
      ];
    }
  }
}

/** A pass's lines, said where they always were; one that failed also exits 1, so a script or a shell can tell. */
function passLines(outcome) {
  const lines = outcomeLines(outcome);
  return outcome.ok === false && !outcome.skipped ? Object.assign(lines, { exitCode: 1 }) : lines;
}

/**
 * Memory: with no argument, the page to confirm, edit and forget on; `run` the memory pass now — it files what was said
 * and tidies when that is due, or now with `--tidy`; `status` how the pass is doing; `show` exactly what the next
 * pass would be sent, so nothing about it is hidden from the user.
 */
async function runMemoryCommand(db, { args, flags }) {
  // The page waits on the user until Ctrl-C: from the model's shell it would only hang there.
  if (args[0] === undefined && fromTool()) throw new Refusal('the memory page is the user\'s: they open it with /memory in the chat, or sumo memory');
  // Nor with no terminal: piped or in a script, nobody is there to look at it, or to press Ctrl-C.
  if (args[0] === undefined && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new UsageError('the memory page runs until Ctrl-C, so it needs a terminal — run sumo memory in one; sumo memory status and sumo search work anywhere');
  if (args[0] === undefined) return runMemoryPage(db);
  if (args[0] === 'run') {
    // A job writes no memory, and a pass files it; a tidy lets memories go and raises questions, which is the user's to start.
    if (fromJob()) throw new Refusal(jobWrites());
    // Each batch it reads is a paid call on memory.model, and a tidy puts memories away: not what a model starts
    // unasked. A session starts its own (--auto) as the user's, with no mark of a model's shell on it.
    if (fromTool()) throw new Refusal(`the memory pass is a paid call, and the user's to start: it runs by itself when a conversation is over, and they run sumo memory run${flags.tidy === true ? ' --tidy' : ''} themselves`);
    const pass = await runMemoryPass(db, { tidy: flags.tidy === true, auto: flags.auto === true });
    // Turned away by another pass holding the lock, it read nothing: a script must not take that for done.
    return pass.filed.locked ? Object.assign(memoryPassLines(pass), { exitCode: 1 }) : memoryPassLines(pass, { asked: flags.tidy === true });
  }
  if (args[0] === 'adopt') {
    // It spends on the model, and applied it rewrites memory whole: the user's to start, and theirs to say yes to.
    if (fromTool()) throw new Refusal("adopting memory is the user's to do: they run sumo memory adopt themselves, read the plan it writes, and apply it");
    const { adoptEmpty, applyPlan, emptyHome, makePlan, planLines, planQuestion, readPlan } = await import('./adopt.mjs');
    // Nothing in force to sort: no model, no plan. On a home that waits, the yes is the adoption all the same.
    const empty = flags.apply === undefined ? emptyHome(db) : null;
    if (empty && !empty.waits) return [empty.says];
    if (empty) {
      const asked = flags.yes === true || (process.stdin.isTTY && process.stdout.isTTY);
      if (!asked) return [...empty.says, 'nothing has been changed. to take it: sumo memory adopt --yes'];
      if (!(await confirmed(flags, 'adopting prunes the journal', `${empty.says.join('\n')}\nType yes to adopt: `, ['yes']))) return Object.assign(['nothing was changed'], { exitCode: 1 });
      return adoptEmpty(db);
    }
    if (flags.apply === undefined) {
      // Said before the first call is made, not with the plan after it.
      return planLines(await makePlan(db, { say: (text) => process.stdout.write(`${text}\n`) }));
    }
    const plan = readPlan(db, flags.apply);
    if (!(await confirmed(flags, 'applying a plan rewrites memory', planQuestion(plan), ['yes']))) return Object.assign(['nothing was changed'], { exitCode: 1 });
    return applyPlan(db, plan);
  }
  // The checks load with the commands that report them: every command reaches this file.
  if (args[0] === 'status') return (await import('./check.mjs')).memoryStatus(db);
  if (args[0] === 'check') {
    // Mending rewrites the indexes: the model's shell reads the checks, and no more.
    if (fromTool() && flags.fix === true) throw new Refusal("mending memory is the user's to do: they run sumo memory check --fix themselves. sumo memory check says what is wrong");
    const { memoryCheck, memoryHealth, memoryHealthLine } = await import('./check.mjs');
    const heard = memoryHealthLine(memoryHealth(db));
    const checks = [{ ...heard, warn: !heard.fail }, ...memoryCheck(db, undefined, { fix: flags.fix === true })];
    const lines = checks.map((c) => checkLine(c, styles(colourEnabled())));
    return checks.some((c) => !c.ok && !c.warn) ? Object.assign(lines, { exitCode: 1 }) : lines;
  }
  if (args[0] === 'show') return [buildBundle(db)?.prompt ?? 'nothing waits to be filed: the next memory pass has nothing new to read'];
  throw noSuch('memory', args[0]);
}

/** The writer and the tidier were two commands; they are one memory pass now, and the old names say so. */
function renamed() {
  throw new UsageError('the writer and the tidier are one memory pass now: sumo memory run [--tidy] · sumo memory status · sumo memory show');
}

/** Runs a model's proposed operations through the same validator the automatic passes use. */
function runApply(db, { args }) {
  need(args, 1, 'apply');
  let ops;
  try {
    ops = JSON.parse(readFileSync(args[0], 'utf8')).ops;
  } catch (cause) {
    throw new UsageError(`${args[0]} is not a JSON file of operations ({"ops": [...]}): ${cause.message.split('\n')[0]}`);
  }
  // A turn as the pass reads one: 12, or "t12" copied whole from its tag.
  const ids = (Array.isArray(ops) ? ops : []).map((op) => turnOf(op?.turn)).filter(Number.isInteger);
  const rows = ids.length > 0 ? db.prepare(`SELECT * FROM user_turns WHERE id IN (${ids.map(() => '?').join(', ')})`).all(...ids) : [];
  const { applied, dropped } = applyOps(db, ops, { source: 'scribe', turns: new Map(rows.map((t) => [t.id, t])), now: new Date().toISOString() });
  return [...applied, ...dropped.map((l) => `dropped — ${l}`), ...(applied.length + dropped.length === 0 ? ['no operations'] : [])];
}

/** Runs until Ctrl-C: the page is only there while someone is looking at it. */
async function runMemoryPage(db) {
  const { openInBrowser, servePage } = await import('./page.mjs');
  const page = await servePage(db);
  process.stdout.write(`your memory: ${page.url}\nCtrl-C to stop\n`);
  openInBrowser(page.url);
  await new Promise((resolve) => process.once('SIGINT', resolve));
  await page.close();
  return ['stopped'];
}

/** The saved scorecard as `sumo models` and `sumo scorecard` print it: when it was written and from what, how it scores each model, and whether routing goes by it. */
async function cardLines(db) {
  const [{ EFFORTS, jobModels, routingBy }, { scorecardLines }] = await Promise.all([import('./route.mjs'), import('./scorecard.mjs')]);
  // Whether jobs are routed by the scorecard shown, said with it: a table drawn over routing that goes by the rule reads as if it decided.
  // Auto is asked apart: it reads every model that is on, jobs only those from jobs.floor up.
  const jobs = routingBy(db, jobModels(db));
  return scorecardLines(db, EFFORTS, { aside: jobs.aside, auto: routingBy(db, usableJobModels(db), 'auto').aside, none: jobs.none, legacy: getMeta(db, 'scorecard') !== null });
}

/**
 * `sumo scorecard`: the scorecard as it is saved; `sumo scorecard write`: written again, each search and page said on stderr as
 * it goes, then what was saved — exit 1 when nothing was written. `--unasked` is a chat's own start of one (src/scorecard.mjs).
 */
async function runScorecard(db, { args, flags }) {
  if (args[0] === undefined && !flags.unasked) return cardLines(db);
  if (args[0] !== 'write') throw noSuch('scorecard', args[0]);
  // A writing is minutes of the strongest model on, paid for: never the model's shell's to start.
  if (fromTool()) throw new Refusal("writing the scorecard is the user's to ask for — it spends up to $5: they run sumo scorecard write, or /scorecard in the chat");
  const { refreshScorecard, scorecardSummary, writeUnasked } = await import('./scorecard.mjs');
  if (flags.unasked) {
    const result = await writeUnasked(db);
    return result ? [scorecardSummary(result)] : [];
  }
  const said = (call) => process.stderr.write(`  ${call.name} ${String(call.input?.query ?? call.input?.url ?? '').replace(/\s+/g, ' ').slice(0, 100)}\n`);
  const result = await refreshScorecard(db, { onTool: said });
  const lines = [scorecardSummary(result), '', ...(await cardLines(db))];
  return result.ok ? lines : Object.assign(lines, { exitCode: 1 });
}

/** The models Sumo can run on and their switches, as the settings page set them, then how the saved scorecard scores each. */
async function runModels(db, { args }) {
  if (args[0] === undefined) return [...modelLines(db), '', ...(await cardLines(db))];
  if (['enable', 'disable', 'discover'].includes(args[0])) throw new UsageError(ON_THE_PAGE(`which models are on (${args[0]})`));
  throw new UsageError(`usage: ${USAGE.models}`);
}

/** The route code would pick for a sorting, and why: the router is not asked, and no job is made. */
async function runRoute(db, { args, flags }) {
  const [verb, kind, ...surface] = args;
  if (verb !== 'explain' || !kind || surface.length === 0) throw new UsageError(`usage: ${USAGE.route}`);
  const { explainRoute } = await import('./route.mjs');
  try {
    return explainRoute(db, { kind, surface: surface.join(' '), risky: flags.risky === true });
  } catch (cause) {
    if (cause instanceof UsageError) throw new UsageError(`${cause.message}\nusage: ${USAGE.route}`);
    throw cause;
  }
}

/** MCP servers, as the settings page set them: each one connected to say how it is, and a server's tools. */
async function runMcp(db, { args, flags }) {
  const { allowedBy, closeMcp, connect, mcpLines, mcpReady, readConfig } = await import('./mcp.mjs');
  const { redact } = await import('./redact.mjs');
  if (flags.json && args.length > 0 && args[0] !== 'list') throw new UsageError('--json goes with sumo mcp [list], the servers');
  const [sub = 'list', name] = args;
  switch (sub) {
    case 'list': {
      // Connecting can take a while — each server is given up to a minute — so a terminal is told what it is waiting for.
      const configured = Object.keys(readConfig().mcpServers ?? {}).length;
      if (configured > 0 && process.stderr.isTTY) process.stderr.write(`connecting to ${configured} MCP server${configured === 1 ? '' : 's'}…\n`);
      const registry = await mcpReady();
      try {
        // For a script, what the lines say: where each server is and what it is given by name, never a value.
        const asObject = ({ name: called, spec, ok, tools, error }) => ({
          name: called,
          transport: spec.url ? 'http' : 'stdio',
          where: redact(spec.url ?? [spec.command, ...(spec.args ?? [])].join(' ')).text,
          given: Object.keys((spec.url ? spec.headers : spec.env) ?? {}),
          allowed: spec.allow === 'all' ? 'all' : Array.isArray(spec.allow) ? spec.allow : [],
          ok: Boolean(ok),
          ...(ok ? { tools } : { error: redact(String(error ?? '')).text }),
        });
        if (flags.json && registry.error) throw new UsageError(registry.error);
        const lines = flags.json ? asJson({ servers: registry.servers().map(asObject) }) : mcpLines(registry);
        // Every server failing is a failure, for a script as for a person.
        const servers = registry.error ? [] : registry.servers();
        if (servers.length > 0 && servers.every((one) => !one.ok)) lines.exitCode = 1;
        return lines;
      } finally {
        await closeMcp();
      }
    }
    case 'add':
    case 'remove':
    case 'allow':
    case 'revoke':
      throw new UsageError(ON_THE_PAGE(`an MCP server (${sub})`));
    case 'tools': {
      if (!name) throw new UsageError(`usage: ${USAGE.mcp}`);
      const spec = readConfig().mcpServers[name];
      if (!spec) throw new UsageError(`no MCP server called ${name} — sumo mcp lists them`);
      const session = await connect(name, spec);
      try {
        if (session.tools.length === 0) return [`${name} offers no tools`];
        const wide = Math.max(...session.tools.map((t) => t.name.length)) + 2;
        return session.tools.map((t) => `  ${t.name.padEnd(wide)}${allowedBy(spec, t.name) ? '(allowed)  ' : ''}${String(t.description ?? '').split('\n')[0]}`);
      } finally {
        await session.close();
      }
    }
    default:
      throw noSuch('mcp', sub);
  }
}

function runExport(db, { flags }) {
  return [flags.json ? JSON.stringify(exportJson(db), null, 2) : exportMarkdown(db)];
}

function runBackup(db) {
  const { file, pruned } = backup(db);
  return [`backed up to ${file}${pruned > 0 ? ` (removed ${pruned} old)` : ''}`];
}

/** The checks as doctor prints them, one a line: the mark, what was checked, and what to do when it is not ok. */
const checkLine = (c, s) => `${c.ok ? s.green('ok  ') : c.warn ? s.yellow('warn') : s.red('FAIL')}  ${c.label}${c.ok ? '' : ` — ${c.fix}`}`;

async function runDoctor({ fix = false, report = false } = {}) {
  if (fix) {
    const fixed = makePrivate();
    process.stdout.write(`fixed: ${fixed.length === 0 ? 'nothing to fix' : `made ${fixed.length} place${fixed.length === 1 ? '' : 's'} private`}\n`);
  }
  const checks = await doctor();
  if (report) {
    process.stdout.write(`${await reportOf(checks.map((c) => checkLine(c, styles(false))))}\n`);
    return 0;
  }
  // On a terminal the mark is coloured, so a failure stands out of a column of oks; piped, it is the same words.
  const s = styles(colourEnabled());
  for (const c of checks) process.stdout.write(`${checkLine(c, s)}\n`);
  return checks.some((c) => !c.ok && !c.warn) ? 1 : 0;
}

export async function main(argv) {
  const [command, ...rest] = argv;
  try {
    if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
      const topic = command === 'help' ? rest[0] : undefined;
      if (topic === undefined) {
        process.stdout.write(HELP);
        return 0;
      }
      if (rest.length > 1) throw new UsageError(`help takes one command, not ${rest.length} ("${rest.slice(1).join(' ')}" is left over) — sumo help <command>`);
      if (!Object.hasOwn(USAGE, topic)) {
        const near = closest(topic, Object.keys(USAGE));
        throw new UsageError(`no help for "${topic}" — ${near ? `did you mean "${near}"? ` : ''}the commands are in: sumo help`);
      }
      process.stdout.write(`${wrapped(USAGE[topic])}\n`);
      return 0;
    }
    if (command === '--version' || command === '-v' || command === 'version') {
      if (rest.length > 0) throw new UsageError(`version takes no arguments, not ${rest.length} ("${rest.join(' ')}" is left over) — usage: sumo version`);
      process.stdout.write(`sumo ${VERSION || 'unknown'}\n`);
      return 0;
    }
    // After `--` it is text: `sumo search -- --help` searches for it.
    const options = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest;
    if (Object.hasOwn(USAGE, command) && (options.includes('--help') || options.includes('-h'))) {
      process.stdout.write(`${wrapped(USAGE[command])}\n`);
      return 0;
    }
    if (command === 'setup') {
      if (rest.some((token) => /^--model-source(=|$)/.test(token))) throw new UsageError('--model-source is no longer taken: Sumo has no local model now, and setup downloads nothing');
      const { args, flags } = parse(rest, OWN_OPTIONS.setup);
      if (args.length > 0) throw new UsageError(`setup takes no arguments, not ${args.length} ("${args.join(' ')}" is left over) — usage: ${USAGE.setup}`);
      // Said before the home is made: a link dropped in a folder that is not there is a setup half done.
      if (flags['bin-dir'] !== undefined && !(existsSync(flags['bin-dir']) && statSync(flags['bin-dir']).isDirectory())) throw new UsageError(`--bin-dir ${flags['bin-dir']} is not a folder that is there`);
      const lines = await setup({ binDir: flags['bin-dir'], link: !flags['no-link'] });
      process.stdout.write(`${lines.join('\n')}\n`);
      return 0;
    }
    if (command === 'uninstall') {
      const { args, flags } = parse(rest, OWN_OPTIONS.uninstall);
      if (args.length > 0) throw new UsageError(`uninstall takes no arguments, not "${args.join(' ')}" — usage: ${USAGE.uninstall}`);
      if (fromTool()) throw new Refusal("removing sumo is the user's to do: they run sumo uninstall themselves");
      // Looked at first — what would go, and a home that must never be removed — and only then asked.
      const plan = uninstallPlan();
      const keepMemory = !flags['discard-memory'];
      if (!(await confirmed(flags, 'removing sumo cannot be undone', uninstallQuestion(plan, { keepMemory }), ['uninstall']))) throw new Error('nothing was removed — the answer was not uninstall');
      process.stdout.write(`${uninstall(plan, { keepMemory }).join('\n')}\n`);
      return 0;
    }
    if (command === 'hook') {
      // Gone, and said so quietly: a line left in Claude Code's settings still runs this on every prompt, and an exit
      // code or a word on stdout there would block the prompt or be put in front of the model. Nothing is read or kept.
      process.stderr.write(`${HOOK_GONE}\n`);
      return 0;
    }
    if (command === 'chat') {
      const { args: given, flags } = parse(rest, OWN_OPTIONS.chat);
      // `--resume` alone is the newest saved session; with an id, or the start of one, that session.
      const resume = flags.resume ? (given[0] ?? 'last') : null;
      // Words the chat would never read are refused before it opens: what to say is typed into it.
      if (given.length > (flags.resume ? 1 : 0)) {
        throw new UsageError(`chat ${flags.resume ? '--resume takes one id' : 'takes no arguments'}, not ${given.length} ("${given.slice(flags.resume ? 1 : 0).join(' ')}" is left over) — usage: ${USAGE.chat}`);
      }
      // Said once, before the screen: past here every turn would fail the same way.
      // A full API id is taken too (claude-opus-5-5), as the chat itself takes one.
      if (flags.model !== undefined && flags.model !== 'auto') {
        const listing = openDb();
        let known;
        try {
          known = allModels(listing);
        } finally {
          listing.close();
        }
        if (!known.map(modelId).includes(flags.model)) knownModel(flags.model, ['auto'], known);
      }
      if (flags.effort !== undefined && !CHAT_EFFORTS.includes(flags.effort)) throw new UsageError(`no such effort "${flags.effort}" — one of: ${CHAT_EFFORTS.join(', ')}`);
      const db = openDb();
      try {
        // A session that is not there to resume is said here too, before the screen.
        const saved = resume === null ? null : loadState(findSaved(db, resume, { now: new Date().toISOString() }).id);
        const available = onModels(db);
        let selected = flags.model ?? saved?.model ?? settingOf(db, 'chat.model');
        if (flags.model === undefined && saved === null && getMeta(db, 'config.chat.model') === null && !available.includes(selected)) {
          selected = available.find((name) => laneOf(name) === 'openai') ?? selected;
        }
        if (laneOf(selected) === 'openai') {
          const spec = endpointSpec(selected, db);
          if (!spec) throw new UsageError(`${selected} is no longer configured in sumo config`);
          if (!modelCredentialAvailable(selected)) throw new NeedsCredential(`the chat needs ${spec.keyEnv} — export it in the shell that runs sumo`);
        } else if (!(selected === 'auto' && available.some((name) => laneOf(name) === 'openai')) && !resolveAnthropicCredential()) {
          throw new NeedsCredential('the chat needs an Anthropic credential — export ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN in this shell, or choose a configured API endpoint in sumo config');
        }
        const { chat } = await import('./chat.mjs');
        return await chat(db, { model: flags.model, effort: flags.effort, resume });
      } finally {
        db.close();
      }
    }
    if (command === 'doctor') {
      const { args, flags } = parse(rest, OWN_OPTIONS.doctor);
      if (args.length > 0) throw new UsageError(`doctor takes no arguments, not ${args.length} ("${args.join(' ')}" is left over) — usage: ${USAGE.doctor}`);
      return await runDoctor(flags);
    }
    if (command === 'config') {
      const { args, flags } = parse(rest, OWN_OPTIONS.config);
      if (args[1] !== undefined) {
        if (fromTool()) throw new Refusal(OWNER_ONLY);
        // A name that is not a setting, or no longer one, is said as that first: what it became, or the one meant.
        config(args[0]);
        throw new UsageError(ON_THE_PAGE(args[0]));
      }
      // The page takes keys: it opens for a person at a terminal, never for the model's shell, which only reads.
      if (args.length === 0 && !flags.json && !fromTool() && process.stdin.isTTY && process.stdout.isTTY) {
        const { runSettings } = await import('./settings.mjs');
        process.stdout.write(`${(await runSettings({ plain: config('chat.screen')[0].endsWith('= plain') })).join('\n')}\n`);
        return 0;
      }
      const lines = config(args[0]);
      process.stdout.write(`${flags.json ? asJson({ settings: Object.fromEntries(lines.map((l) => l.split(' = '))) })[0] : lines.join('\n')}\n`);
      return 0;
    }

    if (command === 'completion') {
      if (rest.length === 0) throw new UsageError(`usage: ${USAGE.completion}`);
      if (rest.length !== 1 || rest[0] !== 'zsh') throw new UsageError('completion is written for zsh, the shell macOS ships — sumo completion zsh');
      process.stdout.write(zshCompletion());
      return 0;
    }

    // Own keys only: `sumo constructor` is not a command just because every object has one.
    const spec = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : null;
    if (!spec) {
      const near = closest(command, [...Object.keys(COMMANDS), ...Object.keys(USAGE), 'help']);
      throw new UsageError(`unknown command "${command}" — ${near ? `did you mean "${near}"? See: sumo help` : 'see: sumo help'}`);
    }
    const parsed = parse(rest, spec);
    // A word more than the command uses is refused, never dropped: `forget m1 m2` must not forget m1 alone and say nothing.
    if (spec.max !== undefined && parsed.args.length > spec.max) {
      const takes = spec.max === 0 ? 'no arguments' : spec.max === 1 ? 'one argument' : `${spec.max} arguments`;
      throw new UsageError(`${command} takes ${takes}, not ${parsed.args.length} ("${parsed.args.slice(spec.max).join(' ')}" is left over) — usage: ${USAGE[command]}`);
    }
    const [sub, ...words] = parsed.args;
    if (SUBCOMMANDS[command]?.includes(sub)) {
      const most = SUB_WORDS[command]?.[sub] ?? 1;
      if (words.length > most) throw new UsageError(`${command} ${sub} takes ${most === 0 ? 'no arguments' : most === 1 ? 'one argument' : `${most} arguments`}, not ${words.length} ("${words.slice(most).join(' ')}" is left over) — see: sumo help ${command}`);
    }
    if (SUB_FLAGS[command] && (sub === undefined || SUBCOMMANDS[command].includes(sub))) {
      // A flag of a command that moved to the settings page says where it went, unless the retired command itself is what was typed.
      const moved = Object.keys(parsed.flags).find((flag) => spec.gone?.includes(flag));
      if (moved) throw new UsageError(`--${moved} went with sumo mcp add, which moved to the settings page — sumo config`);
      const wrong = Object.keys(parsed.flags).find((flag) => !SUB_FLAGS[command][sub ?? '']?.includes(flag));
      if (wrong) throw new UsageError(`--${wrong} goes with ${goesWith(command, wrong)} — not with sumo ${command}${sub ? ` ${sub}` : ''}`);
    }
    // No row has an id past what a number holds whole, and read as a number it would be said back as another (m1e+21).
    // — given as a word or to an option (`--supersedes`, `--reviews`). A letter that is another kind's is the command's to refuse.
    const ids = [...(ID_WORDS[command] ?? []).map((at) => parsed.args[at]), ...(ID_FLAGS[command] ?? []).map((flag) => parsed.flags[flag])];
    for (const word of ids) {
      const [, letter, digits] = /^([mtrj]?)(\d{16,})$/.exec(word ?? '') ?? [];
      const kind = letter || (command === 'job' ? 'j' : 'm');
      if (digits && (kind === 'j') === (command === 'job') && !Number.isSafeInteger(Number(digits))) throw new Error(`no ${ID_KINDS[kind]} ${kind}${digits}`);
    }
    if (JOB_NEVER.includes(command) && fromJob()) throw new Refusal(jobWrites());
    // What a file of operations files, it files as the user's or as observed, unasked: from the model's shell that is a way round the hold on sumo add.
    if (command === 'apply' && fromTool()) throw new Refusal("applying a file of operations is the user's to do: they run sumo apply themselves. To remember something for the user: sumo add, with their sentence as they typed it");
    if (OWNER_COMMANDS.has(command) && fromTool() && OWNER_COMMANDS.get(command)(parsed.args)) throw new Refusal(OWNER_ONLY);
    // Putting a copy back is done without opening the database: it may be the one that cannot be opened.
    if (command === 'backup' && parsed.args[0] === 'restore') {
      const copy = restoreCandidate(parsed.args[1] ?? null);
      // A damaged database has nothing to lose; one that is fine loses whatever came after the copy, so that is asked.
      const live = liveDatabase();
      const why = live && `the database in place opens and holds ${live.memories} memor${live.memories === 1 ? 'y' : 'ies'}, and putting a backup over it drops what came after`;
      if (live && !(await confirmed(parsed.flags, why, restoreQuestion(copy, live), ['y', 'yes']))) throw new Error('nothing was restored');
      process.stdout.write(`${restoreLines(copy, live).join('\n')}\n`);
      return 0;
    }
    if ((command === 'backup' || command === 'route') && sub !== undefined && !SUBCOMMANDS[command].includes(sub)) throw noSuch(command, sub);
    const db = openDb();
    try {
      const lines = await spec.run(db, parsed);
      process.stdout.write(`${lines.join('\n')}\n`);
      return lines.exitCode ?? 0;
    } finally {
      db.close();
    }
  } catch (cause) {
    // A database SQLite cannot read is said with the way back: the newest copy, and the command that restores it.
    // A usage is folded to the terminal as `--help` folds it, alone or after what was wrong; any other message is one sentence, said on one line.
    const said = cause instanceof UsageError && /usage: | goes with |^--from-file /.test(cause.message) ? wrapped(`sumo: ${cause.message}`) : `sumo: ${cause.message}`;
    process.stderr.write(`${said}${damaged(cause) ? ` — ${restoreHint()}` : ''}\n`);
    // 2: the command line was wrong · 1: understood and not done, or it failed · 4: an Anthropic credential is needed.
    return cause instanceof UsageError ? cause.exit : 1;
  }
}
