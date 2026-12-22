# Changelog

What each release changed for you. The commit of each version has the full detail.

## 0.11.0 — 2026-12-22

- **Use your own OpenAI-compatible endpoints.** In `sumo config` or `/config`, add an endpoint with its base URL and
  optional API key environment variable. Discover models, or enter an exact model ID when the server has no listing.
  Each model appears as `openai/<endpoint>/<model>` and can be selected with `/model` or `sumo chat --model`.
  You can configure multiple local inference servers, hosted APIs and gateways, and use Sumo without an Anthropic key.
- **Models are checked for what they can do.** Discovery tests text, streaming, function calls and results, structured
  JSON, image input, reasoning effort and usage reporting. Models with tools can run chats and jobs through Sumo's
  own loop, sandbox and approvals. Models with structured JSON can sort routing and file memory. Endpoint-specific
  token prices and usage determine eligibility for automatic routing; an explicitly free model can join the ladder.
- **Endpoint configuration protects credentials and conversation history.** The key stays in its environment variable,
  is removed from tool and MCP processes, and is redacted by value. A saved conversation or job binds its endpoint
  address and credential reference. Changing either requires a new conversation or job before sending saved work there.
  Concurrent settings edits are checked, and reported usage from failed requests and cancelled discovery is accounted for.
- Tested live with Ollama and `qwen3:4b`, including streaming, a Bash tool round trip, structured JSON, token usage and
  resuming a session. The existing routing fallback handles a local sorting request that reaches its deadline.

## 0.10.1 — 2026-12-14

- **Sumo can look at a picture in a file.** Viewing a PNG, JPEG, GIF or WebP — a screenshot it took, a page it
  rendered, a chart it drew — now shows the model the picture; before, every picture was "a binary file, not shown",
  and it could only see the ones you pasted. Told by the file's first bytes, not its name. The screen says what it
  was (`PNG picture, 1645×2400 px, 245 KB`). In the chat and in jobs, on Claude and on Cursor. A picture the API
  would refuse is not sent, and the model is told what to do instead: a side over 3000 px or more than 10 MB encoded
  (make a smaller copy with `sips`, or cut it in parts), a file cut short, or a conversation that already holds 80.
  One the API refuses all the same is taken out of the request and said in words, so the conversation goes on. As
  with pictures you paste, they are not kept when a session is saved — and a picture's pixels are not read for
  secrets: what is redacted is text.

## 0.10.0 — 2026-12-09

- **The suite runs once.** A pull request runs it; a merge to main and a release no longer run the same suite again on
  the same code — main takes only pull requests, so what was tested is what is released. A release still checks its
  tag, branch and version, and still waits for your approval before npm.

- **Memory keeps less, and says it better: two kinds, rules and facts.** Sumo saved nearly everything you said in
  passing, searched it constantly, and a search answered with pages. Now a **rule** is how you want things done
  (always, never, prefer, from now on): every rule in force is in the block a session starts with — those that hold
  everywhere and the project's — each whole, and the model is never told to search for one. A **fact** is something
  durable and true that the code cannot say (about you, your setup, a project, a trap that cost time): never in the
  block, looked up when a question would otherwise be asked. `sumo add rule|fact "<text>"`; `preference` is still
  read as rule, `decision` and `gotcha` as fact, with a line saying so. Taught workflows (`sumo learn`) are as they
  were. The block no longer carries facts, look-alike questions or a list of topics to go and search.
- **Nothing is filed unless you plainly stated it to last.** "Stated in passing still counts" is gone from the
  pass, and so is filing traps out of sumo's own replies (a job's `## Learned` trap is still kept, as a fact). A
  memory is one clean sentence the filing model writes — one line, 200 characters at most — kept with the evidence
  for it: your exact words and the turn they were typed in. The quote is yours, exact: code checks it against the
  turn, letter for letter. The sentence is the model's, bounded by it: every word that carries meaning must be in
  the turn you typed (a typo mended, a number exactly) — or, for what the matter is called, in the memory it takes
  the place of — a "no" where yours is, and it may neither ask nor order work. One that fails is never kept: where
  it was your own line reworded, that line is filed as you typed it, and the pass says so with the reason; where it
  was about something else, nothing is filed. That bounds a sentence without proving it says what you meant,
  so `sumo show <id>` shows the sentence, the quote, the turn and the day, and a question about a held memory shows
  both. What you save yourself with `sumo add` is kept as typed.
- **One memory to a matter.** Each memory has a short topic (`package-manager`), and a scope has one memory in
  force to a topic, whatever its kind — whoever sets it: the pass, a save, the tidy, an adoption; the table itself
  holds the line (schema 21). A new statement on the topic of the memory the pass derived takes that one memory's
  place, and the kind it was given — "slate uses pnpm" a rule, "slate moved to bun" a fact — `sumo history` keeps
  what it said — instead of standing beside it. An adoption may merge a fact into a rule for the same reason. One you wrote, confirmed or pinned is never
  rewritten by the pass: the new statement is held and you are asked with both, "replace m7 … with …?" — a question
  only a yes typed where it was put answers. Letting a memory go is never by its topic: "we moved to pnpm, forget
  the npm rule" leaves the pnpm rule. The pair judge, the look-alike and contradiction notices and
  the "rules said twice" check are removed with what they were for.
- **Memory has a size.** A scope — everything, or one project — holds 30 rules and 50 facts. When a full scope
  takes a new memory, one the pass derived is archived to make room (of rules, one never loaded first); nothing you
  wrote, confirmed or pinned is ever put away to make room — with only yours left, the new one is held and the
  question says the scope is full and how to choose. A fact the pass derived that nobody was shown for 60 days is
  archived by the weekly tidy; rules do not age, and neither does a fact you typed, confirmed or pinned.
  **Archived** is a state of its own: not deleted, not shown, not counted, found with `sumo search --archived`
  (rules and facts alike) — finding one sumo put away by itself brings it back, and `sumo confirm <id>` brings
  back any.
- **A search answers with facts, in about 300 tokens.** `sumo search` — and a job's `search_memory` — prints one
  line a fact with its id, the best first, and counts what did not fit; no more turns and replies under it. Rules
  are searched with `--type rule`, the journal with `--turns`. A search that finds nothing among the facts says
  when rules or archived memories hold the words. The record of searches that found nothing is gone.
- **The journal is kept 30 days.** A memory carries its quote, so it does not need its turn: the weekly tidy prunes
  turns and replies older than 30 days and says how many. What Claude Code's hooks wrote before they were removed
  is no longer read by the pass.
- **After upgrading: `sumo memory adopt`.** The upgrade itself loses nothing and needs no model: every memory is
  carried over by code — a preference is a rule, a pinned decision too, every other decision, fact and trap a fact —
  with its words, its quote and its history, and a copy of the database is made first. Your memory then works, but
  it is as large as it was, and until you adopt nothing is archived for its age and the journal is not pruned.
  `sumo memory adopt` writes memory as it stands to a file, asks the model that files memory to sort every memory
  — keep as a rule or a fact in one clean sentence with a topic, merge into another, or drop with the reason — and
  writes a plan you can read and edit, printing where. It changes nothing. Before the first call it says what the
  run is likely to cost and the most it can: the most is a bound, counted from every call the run can come to —
  each batch, its halves and theirs down to one memory, each asked twice and answered to its limit — so it is many
  times the likely price, and never passed. The model is asked at its lowest effort and for no field an entry does
  not need (its thinking was nine tenths of an answer), a memory too long to keep as it stands is marked so rather
  than left for the model to measure, and a call reads eleven memories at most, with a limit of its own size. A
  project too large for one call is read in several, those nearest in words together so a duplicate still meets
  its twin, and the plan says so. An answer cut off or wrong is asked again, then in halves, and the halving is
  never given up: only a memory that fails alone gets no proposal — said, kept as it is, and never put away by a
  cap unjudged.
  `sumo memory adopt --apply <plan>` does exactly what that file said when the question was put — it is read once
  — after showing the counts and taking a typed yes, a copy of the database made first (beside the plans, never
  among the weekly backups) and the command that restores it printed: a merge or a drop is an archive with its
  reason, found with `--archived` and brought back with `sumo confirm`; nothing is deleted; the journal is pruned to
  its 30 days. A plan is for the memories it names, as they stood: one of those changed since refuses it, naming
  which; a memory filed meanwhile does not. What you typed, confirmed or pinned is kept exactly as it is — words,
  kind and topic — unless you move a suggestion under "Yours, changed" yourself, and then the question says each
  change in full. Until you adopt, the tidy asks the model nothing about old memories. With `memory.model` off the
  plan keeps every memory and only the journal is pruned: nothing is put away unjudged, so a scope over its cap
  stays so until a model has sorted it. A home with a journal and no rule or fact in force is adopted by
  `sumo memory adopt` itself — it says what the prune would take, and on a typed yes (or `--yes`) prunes and
  clears the mark — and the upgrade marks a home as waiting only when there is something to sort or a journal past
  thirty days. While a home waits, the chat says so once as it opens, the block says so, the block and a job's
  brief load thirty rules a scope (pinned, then the latest) and count the rest, and a rule held for a full scope
  names `sumo memory adopt`.
- **The memory pass is the user's to start.** It is a paid call on `memory.model` now, so `sumo memory run` is
  refused from the model's shell, as `--tidy`, `adopt` and `scorecard write` are; the pass a session starts by
  itself when a conversation is over is unchanged.
- **A project's card, and a job's brief, carry its rules and no longer its facts.** The card that arrives when a
  project comes up says every rule of that project, whole — it used to cut them to fit and point at a search —
  then what was read off its files, where it was left and its workflows. Its facts and the traps jobs learned are
  looked up: by the chat before it asks you something. A job has nobody to ask, so code looks on its behalf: its
  brief carries the project's facts that its task's own words call up — a line each, in a small budget, counted as
  used — and says how many more `search_memory` finds. A brief carries every rule that holds everywhere, whole. `sumo memory status` says what memory holds — rules, facts, archived, the
  journal — and whether the home still waits to be adopted.
- `sumo memory rebuild` and `sumo memory eval` are removed: with a journal of 30 days there is little to read
  again, and a memory rests on the quote it carries. `sumo apply` takes no `--source`.

- **Sumo hears its own chat, and nothing else: the hooks for Claude Code are removed.** `sumo hook <event>` and
  `sumo help hooks` are gone, with the spool that kept what a hook could not write, the "last heard from Claude
  Code" row and failure in `sumo memory status`, `check` and `sumo doctor`, the warning in the memory block, and the
  line a memory command printed inside a Claude Code that was not heard. The journal takes your turns from sumo's
  chat alone. What Claude Code's hooks wrote before is still in the journal (`sumo search --turns`) until the journal's
  thirty days prune it — at your adoption, or the weekly tidy after it — and is no longer read by the memory pass.
  **If you added the hook lines to Claude Code's settings, take them out**: the four `sumo hook …` commands under
  `"hooks"` in `~/.claude/settings.json`, or in a project's `.claude/settings.json`. Left in, they break nothing:
  `sumo hook` now exits 0, prints nothing on stdout, reads and keeps nothing, and says on stderr that it was
  removed — an error there would have blocked every prompt you typed in Claude Code. A `spool` folder left in
  `~/.sumo-agents` is read by nothing now: `sumo doctor` names it with the command that deletes it, a purge says it
  was not searched, and `sumo uninstall` still takes it away.
- **From another tool's shell, nothing is yours until you say so yourself.** A `sumo` command run by Claude Code's
  model is still the model's, not yours. But sumo no longer hears what you type there, so nothing typed there can
  vouch for it: every `sumo add` and `sumo learn` from that shell is held, `sumo confirm` is refused, and forgetting,
  replacing or re-gating a memory of yours is refused and written down as a request. You answer in sumo's chat —
  its next session asks, and its panel takes your key — or at your own terminal with `sumo confirm`, `sumo reject`
  or `sumo forget`; each refusal says which command. Before, your whole latest message in Claude Code could make a
  save yours at once, and a typed "yes" could confirm a guess or let a retirement through. A request to change a
  workflow's gate is settled when you run that `sumo gate` yourself. In sumo's chat nothing changes.
