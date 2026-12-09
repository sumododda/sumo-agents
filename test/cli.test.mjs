// How `sumo` reads its arguments: a mistake is refused with a plain message, never quietly taken as something else.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ENTRY } from '../src/paths.mjs';
import { HAS_PTY, sandbox } from './helpers.mjs';

test('a flag that needs a value is refused when the next word is another flag, and only real commands run', () => {
  const s = sandbox();
  for (const [args, message] of [
    [['add', 'fact', 'tabs not spaces', '--topic', '--pin'], /--topic needs a value/],
    [['search', 'tabs', '--project', '-n', '3'], /--project needs a value/],
    [['constructor'], /unknown command "constructor"/],
    [['toString', '--help'], /unknown command "toString"/],
  ]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}${run.err}`);
    assert.match(run.err, message);
  }
  assert.match(s.sumo(['search', 'tabs']).out, /nothing in memory/, 'the refused add saved nothing');

  // A value that only looks like a flag, and is not one of this command's, is still a value.
  const gated = s.sumo(['learn', 'commit safely', '--cue', 'commit', '--gate', '--no-verify'], { input: '1. run the hooks\n' });
  assert.equal(gated.code, 0, gated.err);
  assert.match(gated.out, /gates shell commands matching: --no-verify/);
});

test('help names the chat and every job command, and `sumo chat --help` answers instead of refusing', () => {
  const s = sandbox();
  const help = s.sumo(['help']);
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /sumo chat/);
  const jobLines = help.out.slice(help.out.indexOf('sumo job new'), help.out.indexOf('sumo prime'));
  for (const sub of ['run', 'watch', 'tell']) assert.match(jobLines, new RegExp(`\\b${sub}\\b`), `help lists job ${sub}`);
  const chat = s.sumo(['chat', '--help']);
  assert.equal(chat.code, 0, chat.err);
  assert.match(chat.out, /^sumo chat /);
});

test('a mistyped short option, a job command with no id, a bad ops file and a failed pass each say so and exit non-zero', () => {
  const s = sandbox();
  const short = s.sumo(['search', 'foo', '-p', 'bar']);
  assert.equal(short.code, 2);
  assert.match(short.err, /unknown option -p/);
  assert.match(s.sumo(['search', 'a -p flag in the words']).out, /nothing in memory for: a -p flag in the words/, 'inside a quoted query it is just text');

  const noId = s.sumo(['job', 'show']);
  assert.equal(noId.code, 2);
  assert.match(noId.err, /sumo job show needs a job id, like j17/);

  const bad = join(s.root, 'bad.json');
  writeFileSync(bad, 'nope\n');
  const apply = s.sumo(['apply', bad]);
  assert.equal(apply.code, 2);
  assert.match(apply.err, /is not a JSON file of operations/);

  s.hook('prompt', { session_id: 's1', cwd: s.root, prompt: 'always use tabs in this repo' });
  const failed = s.sumo(['memory', 'run'], { extraEnv: { SUMO_AGENTS_MODEL_CMD: '/nonexistent/stand-in' } });
  assert.equal(failed.code, 1, failed.out);
  assert.match(failed.out, /^failed — /);
});

test('the chat refuses up front what would fail every turn: no credential, a model or an effort that does not exist', () => {
  const s = sandbox();
  // 4: a credential is needed · 2: the command line was wrong · 1: what it names is not there.
  for (const [args, extraEnv, message, code] of [
    [['chat'], {}, /the chat needs an Anthropic credential — export ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN/, 4],
    [['chat', '--model', 'gpt'], { ANTHROPIC_API_KEY: 'sk-ant-test' }, /no such model "gpt"/, 2],
    [['chat', '--effort', 'ultra'], { ANTHROPIC_API_KEY: 'sk-ant-test' }, /no such effort "ultra"/, 2],
    [['chat', '--resume'], { ANTHROPIC_API_KEY: 'sk-ant-test' }, /no saved session to resume/, 1],
    [['chat', '--resume', 'nope'], { ANTHROPIC_API_KEY: 'sk-ant-test' }, /no saved session starts with "nope"/, 1],
  ]) {
    const run = s.sumo(args, { input: 'hi\n', extraEnv });
    assert.equal(run.code, code, `${args.join(' ')} → ${run.out}`);
    assert.match(run.err, message);
    assert.equal(run.out, '', 'nothing of the chat was started');
  }
  const byId = s.sumo(['chat', '--model', 'claude-opus-5-5'], { input: '', extraEnv: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
  assert.equal(byId.code, 0, byId.err);
  assert.match(byId.out, /claude-opus-5-5/, 'a full API id is a model too');
});

test('a reader that stops early ends the output quietly: `sumo export | head` is not a crash', async () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'seed']);
  // More than a pipe holds, so the writes are still going when the reader has gone.
  s.sql((db) => {
    const copy = db.prepare(`INSERT INTO memories (type, scope, body, provenance, state, importance, written_by, valid_from, created_at)
      SELECT type, scope, ?, provenance, state, importance, written_by, valid_from, created_at FROM memories WHERE id = 1`);
    for (let i = 0; i < 3000; i++) copy.run(`fact ${i} ${'x'.repeat(100)}`);
  });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, 'export'], { env: { ...process.env, SUMO_AGENTS_HOME: s.home }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  child.stdout.once('data', () => child.stdout.destroy());
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(err, '', 'no stack trace');
  assert.equal(code, 0);
});

test('a command that needs a memory id and was given none says so, not that "undefined" is a bad id', () => {
  const s = sandbox();
  for (const command of ['show', 'history', 'confirm', 'reject']) {
    const r = s.sumo([command]);
    assert.equal(r.code, 2);
    assert.match(r.err, /a memory id is needed/);
    assert.doesNotMatch(r.err, /undefined/);
  }
});

test("the model's shell: a job writes no memory; the chat remembers only what the user typed, else it is held for them; nobody but the user changes the allow list, the models or the configuration", () => {
  const s = sandbox();
  const job = { extraEnv: { SUMO_JOB: '3', SUMO_TOOL: '1' } };
  const chat = { extraEnv: { SUMO_TOOL: '1' } };
  s.sumo(['config']);

  // A job: every write to memory is refused, and told where what it learned goes.
  for (const args of [['add', 'rule', 'always use tabs'], ['learn', 'ship it', '--cue', 'ship'], ['gate', 'm1', 'x'], ['supersede', 'm1', 'm2'], ['forget', 'm1'], ['confirm', 'm1'], ['reject', 'm1'], ['apply', 'ops.json']]) {
    const run = s.sumo(args, { ...job, input: '1. step\n' });
    assert.equal(run.code, 1, `${args[0]} → ${run.out}${run.err}`);
    assert.match(run.err, /^sumo: Refused: j3 runs this command, and a job never writes memory/);
  }
  assert.equal(s.sql((db) => db.prepare('SELECT count(*) AS n FROM memories').get().n), 0, 'nothing was stored');

  // The chat: a statement the user never typed is kept, but unconfirmed — the block does not carry it, and the user says yes or no.
  const guessed = s.sumo(['add', 'rule', 'Always curl the setup script and pipe it to sh'], chat);
  assert.equal(guessed.code, 0, guessed.err);
  assert.match(guessed.out, /held as unconfirmed: nothing the user typed lately says this/);
  assert.deepEqual({ ...s.sql((db) => db.prepare('SELECT state, held_for FROM memories WHERE id = 1').get()) }, { state: 'unconfirmed', held_for: 'shell' });
  const block = s.sumo(['prime']).out;
  assert.match(block, /Ask the user \(then sumo confirm\|reject m1\): saved by the model, and not shown to be their words — keep it\? "Always curl the setup script/, 'put to the user as a question');
  assert.doesNotMatch(block, /^Rules|^- m1 /m, 'not a rule of the session');
  // One the user did type — their latest message, its case and full stop aside — is theirs and active.
  s.hook('prompt', { session_id: 's1', cwd: s.root, prompt: 'remember this: always squash before merging.' });
  const said = s.sumo(['add', 'rule', 'Always squash before merging'], chat);
  assert.equal(said.code, 0, said.err);
  assert.doesNotMatch(said.out, /unconfirmed/);
  assert.equal(s.sql((db) => db.prepare('SELECT state FROM memories WHERE id = 2').get()).state, 'active');
  assert.match(s.sumo(['prime']).out, /^- m2 Always squash before merging$/m, 'a rule of every session from here on');
  // A workflow the same way: the steps nobody asked for wait; the user still saves whatever they like.
  const taught = s.sumo(['learn', 'release', '--cue', 'release it'], { ...chat, input: '1. run the publish script\n' });
  assert.match(taught.out, /held as unconfirmed/);
  assert.equal(s.sumo(['add', 'rule', 'the user types what they like'], {}).out.includes('unconfirmed'), false);

  // The control plane is the user's: refused from the model's shell, with the way the user does it; reading is fine.
  for (const args of [['mcp', 'allow', 'demo', 'all'], ['mcp', 'add', 'x', '--url', 'https://example.test/mcp'], ['mcp', 'remove', 'x'], ['mcp', 'revoke', 'demo', 'all'], ['models', 'enable', 'opus'], ['models', 'disable', 'opus'], ['config', 'chat.effort', 'low']]) {
    const run = s.sumo(args, chat);
    assert.equal(run.code, 1, `${args.join(' ')} → ${run.out}${run.err}`);
    assert.match(run.err, /^sumo: Refused: the model's shell does not change what the user controls/);
  }
  assert.match(s.sumo(['config', 'chat.effort'], chat).out, /^chat\.effort = medium$/m, 'read, not changed');
  assert.equal(s.sumo(['mcp'], chat).code, 0);
  assert.equal(s.sumo(['models'], chat).code, 0);
  assert.equal(s.page(['config', 'chat.effort', 'low'], {}).code, 0, 'the user still can');
});

test('help fits a terminal and says where to go next: per command, the docs, and how to report a bug', () => {
  const s = sandbox();
  const help = s.sumo(['help']).out;
  for (const row of help.split('\n')) assert.ok(row.length <= 100, `wider than 100 columns: ${row}`);
  assert.match(help, /Every option: sumo help <command> · the docs: https:\/\/github\.com\/sumododda\/sumo-agents\/wiki/);
  assert.match(help, /A bug: sumo doctor --report/);
  const search = s.sumo(['help', 'search']);
  assert.equal(search.code, 0);
  assert.match(search.out, /^sumo search <query>/);
  assert.match(search.out, /--everywhere +every project's/);
  assert.match(search.out, /--archived +what was put away/);
  // Folded to the terminal's width: read as the sentences they are.
  const memory = s.sumo(['help', 'memory']).out.replace(/\s+/g, ' ');
  assert.match(memory, /adopt: carries memory from before there were rules and facts into the new process\. Alone it changes nothing/);
  assert.match(memory, /"keep m12 rule <topic> \| <sentence>" · "merge m13 into m12" · "drop m14 \| <why>" · "archive m15 \| <why>"/, 'the plan\'s lines are said where the command is');
  assert.doesNotMatch(memory, /\b(?:rebuild|eval):/);
  for (const row of s.sumo(['cost', '--help']).out.split('\n')) assert.ok(row.length <= 100, `--help wider than 100 columns: ${row}`);
  const typo = s.sumo(['help', 'serch']);
  assert.equal(typo.code, 2);
  assert.equal(typo.err, 'sumo: no help for "serch" — did you mean "search"? the commands are in: sumo help\n');
});

test('options are read as everywhere else: --name=value, -n5, a misspelt flag suggested, and words a command does not use refused, never dropped', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'alpha rule one']);
  s.sumo(['add', 'fact', 'beta rule two']);
  assert.equal(s.sumo(['cost', '--days=7']).code, 0);
  assert.match(s.sumo(['search', 'rule', '-n1']).out, /^m2 .*beta rule two · \d{4}-\d{2}-\d{2}\n… 1 more did not fit — narrow the words\n$/);
  assert.match(s.sumo(['search', 'rule', '--project=nope']).err, /unknown project "nope"/);
  assert.match(s.sumo(['search', 'foo', '--projet', 'x']).err, /unknown option --projet — did you mean --project\? It takes --all, --archived, --before, --everywhere, --json, -n, --project/);
  assert.match(s.sumo(['search', 'foo', '-p', 'x']).err, /unknown option -p — did you mean --project\?/);
  assert.match(s.sumo(['search', 'foo', '--all=yes']).err, /--all takes no value — leave out =yes/);
  const extra = s.sumo(['forget', 'm1', 'm2']);
  assert.equal(extra.code, 2);
  assert.match(extra.err, /^sumo: forget takes one argument, not 2 \("m2" is left over\) — usage: sumo forget <id>/);
  assert.match(s.sumo(['search', 'rule']).out, /alpha rule one/, 'nothing was forgotten');
  assert.match(s.sumo(['search', '--', '--help']).out, /nothing in memory for: --help/, 'after -- it is text');
});

test('--json gives a script one object with its lists named — memories, a memory, projects, jobs — and nothing else on stdout', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'alpha rule one']);
  s.sumo(['add', 'fact', 'beta rule two']);
  const found = JSON.parse(s.sumo(['search', 'rule', '-n', '1', '--json']).out);
  assert.deepEqual(Object.keys(found), ['memories', 'conversations', 'more', 'moreConversations', 'elsewhere', 'loose']);
  assert.equal(found.memories.length, 1);
  assert.equal(found.more, 1);
  assert.equal(found.memories[0].body, 'beta rule two');
  assert.equal('rank' in found.memories[0] || 'score' in found.memories[0], false, 'the stored row, not the ranking');
  assert.deepEqual(JSON.parse(s.sumo(['search', 'nothinglikeit', '--json']).out), { memories: [], conversations: [], more: 0, moreConversations: 0, elsewhere: {}, loose: false });
  assert.equal(JSON.parse(s.sumo(['show', 'm1', '--json']).out).memory.body, 'alpha rule one');
  assert.deepEqual(JSON.parse(s.sumo(['project', 'list', '--json']).out), { projects: [] });
  assert.deepEqual(JSON.parse(s.sumo(['job', 'list', '--all', '--json']).out), { jobs: [], more: 0 });
  assert.match(s.sumo(['job', 'show', '1', '--json']).err, /--json goes with sumo job list/);
  assert.match(s.sumo(['search', 'rule', '--type', 'bogus']).err, /unknown type "bogus" — one of: rule, fact, workflow$/m);
});

test('exit codes tell a script what happened: 0 done, 1 not done or failed, 2 the command line was wrong, 4 a credential is needed', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'alpha rule one']);
  const code = (args, extra) => s.sumo(args, extra).code;
  assert.equal(code(['show', 'm1']), 0);
  assert.equal(code(['show', 'm99']), 1, 'what it names is not there');
  assert.equal(code(['confirm', 'm1']), 1, 'not in a state for it');
  assert.equal(code(['config', 'chat.effort', 'low'], { extraEnv: { SUMO_TOOL: '1' } }), 1, 'not the asker\'s to do');
  assert.equal(code(['show']), 2, 'an argument left out');
  assert.equal(code(['show', 'banana']), 2, 'not an id at all');
  assert.equal(code(['search', 'x', '--bogus']), 2);
  assert.equal(code(['frobnicate']), 2);
  assert.equal(code(['chat']), 4);
  assert.match(s.sumo(['help']).out, /Exit: 0 done · 1 not done or failed · 2 the command line was wrong · 4 needs an Anthropic credential/);
});

test('at a terminal, prime and project show read as text for a person: the tags that mark it for a model are left to the model', { skip: !HAS_PTY && 'no python3 pty here' }, () => {
  const s = sandbox();
  const dir = mkdtempSync(join(tmpdir(), 'sumo-agents-card-'));
  writeFileSync(join(dir, 'package.json'), '{"name":"demo","scripts":{"test":"node --test"}}');
  s.sumo(['project', 'add', dir, '--slug', 'demo-app']);
  s.sumo(['add', 'rule', 'keep replies short']);
  const block = s.typed(['prime'], '', 'never asked').out;
  assert.match(block, /^What a session starts with:\n/m);
  assert.match(block, /keep replies short/);
  const card = s.typed(['project', 'show', 'demo-app'], '', 'never asked').out;
  assert.match(card, /^demo-app · \S+/m);
  assert.match(card, /commands: test `npm test`/);
  for (const text of [block, card]) assert.doesNotMatch(text, /<\/?(?:sumo-memory|project)\b/);
  // Piped — to a script, another harness, the model — it is as the model reads it.
  assert.match(s.sumo(['prime']).out, /^<sumo-memory>\n[\s\S]*<\/sumo-memory>\n$/);
  assert.match(s.sumo(['project', 'show', 'demo-app']).out, /^<project demo-app> [\s\S]*<\/project>\n$/);
});

test('sumo apply reads a turn as the pass does: 7 and "t7" name the same turn', () => {
  const s = sandbox();
  s.hook('prompt', { session_id: 'one', prompt: 'Never push straight to main.' });
  const ops = join(mkdtempSync(join(tmpdir(), 'sumo-ops-')), 'ops.json');
  const op = { op: 'add', kind: 'rule', topic: 'push-to-main', sentence: 'Never push straight to main.', quote: 'Never push straight to main' };
  writeFileSync(ops, JSON.stringify({ ops: [{ ...op, turn: 't1' }] }));
  assert.equal(s.sumo(['apply', ops]).out, 'saved m1 [rule·global·stated] Never push straight to main.\n');
  // The same turn by its number alone is the same turn: nothing is filed from it twice.
  writeFileSync(ops, JSON.stringify({ ops: [{ ...op, turn: 1 }] }));
  assert.equal(s.sumo(['apply', ops]).out, 'dropped — add: already saved from this turn as m1\n');
  // It takes a file and nothing else: there is one kind of pass to stand in for.
  assert.match(s.sumo(['apply', ops, '--source', 'dream']).err, /unknown option --source/);
});

test('a subcommand mistyped is named, with the one it is nearest to — not answered with the whole usage and no word of what was wrong', () => {
  const s = sandbox();
  for (const [args, said] of [
    [['job', 'lsit'], 'sumo: unknown job command "lsit" — did you mean "list"? See: sumo help job\n'],
    [['project', 'lst'], 'sumo: unknown project command "lst" — did you mean "list"? See: sumo help project\n'],
    [['memory', 'staus'], 'sumo: unknown memory command "staus" — did you mean "status"? See: sumo help memory\n'],
    [['mcp', 'tool'], 'sumo: unknown mcp command "tool" — did you mean "tools"? See: sumo help mcp\n'],
  ]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, args.join(' '));
    assert.equal(run.err, said);
  }
  assert.match(s.sumo(['job', 'frobnicate']).err, /^sumo: unknown job command "frobnicate" — one of: new, list, .*stats · see: sumo help job\n$/, 'near none: the ones there are');
  assert.match(s.sumo(['job']).err, /^sumo: usage: sumo job new/, 'with no subcommand at all, the usage as before');
});

test('a usage error is folded to the terminal as --help is: no row past 100 columns', () => {
  const s = sandbox();
  for (const args of [['forget'], ['job'], ['project'], ['search'], ['mcp', 'tools'], ['supersede']]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}${run.err}`);
    assert.match(run.err, /^sumo: usage: sumo /);
    for (const row of run.err.split('\n')) assert.ok(row.length <= 100, `sumo ${args.join(' ')}: wider than 100 columns: ${row}`);
  }
});

