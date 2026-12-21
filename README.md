# sumo-agents

A coding agent you talk to from one place. It works across every project on your machine, remembers what
you tell it, and hands big work to background jobs that are checked before they can say they are done.

- **One chat for everything.** Mention a project by name; Sumo finds it on disk and works there.
- **Memory that lasts, and stays small.** Your rules — how you want things done — and where you left off are
  kept locally and loaded into every new session; facts are looked up when they are needed. You never explain
  the same thing twice.
- **Background jobs.** Big, parallel or reading-heavy work goes to scout, worker and reviewer jobs. A
  cheap model sorts each one and code picks the cheapest model and effort that published benchmarks score high
  enough for it, so the dearest model is never the default.
- **Checked results.** A worker cannot report done until the project's own tests and linters agree.
- **Its own loop.** Sumo talks to the Anthropic API and OpenAI-compatible APIs directly and owns its prompt,
  tools, context and cost. With a Cursor key, Cursor's models run chats and jobs too, on Sumo's tools.

Everything it learns lives in `~/.sumo-agents/` on each machine, never in a repository, so a work laptop
and a personal one learn separately.

## Install

You need Node 24.6+ and a model provider. Anthropic uses `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`
(from `claude setup-token`) in your environment. `CURSOR_API_KEY` adds Cursor's models, and OpenAI-compatible
endpoints can be configured from `sumo config` after setup.

```sh
npm install -g sumo-agents
sumo setup      # creates ~/.sumo-agents and asks the API which models your login can use
sumo doctor     # every line should say ok
sumo chat
```