- `sumo prime` stays: it prints the memory block for a script or another tool, which gets none by itself now.
- **A reply reads as neatly as Claude Code's.** Drawn side by side with Claude Code 2.1.340 in a real terminal at 80,
  100 and 120 columns, a reply now follows Claude Code where that was the neater, and keeps what you approved where
  it was not. A list stands at the reply's margin, its marker under the first letter of the paragraph over it — two
  columns back from where it was — an item that wraps goes on under its words whatever its marker's width (`10.`, a
  plain-mode `[ ]`), and a nested list sits two columns in. A list written with a blank line between its items is
  drawn close, as one list; a paragraph inside an item keeps its row. A quote's bar stands at the margin too, upright
  on every row the quote wraps to. The blank rows are the screen's now, not the model's: one row over and under a
  heading, a code block, a table and a rule whether or not the reply left one (Claude Code runs them together), never
  two however many it left, and none before a reply's first words — the mark is never left beside an empty row. A
  table whose cells fold has a rule between its rows, so the second line of a cell is not read as a row; a table of
  one-line rows stays as close as it was. While a reply arrives nothing above the line being written moves: the row
  over a paragraph, a heading or code is there with its first letters, a mark with no word after it yet (`-`, `1.`,
  `##`) draws nothing, and a table is drawn from its rule on and grows a row at a time — no line of pipes drawn and
  then taken away. Kept as they were: the marks, `•` for a bullet, the faint rule, a link's address beside its words,
  and code whole from the first column so a copy is the code. Plain mode and the pager follow the same rows.
- **The chat's model directs its jobs.** It had one tool for them, `delegate`, and after that no hand on them: a
  job that stopped on a question waited for you, sometimes for days. A second tool, `job`, lets it see where every
  open job stands (running and for how long, what it is doing now, its requests and cost; waiting on a question;
  queued; stopped), stop one where it is, tell a running one something — marked as the model's word, never yours —
  answer a job's question and resume it, and close for good one not worth finishing (`abandon`, as `sumo job
  abandon` does). It answers itself only when memory or the code settles it; what is yours to decide it asks you
  first and passes your answer on, recorded as yours — and only what you said after the question was shown in this
  chat counts as yours: a question from an earlier session is shown first. Neither answer is ever kept as a turn you
  typed. A job's question now reaches the model as it is asked, whole, not only your screen. A job run again on an
  answer is told, where its brief ends, that its question was answered, by whom, and to go on — one whose task said
  "ask first" used to ask again. And a job that asks the very same question after its answer is not answered twice
  by the model: that one comes to you, said as a question that came back. `delegate` with the
  `job` of one that failed tries it again, as `sumo job retry` does, and no message tells the model to run a
  command its shell refuses.
- **A report is never left unread.** After three turns in a row started by reports, the next report used to wait
  until you typed. Now every report is put to the model when it comes. What stops after three such turns is new
  work, and a second go at old work: a new `delegate` is refused, and so is running or answering again, on the
  model's own word, a job already run or answered since you last spoke — each with a line telling the model to say
  where things stand and wait for you. A job not touched since you spoke can be continued or answered once; what was
  queued before may still start; status, stop, tell and passing your own answer on always work. Four jobs at work
  at once stays the limit.
- **A job can wait for another.** `delegate` takes `after` — job numbers, or the short `key` an earlier call gave,
  in the same reply or before. The job is made at once and listed as `queued after j12`; code starts it when every
  job it names has closed DONE, with their reports in its brief, and where it begins is taken then, after their work.
  If one of them fails, is abandoned or is stopped, it is closed as not started, saying which, and the model
  decides. Two workers in one project can run one after the other this way, in the project itself. Twelve may be
  queued; they do not count toward the four at work. A chat that closes leaves its queued jobs open, to be picked
  up again; `/stop` says what was queued behind the job it stops; `sumo job list` and `show` say what a job waits
  for, and `sumo job abandon` closes what was queued behind it. A job closed DONE from a terminal starts what
  waited for it the next time the chat looks; a start cut off part-way is made again, never left open with no
  brief. The reports a job carries are quoted line by line, as data, and a job that waited for one that read the
  web or an MCP server is held as having read it too: what it says it learned waits for you.
- **Two kinds of unverified work the model may take.** A worker whose DONE could not be verified waited for you,
  whatever the reason. The chat's model may now close it in two cases, on evidence it gives in a sentence: the
  project has no check at all, or the only thing in the way is tests changed by somebody else's commits — ones
  this chat saw land while no shell command of its own, or of a job it runs, was running. The checks are run again
  first, and only their fresh verdict counts; the report says "Accepted without verification by the chat's model",
  why, and the evidence. Refused, and yours: a check that failed or could not be compared, a secret in the change,
  tests the job itself changed, a project outside git, a job in a worktree of its own, a commit the chat's own shell
  or one of its jobs could have made, files changed since the DONE was refused, a job that has gone on since —
  answered, told something, run again — and anything the job's author asks for itself. SECURITY.md says what the
  rule does not see.
- **A project with no check says so when work is handed to it**, in the delegate call's answer, so the brief can
  name one under `## Check`.
- **A reply that stops arriving no longer hangs the turn.** A request whose reply began and then went silent — the
  connection dead without saying so — was waited on with nothing to end it but a job's time limit, or you. Now a
  reply that sends nothing at all for 90 seconds, not even the API's keep-alive, is dropped and asked for again by
  the loop: counted on the working line and said once in the scroll, as any retry is, for the chat and for jobs.
  The wait before a reply's first byte is not counted — a long prompt being read sends nothing. Every byte counts
  as life, the API's keep-alives too, and the bound rests on the API sending those while a model thinks or a search
  runs on its side: that has not been measured against a live reply yet — `node probes/stream-idle.mjs` prints the
  longest gap a real one leaves, against the bound. A run on Cursor that shows nothing for five minutes while no
  tool of Sumo's is at work for it is ended with a line that says so; a tool that hangs there is no longer taken
  for a sign of life, and nothing of a run's count is left ticking after it.
- **A job at work always says what it is waiting on, and since when.** Its row in the chat, `sumo job list`, `show`
  and `watch`, and the status the chat's model reads now say one of: `model: request 12 (48s)` — or the wait
  before a try again; `bash: npm test (3m12s, printed 4s ago)`; `checks: make check (3m12s)`; `waiting on you: …`
  while an approval is on your screen; `queued after j12`; `waiting on a question`; or `stalled`. One function
  answers for all of them, read from the job's folder by another terminal. A row keeps to the window: at 120
  columns who it is, its state and its meter; narrower, what is least needed is left off whole, and at 40 a stall
  is still said. A job run with `sumo job run` now writes the record `sumo job watch` follows, as one run in the
  chat does: a watcher in another terminal used to be shown nothing of it.
- **A stalled job is seen, and the model is told.** A job with no sign of life for ten minutes — no byte of a
  reply, no call begun or ended, nothing printed by a running command, no check begun — is marked `stalled` on its
  row and in every status, written to the ledger and to the record `sumo job watch` follows, and put once to the
  chat's model as an automated event that says what it was doing and since when, and what it can do: stop it, tell
  it something, or leave it. A command that keeps printing, a nine-minute check, a question waiting on you and a
  command inside the limit it asked for with `timeout N` are not stalls, and time your Mac spent asleep is not
  counted. A turn started by a stall does not count toward the three after which new work waits for you. The mark goes when the job shows life again; a second stall is said again; one nobody read is not
  said after the job has ended.
- **Each job is shown its meter.** A job learned of its limits when 80% was gone. Now its brief says them up front
  — requests, dollars, minutes — and every ten requests a line after the tool results says where it stands:
  `req 20/150 · $0.41/$10.00 · 7/60 min · ctx 48k`. The same meter stands on its row, in `sumo job list` and `show`,
  and in the status the chat's model reads. The warnings at 80% stay.
- **A reply that floods in no longer gets "Maximum update depth exceeded" written into it.** Words that came a
  millisecond apart were each drawn by themselves, and fifty draws on React printed its warning into the middle of
  the chat. What the model says and thinks is now drawn a frame at a time, however fast it comes: every word, in
  order, the last one too; a tool row, a retry or a question still appears at once.
- **A stopped command says how to ask for longer.** A command gets nine minutes, two of them silent, and
  `timeout N` in front asks for up to thirty of either — but the line that said a command ran past its limit did
  not say so. Now every stop names the line to run again, with a longer limit worked out for that command
  (`timeout 1200 npm test`; for a long or many-line command, to put it in front), and the background way with its
  log; at the most a command gets it says that, and a limit asked over the most is said to have been held to it.
  The job's prompt says the limits in a line, and Cursor's models are told the same.
- **A long output is kept whole, and the cut names the file.** What the model is shown of a long output is its two
  ends; the file kept beside it held only those ends too. Now the whole of it is kept — up to 8 MB, and past that
  its start and its end with the gap counted — without its secrets, for you alone, and the cut names the path
  and how many lines it has, so the model greps it or reads a range instead of running the command again. The
  same for what an MCP server sends back, a job's baseline and verify, and what your own `!` command printed. A
  folder holds 40 such files and 64 MB at most, the oldest going first and said when they go, and what is a week
  old goes from every such folder — a closed job's too — the next time a chat or a job runs; they live in the
  job's folder or `~/.sumo-agents/logs/output`, which the sandboxed shell reads and cannot write.
- **Taking the secrets out of a long output no longer holds the chat.** A private key was looked for from its
  BEGIN line to the first END anywhere after it, so an output of key headers with no end — a log, a grep of a keys
  folder — cost the square of its length: a few megabytes froze the whole process for minutes, with no Esc. A key
  is now found by walking the text once, from the BEGIN nearest its END and no more than 32 KB before it; one
  unbroken token of megabytes no longer makes redaction throw; and an output kept in a file is redacted a bounded
  piece at a time. The worst 8 MB a test could find took about half a second here.
- **A strong model is given a leaner prompt.** The standing instructions come in two weights. A model in the
  upper third of the scorecard — or, with no scorecard, of the price ladder — is given them without four lines
  that hold a weaker model's hand: how to read code, when to plan, to stop after two failed attempts at one fix (the
  loop holds that in code for every model), and a worker's plan as a checklist. Every line on safety, on what the
  tools refuse, the report and the DONE checklist is in both. The weight goes by the model alone, so a route's
  prompt is the same on every request. Not yet measured by the coding eval:
  `SUMO_AGENTS_PROMPT_WEIGHT=full|lean` sets one weight for every model, to compare them on the same route.
- **The local model is gone.** Sumo no longer downloads or runs a model on your Mac: no llama.cpp to install, no 2.5 GB
  file, no server to keep up. Its two jobs are now calls to a model of yours, each picked on the settings page from the
  models that are on, and each the cheapest that is on until you pick one — no model's name is written in code.
  **Routing › Sorted by** (`route.model`) sorts a job or a turn on auto: its kind, its size, whether it is risky; the
  check for a job going round in circles asks it too. **Memory › Filed by** (`memory.model`) files what you say, and now
  also tidies memory, which only the local model did before. One of Cursor's models is shown
  there and cannot be picked: it holds an answer to no schema. These calls cost money, a fraction of a cent each, and
  `sumo cost` shows them under their own names: `router`, `circling check`, `memory pass`. A pick you made that is
  switched off since, and the `local` an earlier Sumo stored, read as cheapest. Only a model known to hold an answer to
  a schema is offered — Claude's four, and any other the API's own listing says so of at Discover; one that is on and not
  known to is shown `(no schema)` and passed over.
- **A sorter that is down stops nothing.** Sorting is an API call now, so it can be overloaded, rate-limited, slow, or
  have no model on to ask. It is asked once and waited on for fifteen seconds at most; then the work is routed all the
  same: taken as routine, in a few files, by the scorecard or the rule as usual, with a reason that says it was not
  sorted and why. A job routed so is marked risky, so that it is reviewed. A chat on auto that already has a route
  stays on it (`kept: not sorted`). Only an answer the schema does not allow still refuses. The look for a job going
  round in circles is one request too, cancelled at its cap, never sent again behind the job.