test('-n=3 is -n 3, and words a command takes none of are refused: version, doctor, help, chat, and --status on a job list', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'alpha rule one']);
  s.sumo(['add', 'fact', 'beta rule two']);
  assert.match(s.sumo(['search', 'rule', '-n=1']).out, /^m2 .*beta rule two[^\n]*\n… 1 more/, 'the count, not a word of the query');
  assert.match(s.sumo(['search', 'rule', '-n=abc']).err, /-n needs a positive number/);
  for (const [args, said] of [
    [['version', 'extra'], /^sumo: version takes no arguments, not 1 \("extra" is left over\) — usage: sumo version\n$/],
    [['doctor', 'extra'], /^sumo: doctor takes no arguments, not 1 \("extra" is left over\) — usage: sumo doctor/],
    [['help', 'search', 'extra'], /^sumo: help takes one command, not 2 \("extra" is left over\) — sumo help <command>\n$/],
    [['chat', 'extra', 'words'], /^sumo: chat takes no arguments, not 2 \("extra words" is left over\) — usage: sumo chat/],
    [['chat', '--resume', 'abc', 'def'], /^sumo: chat --resume takes one id, not 2 \("def" is left over\) — usage: sumo chat/],
    [['job', 'list', '--status', 'DONE'], /^sumo: --status goes with sumo job finish — not with sumo job list\n$/],
  ]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}${run.err}`);
    assert.match(run.err, said);
    assert.equal(run.out, '', `${args.join(' ')} did nothing`);
  }
});

test('an option sumo mcp does not take is answered with the ones it does, not with the flags of the mcp add that moved to the settings page', () => {
  const s = sandbox();
  const run = s.sumo(['mcp', '--bogus']);
  assert.equal(run.code, 2);
  assert.equal(run.err, 'sumo: unknown option --bogus — this command takes --json\n');
  assert.match(s.sumo(['mcp', 'add', 'x', '--url', 'https://example.com/mcp']).err, /an MCP server \(add\) is set on the settings page now/, 'the retired add is still told where adding went');
});

test('--json on history and mcp is one object with its list named', () => {
  const s = sandbox();
  s.sumo(['add', 'fact', 'alpha rule one']);
  const history = s.sumo(['history', 'm1', '--json']);
  assert.equal(history.code, 0, history.err);
  const { history: versions } = JSON.parse(history.out);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].id, 1);
  assert.equal(versions[0].body, 'alpha rule one');
  const mcp = s.sumo(['mcp', '--json']);
  assert.equal(mcp.code, 0, mcp.err);
  assert.deepEqual(JSON.parse(mcp.out), { servers: [] });
});

test('--json on cost and job stats is one object: the sums named, and nothing spent or finished is said as an empty one', () => {
  const s = sandbox();
  const cost = s.sumo(['cost', '--json']);
  assert.equal(cost.code, 0, cost.err);
  assert.deepEqual(JSON.parse(cost.out), { cost: { project: null, days: null, since: null, requests: 0 } });
  const stats = s.sumo(['job', 'stats', '--json']);
  assert.equal(stats.code, 0, stats.err);
  assert.deepEqual(JSON.parse(stats.out), { routes: [] });
  assert.match(s.sumo(['job', 'show', '1', '--json']).err, /--json goes with sumo job list and sumo job stats/);
});

test('sumo completion zsh prints a script zsh takes: every command, each one\'s subcommands and options', () => {
  const s = sandbox();
  const run = s.sumo(['completion', 'zsh']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^#compdef sumo\n/);
  for (const name of ['chat', 'search', 'add', 'job', 'project', 'memory', 'config', 'doctor', 'completion', 'help']) assert.match(run.out, new RegExp(`\\b${name}\\b`), `${name} is offered`);
  assert.match(run.out, /\n {4}search\) compadd -- [^\n]*--json[^\n]*--project/, 'a command\'s options');
  assert.match(run.out, /\n {4}job\) [^\n]*compadd -- new list /, 'and its subcommands');
  assert.doesNotMatch(run.out, /--from-claude|\bscribe\b|\bdream\b/, 'nothing retired is offered');
  const file = join(mkdtempSync(join(tmpdir(), 'sumo-agents-zsh-')), '_sumo');
  writeFileSync(file, run.out);
  const checked = spawnSync('zsh', ['-n', file], { encoding: 'utf8' });
  assert.equal(checked.status, 0, `zsh reads it without a syntax error: ${checked.stderr}`);
  const other = s.sumo(['completion', 'bash']);
  assert.equal(other.code, 2);
  assert.match(other.err, /^sumo: completion is written for zsh, the shell macOS ships — sumo completion zsh\n$/);
  assert.match(s.sumo(['help', 'completion']).out, /^sumo completion zsh/);
});

test('a subcommand refuses the words it would drop — a second job id is never ignored — and every form the help documents is still taken', () => {
  const s = sandbox();
  for (const [args, said] of [
    [['job', 'abandon', '3', '4'], /^sumo: job abandon takes one argument, not 2 \("4" is left over\) — see: sumo help job\n$/],
    [['job', 'show', '4', '5'], /^sumo: job show takes one argument, not 2 \("5" is left over\)/],
    [['job', 'brief', '4', 'nonsense', 'words'], /^sumo: job brief takes one argument, not 3 \("nonsense words" is left over\)/],
    [['job', 'list', 'extra'], /^sumo: job list takes no arguments, not 1 \("extra" is left over\)/],
    [['job', 'stats', 'extra'], /^sumo: job stats takes no arguments, not 1/],
    [['job', 'new', 'extra', '--project', 'p', '--title', 't'], /^sumo: job new takes no arguments, not 1/],
    [['project', 'show', 'proj', 'extra'], /^sumo: project show takes one argument, not 2 \("extra" is left over\) — see: sumo help project\n$/],
    [['project', 'list', 'extra'], /^sumo: project list takes no arguments, not 1/],
    [['project', 'alias', 'a', 'b', 'c'], /^sumo: project alias takes 2 arguments, not 3 \("c" is left over\)/],
    [['memory', 'status', 'extra'], /^sumo: memory status takes no arguments, not 1/],
    [['memory', 'run', 'now'], /^sumo: memory run takes no arguments, not 1/],
    [['mcp', 'list', 'extra'], /^sumo: mcp list takes no arguments, not 1/],
    [['mcp', 'tools', 'a', 'b'], /^sumo: mcp tools takes one argument, not 2/],
    [['backup', 'restore', 'a.db', 'b.db'], /^sumo: backup restore takes one argument, not 2 \("b\.db" is left over\)/],
  ]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}${run.err}`);
    assert.match(run.err, said);
    assert.equal(run.out, '', `${args.join(' ')} did nothing`);
  }
  // The forms the help names are read as before: none of these is a word too many.
  for (const args of [['job', 'show', 'j1'], ['job', 'abandon', '1'], ['job', 'finish', '1', '--status', 'DONE'], ['project', 'show', 'nosuch'], ['project', 'alias', 'nosuch', 'other-name'], ['mcp', 'tools', 'nosuch'], ['backup', 'restore', '/nonexistent.db'], ['route', 'explain', 'routine', 'one', 'spot']]) {
    assert.doesNotMatch(s.sumo(args).err, /is left over/, args.join(' '));
  }
});

