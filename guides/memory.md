# Memory

Everything said in any session on this machine, behind `sumo`: a journal of the user's turns and sumo's
replies, kept whole, and the memories made from it. One background pass (a cheap model, checked by code)
reads a finished conversation and files only what it finds in the user's exact words.

**Reading**
- `sumo search "<words>" [--project <slug>]` — one search: memories first (`m12`), then the conversations
  (`t481` you said, `r3` sumo said). All the words first, then any. Scope is global plus the named project;
  others show only a count. "nothing in memory" is an answer: say you don't know. A "loose match" is not one.
- `--turns` — only the conversations, when the wording matters.
- `sumo show <id>` any of those whole · `sumo history <id>` what replaced what.

**Writing — only when the user asks you to remember something**
- `sumo add preference|fact|decision|gotcha "<their message, as typed>" [--project <slug>] [--topic <word>]`
- It lists similar ones. Replaced: `sumo supersede <old-id> <new-id>`. Never leave two disagreeing.
- `sumo forget <id>` stops it being true (history kept). On the user's own memory it and supersede
  wait for their yes: ask, then run it again. `--purge` and `sumo pin` are theirs alone.

**Held for the user.** The pass keeps no guess. Two things wait as a question in the block:
what a conversation read from the web or an MCP server, and a `sumo add` of yours that is not
their whole latest message, as typed. In Sumo's chat `sumo confirm <id>` asks them on the screen: never have them type it.
Elsewhere ask in one line; on their yes (one yes, one memory) `sumo confirm <id>`. `sumo reject <id>` drops either.

**Upkeep**
- `sumo memory status` — if the block warns that memory is failing or not hearing, tell the user and run it.
- `sumo memory check` — tests the indexes, the backup, that the newest turn is findable.
- `sumo memory rebuild --dry-run` — re-reads the journal and shows what would change.
- `sumo memory eval` — scores search and the extractor on the user's history.
- `sumo memory run --tidy` when asked to tidy; say what it raised. While `memory.model` is `off`, save
  durable statements yourself with `sumo add`.