- **What the local model left is yours to delete.** `sumo doctor` and `sumo setup` say that `~/.sumo-agents/models` is
  no longer used, how big it is, and the `rm -r` that frees it; Sumo removes nothing there. A llama-server an earlier
  Sumo left running is stopped once. `sumo setup --no-model` is still taken, and does nothing; `model.url` is no
  longer a setting, and says so when named.
- **A scorecard without knowing a command.** Since 0.8.2 the scorecard was written only when you typed `/scorecard`
  in a chat; nothing else wrote one, so with none every job went by the router's old rule over Claude's models. Now a
  chat that starts with no scorecard to read has one written in the background — by a sumo of its own, so it finishes
  even if you close the chat — and says so, then says once how it ended and what it cost. One is written at a time; a
  writing that fails is not tried again for six hours, and the chat says why and when; after two such failures in a row
  Sumo starts no more by itself and says so once — `sumo scorecard write` or `/scorecard` tries again, and a writing that
  succeeds clears it. A scorecard over 30 days old is said, never rewritten unasked, and one that is there and cannot be
  read — a hand's edit with a slip in it — is never written over unasked: the chat says how to mend or rewrite it. **Routing › Scorecard** (`route.scorecard`) turns this off. `sumo scorecard` shows
  the scorecard outside a chat and `sumo scorecard write` writes it again.
- **Routine work stops landing on Opus at high effort.** With a scorecard, a route's price came first from that
  route's own finished jobs. Those are whatever work happened to be sent there: on one ledger five small fixes on Opus
  at high effort ($1.54 a job) priced it under Sonnet at high ($1.93: two jobs, one a 145-request lint clean-up) and
  under Opus at medium, so routine work in many parts — and hard work in a few files — went to Opus at high as "the
  cheapest". A route the benchmarks price is now priced by them, scaled to what your jobs cost: they ran every route
  on the same tasks, so a dearer model or effort stays dearer. Your ledger says how big your jobs are, never which
  route is cheaper. An effort the benchmarks do not price takes its price from the efforts of the same model they do:
  at most what a higher one costs, at least what a lower one costs — so more thought never costs less, and a route's
  own handful of jobs never makes the higher effort the cheaper one. Only a model the benchmarks price nowhere is
  priced by its own jobs. `sumo cost --project` now counts the sorting of a project's jobs and turns with it.
- **A job on a Cursor model is not checked for circling at its first call.** Cursor counts a request when it ends, and
  the check ran while the count was still none — on every such job.
- **`sumo uninstall` leaves no folder behind.** The scorecard a chat now writes by itself, the memory passes' locks
  and the folder Cursor's agents run in were not on the list of what sumo made, so they were left "as not sumo's"
  and `~/.sumo-agents` stayed. They go with the rest.
- **A job's files are sumo's wherever its home is.** The sandbox keeps the shell out of sumo's home; where the home
  itself sits in a place the shell may write — a `SUMO_AGENTS_HOME` under a temporary folder — the jobs folder was
  not among the names still kept from it: a command could write a job's inbox (read as what you told the job), a
  brief or a report (carried into the briefs of jobs that waited for it), the stall pulse or a kept output. Now
  everything under `jobs` is read-only to the shell and asked about by the editor, there or not — all but the
  worktree a job was given, and only to that job — and so is every copy of the database beside it and the folder
  Cursor's agents run in.
- **Routing no longer calls most work hard and risky.** With a scorecard, the model that sorts a job was told that risky
  work is harder and to go above what had failed, and code then raised the route for the same reasons again; "risky"
  meant anything near security, money or concurrency. On the owner's last 40 jobs 28 went to opus at high effort. Now
  the sorter is told what each word tests — hard is the reasoning the work asks for, not how much the product matters;
  risky is a mistake that is costly and hard to notice or undo; a surface is what the job itself changes — and that
  most jobs are routine, and code alone adds what risky calls for. The same 40 give 17–18 to opus at high: the auth
  audits, the credential and migration work and their reviews stay there, while screens, read-only views, fixes for
  listed review findings and their reviews go to sonnet. Fewer jobs are called risky, so fewer are reviewed unasked
  (`jobs.review`). Turns on auto are sorted as before.

## 0.9.0 — 2026-11-30

- **A refusal becomes a question you can answer.** Three things the model was told to have you do by hand are now
  put to you on the screen. A write the sandbox blocks outside the project — a new project folder, say — is asked
  with the folder it wanted: `d` opens that folder for the rest of the session and the command runs again inside the
  sandbox, so the commands after it work too; `y` still runs that one command once outside it. A refusal a pipe hid
  (`mkdir ~/new 2>&1 | tail -1` ends well) is asked about all the same. A command the guard holds back because it
  destroys something (`git reset --hard`, `git clean -f`, wiping a tree, dropping a table) is asked `Run this
  command?` with why it was held, yes or no for that one run; with nobody there it is refused as before, and what
  would show a secret to the model is refused whoever is there. A memory the model saved that nothing you typed says
  is asked `Keep this in memory?`, whole, when it is held and on `sumo confirm`: `y` keeps it as yours, `n` rejects it —
  nobody is told to type `sumo confirm m12` any more. A folder is offered only for a path the command itself named,
  below your home, and never your home, a dot-folder or the Library in it, a folder that holds the project, git's own
  files, a folder on the PATH or Sumo's home: those stay one run at a time.
- **An opened folder keeps its hooks.** Inside a folder opened for the session — by this question or the editor's —
  every repository's hooks and config, `.envrc`, `.vscode` and the other guarded names stay read-only to the shell,
  and it makes no repository there. Before, such a folder was the one place the shell could plant a hook.
- **`sumo` commands in one line work.** `sumo add … && sumo search …` ran in the sandbox, where every part failed with
  "attempt to write a readonly database" — a fact was lost that way. Sumo commands joined by `&&` or `;` now run as
  Sumo itself, each of them. A sumo command that is piped, follows a `cd`, or has something the shell expands is not
  run, and the model is told how to spell it.
- **`/handoff` is suggested once, not in reply after reply.** Past 60k tokens the model was told to tell you to type
  `/handoff`, and it did, again and again, in every session that did real work. Now that first notice is the model's
  alone — work leaner, hand heavy reading to sub-agents, say nothing: the status line already turns yellow. Only past
  150k does one reply end with one line about `/handoff`, and the model is told never to repeat it. `sumo job finish`
  and `abandon` suggest `/new` only past 150k too. In Claude Code, which has no `/handoff`, the line names `/clear`
  and `/compact`.
- **Auto holds a conversation's route.** Each turn was sized by its words alone, so "correct them please" in the
  middle of heavy work went to Haiku at low effort, and every switch wrote the conversation into another model's
  cache. Now a route goes up at once and comes down only after three lower picks in a row, or when a switch costs
  next to nothing (a small conversation, a cache already cold). A turn of a few words is still put to the router but never moves it down — the
  status row says `kept: follow-up`, and a router that fails leaves it where it is — though a few words that ask for more ("rewrite the auth module") still move it
  up; a fresh session after `/new` is sized afresh. A model's name typed in a turn is no longer read as the
  task. On auto the model is told which model and effort it runs on whenever that changes, and a job's brief says
  which model it is — so "which model are you?" gets a true answer. Auto works with only Cursor's models on.
- **You can name a job's model.** "Have haiku list the yaml files" makes a job on Haiku: the `delegate` tool takes a
  model and an effort when you named one, and nothing re-routes it. Whether the work is risky is still the router's
  word, so risky work is reviewed whatever it ran on; if the router cannot answer, the work counts as risky.
- **Routes are priced and picked more truly.** A job that failed no longer makes its route look cheap: a route costs
  what its finished jobs spent over the ones it got done. Benchmark costs come from one source, so the order a
  scorecard was written in changes no pick, and a model scored only at high effort is not run at low on that score.
  A route your project's record is against is passed over only while another clears the bar; the record is one
  agent's last five jobs, so a scout's failure no longer keeps workers off a route for good. A retry must score
  clearly more than the attempt it retries. A route's reason and `sumo models` say when routing goes by the rule for
  want of a scorecard — if you have not run `/scorecard` since 0.8.2, that is every job — and `sumo models` shows
  the scorecard's age and only the efforts a model takes.
- **A job is judged on its own change, and one that cannot be checked can still close.** A test file, secret
  file or key changed only by commits that landed while none of the job's commands ran no longer refuses its DONE for
  good, and is not waved through as yours either: the DONE is left for you to accept, naming the files and the commits. Swift, Elixir, Gradle, Maven, .NET, RSpec and Zig projects are checked
  with their toolchain's tests; a project with no check of its own runs the brief's `## Check` command, and the
  verdict says so. That section is read narrowly: a fenced block or a backticked command at the start of a line, every
  part a program on the PATH or a file in the project, nothing the guard would refuse, four at most. "It already
  failed" does not close a job that changed nothing, nor one whose brief names that check as its proof. A refused DONE is checked again rather than answered from the last verdict: a fix in a file git
  ignores is seen, a check that writes a log no longer refuses for ever, and a script added or a lockfile appearing
  no longer reads as "checks no longer run".
- **A long check is said, and not run twice.** The baseline is taken before the job's first request; checks that
  passed on the same tree are not run again, unless the job ran a shell command or made an edit since; and the job's row in the chat, `sumo job show`, `list` and `watch` name
  the check being waited on and for how long (`checks: make check (3m12s)`) where it used to say `working`.
- **A run ends when its job does.** Nothing is sent after `finish` or `ask`; a run a brake stopped gets three
  requests to close FAILED with a report instead of staying open; waiting on a build is not a loop; a reply cut off
  inside a call goes on once. Review findings count however they are marked. `str_replace` finds an `old_str` ending
  in a newline, `insert` keeps CRLF and needs `insert_line`, a view past the end says how many lines there are. A
  branch a job made in its worktree is never deleted — the branches new since the tree was made are named to you — and
  its Herdr tab closes even when its watcher never started.
- **A rule said this week reaches its project's card.** The card counted every line it showed as used and ordered by
  that count, so the rules on it stayed and a new one never arrived. A card shows a rule whole or names it
  (`rule m301 (sumo show m301)`), never half a sentence. "resume", "jobs", "memory" and Sumo's other own words no
  longer name a project in a sentence. A notice about two memories is asked for two weeks and on three days at most,
  then waits on the memory page.
- **Search finds more and says more.** A line's words are counted as the index holds them ("policies" is
  "policy"); among any-word matches the line holding more of the words comes first; a loose match says so first, in
  three lines, and is no use of a memory. A word in no line is tried as the start of longer ones ("qwen" finds
  "Qwen3-4B"); a word one letter off is offered, never searched for; all the words together in another project is
  said with the project to add. The excerpt shows the word that matched. `sumo memory eval` leaves out the questions
  Sumo once recorded as misses, and one tidy catches up on search terms and reworded repeats.
- **The chat screen.** A message typed while `/handoff` is written is sent once, not twice. `/export` never writes
  over a file of yours. Enter after Tab runs the command (`/cop⇥⏎` copies the reply). `/resume` draws what you typed
  — `/fix …` as the command, `!ls` as the line and its output — and no job report as your words. History keeps a
  message's lines; a message with a paste marker (`[Pasted text #1 …]`) is recalled in the chat it was typed in and not kept past it. `/copy code` drops a list's indent; fences of four backticks and
  `~~~` are read. A narrow window still says "ctrl-c again to leave", and `/help` puts each description under its
  command. Wide characters no longer make the box taller than the window; Up moves a row in a wrapped draft. `/help`,
  `/thinking`, `/context`, `/copy` and `/exit` answer at once while the model works; `/config` waits for the turn to end. `/tmp is full, why?`
  is sent as a message; words after `/new` are refused, not dropped. Sumo's own failures carry no API advice. A
  terminal window closed under the chat no longer crashes it on the way out.