`npm update -g sumo-agents` moves to the newest release. Setup flags, corporate proxies and certificates
are covered in [Install](https://github.com/sumododda/sumo-agents/wiki/Install).

## Your first session

- Just talk. Name the project you mean; the first time, Sumo confirms its path and registers it. Started inside a
  registered project, the chat works there from the start.
- Say how you like things done. "Always run the linter before you commit" becomes a **rule**: one clean sentence
  the filing model writes, bounded by your words and kept with them — the quote is yours, exact — and loaded at the
  start of every session, every rule, whole.
  Something true to know ("the staging database is on port 5433") becomes a **fact**: never loaded, found by
  `sumo search` when a question would otherwise be asked. Only what you plainly state to last is filed, and
  nothing is kept as a guess: a sentence whose quote is not in what you typed is dropped, and so is one that says a
  word or a number your turn does not, turns a "never" round, asks, or orders work. That bounds a sentence; it does
  not prove it says what you meant, so `sumo show <id>` shows the sentence beside your words, the turn and the day.
- What waits for you is put to you on the screen, whole, the moment it is held (`y` keeps it as yours, `n`
  rejects it): what the model saved without your saying it, what a job learned while reading the web or an MCP
  server, a new statement on a matter one of your own memories settles (shown with it: `Replace this memory?`),
  and a memory whose scope is full of your own. Left unanswered it is asked in sessions about that project, for
  two weeks, then waits on the memory page (`/memory`).
- Memory has a size. A scope — everything, or one project — holds 30 rules and 50 facts; a new statement on a
  topic takes the place of the one memory the pass derived on it; a fact the pass derived that nobody was shown
  in 60 days is archived, and so is the least used derived one when a full scope takes another. Archived is not
  deleted: `sumo search --archived` finds it and `sumo confirm <id>` brings it back. Nothing you wrote, confirmed
  or pinned is ever put away — for its age, or to make room. A job is handed, with its brief, the project's facts
  its task calls up. The journal of what was said is kept 30 days (`sumo search --turns`).
- Memory looks after itself, in one background pass on the model you pick: when a conversation is over it files
  what you stated; once a week it archives, prunes the journal and fills in topics and search terms. A project's
  facts are read again when its files change. `sumo memory status` says how it is doing, `sumo memory check`
  tests it, and `sumo memory run --tidy` tidies now. Memory hears sumo's chat only: nothing said in another tool
  is kept, and what a model there saves with `sumo add` is held until you confirm it — in the chat, or with
  `sumo confirm <id>` at your terminal.
- Coming from an earlier Sumo: the upgrade carries every memory over and loses none, and `sumo memory adopt`
  then sorts them into rules and facts — it writes a plan you read and edit, and `sumo memory adopt --apply
  <plan>` does what the plan says after your yes. Until then nothing is archived or pruned.
- `/fix`, `/feature` and `/review` load a short written procedure for that kind of work. They also load on
  their own when your message asks for one.
- Big work is delegated without being asked. A row for the job appears under the box, you keep talking,
  and its report comes back into the conversation — read by the model as soon as it comes, however many
  reports came before it. The model directs its jobs itself: it sees where each stands, stops one, tells one
  something, and answers a job's question when memory or the code settles it; what is yours to decide it
  asks you first. Work that needs another job's result is queued behind it: code starts it when that job
  closes DONE, with its report in the brief, and closes it unstarted when that job fails or is stopped.
  `/stop j12` stops a job and says what was queued behind it. After three turns in a row that reports
  started, no new job is made, and none already run or answered since you spoke is run or answered again,
  until you speak.
- `/new` starts a fresh session, and a new task deserves one. `/handoff` has the model write a hand-off of
  the piece in hand first, and the fresh session starts from it. `/resume` picks an old one up. `/help` lists
  the rest, and `?` on an empty box shows the keys you reach for most.
- Each step shows as `⏺ Bash(npm test)` with what came back under it: a failed run by the lines that say what
  failed, a test run that passed in one row (`✓ 14 passed`). Your messages stand behind a bar, a question to
  approve in a yellow frame. `chat.screen still` stops the colours flowing through the working line.
- Ctrl-R searches what you sent before. `/context` shows how full the context is, the session's turns and calls, and what it has cost.
  `/export` writes the conversation to a Markdown file, never over one that is there.

## Good to know

- A command that destroys something (`rm -rf ~`, `git reset --hard`, `git clean -f`, dropping a table) is held in
  code before it runs and put to you with why: `Run this command?`, yes or no for that one run. With nobody to
  ask, it is refused. A command that prints a secret is refused, whoever is there. `! <command>` runs one yourself.
- On macOS the agent's shell runs in a sandbox: it writes only in the project (or scratch), the temporary folders
  and the tool caches — never in Sumo's home, nor in git's hooks or config, nor a repository it makes (`git init`,
  or a nested one). A plain `sumo …` command it runs, or several joined by `&&` or `;`, is run as Sumo itself, where what only
  you may change is refused; one that is piped, follows a `cd` or has something the shell expands is not run, and the model is
  told how to spell it. A write the sandbox blocks is put to you with the folder it wanted: `y` runs that one command outside
  the sandbox, `d` opens the folder for the rest of the session and runs it again inside the sandbox. The folder is offered only for a path the command itself named, below your home. Never offered: your home
  or anything above it, a dot-folder, the Library or Applications in it, a folder that holds the project, git's own files, your shell's and tools' files, a folder on the PATH, Sumo's home.
  Inside an opened folder every `.git`, repository config and hooks and guarded name stay read-only. Shell › Network, on
  the settings page, keeps it off the network.
- An MCP server that takes only a registered app's login, as Slack's official one does, is reached through
  Claude Code's: `claude mcp add --transport http --scope user slack https://mcp.slack.com/mcp`, `claude mcp login slack`,
  then add it on the settings page with Claude Code's login, or bring it in from Claude Code's list there. Sumo
  borrows the token and never refreshes it.
  On macOS the token is read from the keychain: when macOS asks, choose Always Allow.
- The editor reads any file but changes only the project's. A change to one outside it — a config file in
  your home, say — is put to you with the change: once, or that file or its directory for the rest of the
  session, where the shell may then write too. The home itself is never opened that way. A file something
  else reads later — your shell's rc files, `.envrc`, `.npmrc`, `.vscode`, `.mcp.json` —
  is changed only when you say so, each time, under any spelling of its name; the sandboxed shell may not write
  one, nor create one that is not there yet.
- Any of these questions can be refused with your reason: `r`, type why, Enter. The model reads it as what to
  do instead. Questions from several jobs queue, and the one shown says how many wait behind it.
- The agent's shell gets your whole environment except Sumo's own credentials, Anthropic's, `CURSOR_API_KEY` and configured endpoint key variables,
  which are also redacted by their value wherever they would be written. It never waits on a prompt,
  stops a command after 9 minutes or 2 of silence — `timeout 1200 <cmd>` asks for longer, up to 30 minutes of
  either, and the line that says a command was stopped names the one to run again — and runs a command ending
  in `&` in the background with its own log. An output too long to show is kept whole, without its secrets, in a
  file the result names with its line count (`~/.sumo-agents/logs/output`, or the job's own folder; 40 files,
  64 MB; what is a week old goes the next time a chat or a job runs), so the model searches it instead of running
  the command again.
- A worker's first DONE is answered with its task as a numbered checklist beside its change, one answer per
  item; the second runs your checks.
  A failed first attempt is retried once on the next model up, and risky work is reviewed, without asking.
  A second worker on a git project works in a worktree of its own. A test file, secret file or key changed only by commits that landed while none of its commands ran is not
  waved through as yours: the DONE is left for you to accept, with the files and the commits named. A project that declares no test is checked by its toolchain's (Swift, Elixir, Gradle, Maven, .NET, RSpec, Zig,
  Go, Cargo, pytest), else by the command under `## Check` in the brief. A long check is named on the job's row
  (`checks: make check (3m12s)`). If no check runs, or a failing suite’s results cannot be compared with its baseline, the worker stays open. After inspecting the logs, you can record a manual acceptance with `sumo job finish <id> --status DONE --accept "<reason>"` and the report on stdin.
  Two of those the chat's model may close itself, with its evidence written into the report under "Accepted without verification by the chat's model": a project with no check at all, and tests changed only by somebody else's commits. A check that failed or could not be compared, a secret in the change, or tests the job itself touched stay yours.
  A job made in a project with no check says so when it is delegated, so the brief can name one.