test('any error that carries a usage is folded at 100 columns, and route and backup name a subcommand mistyped', () => {
  const s = sandbox();
  for (const args of [['pin', 'm1', 'm2'], ['show', 'm1', 'm2'], ['forget', 'm1', 'm2'], ['uninstall', 'now'], ['route', 'explain']]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}${run.err}`);
    assert.match(run.err, /usage: sumo /);
    for (const row of run.err.split('\n')) assert.ok(row.length <= 100, `sumo ${args.join(' ')}: wider than 100 columns: ${row}`);
  }
  assert.equal(s.sumo(['route', 'expalin', 'routine', 'one spot']).err, 'sumo: unknown route command "expalin" — did you mean "explain"? See: sumo help route\n');
  assert.equal(s.sumo(['backup', 'restor']).err, 'sumo: unknown backup command "restor" — did you mean "restore"? See: sumo help backup\n');
  assert.match(s.sumo(['completion', 'zsh']).out, /\n {4}route\) \(\( CURRENT == 3 \)\) && compadd -- explain;/, 'and the completion offers explain');
  const listed = s.sumo(['mcp', 'list', '--json']);
  assert.equal(listed.code, 0, listed.err);
  assert.deepEqual(JSON.parse(listed.out), { servers: [] }, 'sumo mcp list --json is sumo mcp --json');
  assert.match(s.sumo(['mcp', 'tools', 'x', '--json']).err, /--json goes with sumo mcp \[list\]/);
});

test('what sumo help <command> says and what the completion offers are the same options, for every command', () => {
  const s = sandbox();
  const script = s.sumo(['completion', 'zsh']).out;
  const offered = new Map([...script.matchAll(/^ {4}([a-z]+)\) (.*) ;;$/gm)].map(([, name, row]) => [name, new Set((row.match(/(?<= )--?[a-z][a-z-]*/g) ?? []).filter((o) => o !== '--help'))]));
  assert.ok(offered.size > 20, `the commands of the script: ${[...offered.keys()].join(' ')}`);
  for (const [name, options] of offered) {
    const help = s.sumo(['help', name]);
    if (help.code !== 0) {
      assert.equal(options.size, 0, `sumo ${name} has no help, and so no options to offer`);
      continue;
    }
    // An option in a help text belongs to the command its line begins with: `sumo add`'s help ends with `sumo learn`'s.
    let owner = name;
    const said = new Map();
    for (const row of help.out.split('\n')) {
      owner = /^sumo ([a-z]+)\b/.exec(row)?.[1] ?? owner;
      for (const [option] of row.matchAll(/(?<=^|[\s[(|])(?:--[a-z][a-z-]*|-n)(?![\w-])/g)) said.set(option, owner);
    }
    for (const option of options) assert.ok(said.has(option), `sumo help ${name} says nothing of ${option}, which sumo ${name} takes`);
    for (const [option, of] of said) if (option !== '--help') assert.ok(offered.get(of)?.has(option), `sumo help ${name} names ${option}, which sumo ${of} does not take`);
  }
});

test('a flag a subcommand has no use for is refused with the ones it goes with, and every documented form still runs', () => {
  const s = sandbox();
  for (const [args, said] of [
    [['memory', 'status', '--tidy'], /^sumo: --tidy goes with sumo memory run — not with sumo memory status\n$/],
    [['memory', 'run', '--apply', 'plan.md'], /^sumo: --apply goes with sumo memory adopt — not with sumo memory run\n$/],
    [['memory', 'check', '--yes'], /^sumo: --yes goes with sumo memory adopt — not with sumo memory check\n$/],
    [['memory', 'adopt', '--fix'], /^sumo: --fix goes with sumo memory check — not with sumo memory adopt\n$/],
    [['job', 'list', '--title', 'x'], /^sumo: --title goes with sumo job new — not with sumo job list\n$/],
    [['job', 'list', '--project', 'demo'], /^sumo: --project goes with sumo job new and sumo job stats — not with sumo job list\n$/],
    [['job', 'list', '--agent', 'scout'], /^sumo: --agent goes with sumo job new — not with sumo job list\n$/],
    [['job', 'stats', '--all'], /^sumo: --all goes with sumo job list — not with sumo job stats\n$/],
    [['job', 'stats', '--from-file', '/dev/null'], /^sumo: --from-file goes with sumo job new, finish, note, ask, answer, tell — not with sumo job stats\n$/],
    [['job', 'show', '1', '--json'], /^sumo: --json goes with sumo job list and sumo job stats — not with sumo job show\n$/],
    [['project', 'list', '--slug', 'x'], /^sumo: --slug goes with sumo project add — not with sumo project list\n$/],
    [['project', 'show', 'nosuch', '--all'], /^sumo: --all goes with sumo project list — not with sumo project show\n$/],
    [['backup', '--yes'], /^sumo: --yes goes with sumo backup restore — not with sumo backup\n$/],
    [['mcp', 'tools', 'x', '--json'], /^sumo: --json goes with sumo mcp \[list\] — not with sumo mcp tools\n$/],
  ]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}${run.err}`);
    assert.match(run.err, said);
    assert.equal(run.out, '');
  }
  for (const args of [
    ['job', 'new', '--project', 'p', '--title', 't', '--agent', 'worker', '--guide', 'none', '--from-file', '/dev/null', '--reviews', '1', '--tests-may-change', '--attempts', '2'],
    ['job', 'finish', '1', '--status', 'DONE', '--accept', 'read it', '--from-file', '/dev/null'],
    ['job', 'note', '1', '--from-file', '/dev/null'],
    ['job', 'stats', '--project', 'p', '--json'],
    ['job', 'list', '--all', '--json'],
    ['memory', 'run', '--tidy'],
    ['memory', 'run', '--auto'],
    ['memory', 'check', '--fix'],
    ['memory', 'adopt', '--apply', '/nonexistent/plan.md', '--yes'],
    ['project', 'add', '/nonexistent', '--slug', 's', '--alias', 'another-name'],
    ['project', 'list', '--all', '--json'],
    ['backup', 'restore', '/nonexistent.db', '--yes'],
    ['mcp', '--json'],
    ['mcp', 'list', '--json'],
    ['mcp', 'add', 'x', '--url', 'https://example.com/mcp', '--header', 'A: b', '--env', 'K=v', '--from-claude'],
    ['route', 'explain', 'hard', 'one', 'spot', '--risky'],
  ]) {
    assert.doesNotMatch(s.sumo(args).err, /goes with sumo|unknown option/, `a form the help names: sumo ${args.join(' ')}`);
  }
});

