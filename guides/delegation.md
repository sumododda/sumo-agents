# Delegation

One `delegate` call: a brief, a fresh context, its own route; its report is the result.

**Who.** `scout` (no edit tools): finding, tracing, auditing, web lookups — cheapest; tracing, not judging → say
"describe only". `worker`: building and fixing. `reviewer` (no edit tools): judging a change it did not
write (`reviews`: the worker job; without it, the uncommitted change). The local router picks every route; if it fails, no job exists — tell the user.

**1. The brief** — `task`, a contract:

    ## Goal  the outcome, in a sentence
    ## Non-goals  what must not be attempted
    ## Must not change  behavior, APIs, files that stay as they are
    ## Check  the command that proves it, and what passing looks like — or why none
    ## Report  what you need beyond the standard one

Rules and commands: from memory. One job = the smallest piece with its own check. `guide`: fix or
feature carries it in. Existing tests must change → `tests_may_change`.

**2. Several.** Independent pieces → several calls in one reply; a second worker on a git project gets a
worktree. One needs another's result → `after` (job numbers or an earlier `key`): code starts it
once those close DONE, with their reports; one fails or is stopped → closed unstarted.
Hard, with a check → `attempts: 2` or 3 (2–3× the cost).

**3. The result:** STATUS, cost, report. A worker's DONE: code ran the checks against a baseline;
`UNVERIFIED` or `look at:` → read closely. Relay Concerns and Decisions. Work that matters → a
reviewer (`reviews`), then guides/review.md. Code retries a failed first attempt once and reviews risky work;
failed again, or `important >= 3` → `sumo job retry <id>`, then `delegate` with that `job`.

**4. The `job` tool:** `status`, `stop`, `tell`, `answer`, `accept`. "jN asks: …" → answer yourself only
when memory or the code settles it; the user's to decide → `ask` first, then `from_user`. A stalled
job → `status`; `stop` or leave it. `accept` only a DONE unverified for want of any check, or only
somebody else's commits changed tests — with evidence; never a failed check.

**An open job:** `sumo job show <id>`, then `delegate` with only `job`, or `sumo job abandon <id>`.