- A job's run stops at $10 or 60 minutes (`jobs.budget`, `jobs.minutes`). `sumo cost` shows where the money went,
  and why the cache was written again when it was.
- A job at work always says what it is waiting on, and since when: its row in the chat, `sumo job list`, `show` and
  `watch` read `model: request 12 (48s)`, `bash: npm test (3m12s, printed 4s ago)`, `checks: make check (3m12s)` or
  `waiting on you: …`, with its meter beside it — `req 12/150 · $0.41/$10.00 · 7/60 min · ctx 48k`. The job is shown
  the same meter every ten requests, and its limits in its brief. A reply that stops arriving is asked for again after
  90 seconds of nothing, counted like any retry. A job with no sign of life for ten minutes is marked `stalled` on
  its row, and the chat's model is told once, so it can stop it, tell it something, or leave it.
- `/undo` restores the last editor turn. A file changed since it was written, by you or a formatter, is named and the
  turn kept; `/undo` again lets that turn go, keeps your file, and goes on to the turn before.
  `/diff` shows what the editor has changed since the session began, a changed region at a time, however many turns
  ago; neither sees what the shell changed.
- `sumo completion zsh` prints a zsh completion for every command, its subcommands and options:
  `sumo completion zsh > ~/.zfunc/_sumo` (with `~/.zfunc` on `$fpath`), or `source <(sumo completion zsh)` in `~/.zshrc`.
- `!command` in the chat runs a command yourself; one that fails is shown red with its exit code, and the model reads it.
- Nothing becomes memory without your own words behind it: the quote kept with each memory is yours, exact; the
  sentence over it is a model's, held to that quote. Web pages, files and tool output are never filed as yours.
- Sumo no longer downloads and hosts its own local model. Two small jobs it did are now calls to a model of yours, each picked on the settings
  page from the models that are on, and each the cheapest that is on until you pick: **Routing › Sorted by** sorts a job or a
  turn on auto (its kind, its size, whether it is risky), and **Memory › Filed by** files what you say and tidies memory.
  `sumo cost` shows their usage and known costs as `router` and `memory pass`. If an earlier Sumo
  left `~/.sumo-agents/models` behind (2.5 GB), `sumo doctor` says so and prints the `rm -r` that frees it; Sumo deletes nothing there.