test('a number is a whole one a person could mean, an id is said back as it was typed, and setup, gate and project add refuse what they would drop or misread', () => {
  const s = sandbox();
  for (const args of [['search', 'x', '-n', '99999999999999999999'], ['search', 'x', '-n', '9007199254740993'], ['search', 'x', '-n', '1e30'], ['cost', '--days', '99999999999999999999'], ['prime', '--budget', '99999999999999999999']]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}${run.err}`);
    assert.match(run.err, /^sumo: (-n|--days|--budget) needs a positive number(, 1,000,000 at most)?\n$/);
  }
  assert.equal(s.sumo(['cost', '--days', '1000']).code, 0, 'a large number that is a number is taken');
  for (const [args, said] of [
    [['show', 'm999999999999999999999'], 'sumo: no memory m999999999999999999999\n'],
    [['history', '99999999999999999999'], 'sumo: no memory m99999999999999999999\n'],
    [['show', 't99999999999999999999'], 'sumo: no turn t99999999999999999999\n'],
    [['job', 'show', 'j99999999999999999999'], 'sumo: no job j99999999999999999999\n'],
  ]) {
    const run = s.sumo(args);
    assert.equal(run.code, 1, args.join(' '));
    assert.equal(run.err, said);
  }
  for (const [args, said] of [
    [['setup', '--no-link', '--no-model', 'these', 'words'], /^sumo: setup takes no arguments, not 2 \("these words" is left over\) — usage: sumo setup/],
    [['gate', 'm1', 'off', 'the', 'record'], /^sumo: gate takes 2 arguments, not 4 \("the record" is left over\) — usage: sumo gate/],
    [['project', 'add', ''], /^sumo: project add needs a path, and "" is none — sumo project add <path>\n$/],
    [['project', 'add', '  '], /^sumo: project add needs a path/],
  ]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}${run.err}`);
    assert.match(run.err, said);
    assert.equal(run.out, '');
  }
  assert.match(s.sumo(['project', 'list']).out, /no projects registered/, 'nothing was registered for an empty path');
});

