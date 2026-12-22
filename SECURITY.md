# Security

Sumo runs a model that reads web pages, files, MCP results and sub-agent reports, and acts on your machine. Any of
those can carry instructions meant to hijack it. Sumo's answer is to enforce in code what must not happen, rather
than ask the model to behave.

## What code enforces

| Threat | Enforced by |
|---|---|
| A command destroys work (`rm -rf ~`, `git reset --hard`, dropping a table) | `src/guard.mjs` holds it before it runs and it is put to you, with why, as a question for that one run (`Run this command?`); it then runs in the sandbox like any command. With nobody to ask (a job in a terminal, a piped chat) it is refused |
| A command prints a secret (`cat .env`, an environment dump) | `src/guard.mjs` refuses the spellings it knows before they run, whoever is there: no yes makes a secret shown to the model right. This is a net, not a boundary (see Known limits): what is enforced is that sumo's own credentials are never in the shell's environment, and that everything shown is redacted |
| The shell writes outside the project | On macOS, a Seatbelt sandbox (`src/sandbox.mjs`): writes only in the project (or sumo's scratch, when there is none), temp, and tool caches — never sumo's home. A write it blocks is put to you with the folder it wanted: `y` runs that one command outside the sandbox, `d` opens that folder for the rest of the session and the command runs again inside the sandbox. A folder is offered only for a path the command itself named (the path, or a folder above it that the command named) — what a program printed cannot choose it — and only below your home: never your home or above it, a dot-folder directly in it, `~/Library` or `~/Applications` (in any case), a guarded place, a PATH folder, sumo's home or a folder that holds it, or a folder that holds the project or is inside it. Inside an opened folder every `.git`, every repository's config and hooks and every guarded name stay read-only to the shell, at any depth. Every place the shell may write — the project, the temporary folders, a tool cache, an opened folder — is pinned to the real path it had when it was first seen: one that has become a link, or lies below one, is closed for the session, and the shell cannot remove or rename the root of any of them. A cache that is a link when sumo starts is written where it leads only if that is not your home, above it, a guarded place, or a dot-folder, `Library` or `Applications` of the home |
| The shell changes what runs later, outside the sandbox | Read-only inside those places, existing or not, also reached through a link: git's hooks and config, and what git reads to find them (`commondir`, `gitdir`, `config.worktree`, `info/attributes`, a `.git` that is a file) — a nested repository's too, a worktree's and the checkout it came from, and the shell starts no repository (`git init` asks you) — shell rc files, `.envrc`, `.npmrc`, editor settings, credentials, `~/.gitconfig`, login items, every PATH folder; sumo's own git runs no fsmonitor, hook, submodule config, external diff, textconv, pager, ssh command or credential helper, and is not run at all in a repository that says its config is somewhere else |
| The shell rewrites sumo itself — switching the sandbox off, planting a memory, registering an MCP server | sumo's home is not writable from the sandbox — its memory database, `mcp.json`, `bin`, `models`, `eval.env`, logs (`/undo` records, saved sessions), backups, history, pass locks and the plans `sumo memory adopt` writes (`adopt`) are kept from it even where the home sits in a writable place; a plain `sumo …` command, or several joined by `&&` or `;`, runs as sumo, where settings, MCP servers and models are refused from the model; one piped, after a `cd` or with something the shell expands is not run |
| A job's change lands somewhere it shouldn't | A job in a worktree writes only its tree; its change is brought back by sumo, outside the sandbox, so sumo judges where each path lands as the editor does (`bringBack`, `src/worktree.mjs`): through a link in the project, onto a link, into a git directory or outside the project, none of the change is applied and the tree and patch are kept — a refusal by git never leads to a looser apply. A change that holds a guarded file, at any depth, is asked about once with the files named, or kept with the command to run where nobody is there |
| The editor writes somewhere it shouldn't | Every write is judged where it lands (links resolved, any case), decided once and made through the file opened then, so a link swapped in meanwhile is refused; outside the project or to a guarded file it asks you first — a guarded name at any depth of a folder opened for the session too, each time; a hard link is asked about each time; a FIFO or device is refused |
| A project is made too wide to be a boundary | `sumo project add` refuses `/`, your home and above it, and sumo's home |
| The model's own tests escape when a job verifies them | A job's checks run in the job's sandbox, handed down by sumo, which records the verdict from outside it |
| Instructions from a page become "your" memory | A memory is one sentence the filing model writes, kept only with your own words behind it: a quote checked letter for letter against the turn you typed it in, on a line that is yours and not pasted — no quote, no memory, and `sumo show <id>` shows both. The sentence is the model's, bounded by the quote: every word of it that carries meaning must be in the turn you typed, a number exactly, a "no" where yours is, and it may neither ask nor order work — a sentence that fails is dropped. That is a bound, not a proof: code cannot judge that a sentence built from your words says what you meant, which is why the quote is kept beside it and shown with every question. A memory of your own is never rewritten by the pass: a new statement on its matter is held and put to you with both. A trap a job learned while reading the web or an MCP server is held, and only you confirm it. A held memory is put to you on the screen as the database holds it (`Keep this in memory?`, the memory whole, never the model's account of it), and your keypress is the confirmation: `y` confirms it as yours, `n` rejects it. The model's own `sumo confirm` stays refused, and a job never asks |
| A job's `DONE` passes on a change said to be somebody else's | A test file, secret file or key changed only by commits that landed while no command of the job's was running is neither refused for good nor waved through as someone else's: when a commit landed does not prove who made it, so the `DONE` is left for you to accept, with the files and the commits named. A file the job's own editor or shell also changed stays the job's and blocks (the limits are below) |
| The chat's model takes work nobody verified | A `DONE` that could not be verified is yours to accept, with two exceptions the chat's model may close on evidence it gives in a sentence: the project has no check at all (none declared, none from its toolchain, none the brief names), or the only thing in the way is tests changed by somebody else's commits — each one seen by this chat to land between two looks at the branch with no shell command of its own, or of a job it runs, running between them. It is judged on a verdict Sumo itself recorded after the model asked — the checks run again, their exit read, the record one the job's shell cannot alter unseen — and only on the tree the refused `DONE` was judged on; it is written into the report under "Accepted without verification by the chat's model", with the evidence. Refused, and left to you: a check that failed or could not be compared, a secret file or key in the change, tests the job's own change touched, work git cannot see, a project outside git, a job in a worktree of its own, a commit this chat cannot show it was at rest for, and a `DONE` the job has gone on from — answered, told something, run again. The job's author still never accepts its own work (the limits are below) |
| A model on Cursor reaches past sumo's tools | Cursor's own file and shell tools are given no disk and its agents run in a folder of sumo's own; only sumo's tools touch your machine, through the same sandbox and questions. The SDK keeps a fetch of its own in sumo's process, which it gives no way to turn off; Cursor's web fetch does not use it — it runs on Cursor's isolated servers, and a probe of `127.0.0.1` and of a name that resolves to it reached nothing on this machine |
| An MCP server or a redirect carries a token elsewhere | MCP calls not on your allow list are asked; plain `http` only to localhost; redirects refused |
| An OpenAI-compatible endpoint redirects a request or changes underneath a conversation | Endpoint addresses and credential variable names are configured by the owner; addresses contain no embedded credentials, query or fragment; redirects are refused. A conversation remembers a fingerprint of each endpoint address and credential reference it used, including across model switches and saved sessions. Jobs record their endpoint identity when created, including queued and resumed jobs. The same endpoint name cannot carry saved work to a changed address or credential reference. Endpoint function calls run through Sumo's ordinary tool gates and sandbox. |
| A secret reaches the model, a log or a report | Sumo's own credentials (Anthropic's, Cursor's and the environment variables named for configured endpoints) are never in the shell's environment, nor filled into an MCP server's `${NAME}`; every result, log, crash file and `sumo doctor --report` is redacted, these credentials by their values. An output too long to show is kept whole for the model to search — redacted the same way, for its owner alone, made new and never through a link, in a job's own `output` folder or `logs/output`: places the sandboxed shell reads and cannot write, bounded to 40 files and 64 MB a folder, what is a week old removed from every such folder the next time a chat or a job runs, a folder that is a link never written through or tidied, and nothing there ever read back by sumo. What a job is doing right now (`pulse.json` in its folder) is for display only: no verdict and no decision reads it |