- Routing reads a scorecard of published benchmarks, written by a model: `sumo scorecard write`, or `/scorecard` in the chat, has
  the strongest Claude model you have on, at its highest effort, search the web — [CursorBench](https://cursor.com/cursorbench) as [Epoch AI](https://epoch.ai/benchmarks)
  collects it, [LMArena](https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset)'s agent board and [Artificial Analysis](https://artificialanalysis.ai)'s
  Intelligence Index first — and write each source's numbers for your models to `~/.sumo-agents/scorecard.json`. Which of a
  vendor's names is which of your models is the model's to judge; Sumo checks every entry and refuses what it cannot use.
  A model switched off is left off the scorecard and out of the router's rule.
  The sorting model sorts the work; code picks the cheapest eligible model and effort that scores high enough, at the
  effort the work's size asks for. Harder, larger or risky work never gets a lower-scoring route than easier work of its kind, and a
  retry climbs above the route that failed, by a margin. A route is priced by what the benchmarks say a task on it costs, scaled
  to what your own finished jobs cost; an effort they do not price is held between the efforts of its model they do, so more thought
  never costs less. Work the sorter could not sort — it is an API call, and may be down — is routed all the same, as routine work in a
  few files, and says so; a job routed that way is reviewed. A route your project's last five jobs of that kind went badly on is passed over
  while another clears the bar. `sumo models` shows the scores and every route says why; `sumo route explain <kind> <surface> [--risky]`
  prints the route code would pick for work sorted so, with no router asked and no job made; `/scorecard` shows each search, page and write as it
  happens, then the table. Without a scorecard the router picks Claude's models by its old rule, or eligible endpoint models when
  Claude is unavailable. The route's reason and `sumo models` say so —
  so a chat that starts with none has one written in the background, by a sumo of its own, and says when it started, how it ended and what
  it cost (Routing › Scorecard turns that off; a failed writing waits six hours; one over 30 days old is said, not rewritten). `sumo scorecard`
  shows it outside a chat.
  On auto a chat keeps its route: it goes up at once and comes down only after three lower picks in a row (or when a switch
  costs next to nothing), and a turn of a few words is still put to the router but only moves the route up, never down (`kept: follow-up` on the status row; kept too if the router fails). To have a job
  run on a model, name it: "have haiku list the yaml files"; the router still says whether the work is risky, so it is reviewed all the same.
- With `CURSOR_API_KEY` exported, Discover (on the settings page) lists every model Cursor has for the key and tries each once:
  the ones your plan runs are switched on, the ones it refuses stay off with Cursor's reason. Composer 2.5 and Grok 4.7 are
  `composer` and `grok`; every other is `cursor/` and Cursor's id (`/model cursor/grok-4.6`). Chat › Model, the jobs'
  smallest model and auto offer them beside Claude's. They run through the Cursor SDK at their standard
  variants, never Fast, on Sumo's own shell, editor, job tools and MCP servers, behind the same approvals and sandbox. Of Cursor's
  own tools only web search and fetch are kept, and only where Claude has them, in the chat and scouts; Sumo cannot see them, so
  a conversation or scout on Cursor counts as having read the web. Its agents live in a folder of Sumo's own, so nothing of the
  SDK runs git or a program from your PATH in your project. `/model` and auto move a chat between Claude and Cursor at any turn, each told what the other did. Each request
  is priced at list rates: Sumo's own for Composer and Grok, modelgrep's for the others. Without the key they are not offered, and asking for one says why.
- OpenAI-compatible endpoints use the Chat Completions API, with their own address and optional key from your shell.
  A discovered model is named `openai/<endpoint name>/<model id>`. Models with function calling can run jobs using
  Sumo's own tools, and models with structured JSON output can file memory or sort work for routing. The settings
  page tests capabilities, including streaming and token usage, for each model. Chats, jobs, memory and routing can
  run on endpoint models without an Anthropic credential. Models with a known price and usage reporting (or an explicit
  zero price) join automatic routing when they support tools. Endpoint models use Sumo's local function tools and MCP.
  Claude's hosted web search, web fetch and advisor require its native API.
- A crash is written, redacted, to `~/.sumo-agents/logs/crash-*.log`. `sumo doctor --report` prints everything a
  bug report needs, redacted, and sends nothing; the logs that hold what you said are counted there, not quoted.
  `sumo doctor --fix` makes the home's files private again.
- The database is copied beside itself before an upgrade migrates it (`memory.db.pre-v<N>.bak`, the last three),
  and is not migrated when the copy cannot be made; weekly it is copied into `~/.sumo-agents/backups`. A database that will not open is said with the newest copy:
  `sumo backup restore` puts it back (or `sumo backup restore <file>`), keeping the damaged one aside. Over a
  database that is fine, it says what would be lost and asks first (`--yes` in a script).
- `sumo forget <id> --purge` erases a memory for good, with the turn it came from and every turn and reply that says
  it whole (a phrase of five words or more), from every backup and set-aside copy too; it shows the
  memory, lists each turn and reply that will go, and asks you to type its id (`--yes` in a script). A conversation
  that only mentions part of it stays: `sumo search "<words>" --turns` finds it, and `sumo forget --purge t12` erases
  that one turn or reply (`r3`) the same way.
- `sumo pin <id>` puts a rule first in the block and keeps a memory from ever being archived;
  `sumo unpin <id>` lets it go. Adding a sentence memory already holds adds nothing and names the one there. Every
  day memory shows, and `--since` and `--before`, are your own days, as the machine's clock has them.
- `NO_COLOR=1` turns colour off everywhere, the chat screen included; the cursor in the box and the changed part of an
  edit stay in reverse video, which is not colour. `sumo version` (or `--version`) says which sumo this is; in the standalone binary only `sumo version` does, since Bun answers `--version` itself.

## Configuration

Every setting is on one page: `/config` in a chat, or `sumo config` at a terminal. The arrows change a setting and
it is saved as it changes; Esc closes the page and says what changed. There is no config file to edit: the settings,
the API models' switches, OpenAI-compatible endpoints and the MCP servers with their allow lists all live in Sumo's database (an `mcp.json` from an
earlier Sumo is moved in once and renamed `mcp.json.imported`). Turning the sandbox off, and removing a server, ask
first. Piped, with a key (`sumo config jobs.review`) or `--json`, `sumo config` prints the settings and changes nothing.

| Setting | Default | What it does |
|---|---|---|
| Chat › Spend notice (`chat.budget`) | `5` | Dollars a chat session costs before the screen says so; `0` never. |
| Chat › Effort (`chat.effort`) | `medium` | Effort when the chat model is fixed. |
| Chat › Model (`chat.model`) | `opus` | What the chat runs on: any available model that is on. `auto` picks per turn among eligible models. Cursor's (`composer`, `grok`, `cursor/…`) need `CURSOR_API_KEY`. |
| Chat › Notify (`chat.notify`) | `on` | `off` stops the bell and the notification when a long turn ends behind another window. |
| Chat › Screen (`chat.screen`) | `full` | `still` keeps the working line's spinner still. `plain` draws the chat for a screen reader: words, not pictures (no logo), ASCII marks (`x` a failure, `*` at work, `>` your prompt), no rule over the box or bar beside a question, and nothing that moves or ticks. |
| Jobs › Advisor (`jobs.advisor`) | `off` | `on` lets a job ask the next model up for advice. |
| Jobs › Budget (`jobs.budget`) | `10` | Dollars one job may spend before it is stopped; `0` for no cap. |
| Jobs › Smallest model (`jobs.floor`) | cheapest on the ladder | The smallest model a job may run on, up the ladder: every eligible priced model, cheapest first, as `sumo models` lists them. `sonnet` keeps every job off the models cheaper than Sonnet, `opus` off all but Opus and dearer. |
| Jobs › Time limit (`jobs.minutes`) | `60` | Minutes one job may run before it is stopped; `0` for no limit. |
| Jobs › Review (`jobs.review`) | `risky` | Which verified work gets a reviewer without asking: `risky`, `all` or `off`. |
| Memory › Filed by (`memory.model`) | `cheapest` | What the memory pass runs on: an enabled model that supports structured output, `cheapest` (the cheapest eligible model), or `off` (the chat then saves what you plainly state to last itself). |
| Projects › New ones go in (`projects.home`) | `~` | Where new projects are created. |
| Routing › Sorted by (`route.model`) | `cheapest` | The model that sorts a job or a turn on auto before a route is picked: an enabled model that supports structured output, or `cheapest`. |
| Routing › Scorecard (`route.scorecard`) | `on` | With no scorecard to read, a chat has one written in the background and says what it cost. `off`: only when you ask. |
| Shell › Network (`shell.network`) | `on` | `off` keeps the sandboxed shell to this machine. |
| Shell › Sandbox (`shell.sandbox`) | `on` | The agent's shell in the macOS sandbox. Read when a chat or job starts. |

Under them, **API models** has a switch for each model, cheapest first, and **Discover**. Discover asks Anthropic for
every model your login can see, and Cursor too when `CURSOR_API_KEY` is set, tries each with a one-word question, and
then fetches list prices from modelgrep. A model that answers is switched on; one your login or plan is refused stays
off with the reason (a Claude Code login is refused models that need a newer Claude Code), as does one Sumo cannot
drive (Claude's before Opus 4.6 lack adaptive thinking). Claude's four keep their short names, `haiku`, `sonnet`,
`opus` and `fable`; any other model is its id (`claude-opus-4-8`). A model with no price known is run only when you
pick it by name: routing cannot weigh it, nor a budget hold it. Trying them all costs a few cents.

Under **OpenAI-compatible endpoints**, choose **+ add endpoint** and enter a unique name, a base URL
(for example, `http://localhost:11434/v1`) and the name of your API key's environment variable, if one is needed.
Save, then choose **Discover models** to list and test the endpoint's models. If the endpoint does not offer a
model list, use **+ add model** and enter the API's exact model id. Tests make requests to the endpoint and may cost
money. The key's value remains in your shell. Choose a model's row to set its input and output prices in US dollars
per million tokens, optionally with a discounted cached-input price. Leave them empty for an unknown price, or
enter zero for free usage. A model with unknown pricing is available by explicit selection. You can configure
multiple endpoints and select their models under **Chat › Model** or with `/model openai/<endpoint>/<model>`.
To start a chat on a particular endpoint from the terminal, run `sumo chat --model openai/<endpoint>/<model>`.

**MCP servers** lists each server: Enter shows its tools, each switched to run without asking or to ask first;
**+ add a server** takes a pasted command or address, or brings servers in from Claude Code. A token is never typed
into the page: a header or variable names it as `${NAME}`, filled from your shell. The environment variables are in
[Install](https://github.com/sumododda/sumo-agents/wiki/Install#configuration).

## Uninstall

```sh
sumo uninstall              # shows what it will remove and asks; --yes in a script
npm uninstall -g sumo-agents
```

`sumo uninstall` copies your memory out first, beside `~/.sumo-agents` (after a reinstall,
`sumo backup restore <that file> --yes` puts it back; `--discard-memory` skips the copy). Then it removes the `sumo` links on your PATH that run this sumo, and removes what `sumo setup` made in
`~/.sumo-agents` — anything else you put there is left, and named. It refuses a home that is your home folder or above.

Sumo writes nothing else: no shell profile, no other tool's settings. If an older sumo had you add `sumo hook`
lines to Claude Code's settings, remove them there. If you installed llama.cpp for an earlier Sumo's local model,
nothing here uses it now: `brew uninstall llama.cpp` if you want.

## Learn more

The [wiki](https://github.com/sumododda/sumo-agents/wiki) has the detail:

- [The chat](https://github.com/sumododda/sumo-agents/wiki/The-chat): commands, keys, the screen, sessions
- [Projects and memory](https://github.com/sumododda/sumo-agents/wiki/Projects-and-memory): cards, scratch, how memory is written and managed
- [Jobs](https://github.com/sumododda/sumo-agents/wiki/Jobs): delegation, routing, coding guides, verifying DONE, reviews
- [Web search and MCP](https://github.com/sumododda/sumo-agents/wiki/Web-search-and-MCP)
- [Safety](https://github.com/sumododda/sumo-agents/wiki/Safety): what is enforced by code and what is only asked
- [How it works](https://github.com/sumododda/sumo-agents/wiki/How-it-works): a turn, the models behind it, costs

What each release changed is in [CHANGELOG.md](CHANGELOG.md); what is enforced, its limits and how to report a
vulnerability are in [SECURITY.md](SECURITY.md).

## Development

```sh
git clone https://github.com/sumododda/sumo-agents.git ~/sumo-agents && cd ~/sumo-agents
npm ci
node bin/sumo.mjs setup    # points `sumo` at this clone instead of the package
npm test                   # offline suite, no real model calls
npm run build:bin          # optional: a standalone binary in dist/sumo-agents/ (needs Bun); move the folder whole
```

`node probes/coding-eval.mjs --route sonnet/medium` runs real jobs on small tasks and scores them with hidden
tests; `--hard` runs the harder set, `--no-guides` and `--advisor` change one thing at a time. It costs money.
`node probes/paired-eval.mjs --route sonnet/medium --budget-usd 2` runs the same tasks through sumo and Claude Code
for a side-by-side, within that total.

Changes reach `main` only through a pull request. Every pull request runs the suite once, on macOS, the platform sumo runs on, with Node 24; a merge runs it no second time and publishes nothing. A
version reaches npm only when the maintainer publishes a GitHub Release tagged `v` and the version in `package.json`, on a
commit on `main` — one a pull request already tested: the publish waits in the `release` environment for the maintainer's
approval, then goes to npm with provenance and no stored token. A prerelease (`0.9.0-rc.1`) goes to npm's `next` tag. How CI is locked down is in
[SECURITY.md](SECURITY.md#releases-and-the-supply-chain). Probes, the coding eval and the repository layout are in
[Development](https://github.com/sumododda/sumo-agents/wiki/Development).

MIT licensed.