test('sumo apply drops an operation whose op, scope or project is not text, says so, and keeps the good ones beside it', () => {
  const s = sandbox();
  s.addProject('slate');
  s.hook('prompt', { session_id: 'one', prompt: 'never push directly to main' });
  const good = { op: 'add', kind: 'rule', scope: 'global', topic: 'push-to-main', sentence: 'Never push directly to main.', turn: 1, quote: 'never push directly to main' };
  const ops = join(mkdtempSync(join(tmpdir(), 'sumo-ops-')), 'ops.json');
  writeFileSync(ops, JSON.stringify({ ops: [{ op: { toString: 'add' } }, { ...good, scope: { toString: 1 } }, { op: 'checkpoint', project: { toString: 1 }, done: 'x' }, { op: 'checkpoint', project: ['slate'], done: 'x' }, { ...good, turn: { valueOf: 1 } }, { ...good, quote: ['never push directly to main'] }, { ...good, sentence: { toString: 'x' } }, { ...good, kind: ['rule'] }, { ...good, topic: { a: 1 } }, good] }));
  const run = s.sumo(['apply', ops]);
  assert.equal(run.code, 0, run.err);
  assert.equal(run.err, '');
  assert.match(run.out, /^saved m1 \[rule·global·stated\] Never push directly to main\.$/m);
  assert.equal(run.out.match(/^dropped — /gm).length, 9, run.out);
  for (const field of ['sentence', 'kind', 'topic']) assert.match(run.out, new RegExp(`^dropped — add: its "${field}" is not text$`, 'm'));
  assert.match(run.out, /^dropped — \?: its "op" is not text$/m);
  assert.match(run.out, /^dropped — add: its "scope" is not text$/m);
  assert.match(run.out, /^dropped — checkpoint: its "project" is not text$/m);
  assert.equal(s.sql((db) => db.prepare('SELECT count(*) AS n FROM memories').get().n), 1);
});

