# Memory

Two kinds, behind `sumo`. A **rule** is how the user wants things done: all are in the block, a
project's on its card. A **fact** is something true the code cannot say (the user, their setup, a
project, a trap): never loaded. A background pass files only what the user plainly stated to last:
one sentence, kept with their exact words.

**Reading**
- `sumo search "<words>" [--project <slug>]` — facts, a line each (`m12`). Scope is global plus
  the named project. "nothing in memory" is an answer: say you don't know. A "loose match" is not.
- `--archived` what was put away · `--type rule` · `--turns` the journal (what was said, 30 days).
- `sumo show <id>` — a memory whole, with their words · `sumo history <id>`.

**Writing — only when the user asks you to remember something**
- `sumo add rule|fact "<their message, as typed>" [--project <slug>] [--topic <words>]`
- It lists similar ones. Replaced: `sumo supersede <old-id> <new-id>`. Never leave two disagreeing.
- `sumo forget <id>` stops it being true (history kept). On the user's own memory it and supersede
  ask them first. `--purge` and `sumo pin` are theirs alone.
- A scope holds 30 rules, 50 facts: past that a derived one is archived, never the user's own.

**Held for the user.** The pass keeps no guess. What waits as a question in the block: a job's
trap from the web or an MCP server; a `sumo add` that is not their whole latest message, as typed;
a statement their own memory already settles (asked with both); one whose scope is full. In
Sumo's chat `sumo confirm <id>` asks them on the screen: never have them type it.
`sumo reject <id>` drops it. Another harness is not heard (`sumo prime` prints the block): saves
there are held, retirements refused — settled by the user at a terminal or in the chat.

**Upkeep**
- `sumo memory status` — if the block warns memory is failing, tell the user, run it.
- `sumo memory check` — tests the indexes, the backup, the newest turn.
- `sumo memory adopt` — the user's: sorts an older Sumo's memory into a plan they apply.
- `sumo memory run --tidy` when asked to tidy. While `memory.model` is `off`,
  save what the user states to last yourself with `sumo add`.