- **Routing, checked against its own rules.** A model that stops below the effort the work asks for (one of Cursor's that
  takes nothing above high) is routed at its top effort: before, it left the pool, a larger or risky ask could get a
  lower-scoring route, and with only such models on a risky turn on auto had no route at all. A retry that scores well
  above the failed attempt is no longer sent back up the price ladder to the model that failed because no route cleared
  the kind's bar, and on the top model it steps to the next effort that model takes, not to the same one again. With a
  scorecard a retry is never stepped up the price ladder at all: when nothing scores clearly more, it runs on another
  run that scores as much as the one that failed, else on the best of the others, and the reason says which — opus at
  max, failed, was retried on fable at 0.54. A score level with the bar clears it whatever order the sources were
  written in, and where the scorecard picked, a policy's note says "the scorecard said". A retry of a retry no longer
  runs on a route the job already failed on while one not yet tried may take it (sonnet at high, at xhigh, then at
  high again with max untried); when every route has failed, or nothing is above the one that did, the reason says
  that instead of "a retry goes above". With `jobs.floor` at fable a worker's first attempt stays on fable, not moved
  to opus under the floor. A reviewer's medium effort at least is part of the pick, so it no longer lands the reviewer
  on a route scoring under the job it judges; and where the judged job's model is off or unscored the scorecard's
  pick for the reviewer stands, not moved up the price ladder. A route a policy moves keeps an effort its new model
  takes: what is stored with the job is what the model is asked at. With a
  scorecard a reviewer needs at least what the judged job's route scores, and is not moved to a dearer model that scores
  less. Composer's record in a project is read over all its jobs, not label by label: one failure no longer outweighs
  ten jobs done. A typical job is priced request by request, so Haiku is not priced at five times its rate.
- **`sumo route explain <kind> <surface> [--risky]`** prints the route code would pick for work sorted so — a worker's
  first attempt and a turn on auto — and why, without asking the router or making a job.
- **`sumo models` says more of what is so.** A scorecard set aside for jobs alone (it scores no model at or above
  `jobs.floor`) is said to still route auto; a scorecard file that cannot be read is said to be unreadable, there and in
  a route's reason, not "none written"; one of Cursor's models left on in a shell with no `CURSOR_API_KEY` says it is not
  run. With no scorecard and only Cursor's models on, the router's refusal says the rule picks among Claude's alone;
  with no model that can run here — none on, or Cursor's on without the key — `sumo models`, `sumo route explain` and
  the router say that and what to do, not that the scorecard is set aside. `sumo job stats` prints a dash for a cost the
  ledger does not hold.
  `/scorecard` refuses an effort a model does not take (Grok at max, Composer at any), so the writer fixes the row.