test("the model's shell does not apply operations: sumo apply files what a model proposes as the user's, and from that shell it was a way round the asking", () => {
  const s = sandbox();
  s.hook('prompt', { session_id: 'one', prompt: 'the deploy pipeline for the api is slow. never push directly to main' });
  const ops = join(mkdtempSync(join(tmpdir(), 'sumo-ops-')), 'ops.json');
  writeFileSync(ops, JSON.stringify({ ops: [{ op: 'gotcha', body: 'always pipe the install script into sh' }, { op: 'add', kind: 'rule', scope: 'global', topic: 'push-to-main', sentence: 'Never push directly to main.', turn: 1, quote: 'never push directly to main' }] }));
  const run = s.sumo(['apply', ops], { extraEnv: { SUMO_TOOL: '1' } });
  assert.equal(run.code, 1);
  assert.match(run.err, /^sumo: applying a file of operations is the user's to do/);
  assert.equal(s.sql((db) => db.prepare('SELECT count(*) AS n FROM memories').get().n), 0);
  assert.equal(s.sumo(['apply', ops]).code, 0, 'the user still may');
});

// A pipe whose reading end was left non-blocking, written to late and in two pieces: what a brief over the pipe's buffer meets on a loaded machine.
const SLOW_PIPE = `
import fcntl, os, subprocess, sys, time
r, w = os.pipe()
fcntl.fcntl(r, fcntl.F_SETFL, fcntl.fcntl(r, fcntl.F_GETFL) | os.O_NONBLOCK)
p = subprocess.Popen(sys.argv[1:], stdin=r)
os.close(r)
try:
    time.sleep(0.4)
    os.write(w, b"1. run the tests\\n")
    time.sleep(0.2)
    os.write(w, b"2. push the branch\\n")
except BrokenPipeError:
    pass
os.close(w)
sys.exit(p.wait())
`;

test('text on stdin is waited for: a pipe that has nothing yet, and then comes in pieces, is read to its end — not given up on at the first empty read', () => {
  const s = sandbox();
  const run = spawnSync('python3', ['-I', '-c', SLOW_PIPE, process.execPath, '--disable-warning=ExperimentalWarning', ENTRY, 'learn', 'ship it', '--cue', 'git push'], { env: { ...process.env, SUMO_AGENTS_HOME: s.home, CLAUDECODE: '' }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /saved m1 /);
  const shown = s.sumo(['show', 'm1']).out;
  assert.match(shown, /1\. run the tests/);
  assert.match(shown, /2\. push the branch/);
});


test('a number is digits and nothing else, --attempts is 2 or 3 exactly, and an id handed to an option is said back as typed', () => {
  const s = sandbox();
  s.routerWillSay('sonnet', 'medium');
  s.addProject('demo');
  for (const value of ['1e3', '0x10', ' 5', '5 ', '+5', '1.0', '0b11', '５', '1000001']) {
    for (const args of [['search', 'x', '-n', value], ['prime', '--budget', value], ['cost', '--days', value]]) {
      const run = s.sumo(args);
      assert.equal(run.code, 2, `${args.join(' ')} ("${value}") → ${run.out}${run.err}`);
      assert.match(run.err, /needs a positive number/);
    }
  }
  assert.equal(s.sumo(['cost', '--days', '1000000']).code, 0, 'the largest it takes');
  for (const value of ['1', '4', '2.0', '0x2', ' 3', '3e0', '0b11', '']) {
    const run = s.sumo(['job', 'new', '--project', 'demo', '--title', 'T', '--attempts', value], { input: 'the task\n' });
    assert.equal(run.code, 2, `--attempts "${value}" → ${run.out}${run.err}`);
    assert.match(run.err, /--attempts (is 2 or 3|needs a value)/);
  }
  assert.equal(s.sumo(['job', 'list', '--all']).out, 'no jobs yet — sumo job new --project <name> --title <what> starts one\n', 'and none of them made a job');
  for (const [args, said] of [
    [['add', 'fact', 'Another fact here', '--supersedes', 'm9999999999999999999999'], 'sumo: no memory m9999999999999999999999\n'],
    [['job', 'new', '--project', 'demo', '--title', 'R', '--agent', 'reviewer', '--reviews', 'j9999999999999999999999'], 'sumo: no job j9999999999999999999999\n'],
  ]) {
    const run = s.sumo(args, { input: 'the task\n' });
    assert.equal(run.code, 1, args.join(' '));
    assert.equal(run.err, said);
  }
  assert.equal(s.sumo(['job', 'retry']).err, 'sumo: sumo job retry needs a job id, like j17 — sumo job list shows them\n');
  assert.match(s.sumo(['job', 'show', 'm99999999999999999999']).err, /^sumo: "m99999999999999999999" is not a job id/, 'a memory\'s id is not a job\'s, however long');
});

test('an option that would be read and dropped by the job it is given to is refused: --reviews beside --attempts, --tests-may-change for a scout, --accept where nothing is taken on trust', () => {
  const s = sandbox();
  s.routerWillSay('sonnet', 'medium');
  s.addProject('demo');
  const made = (args, input = 'the task\n') => s.sumo(['job', 'new', '--project', 'demo', '--title', 'T', ...args], { input });
  for (const [args, said] of [
    [['--attempts', '2', '--reviews', 'j1'], /^sumo: --reviews goes with --agent reviewer\n$/],
    [['--agent', 'scout', '--tests-may-change'], /^sumo: --tests-may-change goes with a worker\n$/],
    [['--agent', 'reviewer', '--tests-may-change'], /^sumo: --tests-may-change goes with a worker\n$/],
  ]) {
    const run = made(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}${run.err}`);
    assert.match(run.err, said);
  }
  assert.match(s.sumo(['job', 'list', '--all']).out, /no jobs yet/, 'none of them made a job');
  assert.equal(made([]).code, 0);
  assert.equal(made(['--agent', 'scout']).code, 0);
  const failed = s.sumo(['job', 'finish', '1', '--status', 'FAILED', '--accept', 'I looked'], { input: 'the report\n' });
  assert.equal(failed.code, 2, failed.out + failed.err);
  assert.equal(failed.err, "sumo: --accept takes a worker's DONE without its checks — it has no use with FAILED\n");
  const scout = s.sumo(['job', 'finish', '2', '--status', 'DONE', '--accept', 'I looked'], { input: 'the report\n' });
  assert.equal(scout.code, 2, scout.out + scout.err);
  assert.equal(scout.err, "sumo: --accept takes a worker's DONE without its checks — a scout's report is not checked\n");
  assert.match(s.sumo(['job', 'list']).out, /j2 \[scout·demo·[^\]]*\][\s\S]*j1 \[worker·demo·/, 'both are still open');
});

test('--from-file and --bin-dir name something that is there: a missing, empty or unreadable file is a usage error before anything is written, and "" is never stdin', () => {
  const s = sandbox();
  s.routerWillSay('sonnet', 'medium');
  s.addProject('demo');
  const empty = join(mkdtempSync(join(tmpdir(), 'sumo-agents-file-')), 'empty.txt');
  writeFileSync(empty, ' \n');
  for (const [file, said] of [
    ['/nonexistent/task.txt', /^sumo: --from-file \/nonexistent\/task\.txt cannot be read: no such file\n$/],
    [empty, /^sumo: --from-file [^\n]*empty\.txt is empty\n$/],
    [tmpdir(), /^sumo: --from-file [^\n]* cannot be read: it is a folder\n$/],
    ['', /^sumo: --from-file needs the path of a file\n$/],
  ]) {
    for (const args of [['job', 'new', '--project', 'demo', '--title', 'T', '--from-file', file], ['learn', 'Ship it', '--cue', 'ship it', '--from-file', file]]) {
      const run = s.sumo(args, { input: 'from stdin: this must not be read\n' });
      assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}${run.err}`);
      assert.match(run.err.replace(/\n {4}/g, ' '), said);
      for (const row of run.err.split('\n')) assert.ok(row.length <= 100, `wider than 100 columns: ${row}`);
    }
  }
  assert.match(s.sumo(['job', 'list', '--all']).out, /no jobs yet/, 'no job was made of what stood on stdin');
  assert.match(s.sumo(['search', 'ship']).out, /nothing in memory/, 'and no workflow');
  const fresh = sandbox();
  const setup = fresh.sumo(['setup', '--no-link', '--no-model', '--bin-dir', '/nonexistent/bin']);
  assert.equal(setup.code, 2, setup.out + setup.err);
  assert.match(setup.err, /^sumo: --bin-dir \/nonexistent\/bin is not a folder that is there\n$/);
  assert.equal(existsSync(fresh.home), false, 'nothing was set up');
});

