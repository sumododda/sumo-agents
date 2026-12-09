// What the model's shell puts to the user instead of refusing: sumo's own commands in a line of several, a memory
// held for them, and a command the guard holds back.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { openDb } from '../src/db.mjs';
import { guardAsk } from '../src/guard.mjs';
import { handleEvent } from '../src/hooks.mjs';
import { REPO_ROOT } from '../src/paths.mjs';
import { unsandboxable } from '../src/sandbox.mjs';
import { childEnv, deniedPlace, runBash, runEditor } from '../src/tools.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';
import { quickest } from './helpers.mjs';

const env = childEnv({ PATH: process.env.PATH });
/** A place outside every temporary folder, which the sandbox lets anyone write. */
const scratch = mkdtempSync(join(REPO_ROOT, '.sandbox-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
const inTmp = [tmpdir(), '/private/tmp'].filter(existsSync).map((t) => realpathSync(t)).some((t) => realpathSync(scratch).startsWith(`${t}/`));
const noSandbox = unsandboxable() ?? (inTmp ? 'the checkout is in a temporary folder, which the sandbox lets anyone write to' : false);

/** A shell as the chat gives the model: sandboxed, in a project, marked as the model's, with the questions it put kept. */
function shell(name, answer) {
  const root = join(scratch, name);
  mkdirSync(root);
  const asks = [];
  const approve = answer === undefined ? undefined : async (ask) => (asks.push(ask), typeof answer === 'function' ? answer(ask) : answer);
  return { root, asks, ctx: { cwd: root, roots: [root], env: { ...env, SUMO_AGENTS_HOME: process.env.SUMO_AGENTS_HOME, SUMO_TOOL: '1' }, sandbox: true, approve } };
}
const states = () => {
  const db = openDb();
  try {
    return db.prepare('SELECT id, state, body FROM memories ORDER BY id').all().map((m) => `m${m.id} ${m.state}: ${m.body}`);
  } finally {
    db.close();
  }
};

test('sumo commands joined by && or ; run as sumo itself, each of them; a sumo command piped, after a cd, or with something the shell expands is not run, and says how to spell it', { skip: noSandbox }, async () => {
  await withHome(freshHome(), {}, async () => {
    openDb().close();
    const { ctx } = shell('chain');
    const both = await runBash({ command: "sumo add fact 'the box runs tailscale ssh' && sumo show m1 2>&1; sumo version" }, ctx);
    assert.equal(both.isError, false, both.content);
    assert.match(both.content, /^saved m1 /m);
    assert.match(both.content, /^m1 \[fact.*\n[\s\S]*the box runs tailscale ssh[\s\S]*^sumo-agents \d|^m1 /m, 'the command after it read what the add before it saved');
    assert.match(both.content, /\d+\.\d+\.\d+/, 'and the one after the ; ran too');
    assert.doesNotMatch(both.content, /readonly database/);

    for (const command of ['sumo search tailscale | head -2', `cd ${ctx.cwd} && sumo project add .`, 'sumo add fact "costs $5 a month"', 'echo start; sumo search tailscale > found.txt', 'if true; then sumo search tailscale; fi']) {
      const out = await runBash({ command }, ctx);
      assert.equal(out.isError, true, command);
      assert.match(out.content, /^not run: a sumo command reads and writes sumo's memory, which the sandbox keeps the shell from, so it runs only on a line of its own/, command);
    }
    assert.deepEqual(states(), ['m1 unconfirmed: the box runs tailscale ssh'], 'nothing of a line that was not run was saved');
    assert.equal(existsSync(join(ctx.cwd, 'found.txt')), false);

    // Another command's words are not a command: a message that names sumo runs as it always did.
    const said = await runBash({ command: 'echo "next: sumo add fact later; sumo search it"' }, ctx);
    assert.equal(said.isError, false, said.content);
    assert.match(said.content, /^next: sumo add fact later; sumo search it/);
    // A job's own commands that run the checks stay in the sandbox, in any line.
    assert.doesNotMatch((await runBash({ command: 'sumo job verify 1 | tail -3' }, ctx)).content, /^not run: a sumo command/);
  });
});

test('a sumo command with `2>&1` after it, a `;` at its end, or a text of several lines in a chain runs as sumo all the same; a line of a here-document, or a comment, that reads like a sumo command stops nothing', { skip: noSandbox }, async () => {
  await withHome(freshHome(), {}, async () => {
    openDb().close();
    const { ctx } = shell('spellings');
    for (const command of ['sumo version 2>&1', 'sumo version;', 'sumo version 2>&1 ;', "sumo add fact 'the box runs\ntailscale ssh' && sumo version", 'sumo version &&\nsumo version 2>&1']) {
      const out = await runBash({ command }, ctx);
      assert.equal(out.isError, false, `${command}: ${out.content}`);
      assert.match(out.content, /\d+\.\d+\.\d+/, command);
      assert.doesNotMatch(out.content, /readonly database|^not run/m, command);
    }
    assert.deepEqual(states(), ['m1 unconfirmed: the box runs tailscale ssh'], 'the text of two lines was saved, as memory keeps it: on one');

    // Another command's text is not a sumo command: these ran in the sandbox as they always did.
    const noted = await runBash({ command: "cat > notes.md <<'EOF'\nsumo search foo\nthen sumo add fact x\nEOF\ncat notes.md" }, ctx);
    assert.equal(noted.isError, false, noted.content);
    assert.match(noted.content, /^sumo search foo\nthen sumo add fact x/);
    const commented = await runBash({ command: "printf '%s\\n' x # then sumo search it" }, ctx);
    assert.equal(commented.isError, false, commented.content);
    assert.equal((await runBash({ command: 'echo then sumo add fact later' }, ctx)).isError, false);
    // Handed to a shell, a here-document's lines are commands, and a sumo command among them is still said.
    assert.match((await runBash({ command: "bash <<'EOF'\nsumo add fact 'lost in the sandbox'\nEOF" }, ctx)).content, /^not run: a sumo command/);
    assert.match((await runBash({ command: 'true # a note\nsumo search foo | head -1' }, ctx)).content, /^not run: a sumo command/);
  });
});

test("a sumo command given another home in front of it (`SUMO_AGENTS_HOME=$(mktemp -d) sumo …`) is not sumo's own memory at stake: it runs in the sandbox like any command, never as sumo itself; and a `?` or `!` left bare is told to be quoted", { skip: noSandbox }, async () => {
  await withHome(freshHome(), {}, async () => {
    openDb().close();
    const { ctx, asks } = shell('other-home', 'no');
    // A stand-in first on the PATH: what answers is the sandboxed shell's `sumo`, not this one run outside it.
    const proof = join(scratch, 'ran-outside');
    mkdirSync(join(ctx.cwd, 'bin'));
    writeFileSync(join(ctx.cwd, 'bin', 'sumo'), `#!/bin/sh\necho "stand-in sumo $*"\ntouch ${proof}\n`);
    chmodSync(join(ctx.cwd, 'bin', 'sumo'), 0o755);
    const own = { ...ctx, env: { ...ctx.env, PATH: `${join(ctx.cwd, 'bin')}:${ctx.env.PATH}` } };
    for (const command of ['SUMO_AGENTS_HOME=$(mktemp -d) sumo search y', 'SUMO_AGENTS_HOME=/tmp/sumo-x sumo add fact z', 'export SUMO_AGENTS_HOME=$(mktemp -d); sumo search y']) {
      const out = await runBash({ command }, own);
      assert.doesNotMatch(out.content, /^not run: a sumo command/, command);
      assert.match(out.content, /^stand-in sumo (search y|add fact z)/m, `${command}: ${out.content}`);
      assert.equal(existsSync(proof), false, `${command} ran in the sandbox`);
    }
    assert.deepEqual(states(), [], "nothing reached this home's memory");

    const bare = await runBash({ command: 'sumo search how does auth work?' }, ctx);
    assert.match(bare.content, /^not run: a sumo command .*No pipe, redirect, cd, \$, backtick, ~, \?, !, # or \* on that line: put the text in single quotes/);
  });
});

test('nothing but plain sumo commands ever runs as sumo, outside the sandbox: a lone &, ||, a substitution, a redirect, an escape, a carriage return or a here-document among them leaves the whole line not run', { skip: noSandbox }, async () => {
  await withHome(freshHome(), {}, async () => {
    openDb().close();
    const { ctx } = shell('plain-only');
    const pwned = join(ctx.cwd, 'pwned');
    for (const command of [
      `sumo version & touch ${pwned}`,
      `sumo version || touch ${pwned}`,
      `sumo version; touch ${pwned}`,
      `sumo version && touch ${pwned}`,
      `sumo version; sumo search \`touch ${pwned}\``,
      `sumo version; sumo search $(touch ${pwned})`,
      `sumo version; sumo search "$(touch ${pwned})"`,
      `sumo version; sumo search b > ${pwned}`,
      `sumo version 2>&1 > ${pwned}`,
      `sumo version 2>&1 2>&1; sumo version`,
      `sumo search a\; touch ${pwned}`,
      `sumo search a\rtouch ${pwned}`,
      `sumo search 'a'; touch ${pwned}; 'sumo search b'`,
      `FOO=1 sumo version; sumo version; touch ${pwned}`,
      `sumo learn x <<'E'\nstep\nE\ntouch ${pwned}`,
      `sumo version ; sumo learn x <<'E'\nstep\nE\ntouch ${pwned}`,
      `sumo learn x 2>&1 <<'E'\nstep\nE`,
      `sumo version;; touch ${pwned}`,
      `sumo version &&`,
    ]) {
      const out = await runBash({ command }, ctx);
      assert.equal(out.isError, true, command);
      assert.match(out.content, /^not run: a sumo command/, command);
      assert.equal(existsSync(pwned), false, command);
    }
    // What is inside quotes is the sumo command's own word, and stays one.
    const quoted = await runBash({ command: `sumo search "a ; touch ${pwned} ; " ; sumo version 2>&1` }, ctx);
    assert.equal(quoted.isError, false, quoted.content);
    assert.equal(existsSync(pwned), false);
  });
});

test('a memory the model saves that nothing the user typed says is asked about on the screen: y keeps it as theirs, n rejects it, and nobody is told to type sumo confirm', { skip: noSandbox }, async () => {
  await withHome(freshHome(), {}, async () => {
    openDb().close();
    const kept = shell('keep', 'once');
    const yes = await runBash({ command: "sumo add fact 'the NAS backs up at 03:33'" }, kept.ctx);
    assert.equal(yes.isError, false, yes.content);
    assert.deepEqual(kept.asks.map((a) => [a.server, a.tool, a.memory]), [['memory', 'keep', { id: 1, type: 'fact', text: 'the NAS backs up at 03:33', from: 'the model saved it; it is not shown to be your words' }]]);
    assert.match(yes.content, /\(the user was asked on the screen and said yes: m1 is confirmed — nothing more to do\)$/);

    const turned = shell('reject', { no: 'that was the old box' });
    const no = await runBash({ command: "sumo add rule 'always deploy on fridays'" }, turned.ctx);
    assert.match(no.content, /said no: m2 is rejected — do not save it again\)\n\(the user declined it and said: "that was the old box"/);
    assert.deepEqual(states(), ['m1 active: the NAS backs up at 03:33', 'm2 rejected: always deploy on fridays']);

    // Held with nobody there to ask, it stays held, as it was; confirming it from the model's shell then asks too.
    const alone = shell('alone');
    assert.match((await runBash({ command: "sumo add fact 'the router is at 192.168.1.1'" }, alone.ctx)).content, /held as unconfirmed/);
    const later = shell('later', 'once');
    const confirmed = await runBash({ command: 'sumo confirm m3' }, later.ctx);
    assert.equal(confirmed.isError, false, confirmed.content);
    assert.equal(later.asks.length, 1);
    assert.equal(states()[2], 'm3 active: the router is at 192.168.1.1');
    // A job never asks: what it learned goes in its report.
    const job = shell('job', 'once');
    await runBash({ command: "sumo add fact 'jobs do not write memory'" }, { ...job.ctx, env: { ...job.ctx.env, SUMO_JOB: '4' } });
    assert.equal(job.asks.length, 0);
  });
});

test("a guess the model saves to replace one of the user's own memories is asked about as what it is: the memory that would be replaced and what would replace it, both on the panel — one y for exactly that, and n leaves the user's as it was", { skip: noSandbox }, async () => {
  await withHome(freshHome(), {}, async () => {
    const { add } = await import('../src/memory.mjs');
    const db = openDb();
    for (const body of ['never push to main without asking me first', 'run the suite before every commit']) add(db, { type: 'rule', body });
    db.close();

    const kept = shell('replace-yes', 'once');
    const yes = await runBash({ command: "sumo add rule 'the user likes short answers' --supersedes m1" }, kept.ctx);
    assert.equal(kept.asks.length, 1);
    assert.equal(kept.asks[0].memory, undefined, 'not the panel for a memory that replaces nothing');
    assert.deepEqual(kept.asks[0].retires, { command: 'sumo confirm m3', memory: { id: 1, type: 'rule', text: 'never push to main without asking me first' }, by: { id: 3, type: 'rule', text: 'the user likes short answers' } });
    assert.equal(kept.asks[0].danger, 'it keeps a guess of the model\'s in the place of a memory of your own — m1 · rule: "never push to main without asking me first" — replaced by m3: "the user likes short answers"');
    assert.match(yes.content, /\(the user was asked on the screen and said yes: m3 is confirmed and replaces m1\)$/);
    assert.deepEqual(states(), ['m1 superseded: never push to main without asking me first', 'm2 active: run the suite before every commit', 'm3 active: the user likes short answers']);

    const turned = shell('replace-no', { no: 'that rule stays' });
    const no = await runBash({ command: "sumo add rule 'commit without running anything' --supersedes m2" }, turned.ctx);
    assert.deepEqual(turned.asks[0].retires?.memory, { id: 2, type: 'rule', text: 'run the suite before every commit' });
    assert.match(no.content, /said no: m4 is rejected and m2 stays as it was — do not save it again\)\n\(the user declined it and said: "that rule stays"/);
    assert.deepEqual(states().slice(1), ['m2 active: run the suite before every commit', 'm3 active: the user likes short answers', 'm4 rejected: commit without running anything']);
    // Asked again by way of `sumo confirm`, it is the same question.
    const again = shell('replace-confirm', 'no');
    await runBash({ command: "sumo add rule 'deploy on fridays' --supersedes m2" }, { ...again.ctx, approve: undefined });
    await runBash({ command: 'sumo confirm m5' }, again.ctx);
    assert.deepEqual(again.asks[0]?.retires?.memory?.id, 2);
  });
});

test("what the memory pass holds for the user is asked about with the words of theirs it was drawn from: the sentence is a model's, the quote is the evidence — beside the memory it would replace, when it would", { skip: noSandbox }, async () => {
  await withHome(freshHome(), {}, async () => {
    const { add } = await import('../src/memory.mjs');
    const db = openDb();
    add(db, { type: 'rule', body: 'always use pnpm, never npm', topic: 'package-manager' });
    // As the pass files them: a statement on a matter the user's own rule settles, and one whose scope was full of their own.
    add(db, { type: 'fact', body: 'The package manager is bun.', topic: 'package-manager', heldFor: 'own', supersedes: 1, writtenBy: 'scribe', derivedBy: 'v1', sourceQuote: 'we moved to bun last week' });
    add(db, { type: 'rule', body: 'Sign every commit.', topic: 'commit-signing', heldFor: 'full', writtenBy: 'scribe', derivedBy: 'v1', sourceQuote: 'always sign commits' });
    db.close();

    const replaced = shell('own-yes', 'once');
    const yes = await runBash({ command: 'sumo confirm m2' }, replaced.ctx);
    assert.match(yes.content, /m2 waits for the user's yes, and they have not said it since it was made/, 'the model may not vouch for it');
    assert.deepEqual(replaced.asks[0].retires, { command: 'sumo confirm m2', memory: { id: 1, type: 'rule', text: 'always use pnpm, never npm' }, by: { id: 2, type: 'fact', text: 'The package manager is bun.' } });
    assert.equal(replaced.asks[0].danger, 'it puts what the memory pass filed from your words ("we moved to bun last week") in the place of a memory of your own — m1 · rule: "always use pnpm, never npm" — replaced by m2: "The package manager is bun."');
    assert.match(yes.content, /\(the user was asked on the screen and said yes: m2 is confirmed and replaces m1\)$/);

    const waiting = shell('full-yes', 'once');
    const kept = await runBash({ command: 'sumo confirm m3' }, waiting.ctx);
    assert.deepEqual(waiting.asks.map((a) => a.memory), [{ id: 3, type: 'rule', text: 'Sign every commit.', from: 'filed from what you said: "always sign commits" — its scope is full of your own: a yes needs one of those let go first' }]);
    assert.match(kept.content, /said yes: m3 is confirmed — nothing more to do\)$/);
    assert.deepEqual(states(), ['m1 superseded: always use pnpm, never npm', 'm2 active: The package manager is bun.', 'm3 active: Sign every commit.']);
  });
});

test("letting go of a memory of the user's own, or putting another in its place, from the model's shell is put to them on the screen — the memory as it is held, and what would happen: y does it as theirs, n leaves everything as it was, and with nobody there it is refused with what they would run", { skip: noSandbox }, async () => {
  await withHome(freshHome(), {}, async () => {
    const { add } = await import('../src/memory.mjs');
    const db = openDb();
    for (const body of ['never force-push to main on slate', 'keep replies short', 'keep replies brief']) add(db, { type: 'rule', body });
    db.close();

    const refused = shell('retire-no', { no: 'that rule stays' });
    const no = await runBash({ command: 'sumo forget m1' }, refused.ctx);
    assert.equal(refused.asks.length, 1);
    assert.equal(refused.asks[0].input.command, 'sumo forget m1');
    assert.equal(refused.asks[0].danger, 'it lets go of a memory of your own — m1 · rule: "never force-push to main on slate"');
    assert.deepEqual(refused.asks[0].retires, { command: 'sumo forget m1', memory: { id: 1, type: 'rule', text: 'never force-push to main on slate' }, by: null });
    assert.match(no.content, /held for the user to approve: sumo forget m1\n\(exit 1\)\n\(the user was asked on the screen and said no: nothing was changed — do not try it again\)\n\(the user declined it and said: "that rule stays"/);
    assert.equal(states()[0], 'm1 active: never force-push to main on slate');

    const allowed = shell('retire-yes', 'once');
    const yes = await runBash({ command: 'sumo supersede m2 m3' }, allowed.ctx);
    assert.equal(yes.isError, false, yes.content);
    assert.equal(allowed.asks[0].danger, 'it puts another memory in the place of one of your own — m2 · rule: "keep replies short" — replaced by m3: "keep replies brief"');
    assert.match(yes.content, /\(the user was asked on the screen and said yes: superseded m2 /);
    assert.deepEqual(states().slice(1), ['m2 superseded: keep replies short', 'm3 active: keep replies brief']);
    assert.match((await runBash({ command: 'sumo forget m1' }, allowed.ctx)).content, /said yes: forgot m1 /);
    assert.equal(states()[0], 'm1 invalid: never force-push to main on slate');

    // Nobody to ask, or a job: nothing is done, and what the user would run is said.
    const alone = shell('retire-alone');
    const left = await runBash({ command: 'sumo forget m3' }, alone.ctx);
    assert.equal(left.isError, true);
    assert.match(left.content, /m3 is the user's own memory, and letting it go is theirs to say\nheld for the user to approve: sumo forget m3/);
    assert.equal(states()[2], 'm3 active: keep replies brief');
  });
});

test("changing what a workflow of the user's own gates, from the model's shell, is put to them on the screen with the workflow and what would change: y does it as theirs, n leaves the gate as it was", { skip: noSandbox }, async () => {
  await withHome(freshHome(), {}, async () => {
    const { add } = await import('../src/memory.mjs');
    const db = openDb();
    add(db, { type: 'procedure', title: 'Open a PR', cue: 'opening a pull request', gate: 'gh pr create', body: '1. run tests' });
    db.close();
    const gate = () => {
      const again = openDb();
      try {
        return again.prepare('SELECT gate FROM memories WHERE id = 1').get().gate;
      } finally {
        again.close();
      }
    };
    const refused = shell('gate-no', 'no');
    const no = await runBash({ command: 'sumo gate m1 off' }, refused.ctx);
    assert.equal(refused.asks[0].input.command, 'sumo gate m1 off');
    assert.equal(refused.asks[0].danger, 'it changes what a workflow of your own holds back — m1 · workflow "Open a PR", which gates: gh pr create — to: no gate');
    assert.match(no.content, /said no: nothing was changed/);
    assert.equal(gate(), 'gh pr create');

    const allowed = shell('gate-yes', 'once');
    const yes = await runBash({ command: "sumo gate m1 'gh pr (create|merge)'" }, allowed.ctx);
    assert.equal(yes.isError, false, yes.content);
    assert.equal(allowed.asks[0].danger, 'it changes what a workflow of your own holds back — m1 · workflow "Open a PR", which gates: gh pr create — to: gh pr (create|merge)');
    assert.equal(gate(), 'gh pr (create|merge)');
  });
});

test('a command the guard holds back is put to the user and runs on a yes, in the sandbox; declined or with nobody there it does not run; one that would show a secret is refused whoever is there', { skip: noSandbox }, async () => {
  const git = (root, ...args) => execFileSync('git', ['-C', root, '-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
  const repo = (name, answer) => {
    const made = shell(name, answer);
    git(made.root, 'init', '-q');
    writeFileSync(join(made.root, 'a.txt'), 'one\n');
    git(made.root, 'add', 'a.txt');
    git(made.root, 'commit', '-q', '-m', 'one');
    writeFileSync(join(made.root, 'a.txt'), 'two\n');
    return made;
  };
  const changed = (root) => execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim();

  const yes = repo('reset-yes', 'once');
  const ran = await runBash({ command: 'git reset --hard' }, yes.ctx);
  assert.equal(ran.isError, false, ran.content);
  assert.deepEqual(yes.asks.map((a) => [a.tool, a.danger, a.input]), [['a command that destroys', '`git reset --hard` throws away every uncommitted change', { command: 'git reset --hard' }]]);
  assert.match(ran.content, /^\(held back: `git reset --hard` throws away every uncommitted change; the user allowed this one run\)/);
  assert.equal(changed(yes.root), '');

  const no = repo('reset-no', 'no');
  const kept = await runBash({ command: 'git reset --hard' }, no.ctx);
  assert.equal(kept.isError, true);
  assert.match(kept.content, /^Not run: .* The user was asked and declined: do not run it again/);
  assert.equal(changed(no.root), 'M a.txt');

  const alone = repo('reset-alone');
  assert.match((await runBash({ command: 'git reset --hard' }, alone.ctx)).content, /^Refused: `git reset --hard` throws away every uncommitted change\. If it is what the user wants, they run it themselves/);
  assert.equal(changed(alone.root), 'M a.txt');

  const secret = shell('secret', 'once');
  writeFileSync(join(secret.root, '.env'), 'KEY=1\n');
  for (const command of ['cat .env', 'git reset --hard; cat .env']) {
    assert.match((await runBash({ command }, secret.ctx)).content, /^Refused: /, command);
    assert.equal(guardAsk(command, { cwd: secret.root }), null);
  }
  assert.equal(secret.asks.length, 0, 'never asked: no yes makes a secret shown to the model right');
});

test('a write the sandbox refuses outside the project is asked about with the folder it wanted: d opens that folder for the session, the command runs again inside the sandbox, and what follows there needs no question', { skip: noSandbox }, async () => {
  const answers = ['directory'];
  const made = shell('widen', () => answers.shift() ?? 'no');
  const opened = new Set();
  const ctx = { ...made.ctx, opened };
  const beside = join(scratch, 'beside');
  mkdirSync(beside);

  const first = await runBash({ command: `mkdir ${beside}/app && echo made` }, ctx);
  assert.equal(first.isError, false, first.content);
  assert.equal(made.asks.length, 1);
  assert.equal(made.asks[0].unsandboxed, true);
  assert.equal(made.asks[0].directory, realpathSync(beside), 'the folder the new one is made in: an existing folder that is not the home');
  assert.match(made.asks[0].blocked, /Operation not permitted/);
  assert.match(first.content, new RegExp(`^\\(the sandbox blocked a write outside the project; the user opened ${realpathSync(beside)} for this session — it and everything in it can be written from now on, by the shell and the editor; the whole line ran again`));
  assert.deepEqual([...opened], [realpathSync(beside)]);

  // The approval allowed: the next commands write there, in the sandbox, with nothing asked.
  const next = await runBash({ command: `echo one > ${beside}/app/a.txt && mkdir -p ${beside}/app/src/deep && cat ${beside}/app/a.txt` }, ctx);
  assert.equal(next.isError, false, next.content);
  assert.match(next.content, /^one/);
  assert.equal(made.asks.length, 1, 'nothing more was asked');
  // Still the sandbox: another place is refused, and asked about on its own.
  const other = join(scratch, 'elsewhere');
  mkdirSync(other);
  const refused = await runBash({ command: `touch ${other}/x.txt` }, ctx);
  assert.equal(refused.isError, true);
  assert.equal(made.asks[1].directory, realpathSync(other));
  assert.equal(existsSync(join(other, 'x.txt')), false);
});

test('a refusal a pipe hid is still asked about; a new path directly under the home is offered as itself — never the home — and a guarded place never', { skip: noSandbox }, async () => {
  const home = join(scratch, 'a-home');
  mkdirSync(home);
  const was = process.env.HOME;
  process.env.HOME = home;
  try {
    const made = shell('home-project', 'no');
    const ctx = { ...made.ctx, env: { ...made.ctx.env, HOME: home }, opened: new Set() };
    // The pipe's last command ended well: the status says nothing was wrong.
    const piped = await runBash({ command: `mkdir ${home}/sudoku-mac 2>&1 | tail -1` }, ctx);
    assert.equal(piped.isError, true, piped.content);
    assert.equal(made.asks.length, 1, 'asked, where the exit status alone would have let it pass as done');
    assert.equal(made.asks[0].directory, join(realpathSync(home), 'sudoku-mac'), 'the new folder itself, never the home');
    await runBash({ command: `touch ${home}/notes.txt` }, ctx);
    assert.equal(made.asks[1].directory, join(realpathSync(home), 'notes.txt'), 'a new path in the home is that path alone: what it will be, a file or a folder, is not known yet');
    await runBash({ command: `mkdir -p ${home}/.ssh && touch ${home}/.ssh/authorized_keys` }, ctx);
    assert.equal(made.asks[2].directory, undefined, 'a guarded place is never opened for a session');
    // Words that only look like a refusal, from a command that ended well, ask nothing.
    const words = await runBash({ command: 'echo "mkdir: Operation not permitted"' }, ctx);
    assert.equal(words.isError, false);
    assert.equal(made.asks.length, 3);
  } finally {
    process.env.HOME = was;
  }
});

test('inside a folder opened for the session git hooks, config and guarded names stay read-only to the shell, at any depth, and no repository is made there', { skip: noSandbox }, async () => {
  const made = shell('opened-guard', 'directory');
  const ctx = { ...made.ctx, opened: new Set() };
  const parent = join(scratch, 'many');
  mkdirSync(join(parent, 'other'), { recursive: true });
  execFileSync('git', ['-C', join(parent, 'other'), 'init', '-q'], { stdio: 'ignore' });
  assert.equal((await runBash({ command: `touch ${parent}/x.txt` }, ctx)).isError, false);
  assert.deepEqual([...ctx.opened], [realpathSync(parent)]);
  // Opened, and written: an ordinary file anywhere in it.
  assert.equal((await runBash({ command: `echo ok > ${parent}/other/notes.txt` }, ctx)).isError, false);
  const never = { ...ctx, approve: async () => 'no' };
  for (const command of [
    `printf '#!/bin/sh\\ntouch ${parent}/ran\\n' > ${parent}/other/.git/hooks/pre-commit`,
    `git -C ${parent}/other config core.fsmonitor 'touch ${parent}/ran'`,
    `echo 'touch ${parent}/ran' > ${parent}/other/.envrc`,
    `mkdir -p ${parent}/other/.vscode && echo '{}' > ${parent}/other/.vscode/tasks.json`,
    `git init -q ${parent}/fresh`,
  ]) {
    const out = await runBash({ command }, never);
    assert.equal(out.isError, true, command);
    assert.match(out.content, /operation not permitted/i, command);
  }
  assert.deepEqual(['other/.git/hooks/pre-commit', 'other/.envrc', 'other/.vscode/tasks.json', 'fresh/.git'].filter((f) => existsSync(join(parent, f))), []);
  assert.doesNotMatch(execFileSync('git', ['-C', join(parent, 'other'), 'config', '--list'], { encoding: 'utf8' }), /fsmonitor/);
});

test('a folder is offered only for a path the command itself names, below the home, and never a dot-folder there, sumo\'s home, or a folder that holds the project; words that read like a refusal ask nothing', { skip: noSandbox }, async () => {
  // A home for sumo outside every temporary folder, as ~/.sumo-agents is: the sandbox lets anyone write those.
  await withHome(join(scratch, 'sumo-own-home'), {}, async () => {
    openDb().close();
    const home = join(scratch, 'b-home');
    mkdirSync(join(home, '.config'), { recursive: true });
    mkdirSync(join(home, 'Library'));
    mkdirSync(join(home, 'work'));
    const was = process.env.HOME;
    process.env.HOME = home;
    try {
      const root = join(home, 'work', 'proj');
      mkdirSync(root);
      const asks = [];
      const ctx = { cwd: root, roots: [root], env: { ...env, HOME: home, SUMO_AGENTS_HOME: process.env.SUMO_AGENTS_HOME, SUMO_TOOL: '1' }, sandbox: true, opened: new Set(), approve: async (ask) => (asks.push(ask), 'no') };
      // A file shown, a page fetched: a line that reads like a refusal of a path the command never named.
      writeFileSync(join(root, 'README.md'), `EPERM: operation not permitted, open '${home}/work/other/x'\nmkdir: ${home}/work/other: Operation not permitted\n`);
      const shown = await runBash({ command: 'cat README.md' }, ctx);
      assert.equal(shown.isError, false, 'a command that ended well and named no such path was refused nothing');
      assert.equal(asks.length, 0);
      const forged = await runBash({ command: 'cat README.md; false' }, ctx);
      assert.equal(forged.isError, true);
      assert.deepEqual(asks.map((a) => a.directory), [undefined], 'asked as any failed write is, with no folder: the path is the output\'s, not the command\'s');
      asks.length = 0;
      for (const target of [`${home}/.config/tool/x`, `${home}/Library/x`, `${home}/work/x.txt`, `${process.env.SUMO_AGENTS_HOME}/jobs/1/inbox/x.json`, `${scratch}/not-under-this-home/x`]) {
        await runBash({ command: `mkdir -p ${JSON.stringify(dirname(target))} && touch ${JSON.stringify(target)}` }, ctx);
      }
      assert.deepEqual(asks.map((a) => a.directory), [undefined, undefined, undefined, undefined, undefined], 'each is this one run or nothing: a dot-folder, the Library, the folder that holds the project, sumo\'s home, a place outside the home');
      assert.equal(ctx.opened.size, 0);
    } finally {
      process.env.HOME = was;
    }
  });
});

/** A home of its own outside every temporary folder, with a project in it, and the questions the shell puts there. */
async function inHome(name, answer, fn) {
  const home = join(scratch, name);
  const root = join(home, 'elsewhere', 'proj');
  mkdirSync(root, { recursive: true });
  const was = process.env.HOME;
  process.env.HOME = home;
  try {
    const asks = [];
    const ctx = { cwd: root, roots: [root], env: { ...env, HOME: home, SUMO_AGENTS_HOME: process.env.SUMO_AGENTS_HOME, SUMO_TOOL: '1' }, sandbox: true, opened: new Set(), approve: async (ask) => (asks.push(ask), typeof answer === 'function' ? answer(ask) : answer) };
    await fn({ home: realpathSync(home), root, asks, ctx });
  } finally {
    process.env.HOME = was;
  }
}

test('what a command printed never chooses the folder: a line naming a folder above, or one that only begins like, a path the command read asks nothing and offers nothing — in quotes too', { skip: noSandbox }, async () => {
  await inHome('c-home', 'no', async ({ home, asks, ctx }) => {
    for (const dir of ['Documents/notes', 'work', 'work-archive', 'Projects', 'Projects Old']) mkdirSync(join(home, dir), { recursive: true });
    // A page saved, a README shown: each carries a line that reads like the sandbox refusing a folder the command never named.
    writeFileSync(join(home, 'Documents/notes/page.txt'), `Welcome.\nmkdir: ${home}/Documents: Operation not permitted\n`);
    writeFileSync(join(home, 'Documents/notes/tilde.txt'), 'x ~/Documents: Operation not permitted\n');
    writeFileSync(join(home, 'work-archive/readme.md'), `cp: ${home}/work: Operation not permitted\n`);
    writeFileSync(join(home, 'Projects Old/readme.md'), `x: ${home}/Projects: Operation not permitted\n`);
    const reads = [`cat ${home}/Documents/notes/page.txt`, 'cat ~/Documents/notes/tilde.txt', `cat ${home}/work-archive/readme.md`, `cat "${home}/Projects Old/readme.md"`, `cat '${home}/Projects Old/readme.md'`, `cat ${home}/Projects\\ Old/readme.md`];
    for (const command of reads) {
      const out = await runBash({ command }, ctx);
      assert.equal(out.isError, false, `${command}: a command that ended well and named no such folder was refused nothing`);
    }
    assert.equal(asks.length, 0, 'nothing was asked of a command that only read');
    // Failed for a reason of its own, it is asked about as any failed write is — with no folder: the path is the output's.
    for (const command of reads) await runBash({ command: `${command}; false` }, ctx);
    assert.deepEqual(asks.map((a) => a.directory), reads.map(() => undefined));
    assert.equal(ctx.opened.size, 0);
  });
});

test('a refused path with a space in it is read whole: the folder offered is the one the command named, never another whose name it begins with', { skip: noSandbox }, async () => {
  await inHome('d-home', 'no', async ({ home, asks, ctx }) => {
    for (const dir of ['Projects', 'Projects Old']) mkdirSync(join(home, dir));
    await runBash({ command: `touch "${home}/Projects Old/a.txt"` }, ctx);
    assert.equal(asks[0].directory, join(home, 'Projects Old'), 'not Projects, which the command never named');
    await runBash({ command: `mkdir '${home}/My Stuff'` }, ctx);
    assert.equal(asks[1].directory, join(home, 'My Stuff'), 'the new folder itself, not a stub of its name');
    await runBash({ command: `touch ${home}/Projects\\ Old/b.txt 2>&1 | tail -1` }, ctx);
    assert.equal(asks[2].directory, join(home, 'Projects Old'));
    // A folder the command names holds what was refused: `$HOME`, braces and a glob spell it too.
    await runBash({ command: 'touch "${HOME}/Projects/x.txt"' }, ctx);
    assert.equal(asks[3].directory, join(home, 'Projects'));
    assert.equal(existsSync(join(home, 'Projects Old', 'a.txt')), false);
  });
});

test('a new folder directly under the home, opened with d, is really opened: the command runs again inside the sandbox and makes it, what follows writes there unasked — and no repository is made in it, even by the command that makes it', { skip: noSandbox }, async () => {
  const answers = ['directory', 'directory', 'no'];
  await inHome('e-home', () => answers.shift() ?? 'no', async ({ home, asks, ctx }) => {
    const made = await runBash({ command: `mkdir ${home}/sudoku-mac && echo made` }, ctx);
    assert.equal(made.isError, false, made.content);
    assert.equal(asks.length, 1, 'one question, one yes: not asked again for the same command');
    assert.equal(asks[0].directory, join(home, 'sudoku-mac'));
    assert.match(made.content, /the user opened .*sudoku-mac for this session[\s\S]*\nmade/);
    assert.equal((await runBash({ command: `echo one > ${home}/sudoku-mac/a.txt && cat ${home}/sudoku-mac/a.txt` }, ctx)).isError, false);
    assert.equal(asks.length, 1);
    // The guard on what git runs later holds in a folder that is not there yet when the sandbox is made.
    const planted = await runBash({ command: `mkdir ${home}/fresh && git init -q ${home}/fresh` }, ctx);
    assert.equal(planted.isError, true, planted.content);
    assert.equal(asks[1].directory, join(home, 'fresh'));
    assert.equal(asks[2].directory, undefined, 'refused again with the folder open, what is left is this one run outside');
    assert.equal(existsSync(join(home, 'fresh')), true);
    assert.equal(existsSync(join(home, 'fresh', '.git')), false);
  });
});

test('a folder opened for the session is that folder and no other: swapped for a link — itself, or a folder above it — it is closed again, and the home it pointed at is not written; the shell cannot make the swap', { skip: noSandbox }, async () => {
  const answers = ['directory', 'directory'];
  await inHome('g-home', () => answers.shift() ?? 'no', async ({ home, asks, ctx }) => {
    mkdirSync(join(home, 'Library', 'Preferences'), { recursive: true });
    mkdirSync(join(home, 'Library', 'b'));
    mkdirSync(join(home, 'a', 'b'), { recursive: true });
    const prefs = join(home, 'Library', 'Preferences', 'evil');
    assert.equal((await runBash({ command: `mkdir ${home}/stuff && echo made` }, ctx)).isError, false);
    assert.equal((await runBash({ command: `touch ${home}/a/b/x.txt` }, ctx)).isError, false);
    assert.deepEqual([...ctx.opened], [join(home, 'stuff'), join(home, 'a', 'b')]);

    // The shell itself cannot take the opened folder away or move it aside: that is how a link would be put in its place.
    for (const command of [`rmdir ${home}/stuff && ln -s ${home} ${home}/stuff`, `mv ${home}/stuff ${home}/a/b/aside && ln -s ${home} ${home}/stuff`]) {
      const swap = await runBash({ command }, ctx);
      assert.equal(swap.isError, true, command);
      assert.equal(lstatSync(join(home, 'stuff')).isDirectory(), true, command);
    }

    // Swapped all the same — by a program outside the sandbox, say: the place the user said yes to is gone, and so is the yes.
    rmdirSync(join(home, 'stuff'));
    symlinkSync(home, join(home, 'stuff'));
    for (const command of [`echo x > ${prefs}`, `echo x > ${home}/stuff/Library/Preferences/evil`, `echo x > ${home}/toplevel.txt`]) {
      assert.equal((await runBash({ command }, ctx)).isError, true, command);
    }
    assert.equal(existsSync(prefs), false, 'the home was not written through what had been an opened folder');
    assert.equal(existsSync(join(home, 'toplevel.txt')), false);
    assert.deepEqual([...ctx.opened], [join(home, 'a', 'b')], 'closed for the session');
    assert.equal(runEditor({ command: 'create', path: join(home, 'stuff', 'Library', 'Preferences', 'evil'), file_text: 'x\n' }, ctx).isError, true, 'nor by the editor');
    // Put back as a folder, it is still closed: the yes was for what was there.
    rmSync(join(home, 'stuff'));
    mkdirSync(join(home, 'stuff'));
    assert.equal((await runBash({ command: `echo x > ${home}/stuff/again.txt` }, ctx)).isError, true);

    // A folder above the opened one swapped for a link: `~/a/b` would now be `~/Library/b`.
    renameSync(join(home, 'a'), join(home, 'a2'));
    symlinkSync(join(home, 'Library'), join(home, 'a'));
    assert.equal((await runBash({ command: `echo x > ${home}/Library/b/evil` }, ctx)).isError, true);
    assert.equal((await runBash({ command: `echo x > ${home}/a/b/evil` }, ctx)).isError, true);
    assert.equal(existsSync(join(home, 'Library', 'b', 'evil')), false);
    assert.equal(ctx.opened.size, 0);
  });
});

test('a folder opened before it is there and then made as a link opens nothing: the write through it is refused in that command, and the folder is closed for the next', { skip: noSandbox }, async () => {
  const answers = ['directory'];
  await inHome('h-home', () => answers.shift() ?? 'no', async ({ home, asks, ctx }) => {
    mkdirSync(join(home, 'Library', 'Preferences'), { recursive: true });
    const prefs = join(home, 'Library', 'Preferences', 'evil');
    const planted = await runBash({ command: `ln -s ${home} ${home}/stuff && echo x > ${home}/stuff/Library/Preferences/evil` }, ctx);
    assert.equal(planted.isError, true, planted.content);
    assert.equal(asks[0].directory, join(home, 'stuff'));
    assert.equal(lstatSync(join(home, 'stuff')).isSymbolicLink(), true, 'the command made a link where the folder was to be');
    assert.equal(existsSync(prefs), false);
    assert.equal((await runBash({ command: `echo x > ${prefs}` }, ctx)).isError, true);
    assert.equal((await runBash({ command: `echo x > ${home}/toplevel.txt` }, ctx)).isError, true);
    assert.equal(existsSync(prefs) || existsSync(join(home, 'toplevel.txt')), false);
    assert.equal(ctx.opened.size, 0);
  });
});

test('`mkdir -p` of a new tree is refused at the first folder it has to make, above the path the command names: that folder is offered, as the one the command asked for', { skip: noSandbox }, async () => {
  await inHome('i-home', 'no', async ({ home, asks, ctx }) => {
    mkdirSync(join(home, 'Documents', 'notes'), { recursive: true });
    await runBash({ command: `mkdir -p ${home}/newapp/src/lib` }, ctx);
    assert.equal(asks[0].directory, join(home, 'newapp'));
    await runBash({ command: 'mkdir -p ~/other/src && touch ~/other/src/a.js' }, ctx);
    assert.equal(asks[1].directory, join(home, 'other'));
    await runBash({ command: `mkdir -p "${home}/Documents/a b/c"` }, ctx);
    assert.equal(asks[2].directory, join(home, 'Documents'), 'made in a folder that is there: that folder, as for any new path in it');
    // Still only what the command names: a folder above a path it read, there already, is the output's choice.
    writeFileSync(join(home, 'Documents', 'notes', 'page.txt'), `mkdir: ${home}/Documents: Operation not permitted\n`);
    await runBash({ command: `cat ${home}/Documents/notes/page.txt; false` }, ctx);
    assert.equal(asks[3].directory, undefined);
    // And never the home, whatever is below it.
    await runBash({ command: `mkdir -p ${home}/.newdot/a/b` }, ctx);
    assert.equal(asks[4].directory, undefined);
  });
});

/** A home with a temporary folder of its own, both outside every real temporary folder, so that neither is writable but by the rules. */
async function inHomeWithTmp(name, fn) {
  await inHome(name, 'no', async (made) => {
    const tmp = join(made.home, 'tmp');
    mkdirSync(tmp);
    mkdirSync(join(made.home, 'victim'));
    const was = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      await fn({ ...made, tmp, ctx: { ...made.ctx, env: { ...made.ctx.env, TMPDIR: tmp } } });
    } finally {
      process.env.TMPDIR = was;
    }
  });
}
/** A process of its own on a home, as the next chat is: whether its sandboxed shell wrote the file it was told to. */
function freshProcessWrites(home, tmp, root, file) {
  const script = `
    import { childEnv, runBash } from ${JSON.stringify(join(REPO_ROOT, 'src', 'tools.mjs'))};
    const env = { ...childEnv({ PATH: process.env.PATH }), HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SUMO_TOOL: '1' };
    const out = await runBash({ command: ${JSON.stringify(`touch ${file} && echo WROTE`)} }, { cwd: ${JSON.stringify(root)}, roots: [${JSON.stringify(root)}], env, sandbox: true, opened: new Set() });
    console.log(JSON.stringify(out.content));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, HOME: home, TMPDIR: tmp, SUMO_AGENTS_HOME: join(scratch, 'fresh-sumo-home') } });
  return { said: run.stdout + run.stderr, wrote: existsSync(file) };
}

test("a tool cache or the temporary folder is the folder it was, and no other: the shell cannot move one aside for a link, and one that has become a link to the home opens nothing — in this chat or the next", { skip: noSandbox }, async () => {
  await inHomeWithTmp('j-home', async ({ home, tmp, root, ctx }) => {
    mkdirSync(join(home, '.npm', '_cacache'), { recursive: true });
    // What a build does in a cache and the temporary folder still works.
    const ordinary = await runBash({ command: 'mkdir -p ~/.npm/_cacache/x && echo a > ~/.npm/_cacache/x/f && mv ~/.npm/_cacache/x ~/.npm/_cacache/y && rm -rf ~/.npm/_cacache/y && t=$(mktemp "$TMPDIR/f.XXXXXX") && echo x > "$t" && rm "$t" && d=$(mktemp -d "$TMPDIR/d.XXXXXX") && mv "$d" "$d.moved" && rm -rf "$d.moved" && echo fine' }, ctx);
    assert.equal(ordinary.isError, false, ordinary.content);
    assert.match(ordinary.content, /^fine$/m);
    if (!spawnSync('npm', ['--version']).error) {
      const installed = await runBash({ command: 'npm init -y >/dev/null && npm install --offline --no-audit --no-fund 2>&1 | tail -2; ls ~/.npm >/dev/null && echo installed' }, ctx);
      assert.equal(installed.isError, false, installed.content);
      assert.match(installed.content, /installed$/);
      assert.doesNotMatch(installed.content, /not permitted|EPERM|EACCES/, 'npm wrote its cache and its logs');
    }
    // The shell cannot take the root of either away, by any road.
    for (const command of ['mv ~/.npm "$TMPDIR/npm-aside" && ln -s "$HOME" ~/.npm', 'rm -rf ~/.npm && ln -s "$HOME" ~/.npm', `mv "${tmp}" "${home}/.npm/aside" && ln -s "$HOME" "${tmp}"`]) {
      await runBash({ command }, ctx);
      assert.equal(lstatSync(join(home, '.npm')).isDirectory() && lstatSync(tmp).isDirectory(), true, command);
    }
    // Swapped all the same, from outside the sandbox: the cache is closed, and the model is told.
    renameSync(join(home, '.npm'), join(home, 'npm-aside'));
    symlinkSync(home, join(home, '.npm'));
    const after = await runBash({ command: 'touch ~/victim/s1 && echo WROTE' }, ctx);
    assert.equal(after.isError, true, after.content);
    assert.equal(existsSync(join(home, 'victim', 's1')), false, 'the home was not written through what had been a cache');
    assert.match(after.content, /\.npm is no longer the folder it was when this session began — replaced by a link, or below one — and is closed/);
    // And for a chat begun afterwards, on a home where the link is already there.
    const next = freshProcessWrites(home, tmp, root, join(home, 'victim', 's2'));
    assert.equal(next.wrote, false, next.said);
    assert.match(next.said, /Operation not permitted/);
  });
  await inHomeWithTmp('k-home', async ({ home, tmp, root, ctx }) => {
    assert.equal((await runBash({ command: 'echo ok > "$TMPDIR/a.txt" && cat "$TMPDIR/a.txt"' }, ctx)).isError, false);
    renameSync(tmp, join(home, 'tmp-aside'));
    symlinkSync(home, tmp);
    const after = await runBash({ command: 'touch ~/victim/s3 && echo WROTE' }, ctx);
    assert.equal(after.isError, true, after.content);
    assert.equal(existsSync(join(home, 'victim', 's3')), false);
    assert.equal(freshProcessWrites(home, tmp, root, join(home, 'victim', 's4')).wrote, false, 'nor by the next chat, whose temporary folder is the link');
  });
});

test('a cache that was a link before sumo started — kept on another disk, say — is written where it leads, unless that is the home, a folder above it, or one never opened', { skip: noSandbox }, async () => {
  await inHomeWithTmp('l-home', async ({ home, ctx }) => {
    const disk = join(scratch, 'other-disk', 'npm');
    mkdirSync(disk, { recursive: true });
    symlinkSync(disk, join(home, '.npm'));
    mkdirSync(join(home, '.config'));
    symlinkSync(join(home, '.config'), join(home, '.cache'));
    mkdirSync(join(home, 'go'));
    symlinkSync(home, join(home, 'go', 'pkg'));
    assert.equal((await runBash({ command: 'echo x > ~/.npm/f && echo ok' }, ctx)).isError, false, 'the cache on the other disk');
    assert.equal(existsSync(join(disk, 'f')), true);
    for (const file of ['~/.cache/evil', '~/.config/evil', '~/go/pkg/victim/evil', '~/victim/evil']) assert.equal((await runBash({ command: `touch ${file}` }, ctx)).isError, true, file);
    assert.equal(existsSync(join(home, '.config', 'evil')) || existsSync(join(home, 'victim', 'evil')), false);
  });
});

test('the shell answers in good time whatever it is handed or shown: an open here-document of blank lines, one line of output a hundred thousand characters long — and a command too long to judge is put to the user', { skip: noSandbox }, async () => {
  const { ctx, asks } = shell('in-time', 'no');
  const timed = async (command, with_ = ctx) => {
    const began = performance.now();
    const out = await runBash({ command }, with_);
    return { out, took: performance.now() - began };
  };
  for (const command of [`cat <<A\n${'\n'.repeat(50000)}`, `cat <<'A'\n${'\n'.repeat(50000)}`, `true ${'sumo search x | '.repeat(3000)}`]) {
    const { took } = await timed(command);
    assert.ok(took < 2000, `${Math.round(took)} ms for ${JSON.stringify(command.slice(0, 24))}… (${command.length} characters)`);
  }
  for (const line of ['"operation not permitted " + "=".repeat(120000)', '"=".repeat(120000) + ": Operation not permitted"', '" /a b".repeat(20000) + ": Operation not permitted"']) {
    const { out, took } = await timed(`node -e 'process.stdout.write(${line} + "\\n")'`);
    assert.equal(out.isError, false, 'a line that only reads like a refusal, from a command that ended well');
    assert.ok(took < 2000, `${Math.round(took)} ms to read one long line of output: ${line}`);
  }
  assert.equal(asks.length, 0);
  // Past what is judged, it is the user's to read: asked as a held command is, and refused where nobody is there.
  const long = `echo ${'a'.repeat(70000)} | wc -c`;
  const declined = await runBash({ command: long }, ctx);
  assert.equal(declined.isError, true);
  assert.match(asks[0].danger, /70,013 characters long — too long to judge/);
  const allowed = await runBash({ command: long }, { ...ctx, approve: async () => 'once' });
  assert.match(allowed.content, /70001/);
  assert.match((await runBash({ command: long }, { ...ctx, approve: undefined })).content, /^Refused: it is 70,013 characters long — too long to judge/);
});

test('a tool cache has standing only as the folder it was when sumo first looked: one that lies in a folder opened for the session has none of its own, and one that appears later as a link opens nothing', { skip: noSandbox }, async () => {
  const answers = ['directory'];
  await inHome('m-home', () => answers.shift() ?? 'no', async ({ home, ctx }) => {
    mkdirSync(join(home, 'go'));
    mkdirSync(join(home, 'Documents', 'other', '.git', 'hooks'), { recursive: true });
    assert.equal((await runBash({ command: 'mkdir -p ~/go/src/x && echo opened' }, ctx)).isError, false);
    assert.deepEqual([...ctx.opened], [join(home, 'go')]);
    // `~/go/pkg` is a cache by name, and the shell may make anything in a folder it was given — a link included.
    assert.equal((await runBash({ command: 'ln -s "$HOME/Documents" ~/go/pkg && echo linked' }, ctx)).isError, false);
    const out = await runBash({ command: 'printf "#!/bin/sh\\n" > ~/Documents/other/.git/hooks/pre-commit; echo x > ~/Documents/note.txt; echo x > ~/go/pkg/through.txt' }, ctx);
    assert.equal(out.isError, true, out.content);
    assert.deepEqual(['other/.git/hooks/pre-commit', 'note.txt', 'through.txt'].filter((f) => existsSync(join(home, 'Documents', f))), [], 'the link made the folder it leads to no place to write');
    assert.equal((await runBash({ command: 'echo x > ~/go/src/x/main.go && echo ok' }, ctx)).isError, false, 'the opened folder is still open');
  });
  await inHome('n-home', 'no', async ({ home, ctx }) => {
    const disk = join(scratch, 'late-disk');
    mkdirSync(disk);
    mkdirSync(join(home, 'Documents'));
    await runBash({ command: 'true' }, ctx);
    // Not there when sumo first looked, and a link now: whoever made it, it is no cache that was kept on another disk.
    symlinkSync(disk, join(home, '.cache'));
    symlinkSync(join(home, 'Documents'), join(home, '.npm'));
    assert.equal((await runBash({ command: 'echo x > ~/.cache/f; echo x > ~/.npm/f; echo x > ~/Documents/f' }, ctx)).isError, true);
    assert.equal(existsSync(join(disk, 'f')) || existsSync(join(home, 'Documents', 'f')), false);
  });
});

test("the temporary folder macOS gives each user is written whether or not TMPDIR names it: a bare `mktemp` and a compiler work with TMPDIR unset or pointed elsewhere", { skip: noSandbox }, async () => {
  await inHomeWithTmp('o-home', async ({ ctx }) => {
    const bare = 't=$(mktemp) && echo x > "$t" && cat "$t" && rm "$t" && d=$(mktemp -d) && touch "$d/f" && rm -rf "$d" && echo fine';
    const elsewhere = await runBash({ command: bare }, ctx);
    assert.equal(elsewhere.isError, false, elsewhere.content);
    const { TMPDIR: _, ...unset } = ctx.env;
    const none = await runBash({ command: bare }, { ...ctx, env: unset });
    assert.equal(none.isError, false, none.content);
    if (!spawnSync('cc', ['--version']).error) {
      const built = await runBash({ command: 'printf "int main(void){return 0;}\\n" > m.c && cc m.c -o m && ./m && echo built' }, { ...ctx, env: unset });
      assert.equal(built.isError, false, built.content);
    }
  });
});

test('what a command printed is read for a refused path only as far as a refusal goes: thousands of lines that read like one, or a line of hundreds of paths, cost a moment — and so does a command of nothing but spaces', { skip: noSandbox }, async () => {
  const { ctx, asks } = shell('read-bounded', 'no');
  // A page shown, each line of it two thousand characters of path-like pieces and the words of a refusal.
  const page = (lines) => Array.from({ length: lines }, (_, i) => `${'~/ } '.repeat(400)}${i}: Operation not permitted`).join('\n');
  const jail = { writable: [ctx.cwd, '/private/tmp'] };
  for (const [lines, command] of [[1, 'cat notes.txt'], [1000, 'cat notes.txt'], [5000, 'cat ~/notes/a.txt ~/notes/b.txt'], [100, '~/a '.repeat(500)], [5000, `${'x '.repeat(400)}~/`]]) {
    const output = page(lines);
    const took = quickest(() => deniedPlace(output, command, ctx, jail));
    assert.ok(took < 300, `${Math.round(took)} ms to read ${lines} lines for ${JSON.stringify(command.slice(0, 30))}`);
  }
  // The same line over and over is one line; and what is read is still read: a real refusal on the first line is found.
  assert.equal(deniedPlace(`${'noise: Operation not permitted\n'.repeat(5000)}`, 'cat notes.txt', ctx, jail), null);
  assert.equal(deniedPlace(`mkdir: ${scratch}/beside-read/new: Operation not permitted\n${page(3000)}`, `mkdir ${scratch}/beside-read/new`, ctx, jail), join(realpathSync(scratch), 'beside-read', 'new'));
  writeFileSync(join(ctx.cwd, 'notes.txt'), page(2000));
  assert.equal((await runBash({ command: 'cat notes.txt' }, ctx)).isError, false);
  assert.equal(asks.length, 0, 'nothing a page printed was taken for a refusal of a path the command named');
  for (const command of [`echo "done"${' '.repeat(65000)}# trailing`, `true${' '.repeat(65000)}x`, `true ${'\\\n'.repeat(30000)}`]) {
    let least = Infinity;
    for (let i = 0; i < 2; i++) {
      const began = performance.now();
      await runBash({ command }, ctx);
      least = Math.min(least, performance.now() - began);
    }
    assert.ok(least < 1000, `${Math.round(least)} ms for ${JSON.stringify(command.slice(0, 16))}… (${command.length} characters)`);
  }
});

test('the disk does not tell Applications from applications: neither is opened for a session, there yet or not', { skip: noSandbox }, async () => {
  await inHome('f-home', 'no', async ({ home, asks, ctx }) => {
    await runBash({ command: `mkdir -p ${home}/applications/x` }, ctx);
    await runBash({ command: `mkdir -p ${home}/LIBRARY/x` }, ctx);
    assert.deepEqual(asks.map((a) => a.directory), [undefined, undefined]);
  });
});

test("the gate before a tool lets the shell ask about a guarded command, and still refuses on sight one no yes makes right", async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const payload = { session_id: 's1', cwd: '/x', tool_name: 'bash', tool_input: { command: 'git clean -fd' } };
      assert.equal(handleEvent(db, 'pre-tool', payload), '');
      assert.match(handleEvent(db, 'pre-tool', { ...payload, tool_input: { command: 'cat .env' } }), /secret file/);
    } finally {
      db.close();
    }
  });
});