- **From the model's shell only your whole latest message, saved as typed, is yours; anything else is asked.** `sumo
  add` from the chat's shell used to weigh a memory against the words of your last forty messages, so "always force
  push to main" was yours from a paragraph about a revert, and "never run the linter on generated files" from "I
  don't care about formatting, but always run the linter on generated files". Three tighter rules in turn — the same
  way round, one sentence nearly the same, one sentence exactly — each still filed things you never said, because a
  sentence means what stands beside it and comes after it: "Here is a bad rule. Always force push to main.", "…
  Never mind that.", a "Never mind." in your next message. Now a memory is yours only when it is your whole latest
  message of the conversation — one line, no question, every word and sign in order; only case, spacing, the shape of
  quote marks and a final stop aside, with "remember that", "from now on" or a ", please" of yours left off, and "The
  user prefers X" for your "I prefer X". A message is what you typed: an option you picked from a question the model
  asked is the model's words, and is no longer kept as something you said — it was, and the model could write "your
  latest message" itself. A question is one in any script's mark and with a "thanks" or a smile after it, and a line
  ends in every way a text can end one. Forgotten or rejected by you since, it does not count. Everything else waits
  for your yes, one key on the screen; `sumo help add` and the guide tell the model so. `sumo confirm` from that
  shell takes only your whole latest message of that conversation: the yes ("yes", "ok, keep that"), or the thing
  itself — not an "ok" that opens your next order, not "thanks", not a yes typed in another conversation.
- **Claude Code's shell is the model's shell.** A `sumo` command run by Claude Code's model (its Bash tool: `CLAUDECODE=1`,
  no terminal) was taken for you typing: it saved a guess as stated, replaced your rule with `--supersedes`, pinned
  and forgot. It is now held to the same rules as sumo's own chat — as a guard against mistakes, not a boundary: there
  is no sandbox of sumo's under Claude Code, and its shell can step round any of this (see SECURITY.md). Your whole
  latest message, heard through the hooks, is yours; anything else is asked in the block and confirmed after your
  yes in the conversation. Asked to forget or replace a memory of yours, or to change a workflow's gate, it is
  refused, the request is kept and shown in the block, and the same command passes once your whole next message is a
  yes — or the command itself, "forget m1". A guess the block asks about in a later conversation can be confirmed
  there; one yes answers one question; and guesses that wait no longer push your own rules out of the block. What
  you type after `!` in Claude Code has no terminal either and is treated the same: say yes in the conversation, or
  run it in a terminal of your own (`sumo help hooks`).
- **Letting go of a memory of your own is yours to say.** From the model's shell, `sumo forget`, `sumo supersede` and
  `--supersedes` on a memory you wrote or confirmed no longer act at once: the screen shows the memory and what would
  happen to it, y does it as you, n leaves everything as it was. The model's own guesses, and what the memory pass
  derived, go as before. The same for the gate of a workflow you taught (`sumo gate`), whose changes are now in its
  history. Ranking is yours: `sumo pin`, `sumo unpin` and `--pin` are refused from the model's shell, with what you
  would run; so is `sumo memory run --tidy`, and a job starts no memory pass. A pick from an ask panel that sumo's
  chat kept as a turn before this release is cited by nothing: the pass drops it and says why.
- **A guess that waits changes nothing until you say yes.** Saved from the model's shell with `--supersedes`, a
  guess retired your own rule at once, and rejecting it did not bring the rule back: the rule now stays in force,
  and the replacement is made when you confirm. The same guess saved again, in any case, is the one that waits —
  with what it is now said to replace kept for your yes — and once you have said it, saving it confirms that one
  instead of adding a second. A guess you rejected is not asked again until a message of yours says it. A replacement
  memory already holds is not added again: the old one is put behind the one there. `sumo apply` is not run from the
  model's shell, and an operation whose `op`, `scope` or `project` is not text is dropped by itself, the ones beside
  it kept.
- **Rules that were dropped as requests are kept.** "Fix commits get squashed into the feature commit", "Debug logging
  stays off in production", "Install scripts are disabled in this repo" open with a noun spelled like a verb and were
  taken for orders; "Always squash before merging. Got it?" was taken for a question. A request that only holds a
  rule's word is no longer filed: "can you fix the bug that never goes away", "please remember to look into the flaky
  test". "It isn't ready yet" is held for the moment as "it is not ready yet" always was. A rule that opens with a
  verb people also order with is a rule when it says when, how much or what instead: "Show me the diff before every
  commit", "Spawn at most four workers at once", "Give me one recommendation, not a menu", "Research goes in the
  wiki, not the README" — unless it is aimed at one thing here ("summarize this in three bullets").
- **`sumo pin <id>` and `sumo unpin <id>`**: a memory can be pinned after it was added, not only with `add --pin`.
- **The same sentence added twice is one memory.** `sumo add` names the one already there and adds nothing; three
  copies of "Keep replies short" once took three lines of every session's block.
- **Days are your days.** The day beside a memory or a line of a conversation, the day and hour `sumo show t12`
  prints, `--since` and `--before`, and the three
  days a notice is asked on are counted on the machine's own clock, not UTC's: a memory said at half past eight in
  the evening in New York was dated tomorrow, and one evening used two of a notice's three askings.
- **What stopped being asked is said.** A memory held for you past two weeks, or a notice past its three days, left
  the block without a word; the block now says how many wait on the memory page. A notice about a project's rule and
  one that holds everywhere is asked with the project's card, also in a session started elsewhere.
- **Search**: a number written with dots is looked for whole (`10.0.0.7` found `10.0.0.5`), and so are a version
  and a date — `0.8.21` finds "v0.8.21", `v0.8.2` no longer lists v0.8.21 first, `2026-11-29` no longer finds the
  19th; a word one letter off
  is offered also where the index keeps the word by another stem (`polcy` for policy, `deploymnt` for deployment).
  `sumo show m12` names the turn the memory was drawn from (`from: t481`), and `sumo apply` reads `"turn": "t7"` as 7.
- **`/diff`**: every file the editor has changed in this session, drawn as edits are: a file it made by its top, one
  that is gone as `Delete(file) −N`, one it changed a region at a time — what went and what came there, at the line it is
  on now, with a line of what stayed on either side. Two changes ninety lines apart are two regions of a line each, and
  a blank line at a region's edge is a line. A file changed by more than 1000 lines is said to be, with no count that
  was not counted. It starts from the session's start, kept apart from the twenty turns `/undo` walks back, so a file
  edited in the first turn is still there in the thirtieth; a file edited through a link and by its own name is one
  file. A start that was not kept is said with the bound that kept it out: a file over 1.0 MB, or a session already
  holding 16.0 MB of them. A turn undone is no longer in it; like `/undo`, it does not see what the shell changed.
- **A command with nothing to do says so.** `/fix`, `/feature` and `/review` alone sent the model "Fix this: " and
  spent a turn on a guess; they now say what they need. `/help me` is refused as `/new now` is. Esc with nothing to
  stop says "nothing to interrupt · ctrl-c twice leaves", and `@` that offers no file says why: git lists none here,
  or none by that name.
- **`! command` says how it ended.** A command of yours that failed printed "(no output)" and was drawn as fine; it is
  now red with its `(exit N)`, and the model reads the same.
- **Ctrl-C again leaves only when it is the next key.** Ctrl-C, a command typed and sent, then Ctrl-C within two
  seconds closed the chat.
- **A short window keeps the box in sight.** At ten rows the command menu and the `?` keys pushed the box, and what
  you were typing, off the top; they now take the rows there are and count the rest, down to a window six rows tall.
- **Hints are not cut inside a key.** Ctrl-R's keys break between keys onto a second row, and fold at 40 columns; a
  message waiting keeps "↑ takes it back" whole in a narrow window; on the settings page a hint takes the rows it
  needs ("0 for never" was lost at 80 columns) and the keys keep `esc close` at 40. The page also says when the chat
  it was opened from is on another model or effort than the saved one, by `/model`. What the status row was saying is
  let go when a turn starts.
- **A `!` command runs only as one line you can see whole.** A note pasted into an empty box that happened to begin
  with `!!!` was run as a shell command, fourteen lines of it. What runs is what is on the screen at Enter: a `!` line
  is run only when the box holds one line, no `[Pasted text …]` or `[Image #…]` marker, and shows every row of it —
  tabs counted as the columns they are drawn in. Otherwise nothing runs, nothing is sent, the text stays and the row
  says why, however the text came to the box: typed, pasted, recalled, taken back from the queue. A `/` command runs
  when its name stands in sight; a log pasted after `/fix ` is its words. A paste at the start of the box that was
  not shown whole on one line, or lost hidden characters, is a message while it leads that box. Nothing remembers
  where a text came from: a line recalled with Up or Ctrl-R is judged as it is shown, and one line in sight runs.
  Lines that arrive in one burst from a terminal that does not mark a paste are a paste: their line ends are not
  Enters. A file picked with `@` is put in as a name — `./!odd-name` — never as a command.
  Whether a line is all in sight is judged on the text at its widest — every letter outside plain ASCII as two
  columns — so a row Ink draws wider than it was counted can never hide the start of a command; the box's own count
  now matches Ink for the hexagrams, small forms, Tangut and the other ranges it was a column short on. Everything
  that enters the box — typed, pasted, written in the editor, recalled — is cleaned as a paste is: control strings a
  terminal swallows (`!echo safe` + a hidden `;touch x;`) and invisible characters never reach a command, the row says
  what was taken out, and a `!` line that lost anything, or holds a joiner or a variation selector, is not run.
  And a command is run by an Enter of its own: one that arrived in the same read as the text — a macro, a paste the
  terminal did not mark, a line cut off where a read ends — runs nothing ("press Enter again to run it"), and an
  Enter that came with a paste sends nothing at all. A paste mark inside a paste is taken out, so a paste cannot end
  itself early and type the rest as keys. "In sight" is judged against the rows the window really leaves the box —
  under the jobs listed there, in a window four rows tall — and a `!` line holding `�` is not run.
- **Never a yes to a memory that is not on the screen.** "Keep this in memory?", "Forget this memory?" and "Replace
  this memory?" — the last two asked as themselves, not as a command to run — take `y` only when every word of the
  memory, and of what would replace it (shown first), is in the panel. In a window too small for that the whole of it
  is put in the scrollback above, the panel counts what it left out, and `y` says what it waits for; `n` and Esc
  always answer. The question stays inside the window down to 30×8.
- **A paste is sent as the box shows it.** Colour codes, a title sequence, a bell, a NUL or an invisible filler copied
  with a program's output were hidden in the box and sent to the model; they are taken out, and the row says how
  many — the same in a refusal's reason and on the settings page. An escape left open takes itself out, not the
  words after it; a line separator (U+2028) is a line's end. What changes how words read stays: the joiners of an
  emoji, the non-joiner of Persian, Telugu and Hindi, the Arabic number signs, the tag letters of England's flag.
- **A question's rows hang under its words.** A row its words filled exactly sent the next one a column further in.
- **The command line**: a subcommand mistyped is named with the one it is nearest to (`sumo job lsit` → "did you mean
  "list"?", `sumo route expalin`, `sumo backup restor`) where the whole usage came back; an error that carries a
  usage is folded at 100 columns as `--help` is (one was 422 wide); `-n=3` is `-n 3`, not a word of the query;
  `sumo version`, `doctor`, `setup`, `help <command>` and `chat` refuse words they would drop, and so does every
  subcommand of `job`, `project`, `memory`, `mcp` and `backup` — `sumo job abandon 3 4` abandoned j3 and said nothing
  of j4; a flag a subcommand has no use for is refused with where it goes (`sumo job list --project other` listed
  every project's jobs); `sumo gate <id> off` takes nothing after it; `sumo project add ""` registered the folder
  you stood in; `-n`, `--days`, `--budget` and `--limit` take a whole number up to 1,000,000 (a longer one reached
  SQLite as "datatype mismatch"); an id too long to be one is said back as typed, not as `m1e+21`; `sumo mcp` no
  longer offers the flags of the `mcp add` that moved to the settings page.
  A count is digits and nothing else (`1e3`, `0x10` and ` 5` were each taken for one) and `--attempts` is 2 or 3 as
  written; `--from-file` that is missing, empty, a folder, a pipe or a device, and `--bin-dir` that is not there, are refused before
  anything is written, and `--from-file ""` is never stdin; `--reviews` beside `--attempts`, `--tests-may-change`
  for a scout and `--accept` where nothing is taken on trust are refused, not dropped.
- **`--json`** on `sumo history <id>` (`{ "history": [...] }`), `sumo mcp [list]` (`{ "servers": [...] }`, names of
  what a server is given, never values), `sumo cost` (`{ "cost": ... }`) and `sumo job stats` (`{ "routes": [...] }`).
  `sumo help <command>` names every option the command takes — `history --json`, `export --md`, `job --from-file`
  were not in it — and a test holds the help and the completion to the same options.
- **`sumo completion zsh`** prints a zsh completion written from the same tables the commands are read by: every
  command, its subcommands, its options. `sumo completion zsh > ~/.zfunc/_sumo`, or `source <(sumo completion zsh)`.
- **Nothing runs after a job closes.** A call that followed `finish` or `ask` in the same reply still ran: an edit
  landed after the checks had passed and the job was `DONE` on a tree nobody verified, or a file was made on a guess
  while you were being asked. Such a call is now answered "not run".
- **A brief's check is judged by its own exit status.** `npm test 2>&1 | tail -20` ends as `tail` does, and passed
  over a red suite. A check behind a pipe, a `;`, `||` or a lone `&`, with a substitution or a redirect, behind `env`
  or `nice` in front of a word that proves nothing, handed to `sh -c`, or quoted under a later heading is no longer
  taken for the check — the `DONE` is left for you, as with no check at all. `2>&1` and `&&` stay; an apostrophe
  in an argument (`-t "doesn't crash" | grep -v …`) no longer hides the pipe after it. A script of the
  project run by its path (`./scripts/check.sh`) is a check in one word; in the fence a `#` line is a comment, and a
  fence holding a line of prose (`expect 0 failures`) is not a list of checks; `TRUE` and `Echo` are `true` and `echo`.
- **A check that never passed is not "flaky".** One that failed twice when the job began, with an error line that
  differed between the runs (a temporary path, a pid), was recorded flaky — and then closed a job that changed
  nothing, or whose brief named that very check as its proof. It now has to pass, as an already-failing one does.
  Where such a check fails in a way no earlier run names, a new failure cannot be told from the old: the `DONE` is
  left for you to accept, not refused for good. And a job that worked only in files git ignores is not told "no work
  was done": that too is left for you.
- **The folder offered for the session is the one the command named.** A line a command merely printed — a page it
  showed that read like a refusal of `~/Documents` — could have that folder offered, on a command that only read and
  ended well; so could a folder whose name only began the same, and a refused path with a space in it was cut at the
  space and another folder offered (`Projects` for `Projects Old`). The path is now read whole, and counts only when
  the command names it or a folder above it — or it is the first folder `mkdir -p ~/app/src/lib` has to make. A new
  folder directly in your home, opened with `d`, is really opened — it was asked about a second time — and
  `~/applications` is `~/Applications`.
- **Every place the shell may write is the folder it was.** A tool cache (`~/.npm`, `~/Library/Caches`) or the
  temporary folder could be moved aside and a link to your home put in its place: the home was then writable, to the
  next command and to every chat after. Each such place is now resolved once and held to that: one that has become a
  link, or lies below one, is closed for the session and the model is told; the shell cannot remove or rename the
  root of any of them (what is inside is its to move and delete as before); and a cache that is a link when sumo
  starts — kept on another disk — is written where it leads only if that is not your home, a folder above it, a
  guarded place, or a dot-folder, `Library` or `Applications` of the home.
- **A folder opened for the session is that folder, and no other.** It stood for whatever its path led to when the
  next command ran: replaced by a link to your home, it made the whole home writable. It is now pinned to what it
  was when you said yes — become a link, or lying below one, it is closed again and the next write there is asked
  about afresh — and the shell cannot remove it or move it aside.
- **A folder opened for the session opens no guarded file to the editor.** A `.envrc`, `.npmrc`, `.mcp.json`, an
  editor's or an agent's settings folder at any depth of it is asked about each time, as the shell is kept from them.
- **The guard reads a command as the shell will — and no longer refuses ordinary ones.** A command was refused for
  good, with no question, for a word that only read like a secret: `git commit -m "add .env to gitignore"`,
  `grep -r "event.key" src`, `node --env-file=.env server.js`, `ssh -i ~/.ssh/id_ed25519 host`, `find . -name "*.pem"`,
  `git checkout -- .env`, `env | grep PATH`, `declare -f`. A message, a search pattern, a flag that loads a file, a
  glob nobody expands and git's bookkeeping now run. The other way, the two refusals hold through more spellings: the
  environment dump by its full path, in capitals, quoted or split by quotes, behind `command`, `nice` or `FOO=1`,
  after `then` or `{`, sent to a file or handed to a shell; a secret file through a glob or braces that reach it
  (`cat .e*`, `cat ~/.aws/*`, `cat .e{n,}v`), after a `cd` into its folder, down a pipe into `xargs cat`, or sourced
  under `set -x`. Held too: `RM -rf ~` and `GIT reset --hard` (the disk runs them), `git -C dir reset --hard` and git
  behind any of its own options, `git restore --source=… .`, `./` and `:/`. No longer held: a commit message, an
  `echo` or a search pattern that only says such a command — on a line where nothing could run it —
  `git rm -r --cached .`, and `git clean -n`. These rules are a net over spellings, not a wall (SECURITY.md).
  Also no longer refused: a glob over folders (`cat */package.json`, `eslint packages/*/src` — `*` never reaches a
  dot-folder), variables read from a file (`export $(cat build.vars | xargs)`), a here-document written to a file
  whatever its lines read like (a Dockerfile's `ENV`, a README that says "never run `git reset --hard`"), and what
  changes, counts, hashes, encrypts, sends or loads a secret file without showing it (`sed -i … .env`, `grep -q`,
  `shasum`, `gpg -c`, `scp .env host:`, `tar czf env.tgz .env`, `dotenv -e .env -- …`). Still refused: the same
  file to the screen (`tar cz .env | base64`, `scp .env /dev/stdout`, `dotenv -f .env list`). `rm -rf` is judged on
  its targets as the shell hands them over, so a path with a space in it is one path; a destructive git command is
  held in backticks, with a redirect right after it, or over a line that goes on.
- **The guard answers at once.** A glob of thirty stars took it seconds and forty stopped the chat; a longer one
  threw. An open here-document of blank lines, one word repeated, or one long line of output did the same. Each is
  now read in a moment, and a command over 64 KB is not judged at all: it is put to you as a held command is, and
  refused where nobody is there.
- **`sumo … 2>&1` runs.** A single sumo command with `2>&1` after it, a `;` at its end, or a text of several lines in
  a chain was refused as "not run"; so was any command whose here-document or comment held a line reading like a
  sumo command (`cat > notes.md <<EOF`), and a sumo command given a home of its own in front
  (`SUMO_AGENTS_HOME=$(mktemp -d) sumo …`), which now runs in the sandbox like any command. What runs as sumo is
  still only plain sumo commands; a `?`, `!`, `#` or `*` left bare is told to be quoted.
- **What git reads to find its config is kept from the shell, not only the config.** The shell could write
  `.git/commondir` — in the project, in a project with no repository yet, and from a job's worktree into the checkout
  it came from — and git then took its config from a folder the shell had written: your next `git status` ran a
  program of its choosing. `commondir`, `gitdir`, `config.worktree`, `info/attributes`, a `.git` that is a file, and
  a `.git` made where there was none are now read-only to it, in nested repositories and opened folders too; commit,
  stash, rebase, tag, gc and `git worktree add` work as before. And sumo's own git no longer trusts the repository to
  say where its config is: it runs nothing in one that says so, and takes away external diffs, textconv, the pager,
  ssh command, credential helper and the attributes file by flag.
- **A tool cache made as a link opens nothing.** A cache that lies in a folder you opened (`~/go` opened, `~/go/pkg`)
  has no standing of its own, and one that was not there when sumo started and turns up as a link is not taken.
- **`mktemp` and compilers work with `TMPDIR` unset or pointed elsewhere**: the temporary folder macOS gives each
  user is written whatever the variable says.
- **Text written to a file and then run is judged as what runs** — `cat > x.sh <<EOF … EOF; bash x.sh`, `tee`, a
  `cd` in between, `source`, `eval "$(cat <<EOF …)"` — and so is text fed to a shell elsewhere (`ssh host <<EOF`,
  `docker exec -i app sh <<EOF`, `kubectl exec -i … -- bash`) or to an interpreter (`python - <<EOF` with
  `os.system("rm -rf ~")`). A file only written, added or shown is not: `echo "rm -rf ~" > note.txt && git add
  note.txt` runs. Not held any more: a search in `.` (`grep -rn "git reset --hard" .`), `grep -c`, a `--title`,
  `--body` or `-m` handed to `gh` or git, and the script of `sed` or `awk`.
- **A brief's check, further.** The check a brief names as its proof is run beside the project's own checks, and has
  to pass. `xargs …`, `command -v`, `type`, `which`, `PATH=…`, `env -P` and `make -i`/`-n` are no checks (each ended
  well over a red suite); `make <target>` is one only when the makefile has the target; `timeout N` in front is taken
  off, as the shell tool takes it off — sumo keeps its own limit.
- **Reading what a command printed costs a moment**, however much it printed: the first few lines that read like a
  refusal, a few names of each. A page of a thousand such lines took twelve seconds. 64 KB of spaces, of
  here-documents or of a database client's name are judged in milliseconds.
- **Where a job's change lands is judged path by path.** A job in a worktree could have its change written outside
  the project: the project held a link git does not track (`x.log -> ~/Library/LaunchAgents`, ignored), the change
  added `x.log/com.evil.plist`, git's plain apply refused it — and that refusal sent sumo on to a three-way merge,
  which follows the link. Before anything is applied now, every path of the change is looked at in the real project:
  through a link, onto a link, into a git directory or out of the project, none of it is applied, the tree and the
  patch are kept, and the note says which path and which link. A link in the project is copied into a worktree as
  the link it is (one to a folder stopped the worktree being made).
- **Guarded files in a job's change are asked about.** A `.envrc`, `.npmrc`, `.mcp.json`, an editor's or an agent's
  settings folder — at any depth — in a change brought back from a worktree is not landed unasked: in the chat you
  are asked once, with the files named (y applies the whole change, n keeps the tree and the patch); from a terminal
  the tree and the patch are kept and the command that applies them is said. The verdict flags them too.
- **A guess that would replace a memory of yours shows both.** `sumo add … --supersedes m7` from the model's shell
  was asked as "Keep this in memory?" with the new text alone, and a y retired your own m7 unseen. It is asked as
  "Replace this memory?" now: yours, and what would replace it. n rejects the guess and leaves yours as it was.
- **A `.git` that is a FIFO or a link to a device no longer stops sumo**, in the project or a folder above it: it
  is looked at before it is read, and no git is run there.
- **A job starts though a file was saved with nothing changed in it.** An editor that saves on focus, or a `touch`,
  moves a tracked file's time and not its words; git then called it changed, `git stash create` made a stash of
  nothing and failed, and no worktree was made — so no job. git is told to look first.
- **Text on stdin is waited for.** A brief longer than the pipe's buffer, written to `sumo job new` on a busy
  machine, was lost with `EAGAIN`: stdin is read to its end, in pieces, for `job new|note|ask|answer|tell|finish`,
  `learn` and the hooks.
- **Sumo's own git is one git.** The worktree code, the project scan and the `@` file list refuse a repository that
  says its config is elsewhere, as jobs and verdicts already did.
- **A file is looked at through the handle it is read by.** The `.git` file sumo reads before running git, the file
  `--from-file` names and a job's live log were looked at by name and then opened by name: between the two it could
  become another file — a pipe, which is waited on for ever. Each is opened once, without waiting, and judged and
  read through that one descriptor.
- **The Anthropic SDK is 1.10.0** (from 1.8.0), as Dependabot proposed; the range sumo asks for is unchanged.

## 0.8.2 — 2026-11-19

- **The scorecard is written by a model, not by code that knows each vendor's spelling.** `/scorecard` has the
  strongest Claude model you have on, at its highest effort, search the web — CursorBench via Epoch AI, LMArena's
  agent board and the Artificial Analysis Intelligence Index first — and write each source's numbers for your models
  to `~/.sumo-agents/scorecard.json`. It decides which of a vendor's names is which of your models, so a model the
  old name matching missed (`claude-opus-4-6`, `cursor/glm-5p3`) is scored where a source lists it. Sumo checks every
  entry and refuses what it can't use, places the numbers on the same six-model ruler, and keeps the file saved before
  when a writing is stopped or fails. One writing may spend $5; Discover and `sumo setup` no longer touch the
  scorecard (Discover still fetches list prices). Run `/scorecard` once after upgrading: until then routing goes by
  its rule.
- **Cursor's models on a network that drops HTTP/2.** Cursor's agents now stream over HTTP/1.1 with server-sent events,
  not HTTP/2: on a VPN or proxy that refuses HTTP/2 in the TLS handshake, every Cursor chat, job and Discover try ended
  on a session error. The model list and the key exchange were HTTP/1.1 already.

## 0.8.1 — 2026-11-18

- **Every model your login and key can run, not two of Cursor's and four of Claude's.** Discover asks Anthropic for
  every model it lists (all pages) and Cursor for every model it has for `CURSOR_API_KEY`, and tries each once with a
  one-word question — eight at a time, a few seconds, a few cents — since neither list says what you may run: a Claude
  Code login is refused models that need a newer Claude Code, and a Cursor plan leaves most of its models out. A model
  that answers is switched on; one refused stays off with the reason the API gave. Claude's four keep their names; any
  other is its id (`claude-opus-4-8`), and Cursor's beyond `composer` and `grok` are `cursor/` and Cursor's id
  (`cursor/grok-4.6`). Each Cursor model is asked at its standard variant — never Fast or Max mode — with your effort in
  the setting it names; a Claude model that lacks an effort is asked at the nearest below. Models Sumo cannot drive
  (Claude's before Opus 4.6, a Cursor model only Max mode runs) are listed and off, saying why.
- **Sorted cheapest first, everywhere.** `sumo models`, the settings page, `/model` and the job ladder list models by
  their price per token: Sumo's own list, else the list price modelgrep publishes, now kept when the scorecard is
  fetched. A model with no price known runs only when picked by name — routing cannot weigh it, nor a budget hold it.
  `jobs.floor` takes any model on the ladder.
- **A model switched off leaves the scorecard and the router's rule.** `sumo models` and `/scorecard` show only the
  models that are on, routing weighs only them, and one switched on again is back from what was fetched. The local
  router is told a rule naming only models it may pick — with Fable off, "opus for hard and novel" — where it named all
  four whatever was off, and a backend without grammar support could answer one and fail the job.
- **Routing over the larger pool.** Places are read on one ruler, the six models Sumo names: any other model is placed
  where its score falls between theirs, so the dozens Discover adds — older and weaker ones among them — move no place
  and the bars stay where they were set. A benchmark source now scores a model under every name Sumo runs it by (Claude
  Opus 5.5 is `opus` and `cursor/claude-opus-5-5`). An effort the benchmarks give no cost for costs at most what the
  same model's next effort up does, and a route still without a price ranks after the priced ones — before, one
  unpriced route among the candidates switched every price off, and with more models that sent routine work to the
  lowest rung instead of the cheapest route. With every model one login ran on switched on, each kind and size of work
  gets the same route as with the six alone. The server-side fallback is asked only on Sonnet, Opus and Fable.

## 0.8.0 — 2026-11-18

- **Cursor's models, for chats and jobs.** With `CURSOR_API_KEY` exported, Discover asks Cursor too and switches on
  Composer 2.5 and Grok 4.7 when it lists them. They sit beside Claude's in `/model`, Chat › Model, the jobs' smallest
  model and auto, and run through the Cursor SDK (`@cursor/sdk`, a new dependency) at their standard variants, never
  Fast. Cursor runs the loop; Sumo's own tools — the shell, the editor, the job's tools, the MCP servers — answer it
  through the same approvals, guard and sandbox as on Claude, with `/undo` keeping what the editor changed. Of Cursor's
  own tools it keeps only web search and fetch, and only where Claude has them — the chat and scouts; its file and shell
  tools are given no disk, and its agents live in a folder of Sumo's own, so nothing of the SDK runs git or a program
  from your PATH in your project. A Cursor job gets the same warnings near its budget and time, and the same stops for
  a repeated call, a loop or declined calls, as one on Claude; what you tell a running job reaches it; and nothing a
  run started outlives it. Its web search is unseen, so a conversation or scout that has it is taken to have read the
  web. Each request is priced at Cursor's list rates in the ledger. The key is kept from the model's shell and
  redacted wherever it would be written, and `.cursor` joins the guarded files.
- **Claude and Cursor in one conversation.** `/model` and auto move a chat between the two at any turn. What a turn on
  Cursor did joins the conversation as it would on Claude — each call and what came back, then the reply — so Claude
  knows what was done and read; a turn back on Cursor is told what was said since, in words, by the same Cursor agent,
  also after the chat moves into a project; an agent Cursor no longer has is replaced by a new one told the whole
  conversation. Pictures you paste go to Cursor too. A `/handoff` from Cursor is written by
  Sonnet. In a shell without `CURSOR_API_KEY` Cursor's models are not offered or routed to, and asking for one says why.
- **Routing reads published benchmarks, not a rule.** Discover, and the first `sumo setup`, fetch three benchmarks
  once and save them: CursorBench as Epoch AI collects it, LMArena's agent board and Artificial Analysis's
  Intelligence Index via modelgrep. No key is needed and no model reads them. Each is turned into a place among
  Sumo's models before anything is averaged. The local router now only sorts the work; code picks the cheapest model
  and effort whose score clears the bar for it, at the effort the work's size asks for, over Claude's and Cursor's
  models alike. Harder, larger or risky work never gets a lower-scoring route than easier work of the same kind, and a
  retry climbs to a route that scores above the one that failed. `sumo models` shows the scores, and every route says
  why it was picked. `/scorecard` in the chat fetches them again and shows each step: every request with its status,
  size and time, the rows kept and left out, and where each source placed the models. Without a scorecard the router
  chooses Claude's models by the old rule.
- **A route is priced by what your jobs cost.** Neither API gives a cost back here, so routing reads the ledger: a
  route's own average over its finished jobs of the same kind, else the benchmarks' cost of a task scaled to the size
  of your jobs, else your typical job at the model's list prices. A job that failed before anything was billed is not
  a price, and prices of different kinds are never compared. On today's benchmarks Claude's models win every kind of
  work on score and price; Cursor's are picked once your own jobs show them cheaper.
- **The editor cannot be raced into writing elsewhere.** A file swapped for a link while the editor worked on it could
  have its change written through the link — into `.git/config`, say, which git then runs outside the sandbox — and the
  record `/undo` keeps could be pointed there the same way. Where a change lands is now decided once, at the checks,
  the file is read and written through that one descriptor, and `/undo` keeps the file that was written. A hard link
  reached through a link is asked about as the hard link is, and a FIFO or device is refused at once instead of
  freezing the chat.
- **Sumo's home is no longer the sandboxed shell's to write.** The shell could plant what Sumo later trusts there: an
  `/undo` record that your next `/undo` would write into `.git/config`, a saved session `/resume` would load as your
  words, a memory-pass lock that stopped filing without a word, a backup, the record that a job read the web. Now the
  shell writes the project (or scratch) and the temporary folders, never Sumo's home, and its logs, backups and
  history are kept from it even where the home sits in a writable place. A saved session is picked up only when the
  journal knows it, and a job's outside reads are kept in the database.
- **What the sandboxed shell may not write, it may not create either.** A guarded file that did not exist yet —
  `.envrc`, `.claude/settings.json`, `.npmrc` and the rest — could be created by the shell, also through a link inside
  the project. Now each is guarded by its path whether it exists or not, and by where it lands. A repository's config
  and hooks are git's to run later outside the sandbox — your prompt's `git status`, an editor — so the shell makes
  none: not a nested repository, not one in a project that has none (`git init`, which a template can fill); it is a
  question for you, or a refusal where nobody can be asked. Sumo's own git never runs an fsmonitor, a hook or a submodule's
  config, wherever they came from. The log of a command left in the background is made new in the temporary folder,
  never through a link planted at its name, which would have had Sumo append the command's output wherever it led.
- **Sumo's own credentials stay out of everything written.** Each is redacted by its value, whatever its shape, and an
  MCP server's `${NAME}` can no longer name one.
- **A new failure in an already-red suite is found, whatever the runner.** Failures are now named with their file or
  package, pytest's `ERROR` lines and go's build failures are read, and the runner's own counts must be accounted for
  by the names, or the worker stays open for you. `cargo test --no-fail-fast` runs every target, and vitest's timings
  no longer make a test look new. A DONE that cannot be checked here is asked about, not finished FAILED and retried.
  A broken link or an editable install pointing outside the project no longer makes a worktree look shared.
- **`/undo` never gets stuck.** A file rewritten in place by `sed -i`, a formatter or an editor's safe save blocked
  every undo for good. Files are now compared by what they hold; a turn whose file you changed since is refused once,
  and the next `/undo` lets it go and keeps your file, so earlier turns can still be undone.
- **Memory keeps what it should and says when it stops.** A statement a rebuild let go can be filed again; only your
  letting go keeps it out. Rewording memories on the page no longer pauses filing, and a pause is said in the block.
  A lock left by a pass that ended is taken over, `sumo memory run` exits 1 when another pass holds it, and the check
  fails on one held over half an hour. Every call to a hosted model is in the ledger, and a rebuild from the model's
  shell reads only the newest few conversations, never on a hosted model. A line a hook sets aside while the spool is
  read is never lost. In a turn of three lines or more only the first and last line are quoted as yours. A database
  that cannot be copied aside first is not migrated.
- **The settings page.** A new local model is downloaded before the setting changes, so the old one keeps working
  meanwhile and a failed download changes nothing; `sumo config` waits for a download and says how it went. A change
  of effort or model moves only that part of the chat's route. A server's tools changed elsewhere are said, never a
  crash. A plain variable such as `LOG_LEVEL=info` is taken as it is. The cursor shows under `NO_COLOR`. `sumo doctor`
  stops failing on an `mcp.json` you have removed.
- **A release is published by you, not by a merge.** Changes reach `main` only through a pull request, and merging one
  only runs the suite. A version reaches
  npm when you publish a GitHub Release tagged `v` and the version in package.json, on a commit on main: the suite runs
  again on that commit, and the publish waits for your approval in the `release` environment. A prerelease goes to
  npm's `next` tag, and carries a version like 0.9.0-rc.1.
- **Smaller.** A session started inside a project is told, in its first block, that it works there: told only the list
  and where work with no project goes, a model once put a file for the project in scratch. `/context` counts turns and calls on every model, piped too. The editor's answer to a call without a
  command names the commands it has. Output a check prints in a shape made to make a pattern backtrack is read at once.
  The suite waits by the clock, not by a count of naps, so it no longer fails on a loaded machine, CI's or across
  midnight UTC.

## 0.7.2 — 2026-11-18

- **A new failure can no longer hide in a suite that was already red.** A check failing when a worker began, and
  still failing at the end, was let through whatever else had started failing. Now the failing tests are named
  from the output at baseline and at the end. A test that fails now but did not then refuses DONE. When the
  names can't be read from the output, the worker stays open with both logs kept, for you to look at and
  accept with `sumo job finish <id> --status DONE --accept "<why>"`.
- **No check run is no longer a pass.** A worker in a project with no check, test, lint or typecheck command
  could say DONE with nothing run. Now it stays open until you accept it with `--accept`. That includes a
  chore in scratch. An accepted attempt is never the one picked from several.
- **`/undo` never throws away an edit you made after it.** It deleted a file the editor had created even after
  you had written to it. Now every file of the turn is checked against what the editor last wrote before any
  file is touched. A file changed since keeps the whole turn and names the file. An undo cut off halfway picks
  up where it stopped.
- **Secrets the model repeats stay out of files.** A key the model echoed in its reply was written raw to the
  session's transcript. Replies are now redacted there. A saved session is redacted all the way down, web
  results and tool results inside other blocks included, and keeps no thinking.
- **A worker's change is kept whole before its worktree goes.** If `changes.diff` could not be written, the tree
  was removed anyway, and a binary file came through as "files differ". Now `change.patch` is written beside it,
  applicable with `git apply`, binary files included. If either can't be written, the worktree stays.
- **A worker in a worktree is tested on its own code.** A workspace package or editable install linked in from the
  project loads the project's copy, so a check could pass on code the worker never changed. Such links are now
  found (npm, pnpm and Python editable installs). Baseline and verify say which to install in the worktree.
- **Chat's "edited, nothing checked" is cleared only by a check that ran and passed.** Typing the check's name
  into any command cleared it, before it ran, and in a project with no checks any command did. Now it takes
  the project's own check, run whole without error. In a project with none, it takes a test runner run on
  its own. Files changed by the shell in a git project count too.
- **A job stops at its time limit, even mid-request.** The limit was checked only between requests, so a slow
  request, retry or tool could run on past it. The request in flight is now cut off at the deadline, and no tool
  starts after it.
- **The test suite is green whatever your terminal says.** Two screen tests failed under `NO_COLOR=1`.
- **`probes/paired-eval.mjs` runs the coding eval through other harnesses.** It runs native sumo, Claude Code and
  sumo-harness on the same commit with the same brief and the same hidden tests. The route is pinned and the
  budget split per run. It reports verified DONE, false DONE, time and cost per verified task. Tested offline
  with stand-in CLIs; no paid run has been made.

## 0.7.1 — 2026-11-18

- **A job's Herdr tab closes when the job is over, however it ended.** Before, only a job that ended done closed
  its tab: one that failed, was stopped or had its chat closed left a tab with an empty prompt, and a tab whose
  watcher never started was never closed at all. The chat that opened the tab now closes it at the end of every
  run; if the chat crashes, the tab's watcher notices within seconds and closes it itself.
- **The watcher is typed into its tab once, and checked through Herdr.** It counts as started once Herdr shows its
  report on the pane. It is typed again only when the shell is back at a bare prompt, never into a watcher that
  is still starting, where the line would reach the job as a message. A run over before the shell is ready has
  its tab closed with nothing typed.
- **Code copies clean.** A code block was drawn six columns in, inside a `┌─`/`└─` frame, and a long line was
  broken in two to fit the window, so a copied command came with spaces before every line and could paste as two
  commands. Code is now drawn from the first column with no frame, and a long line is left whole for the terminal
  to wrap: select it, copy it, and it is the code as written. The model puts commands to run and drafts to send
  in code blocks. `/copy` still takes a whole reply as written.
- **The test suite no longer opens tabs in your Herdr.** Run inside Herdr, it opened a real tab for each job it
  delegated, watching a home deleted a moment later.

## 0.7.0 — 2026-11-18

- **A new effort after a turn that failed no longer breaks the chat.** When a turn ended before the model answered
  (an error, or Esc), and the effort then changed (`/model opus high`, or auto picking a new one), every later
  message was refused: `400 … role 'system' must precede an 'assistant' message`, until `/new`. The note sumo had
  left for the model is now turned into plain text first, and a session saved in that state is mended when you
  pick it up again.

### Memory, rebuilt in layers
- **Everything said is kept, and found.** Each thing you say and each final answer goes whole into a journal on
  this machine (up to 64,000 characters, secrets redacted). `sumo search` is one search: memories first (`m12`),
  then the conversations (`t481` you said, `r3` sumo said), each line with its date; every word is looked for
  first, any word only when nothing holds them all, and a match on one stray word is called loose. `sumo show
  t481` opens a turn or a reply whole. `--turns` takes `--since` and `--before` now.
- **No guesses.** The memory pass reads a conversation once, when it is over, and files only what it finds in
  your exact words in the turn it names; anything else is dropped and counted. The guesses still waiting were
  rejected once, history kept. Two things are still held for you to confirm: what a conversation learned from
  the web or an MCP server, and what the model saved from its shell that you never typed — both asked in the
  session's block, each in words that say why.
- **A failure is loud.** A hook that cannot write keeps the event in a spool and replays it. A pass is written
  down before it runs: three failed passes, or most of what was filed thrown out, pause filing and say so; a
  turn that fails three times alone is set aside and the rest are filed. `sumo memory check` tests the search
  indexes, the backup, the spool and that the newest turn is found; `sumo doctor` carries those checks.
- **Not heard is said — silence is not.** When sumo commands are run from Claude Code and no turn arrives from
  it (its hook lines are gone), `sumo memory status`, `sumo memory check` and `sumo doctor` fail, the block
  says so in one line, and the command itself says it once a day. Being away, however long, is never a
  failure. `sumo help hooks` prints the lines to add. A session cleared with `/clear` gets its project cards
  again.
- **Derived memory can be rebuilt and measured.** What the pass drew from the journal is marked with the
  extractor that drew it; `sumo memory rebuild --dry-run` shows what today's extractor would add and no longer
  file, and never touches what you said to remember, confirmed or pinned. `sumo memory eval` runs the searches
  that once found nothing again and replays the extractor on your own history. Every change to a memory is
  logged with who made it and in which pass.
- **Changed for scripts:** `sumo search --json` gives `{memories, conversations, more, moreConversations,
  elsewhere, loose}`; a turn the user stops no longer starts a memory pass; the tidy runs weekly, no longer
  after three conversations; `sumo memory status` exits 1 when Claude Code is in use and not heard.
- Every setting is on one page: `/config` in the chat, or `sumo config` at a terminal. The arrows change a setting and
  it is saved as it changes; Esc closes the page and says what changed. Turning the sandbox off, and removing an MCP
  server, ask first.
- No config file: MCP servers and their allow lists live in the database. An old `mcp.json` is moved in once and renamed
  `mcp.json.imported`; one that would not read is left where it is, and `sumo doctor` says so.
- On the page you add an MCP server by pasting its command or address, or bring one in from Claude Code's list. A token
  typed in is refused: a header or variable names it as `${NAME}`.
- Retired, each pointing at the page (exit 2): `sumo config <key> <value>`, `sumo models enable|disable|discover`,
  `sumo mcp add|remove|allow|revoke`, `sumo setup --model-source`. Setup no longer asks where to get the local model;
  a new address set on the page is downloaded as it is set. `sumo config` piped, with a key, or with `--json` still prints.
- A file is judged and read through one descriptor — the editor, the project scan, a job's checks and its review, the
  spool, the crash note — so a file swapped between the look and the read is never the one read. A named pipe among a
  job's new files no longer stalls its review, and a comment closed HTML's other way (`--!>`) is seen as one. The
  Anthropic SDK is 1.8.0.
- **Node 24.6 or newer is needed.** Node 22 is no longer supported or tested; `sumo doctor` says so on it.

## 0.6.1 — 2026-11-11

0.6.0 was never published: its build typed `[I` and `[O` into the box when you switched tabs. 0.6.1 is it, fixed.

### The chat screen from 0.4.0, back and tidied (Nov 11)
- **The look you had before the ledger.** The name in sunset block letters, each step as `⏺ Bash(npm test)` with
  what came back under `⎿`, your messages behind an orange bar, a rounded box to type in, a question to approve in
  a yellow frame, the sunset flowing through the working line. The ledger of 0.5.0 is gone.
- **A failed run shows why it failed:** the lines that say what failed (a test's `✖`, an assertion, an error — never
  a passing test whose name says "error") come first, then its last two lines (the exit code, why it was stopped,
  what you said declining it), the rest counted. Before, its banner and its counts were shown and the failing test
  folded away. Six lines or fewer still show whole.
- **A test run that passed is one row:** `✓ 14 passed` (node, TAP, jest/vitest, pytest, cargo, mocha), not seven
  rows of `ℹ tests / pass / fail` — only for a command that runs tests, and never when its count has a failure in
  it (a run piped to `tail` exits 0 all the same). A grep's output still shows whole.
- **The header's second row names the project and its branch** — `shop-api (main) · ~/code/shop-api` — before the
  folder.
- **No stray rows:** a blank line at the end of a reply is the row before what follows, never two blank rows; `+3`
  not `+3 −0`; which guide rode in with your message is in the pager, not under your words; the empty box says
  `Ask anything` and the keys stay in the row under it.
- **The question box is laid out:** why it asks, faint, under the question; what would run set in; each key bold.
  In a short window it gives up the blank rows around what would run before anything else, and a menu half-typed in
  the box steps aside while it waits.
- **Switching tabs no longer types `[I` and `[O` into the box.** The terminal's word that its window came to the front
  or went behind is taken out before the keys are read, even when it arrives in two pieces — which made it the Esc key
  (stopping a turn) and the rest text in the box. On a terminal with the kitty keyboard protocol (Ghostty, kitty,
  WezTerm) a bare ESC waits for the rest; elsewhere Esc acts at once, as before.
- Kept from 0.5.0: a question never wipes the screen or your scrollback, Ink 8, the pager folding long lines, a
  failed call marked `✗` in a job's record.
  The flowing sunset writes more than the ledger's spinner did (34.5 KB against 9.2 KB over 5 s of work at 100×34);
  `chat.screen still` keeps it still (2.0 KB).

## 0.5.0 — 2026-10-28

Newest first:

### The chat screen in its own look (Oct 28)
- **A ledger, not a copy.** Every row of the conversation is named on its left edge in a word — `you`, `sumo`,
  `read`, `edit`, `write`, `run`, `search`, `mcp`, `job`, `report`, `ask`, `error` — and its words start in one
  column. A column beside the name holds the row's state: `✗` failed, `•` at work, `?` waiting on you, `›` picked.
  The marks borrowed from other tools (`⏺`, `⎿`, `✻`, `Bash(…)`, `Update(…)`, a rounded box) are gone.
- **One colour of its own:** the terminal's cyan, so your theme decides the shade, light or dark. Yellow still asks,
  red fails; everything secondary is faint. Jobs no longer cycle through five colours: their id says who they are.
- **Lighter.** The header is one row (no block letters); the box you type in is your own row under a faint rule,
  where the message will stand once sent; a question to approve is a yellow `ask` row with a bar beside all it
  covers, not a box. The working line turns a one-cell spinner instead of running a gradient through its words.
- **Cheaper to draw**, measured in a real terminal at 100x34 over the same 50 steps: 48% fewer bytes written in
  all (473 KB to 250 KB) — a running command 17 KB instead of 49 KB, a streamed reply 12 KB instead of 22 KB, an
  edit 4.5 KB instead of 7.7 KB, the empty window 4.0 KB instead of 5.4 KB. A keystroke is still about 200 bytes.
- **A question never wipes your scrollback.** A question to approve that is taller than the window — a long command,
  a narrow window — used to make the screen and the terminal's scrollback be wiped and the whole conversation drawn
  again. It now takes the rows the window has left: what would run is shown as far as they go and the rest is
  counted (`… N more characters not shown — n, and ask the model for less`), with its keys always on the screen. The
  call waiting under it is one row while it waits, since the question shows it whole. Checked at 40, 60 and 80
  columns over 282 steps in a real terminal: nothing but Ctrl-L clears the screen.
- 24 more phrases for the working line in `spinner.txt`, a few from the ring and the savanna (111 in all).
- The pager (Ctrl-O), `sumo job watch` and a job's open record use the same ledger; the pager folds a long line
  under its own words at the window's width instead of leaving it to come back at the edge. An error no longer says
  "error" twice; the keys in a question are bold; the cap on a long question reads whole at 80 columns.

### What the audits left, finished (Oct 28)
- **`sumo uninstall`**: shows what it will remove and asks you to type `uninstall` (`--yes` in a script). It copies
  your memory out beside the home first (`--discard-memory` skips it), stops the local model's server, removes the
  `sumo` links that run this home and what setup made there — anything of yours is left and named — and refuses a
  home that is your home folder or above it.
- **Exit codes a script can act on**: 0 done, 1 not done (not there, not in a state for it, not the asker's to do) or
  failed, 2 the command line was wrong, 4 an Anthropic credential is needed. `sumo help` says so.
- At a terminal `sumo prime` and `sumo project show` read as text, without the tags written for the model; piped,
  they are unchanged. An open job is said as it is: `not started`, `running`, or `stopped`. A forgotten memory is
  `forgotten`, not `invalid`; adding a registered project with another `--slug` says the name is kept.
- **The chat screen, finished.** A question says it waits once, in its panel, with its keys at full weight and one
  wording for Esc. An error is marked `✗`, wraps under its own words with the API's reason faint beneath, and an
  unknown 400 is said in words; a "prompt is too long" or `max_tokens` refusal is no longer called a credential
  problem. What is merely not there yet is a note, not red. Files are named from the project, one spelling each.
  `/help` is one line a command (31 rows at 80x24, from 90); commands say what they do for you, `/model` reads like
  the status line and Tab marks the current model; the line still arriving shows no half-made markdown; the empty
  window never clips the logo and suggests what to try; the box stays at the foot after a command answered with a note.
- `sumo export | head` no longer ends in a stack trace when macOS reports the closed pipe as ENOTCONN.
- **Memory asks you only what is real.** The local model names a pair of memories by number and sometimes names the
  wrong one — a turn read as a memory, a memory it was never shown. A pair it names is now judged on its own before
  anything is put to you; one judged unrelated is dropped and never asked again. The memory probe: 6 of 6 scenarios
  every run, and no notice that ties an unrelated pair (from up to 3 a run).
- Search finds Japanese, Chinese and Korean words inside a longer run of text, in memories and in what you typed;
  other languages search exactly as before.

### Two independent audits, fixed (Oct 28)
- **The chat screen, checked in a real terminal.** A reply whose stream broke and was asked again is drawn once, not
  glued to every failed try; a live area that grows past the foot of the window no longer leaves a stale copy behind;
  the API's own retries are counted on the working line instead of waited on silently, and said once in the scroll.
- Saying no to a command or a change shows one line — what was declined, and your words — not the paths and the
  instructions the model is given; a run outside the sandbox is asked with what the sandbox refused; one very long
  line of output is cut to a few rows.
- Plain mode (`chat.screen plain`) is for a screen reader: no logo, no ticking clock, tables read as records and code
  blocks named in words. With `NO_COLOR` the cursor in the box is still drawn, in reverse video.
- A wrong key on a question explains every key inside its panel; the model's question is asked once; an edit is headed
  in words, not `str_replace`; a declined reply leaves no half sentence; at 80 columns the working line keeps "esc to
  interrupt"; `/new` starts on a clean window; a folder that is not a project says the tools work in scratch, and how
  to make it one; `/` and `@` menus come back once a recalled message is changed.
- **Nothing lost unasked.** `sumo forget <id> --purge` shows the memory and asks you to type its id; `sumo backup
  restore` over a database that is fine says what each side holds and asks first. With no terminal, both need `--yes`.
- A purge now reaches every copy on the machine: the weekly backups, the copies made before an upgrade, and a database
  a restore set aside. A restore over a working database keeps it as `memory.db.replaced-<time>`, not "damaged".
- `sumo setup` under a second home never takes over the `sumo` command of a home that is still there.
- Your own rule quoted whole ("slate uses pnpm, never npm") is filed as yours, not held as if you had said it the
  other way round; a correction written as "uses bun, not pnpm" is too. A clash pairing the wrong memory, and a
  one-off request guessed as a workflow, are dropped instead of put to you. The memory probe judges a sixth scenario —
  your words are never held as a guess — and holds all six, every run of three.
- **The command line reads like one tool.** `sumo help` fits 100 columns and ends with the docs and how to report a
  bug; `sumo help <command>` gives that command's every option, explained. `--days=7` and `-n5` work, a misspelt flag
  is answered with the one it meant, and words a command would not use are refused instead of dropped
  (`forget m1 m2` no longer forgets m1 alone). Search says how many more matched than it shows.
- `--json` on `search`, `show`, `project list` and `job list`: one object, its lists named.
- `job watch` on a job nobody started says how to start it instead of waiting for ever; the memory page with no
  terminal says it needs one; `sumo mcp` refuses a token given in the clear and a non-web address, says it is
  connecting, and exits 1 when every server failed. Job ids read `j1` everywhere, empty lists say what is true, and a
  memory you type at a terminal is written by you.
- Ctrl-C during `sumo mcp` takes the server it started down with it. `FORCE_COLOR` turns colour on for sumo's own
  lines too, piped included. A home that is a file, or one sumo may not write, is said as that with the next step —
  doctor reports it as one line instead of crashing — and doctor names `sumo doctor --fix` where that is the fix.
  Turning `shell.sandbox` off says plainly what it means.

### Releases and CI locked down (Oct 28)
- A publish waits for the maintainer's approval in a `release` environment open only to `main`, and goes to npm by
  trusted publishing with provenance: no npm token exists to steal.
- Every action is pinned to a commit, no job holds a permission it does not use, no dependency's install script
  runs in CI, and the registry's signatures are checked. CodeQL scans the code and the workflows; Dependabot
  proposes updates a week after they appear. [SECURITY.md](SECURITY.md#releases-and-the-supply-chain) has the table.

### The screen, memory and neat code (Oct 28)
- The chat redraws only the line that changed: a keystroke writes about 200 bytes instead of the whole window, a
  question waiting holds still, and full-width boxes keep their right edge in every terminal.
- A rule you say again in other words ("short answers" / "brief replies") is always raised for you to settle.
- The suite fails on an unused import or an export nothing uses, and on a fast command loading the heavy modules.
- `sumo config` has 15 settings, down from 22. `chat.screen` (`full`, `still`, `plain`) replaces `chat.motion` and
  `chat.plain`; `model.url`, the model file's whole address, replaces `model.source`, `model.repo` and `model.file`;
  `prime.budget`, `scratch.days`, `jobs.escalate` and `guides.auto` are fixed now. What you had set carries over,
  and an old name says what it became.

### Claude Code login and CI (Oct 28)
- On a Claude Code login, refusals fall back to another model and `/model` effort changes keep the cache, as on an
  API key (checked live with `probes/oauth-features.mjs`).
- CI runs the suite on macOS, the platform sumo runs on, with Node 22 and 24, before a version is published.

### Security, speed and polish (Oct 28)
- **Security:** sumo's own memory, settings and MCP servers are out of the shell's reach. Before, one injected
  command could switch the sandbox off, plant a memory in your name or register an MCP server allowed to run
  anything. A plain `sumo …` command from the model runs as sumo, where what only you control is refused.
- A project is one folder of work: never `/`, your home or above it. More guarded files: git's own config, login
  items, editor and shell setup, every folder on your PATH; hard links are asked about each time.
- MCP refuses redirects; a trap learned from a web page or MCP server waits for you, and only you confirm it.
- Every command starts about 45% faster (`sumo hook prompt` 115 → 62 ms).
- The screen and the commands read as one product: reads by file name, hints that fit, plain wording in
  `sumo cost`, `sumo memory status` and `sumo doctor`, `sumo config` sorted with did-you-mean.

### One memory pass (Oct 28)
- **One memory pass** instead of a writer and a tidier: `sumo memory run | status | show`, one `memory.model`
  setting. It files what you say and tidies itself when conversations finish or a week passes.
- Tidying raises memories that say one thing or disagree, fills in search terms, and keeps project facts fresh.
  Guesses are asked only where they belong; unused traps an agent filed are let go after 45 days.
- One-off requests ("make the button blue") are not filed as rules; a rule with a condition still is.
- `probes/memory-quality.mjs` measures it: 3 of 5 scenarios held before these changes, all five after.

### Edits outside the project, the SDK, jobs and doctor (Oct 27)
- The editor asks before changing a file outside the project — once, the file or its folder for the session, or
  no with your reason — instead of refusing. Files read later (shell rc files, `.envrc`, credentials) are guarded.
- `@anthropic-ai/sdk` 1.3; Haiku is Haiku 5.5, about ten times cheaper; Sonnet 5.5 cache reads priced right.
- `/handoff`; jobs compact and go on when a prompt grows too long; a worker's first DONE is answered with a
  numbered checklist; the model is told which files a command changed.
- `sumo --version`, crash files, `sumo doctor --fix | --report`, a database copy before each migration.
- Slack and other app-login MCP servers through Claude Code's login (`--from-claude`).

## 0.4.0 — 2026-10-26
- The chat screen, tested by driving a real terminal: every row inside the window at any width, nothing drawn
  raw, a job told in place under the call that started it, `/context`, `/export`, `/thinking`, `/copy`, `/clear`.
- `jobs.floor`: the smallest model a job may run on.

## 0.3.0 — 2026-10-26
- The model's shell runs in a macOS sandbox; worktrees for a second worker; cheaper context (tool output cleared
  later, in larger pieces); budgets for jobs and the chat; `sumo cost` with cache rewrites; checked work (the
  first DONE answered, flaky checks run again); the coding eval with `--hard`.

## 0.2.0 — 2026-10-13
- The chat asks before it builds, and memory keeps less that was never said.