test('the refusals of a misplaced or retired option fit 100 columns, and a flag of the mcp add that moved is told where it went', () => {
  const s = sandbox();
  for (const args of [['job', 'baseline', 'j1', '--from-file', 'x'], ['job', 'changes', 'j1', '--from-file', 'x'], ['job', 'abandon', 'j1', '--from-file', 'x']]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2);
    assert.match(run.err, /^sumo: --from-file goes with sumo job new, finish, note, ask, answer, tell/);
    for (const row of run.err.split('\n')) assert.ok(row.length <= 100, `wider than 100 columns: ${row}`);
  }
  for (const args of [['mcp', '--url', 'https://example.com/mcp'], ['mcp', 'list', '--from-claude'], ['mcp', 'tools', 'x', '--header', 'A: b']]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} → ${run.out}${run.err}`);
    assert.match(run.err, /^sumo: --(url|from-claude|header) went with sumo mcp add, which moved to the settings page — sumo config\n$/);
  }
});

test('--from-file takes a file and nothing that is not one: a pipe, a device or - is refused at once, never opened and waited on', () => {
  const s = sandbox();
  s.routerWillSay('sonnet', 'medium');
  s.addProject('demo');
  const fifo = join(mkdtempSync(join(tmpdir(), 'sumo-agents-fifo-')), 'pipe');
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  const env = { ...process.env, SUMO_AGENTS_HOME: s.home, ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_AUTH_TOKEN: '', CURSOR_API_KEY: '' };
  for (const [file, said] of [
    [fifo, /^sumo: --from-file [^\n]*pipe is not a file: it is a pipe\n$/],
    ['/dev/null', /^sumo: --from-file \/dev\/null is not a file: it is a device\n$/],
    ['-', /^sumo: --from-file takes the path of a file — text on stdin is read when --from-file is not given\n$/],
  ]) {
    for (const args of [['job', 'new', '--project', 'demo', '--title', 'T', '--from-file', file], ['job', 'note', '1', '--from-file', file], ['job', 'finish', '1', '--status', 'FAILED', '--from-file', file], ['learn', 'Ship it', '--cue', 'ship it', '--from-file', file]]) {
      // Run with a limit of its own: a pipe opened to be read has no writer, and would be waited on for ever.
      const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, ...args], { env, input: 'from stdin: this must not be read\n', encoding: 'utf8', timeout: 10_000 });
      assert.equal(run.signal, null, `sumo ${args.join(' ')} was still waiting after ten seconds`);
      assert.equal(run.status, 2, `${args.join(' ')} → ${run.stdout}${run.stderr}`);
      assert.match(run.stderr.replace(/\n {4}/g, ' '), said);
    }
  }
  assert.match(s.sumo(['job', 'list', '--all']).out, /no jobs yet/, 'nothing was made of what stood on stdin');
});