## Releases and the supply chain

| Risk | How it is closed |
|---|---|
| A tag of a third-party action is moved to malicious code | Every action is pinned to a full commit SHA, checked to belong to the action and version it names (zizmor's online audit); Dependabot proposes updates, each only once a week old |
| A workflow token is stolen or misused | No permissions by default; each job holds only what it uses, each one explained; the checkout keeps no credentials; nothing from an event is put into a script |
| A compromised dependency runs code during CI | `npm ci --ignore-scripts` installs exactly the lockfile and runs no package's install script; `npm audit signatures` checks every package as the registry signed it |
| A release is published without you | Publishing runs only when you publish a GitHub Release tagged `v` and package.json's version, on a commit on `main`, which only pull requests that ran the suite reach; the publish waits in the `release` environment, which accepts only `v*` tags, for your approval; npm trusts that workflow and environment by their identity (OIDC), so no token exists to steal |
| History on `main` is rewritten, deleted, or changed without review | A repository ruleset takes changes to `main` only through a pull request, and refuses force-pushes to it and its deletion |
| A credential is pushed | Secret scanning with push protection refuses a push that carries a known kind of credential |
| A vulnerability goes unseen | CodeQL scans the code and the workflows on every push, pull request, and weekly, with the extended security queries; a dependency with a published advisory gets a Dependabot pull request at once |

The workflows are checked with [zizmor](https://docs.zizmor.sh) at its strictest (`--persona=auditor`), online and off: no findings.

## Known limits

- **macOS only, for the sandbox.** Elsewhere the shell writes wherever you can, and the first command says so.
- **Configured endpoints receive model input.** The endpoint operator can read the prompts, conversation and tool results Sumo sends it. Choose a provider you trust with that content. Local inference servers can use HTTP; HTTPS protects communication with a remote endpoint.
- **A picture is not redacted.** Redaction reads text. A picture the model views in a file — or one you paste — goes
  to the model as it is: a screenshot that shows a key shows it to the model. The paths the guard keeps from being
  viewed are kept all the same, whatever is in them.
- **Nothing is captured from another harness, and the guarantees are for sumo's own chat and jobs.** Sumo hears
  only what you say in its chat: there is no `sumo hook`, and nothing said in Claude Code or any other tool reaches
  the journal. A `sumo` command such a tool's model runs is still taken for the model's: every save is held for
  you, a memory of yours is not retired, and no yes typed there counts — you answer in sumo's chat, or run
  `sumo confirm`, `reject` or `forget` at your own terminal. That stops a model that gets it wrong, not one, or an
  injected page, that sets out to evade it: without sumo's sandbox its shell can write sumo's home, drop the
  harness's sign (`env -u CLAUDECODE`) or allocate a terminal, and no sign exists that it cannot reproduce. The
  guarantee that nothing becomes memory without your own words behind it holds in sumo's own chat and jobs, where
  the sandbox keeps the shell out of sumo's home.
- **A folder swapped for a link mid-edit.** The editor opens a file's last name without following a link, and writes
  only if the file opened is the one it checked. A parent folder swapped between the check and the open is not
  caught: Node has no `openat`.
- **A check can be faked from inside the project.** A job that plants `node_modules/.bin/node`, or any program named
  like the first word of a check where the check's own lookup finds it first, makes that check pass without the
  suite running. Folders git ignores are not compared between the start of a job and its end, so this is not seen. A
  brief's check may not set `PATH`, and a check's definition in `package.json` or a Makefile may not be rewritten —
  those are refused — but the lookup itself is not pinned.
- **A rebase the shell left half done.** `.git/rebase-merge` is the shell's to write, as any rebase needs; a todo it
  left there with an `exec` line runs if you then `git rebase --continue` a rebase you did not start. `--abort` runs nothing.
- **Reads are open.** The shell and the editor can read any file you can (secret files excepted for the editor);
  the network is open unless `sumo config shell.network off`.
- **The two refusals for secrets are a net over spellings, not a boundary.** A command naming `.env`, a key or a
  credentials file is refused unless it only loads it, lists, counts or hashes it, changes it where it is, encrypts
  or archives it into a file, or sends it to another machine (`scp .env host:`) — not when it would land on the
  screen, or under another plain name here (`cp .env notes.txt` is refused; an archive of it can still be unpacked
  by a later command, which nothing here follows) — and a command whose only
  job is to print the environment is refused — as the shell would read each: by path, in any case, through quotes, a
  glob, braces, a wrapper, a pipe into `xargs`. That is as far as it goes. A secret kept under another name is not
  recognised, nor a program that reads one without naming it (`grep -r KEY .`), a name put together from a variable
  (`cat .en${x}v`), or an environment printed by a program of its own (`node -p process.env`, `ps eww`). And it is
  deliberately not refused where the word is only text or a file a program loads: a commit message, a search
  pattern, `--env-file`, `ssh -i`, `env | grep PATH`. What is enforced, not guessed at: sumo's own credentials are
  never in the shell's environment, and everything shown is redacted — by value for those credentials, by shape
  (API keys, tokens, private keys, passwords in assignments) for the rest. Your own shell's other variables are in
  the shell's environment because you chose that; a model set on reading them can.
- **A job's `DONE` and other people's commits.** A commit counts as somebody else's only when it landed between two
  looks at the branch with none of the job's shell commands running between them (only a shell command can commit),
  and a file the job's editor or shell also changed stays the job's. A commit that lands during one of the job's own
  bash calls counts as the job's, so a collaborator's commit in that window is held against it. A commit that does count
  as somebody else's is still not passed over: a test, secret file or key it changed leaves the `DONE` for you to accept.
- **What the chat's model may take as somebody else's commits.** The rule shows that nothing this chat ran made a
  commit; it does not show who did. It is there so the model cannot rewrite a failing test, commit it, and take the
  job's work as if a collaborator had — not as proof of authorship. Sumo sees the shell commands and MCP calls of this
  chat and of the jobs it runs, between two looks at the branch kept in its own process and database. A commit from
  before the chat first looked at the branch, or made while a session was closed and picked up again, is never shown;
  nor is any commit once the chat's own shell has left a command running with a trailing `&`, since nothing hears
  that command end. A collaborator's commit that lands while any of those commands runs is refused too. All of these
  stay yours to accept. Not seen, and so taken for somebody else's: a process a command left behind some other way
  (`nohup` inside a script, a daemon it started, a scheduled task), a commit made by the project's own code while a
  job's checks ran, another Sumo chat or a job run from a terminal, and commits brought onto the branch from elsewhere
  while this chat was at rest.
- **A held command is asked once.** The question shows the command and why it was held; a yes lets that one run
  through, and nothing carries over to the next. Which commands are held is the guard's, by the shapes it knows.
  A command over 64 KB is not judged at all: it is held and put to you, and refused where nobody is there.
- **What you allow is allowed.** An outside folder opened for the session (the model can write all of it but what is read later outside the sandbox, and the editor too), a command run outside the sandbox, an
  MCP tool allowed always: the model can use each as far as you allowed it.

## Reporting a vulnerability

Please report privately: on GitHub, open the repository's **Security** tab and choose **Report a vulnerability**.
If that is not available, open an issue asking for a private contact, without the details. Include the version
(`sumo --version`), what an attacker controls, and the steps. You'll get an answer within a week.
