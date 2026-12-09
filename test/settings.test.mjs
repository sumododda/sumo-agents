// The settings page: every setting on one page, changed with the keys and saved as it changes — no file to edit, and no
// setting typed by name.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { modelStates, setModel } from '../src/catalog.mjs';
import { createChat } from '../src/chat.mjs';
import { getMeta, openDb, setMeta } from '../src/db.mjs';
import { addServer, readConfig, removeServer } from '../src/mcp.mjs';
import { REPO_ROOT } from '../src/paths.mjs';
import { claudeCodeServers, nameFrom, settingsPage } from '../src/settings.mjs';
import { runUi } from '../src/ui.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';
import { fakeTty } from './fixtures/fake-tty.mjs';
import { sandbox } from './helpers.mjs';

const NOW = '2026-11-18T12:00:00.000Z';
const ESC = '\x1b';
const DOWN = '\x1b[B';
const RIGHT = '\x1b[C';

/** The page as a terminal would show it, colours aside. */
const shown = (page, { columns = 100, rows = 60, plain = false } = {}) => page.lines({ columns, rows, plain }).map((l) => l.map(([t]) => t).join('')).join('\n');
const press = (page, ...keys) => keys.forEach((k) => page.key(k));
/** Down from the top until the row named is the one picked. */
function onRow(page, label) {
  press(page, ...Array(60).fill('up'));
  for (let i = 0; i < 60; i++) {
    if (new RegExp(`› ${label}\\s`).test(shown(page))) return;
    page.key('down');
  }
  assert.fail(`no row "${label}" on the page:\n${shown(page)}`);
}
const setting = (key) => {
  const db = openDb();
  try {
    return getMeta(db, `config.${key}`);
  } finally {
    db.close();
  }
};
/** What the page waits on — a server's tools — answered. */
const settle = () => new Promise((r) => setTimeout(r, 20));
const page = (options = {}) => settingsPage({ toolsOf: async () => ['search', 'get_issue'], claude: () => [], ...options });

test('every setting is on one page, and a change made with the arrow keys is saved at once, what it was and is now said under the frame', async () => {
  await withHome(freshHome(), {}, async () => {
    const p = page();
    const screen = shown(p);
    assert.match(screen, /^╭─ settings ─+╮$/m, 'one framed page');
    for (const row of ['Model', 'Effort', 'Spend notice', 'Notify', 'Screen', 'Smallest model', 'Budget', 'Time limit', 'Review', 'Advisor', 'Sorted by', 'Scorecard', 'Filed by', 'Sandbox', 'Network', 'New ones go in', 'Haiku', 'Fable', 'Discover', '\\+ add a server']) {
      assert.match(screen, new RegExp(`│ [› ] ${row}`), `${row} is on it`);
    }
    assert.match(screen, /↑↓ move · ←→ change · enter edit · ⌫ default · esc close/, 'and the keys, once');
    onRow(p, 'Effort');
    p.key('right');
    assert.equal(setting('chat.effort'), 'high', 'stored the moment it changed');
    assert.match(shown(p), /✓ saved · effort: medium → high/);
    onRow(p, 'Review');
    p.key('left');
    assert.equal(setting('jobs.review'), 'off', 'a choice goes round both ways');
    assert.match(shown(p), /✓ saved · review: risky → off · jobs from now on/, 'and says when it takes effect');
    p.key('escape');
    assert.equal(p.closed, true, 'Esc closes it');
    assert.deepEqual(p.summary(), ['effort medium → high', 'review risky → off'], 'what changed while it was open');
  });
});

test('a value the checks refuse is never stored: the reason stands in red, and the row stays open to put it right', async () => {
  await withHome(freshHome(), {}, async () => {
    const p = page();
    onRow(p, 'Budget');
    press(p, '2', '5', 'x', 'enter');
    assert.equal(setting('jobs.budget'), null, 'nothing stored');
    assert.match(shown(p), /✗ jobs\.budget needs a number of dollars/, 'the same check `config()` has always made');
    assert.match(shown(p), /Budget\s+25x/, 'what was typed is still there to fix');
    press(p, 'backspace', 'enter');
    assert.equal(setting('jobs.budget'), '25');
    assert.match(shown(p), /✓ saved · budget: \$10\.00 → \$25\.00/);
    press(p, 'left', 'left');
    assert.equal(setting('jobs.budget'), '23', '←→ step it by a dollar');
    onRow(p, 'New ones go in');
    press(p, 'enter', 'backspace', ...'/no/such/folder', 'enter');
    assert.equal(setting('projects.home'), null);
    assert.match(shown(p), /✗ \/no\/such\/folder is not a directory/);
    press(p, 'escape');
    assert.match(shown(p), /put back as it was/);
  });
});

test('turning the sandbox off asks first in its own frame, a wrong key says the keys, and only y turns it off', async () => {
  await withHome(freshHome(), {}, async () => {
    const p = page();
    onRow(p, 'Sandbox');
    p.key('left');
    assert.match(shown(p), /^╭─+╮\n│ ⚠ Turn the sandbox off\? +│/m, 'the question, framed');
    assert.equal(setting('shell.sandbox'), null, 'nothing yet');
    p.key('q');
    assert.match(shown(p), /y or n — y turn it off · n keep it on/, 'a wrong key explains the keys and does nothing');
    p.key('n');
    assert.equal(setting('shell.sandbox'), null, 'n keeps it on');
    assert.match(shown(p), /the sandbox stays on/);
    p.key('left');
    p.key('y');
    assert.equal(setting('shell.sandbox'), 'off');
    assert.match(shown(p), /! saved · sandbox off from the next chat — the model's shell can write anywhere you can/);
    p.key('backspace');
    assert.equal(setting('shell.sandbox'), 'on', 'back on, by its default, without a question');
  });
});

test('⌫ puts a setting back to its default, and a model something uses cannot be turned off under it', async () => {
  await withHome(freshHome(), {}, async () => {
    const p = page();
    onRow(p, 'Time limit');
    p.key('right');
    assert.equal(setting('jobs.minutes'), '75', '←→ step the minutes by 15');
    press(p, 'down', 'up');
    assert.match(shown(p), /default 60 min \(⌫\)/, 'a changed row says its default');
    p.key('backspace');
    assert.equal(setting('jobs.minutes'), '60');
    p.key('backspace');
    assert.match(shown(p), /already the default \(60 min\)/);
    onRow(p, 'Opus');
    p.key('left');
    assert.match(shown(p), /✗ opus is the chat's model — pick another there first/);
    const db = openDb();
    try {
      assert.equal(modelStates(db).opus.on, true, 'still on');
    } finally {
      db.close();
    }
    onRow(p, 'Fable');
    p.key('left');
    const after = openDb();
    try {
      assert.equal(modelStates(after).fable.on, false, 'one nothing uses goes off');
    } finally {
      after.close();
    }
    onRow(p, 'Model');
    p.key('right');
    assert.equal(setting('chat.model'), 'auto', 'the chat model steps over a model that is off: after opus, fable is skipped, round to auto');
  });
});

test('in the chat the page switches the chat it was opened in too, and says so', async () => {
  await withHome(freshHome(), {}, async () => {
    const routed = [];
    // As a chat's route answers: with nothing, the route it is on.
    const p = page({ live: { route: (to) => routed.push(to), current: () => ({ model: 'opus', effort: 'medium' }), servers: () => [], left: () => 'opus · medium   shop (main)' } });
    assert.match(shown(p), /^ {2}opus · medium {3}shop \(main\) +↑↓ move/m, 'the chat\'s status beside the keys');
    onRow(p, 'Effort');
    p.key('right');
    onRow(p, 'Model');
    p.key('left');
    assert.deepEqual(routed, ['opus high', 'sonnet'], 'the effort with the model the chat is on; the model alone, which keeps the effort');
    assert.match(shown(p), /✓ saved · model: opus → sonnet · this chat too/);
  });
});

test('a server is added by pasting its address and picking a login; a token typed in is refused, and never stored', async () => {
  await withHome(freshHome(), {}, async () => {
    const p = page();
    p.paste('https://mcp.linear.app/mcp');
    let screen = shown(p);
    assert.match(screen, /settings › add a server/, 'a paste with nothing being typed is a new server\'s address');
    assert.match(screen, /Command or address\s+https:\/\/mcp\.linear\.app\/mcp/);
    assert.match(screen, /Name\s+linear/, 'its name read from the address');
    press(p, 'down', 'down', 'right', 'right');
    assert.match(shown(p), /‹ a header ›/);
    press(p, 'down');
    p.paste('Authorization: Bearer lin_api_8f2kQ9xZ2mL4pR7tY1wE');
    press(p, 'down', 'enter');
    assert.match(shown(p), /✗ a token typed here would be stored — write \$\{NAME\} and keep the token in your shell/);
    assert.equal(readConfig().mcpServers.linear, undefined, 'nothing added');
    press(p, 'up', ...Array(60).fill('backspace'));
    p.paste('Authorization: Bearer ${LINEAR_TOKEN}');
    press(p, 'down', 'enter');
    assert.deepEqual(readConfig().mcpServers.linear, { url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${LINEAR_TOKEN}' } });
    await settle();
    screen = shown(p);
    assert.match(screen, /✓ linear: 2 tools, each asks first until you switch it here/);
    assert.match(screen, /› linear\s+http · all ask first/, 'back on the page, on the new server');
    assert.deepEqual(p.summary(), ['linear added']);
  });
});

test("a server's tools are switched one at a time or all at once, and removing it asks first", async () => {
  await withHome(freshHome(), {}, async () => {
    addServer('demo', { command: 'demo-server', args: [] });
    const p = page({ toolsOf: async () => ['echo', 'add'] });
    onRow(p, 'demo');
    p.key('enter');
    await settle();
    assert.match(shown(p), /settings › demo/);
    assert.match(shown(p), /› echo\s+○ asks first/);
    p.key('right');
    assert.deepEqual(readConfig().mcpServers.demo.allow, ['echo']);
    assert.match(shown(p), /✓ echo runs without asking/);
    p.key('a');
    assert.equal(readConfig().mcpServers.demo.allow, 'all', 'a: every tool, new ones too');
    assert.match(shown(p), /! every demo tool runs without asking — new ones it adds too/);
    p.key('space');
    assert.deepEqual(readConfig().mcpServers.demo.allow, ['add'], 'one taken off "all" leaves the others on');
    press(p, 'down', 'down', 'enter');
    assert.match(shown(p), /⚠ Remove demo\?/);
    p.key('y');
    assert.equal(readConfig().mcpServers.demo, undefined);
    assert.match(shown(p), /✓ demo removed/);
  });
});

test("servers Claude Code knows are brought in with its login; one whose file holds a token is listed but cannot be", async () => {
  await withHome(freshHome(), {}, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sumo-claude-'));
    writeFileSync(
      join(dir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          sentry: { type: 'http', url: 'https://mcp.sentry.dev/mcp' },
          github: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' } },
          leaky: { type: 'http', url: 'https://x.example.com/mcp', headers: { Authorization: 'Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz' } },
        },
        projects: { '/work/here': { mcpServers: { local: { type: 'stdio', command: 'node', args: ['server.js'] } } } },
      }),
    );
    const found = claudeCodeServers('/work/here', { CLAUDE_CONFIG_DIR: dir });
    assert.deepEqual(found.map((c) => c.name), ['sentry', 'github', 'leaky', 'local'], "Claude Code's own and this project's");
    assert.deepEqual(found[0].spec, { url: 'https://mcp.sentry.dev/mcp', token: 'claude-code' }, 'an address with no header borrows its login');
    assert.deepEqual(found[1].spec, { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' } });
    assert.match(found[2].why, /holds a token/);
    assert.deepEqual(claudeCodeServers('/work/here', { CLAUDE_CONFIG_DIR: join(dir, 'none') }), [], 'no file is no servers');

    const p = page({ claude: () => found });
    onRow(p, '\\+ add a server');
    p.key('enter');
    assert.match(shown(p), /Or bring one in from Claude Code/);
    press(p, ...Array(4).fill('down'), 'space', 'down', 'down', 'space');
    assert.match(shown(p), /✗ its header holds a token in Claude Code's file/, 'refused, with why');
    press(p, 'down', 'down', 'enter');
    assert.deepEqual(Object.keys(readConfig().mcpServers), ['sentry']);
    assert.match(shown(p), /✓ brought in from Claude Code: sentry/);
  });
});

test("a server's name is read from what was pasted: the address's host, or the command's package", () => {
  assert.equal(nameFrom('https://mcp.linear.app/mcp'), 'linear');
  assert.equal(nameFrom('https://mcp.slack.com/mcp'), 'slack');
  assert.equal(nameFrom('npx -y @modelcontextprotocol/server-github'), 'github');
  assert.equal(nameFrom('npx -y @azure-devops/mcp myorg'), 'azure-devops');
  assert.equal(nameFrom('uvx mcp-server-fetch@1.2.0'), 'server-fetch');
  assert.equal(nameFrom(''), '');
});

test('the page fits any window: rows are cut, never wrapped, and a page taller than the window scrolls with the picked row in view', async () => {
  await withHome(freshHome(), {}, async () => {
    const p = page();
    for (const columns of [60, 80, 120]) {
      const lines = shown(p, { columns, rows: 18 }).split('\n');
      assert.ok(lines.every((l) => [...l].length <= columns), `every row inside ${columns} columns`);
      assert.ok(lines.length <= 18, 'and inside the window');
    }
    assert.match(shown(p, { rows: 18 }), /↓ \d+ more/);
    press(p, ...Array(40).fill('down'));
    const bottom = shown(p, { rows: 18 });
    assert.match(bottom, /› \+ add a server/, 'the last row, brought into view');
    assert.match(bottom, /↑ \d+ more/);
    assert.doesNotMatch(shown(p, { columns: 60 }), /auto · haiku/, 'a narrow window drops the list of choices first');
  });
});

test('plain, for a screen reader: no frame, the pick marked with >, values in words', async () => {
  await withHome(freshHome(), {}, async () => {
    const screen = shown(page(), { plain: true });
    assert.doesNotMatch(screen, /[╭│╰●○‹›]/);
    assert.match(screen, /^settings\nChat:\n> Model +<opus>/m);
    assert.match(screen, /Notify +on/);
  });
});

test('/config in the chat opens the page in the box\'s place, Esc gives the box back, and one line says what changed', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    const events = new EventEmitter();
    const session = createChat(db, { model: 'opus', effort: 'medium', cwd: tmpdir(), send: async () => assert.fail('no model is asked'), out: (t) => events.emit('text', t), watch: (e) => events.emit(e.type, e), now: () => NOW });
    const tty = fakeTty({ columns: 100, rows: 40 });
    const ui = runUi({ session, events, stdin: tty.stdin, stdout: tty.stdout, messages: ['Working'], cwd: '/work/here', debug: true });
    const shows = async (pattern, what) => {
      for (let i = 0; i < 300; i++) {
        if (pattern.test(tty.screen())) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(`the screen never showed ${what}:\n${tty.screen()}`);
    };
    try {
      await shows(/opus · medium/, 'the status row');
      await tty.type('/config', '\r');
      await shows(/╭─ settings ─+╮/, 'the page');
      assert.doesNotMatch(tty.screen(), /│ > /, 'no box to type in while it is open');
      assert.match(tty.screen(), /opus · medium {3}\S+ +↑↓ move/, "the chat's route beside the page's keys");
      await tty.type(DOWN, RIGHT);
      await shows(/✓ saved · effort: medium → high · this chat too/, 'the change saved');
      assert.equal(setting('chat.effort'), 'high');
      assert.equal(session.effort, 'high', 'and this chat switched');
      await tty.type(ESC);
      await shows(/settings: effort medium → high/, 'what changed, said once');
      assert.match(tty.screen(), /╭─+╮\n│ > /, 'the box is back');
      assert.doesNotMatch(tty.screen(), /╭─ settings/);
    } finally {
      tty.type('/exit', '\r');
      await ui.waitUntilExit().catch(() => {});
      db.close();
    }
  });
});

test('sumo config without a terminal prints the settings, --json as one object; a setting set by name is refused, and points at the page', () => {
  const s = sandbox();
  const listed = s.sumo(['config']);
  assert.equal(listed.code, 0);
  assert.match(listed.out, /^chat\.budget = 5\nchat\.effort = medium\n/);
  const json = JSON.parse(s.sumo(['config', '--json']).out);
  assert.equal(json.settings['jobs.review'], 'risky');
  assert.equal(s.sumo(['config', 'jobs.review']).out, 'jobs.review = risky\n', 'one by name, read');
  for (const [args, what] of [
    [['config', 'jobs.review', 'all'], /jobs\.review is set on the settings page now — sumo config at a terminal, or \/config in the chat/],
    [['models', 'enable', 'fable'], /which models are on \(enable\) is set on the settings page now/],
    [['models', 'discover'], /is set on the settings page now/],
    [['mcp', 'add', 'x', '--url', 'https://x.example.com/mcp'], /an MCP server \(add\) is set on the settings page now/],
    [['mcp', 'allow', 'x', 'all'], /an MCP server \(allow\) is set on the settings page now/],
    [['setup', '--no-link', '--model-source', 'https://example.com'], /--model-source is no longer taken: Sumo has no local model now/],
  ]) {
    const run = s.sumo(args);
    assert.equal(run.code, 2, `${args.join(' ')} is a command line that is no longer right`);
    assert.match(run.err, what);
  }
  assert.equal(s.sumo(['config']).out, listed.out, 'nothing was changed by any of them');
  const fromShell = s.sumo(['config', 'jobs.review', 'all'], { extraEnv: { SUMO_TOOL: '1' } });
  assert.match(fromShell.err, /the model's shell does not change what the user controls/);
});

test('a change on the page moves only what it changes in the chat it was opened in: a model picked there with /model stays when the effort changes', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    try {
      const session = createChat(db, { model: 'opus', effort: 'medium', cwd: tmpdir(), send: async () => assert.fail('no model is asked'), out: () => {}, watch: () => {}, now: () => NOW });
      session.start('startup');
      session.route('sonnet low');
      const p = page({ live: { route: (to) => session.route(to), current: () => ({ model: session.model, effort: session.effort }), servers: () => [], left: () => '' } });
      onRow(p, 'Effort');
      p.key('right');
      assert.equal(session.route(''), 'sonnet/high', 'the effort changed; the model picked with /model stayed');
      assert.equal(setting('chat.effort'), 'high');
      onRow(p, 'Model');
      p.key('right');
      assert.equal(session.route(''), 'fable/high', 'the model changed; the effort stayed');
      session.route('auto');
      onRow(p, 'Effort');
      p.key('right');
      assert.equal(session.route(''), 'auto', 'a chat on auto stays there: the router picks its effort each turn');
      assert.match(shown(p), /✓ saved · effort: high → xhigh · this chat is on auto, which picks the effort each turn/);
    } finally {
      db.close();
    }
  });
});

test("a server's allow list changed elsewhere while its tools are open is said, never a crash", async () => {
  await withHome(freshHome(), {}, async () => {
    addServer('demo', { command: 'demo-server', args: [] });
    const p = page({ toolsOf: async () => ['echo'] });
    onRow(p, 'demo');
    p.key('enter');
    await settle();
    // Another sumo, or the page in another terminal, takes it away.
    removeServer('demo');
    p.key('right');
    assert.match(shown(p), /✗ no MCP server called demo/);
    p.key('a');
    assert.match(shown(p), /✗ no MCP server called demo/);
    assert.equal(p.closed, false, 'the page is still there to go back from');
  });
});

test('a variable that is no token is taken as it is, from the page and from Claude Code; one that is a token is refused', async () => {
  await withHome(freshHome(), {}, async () => {
    const p = page();
    p.paste('npx -y some-server');
    press(p, 'down', 'down', 'right', 'down');
    p.paste('LOG_LEVEL=info');
    press(p, 'down', 'enter');
    assert.deepEqual(readConfig().mcpServers.some, { command: 'npx', args: ['-y', 'some-server'], env: { LOG_LEVEL: 'info' } });
    const q = page();
    q.paste('npx -y other-server');
    press(q, 'down', 'down', 'right', 'down');
    q.paste(`GITHUB_TOKEN=ghp_${'a'.repeat(36)}`);
    press(q, 'down', 'enter');
    assert.match(shown(q), /✗ a token typed here would be stored/);
    assert.equal(readConfig().mcpServers.other, undefined);
    const dir = mkdtempSync(join(tmpdir(), 'sumo-claude-'));
    writeFileSync(join(dir, '.claude.json'), JSON.stringify({ mcpServers: { plain: { command: 'node', args: ['s.js'], env: { LOG_LEVEL: 'info' } }, leaky: { command: 'node', args: ['s.js'], env: { GITHUB_TOKEN: `ghp_${'a'.repeat(36)}` } } } }));
    const [plain, leaky] = claudeCodeServers('/work/here', { CLAUDE_CONFIG_DIR: dir });
    assert.equal(plain.why, null, 'a log level is no token');
    assert.match(leaky.why, /its environment holds a token/);
  });
});

test('under NO_COLOR the cursor in a field is still drawn: reverse video is not colour', () => {
  const home = freshHome();
  const script = `import { render } from 'ink';
import { createElement as h } from 'react';
import { EventEmitter } from 'node:events';
import { settingsPage, SettingsView } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'src', 'settings.mjs')).href)};
const p = settingsPage({ claude: () => [] });
p.paste('npx -y thing');
let out = '';
const stdout = Object.assign(new EventEmitter(), { columns: 80, rows: 30, isTTY: true, write: (s, cb) => { out += s; if (typeof cb === 'function') cb(); return true; } });
render(h(SettingsView, { page: p, columns: 80, rows: 30 }), { stdout, interactive: false, patchConsole: false }).unmount();
process.stdout.write(JSON.stringify(out));`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, SUMO_AGENTS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' } });
  const drawn = JSON.parse(run.stdout || '""');
  assert.match(drawn, /npx -y thing/, run.stderr);
  assert.ok(drawn.includes('\x1b[7m \x1b[27m'), 'the cursor after what was typed, in reverse video');
  assert.doesNotMatch(drawn, /\x1b\[3\dm/, 'and no colour');
});

test('tab completes a folder even when a link that leads nowhere starts the same way', async () => {
  await withHome(freshHome(), {}, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sumo-complete-')));
    mkdirSync(join(dir, 'projects'));
    symlinkSync(join(dir, 'nowhere'), join(dir, 'proj-old'));
    const p = page();
    onRow(p, 'New ones go in');
    p.key('enter');
    p.key('backspace');
    p.paste(`${dir}/pro`);
    p.key('tab');
    assert.match(shown(p, { columns: 200 }), new RegExp(`New ones go in\\s+${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/projects/`));
  });
});

test('the smallest model a job may run on is any model a job runs on: → reaches composer when it is on', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    setModel(db, 'composer', true);
    db.close();
    const p = page();
    onRow(p, 'Smallest model');
    p.key('right');
    assert.equal(setting('jobs.floor'), 'composer');
    assert.match(shown(p), /✓ saved · smallest model: haiku → composer/);
  });
});

test("the model that sorts for routing and the one that files memory are picked from the models that are on: cheapest until one is picked, Cursor's shown and passed over with why", async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    setModel(db, 'composer', true);
    setModel(db, 'fable', false);
    db.close();
    const p = page();
    onRow(p, 'Sorted by');
    assert.match(shown(p), /› Sorted by\s+‹ cheapest ›\s+cheapest · haiku · composer \(Cursor\) · sonnet · opus\s+│/, 'every model that is on, the one that cannot take the question marked with why');
    assert.match(shown(p).replace(/\s+/g, ' '), /the model that sorts a job or a turn on auto — its kind, its size, whether it is risky — before a route is picked — cheapest: the cheapest that is on, haiku now · Cursor's cannot be picked: they hold an answer to no schema/);
    p.key('right');
    assert.equal(setting('route.model'), 'haiku');
    p.key('right');
    assert.equal(setting('route.model'), 'sonnet', "→ steps over Cursor's model");
    assert.match(shown(p), /✓ saved · sorted by: haiku → sonnet · from the next job or turn on auto/);
    press(p, 'down', 'up');
    assert.match(shown(p).replace(/\s+/g, ' '), /default cheapest \(⌫\) · the model that sorts .* — cheapest: the cheapest that is on, haiku now/, 'the hint says which model cheapest would be, not the one picked');
    onRow(p, 'Sonnet');
    p.key('left');
    assert.match(shown(p), /✗ sonnet is the model that sorts work for routing — pick another there first/);
    onRow(p, 'Sorted by');
    p.key('backspace');
    assert.equal(setting('route.model'), 'cheapest', '⌫ puts it back: no model picked');

    onRow(p, 'Filed by');
    assert.match(shown(p), /› Filed by\s+‹ cheapest ›\s+cheapest · haiku · composer \(Cursor\) · sonnet · opus · off\s+│/);
    p.key('left');
    assert.equal(setting('memory.model'), 'off', 'memory can also be filed by nothing');
    p.key('left');
    assert.equal(setting('memory.model'), 'opus');
    onRow(p, 'Scorecard');
    p.key('right');
    assert.equal(setting('route.scorecard'), 'off');
    assert.match(shown(p), /✓ saved · scorecard: on → off · from the next chat/);
    p.key('escape');
    assert.deepEqual(p.summary(), ['scorecard on → off', 'filed by cheapest → opus']);
  });
});

test('a model that is on and not known to hold an answer to a schema is shown among the choices and passed over, with why', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    setMeta(db, 'models.listed', JSON.stringify({ claude: [{ id: 'claude-opus-4-6', label: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high', 'max'] }, { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', efforts: ['low', 'medium', 'high', 'max'], schema: true }], cursor: [] }));
    for (const m of ['claude-opus-4-6', 'claude-opus-4-8']) setModel(db, m, true);
    for (const m of ['sonnet', 'opus', 'fable']) setModel(db, m, false);
    db.close();
    const p = page();
    onRow(p, 'Sorted by');
    assert.match(shown(p, { columns: 140 }), /› Sorted by\s+‹ cheapest ›\s+cheapest · haiku · claude-opus-4-8 · claude-opus-4-6 \(no schema\)\s+│/);
    press(p, 'right', 'right');
    assert.equal(setting('route.model'), 'claude-opus-4-8');
    p.key('right');
    assert.equal(setting('route.model'), 'cheapest', '→ steps over the one that cannot take the question, round to the start');
  });
});

test('a pick an older sumo stored, or one switched off since, shows as cheapest on the page', async () => {
  await withHome(freshHome(), {}, async () => {
    const db = openDb();
    setMeta(db, 'config.memory.model', 'local');
    setMeta(db, 'config.route.model', 'fable');
    setModel(db, 'fable', false);
    db.close();
    const p = page();
    assert.match(shown(p), /Sorted by\s+‹ cheapest ›/);
    assert.match(shown(p), /Filed by\s+‹ cheapest ›/);
    assert.doesNotMatch(shown(p), /local|Local/, 'nothing of the local model is on the page');
  });
});

test('opened from a chat that /model moved, the page says which model and effort that chat is on, beside the ones saved', async () => {
  await withHome(freshHome(), {}, async () => {
    const p = page({ live: { route: () => {}, current: () => ({ model: 'haiku', effort: 'low' }), servers: () => [], left: () => '' } });
    onRow(p, 'Model');
    assert.match(shown(p), /│ › Model +‹ opus ›/, 'the row is the saved one');
    assert.match(shown(p), /\n {2}this chat is on haiku, by \/model · the model chats run on/, `and the chat's own is said under the frame:\n${shown(p)}`);
    onRow(p, 'Effort');
    assert.match(shown(p), /\n {2}this chat is on low, by \/model · how much the model thinks/, shown(p));
    onRow(p, 'Notify');
    assert.doesNotMatch(shown(p), /this chat is on/, 'said of the two rows /model moves, no other');
    // A chat on what is saved has nothing to add.
    const same = page({ live: { route: () => {}, current: () => ({ model: 'opus', effort: 'medium' }), servers: () => [], left: () => '' } });
    onRow(same, 'Model');
    assert.doesNotMatch(shown(same), /this chat is on/);
  });
});

test('in a narrow window a hint goes on under itself instead of losing its end, and the keys keep the one that closes the page', async () => {
  await withHome(freshHome(), {}, async () => {
    const p = page();
    onRow(p, 'Spend notice');
    const at80 = shown(p, { columns: 80 });
    assert.match(at80, /\n {2}what a chat may cost before the screen says so, once — ←→ by \$1 or type it, 0\n {2}for never\n/, `the hint whole, on two rows:\n${at80}`);
    for (const row of at80.split('\n')) assert.ok([...row].length <= 80, `inside the window: ${row}`);
    const at40 = shown(p, { columns: 40 }).split('\n');
    assert.match(at40.at(-1), /^ {2}↑↓ move · ←→ change · esc close$/, `the keys there is room for, and how to leave:\n${at40.join('\n')}`);
    assert.match(shown(p, { columns: 100 }), /↑↓ move · ←→ change · enter edit · ⌫ default · esc close/, 'all of them where they fit');
  });
});

test('at 40 columns a hint takes the rows it needs: nothing of it is cut, and the page gives up rows of its own to stay inside the window', async () => {
  await withHome(freshHome(), {}, async () => {
    const p = page({ live: { route: () => {}, current: () => ({ model: 'sonnet', effort: 'medium' }), servers: () => [], left: () => '' } });
    for (const row of ['Model', 'Spend notice', 'Review', 'Sandbox']) {
      onRow(p, row);
      const screen = shown(p, { columns: 40, rows: 20 });
      const foot = screen.slice(screen.lastIndexOf('╯') + 2);
      assert.doesNotMatch(foot, /…/, `${row}: the hint whole:\n${screen}`);
      assert.ok(screen.split('\n').length <= 20, `${row}: inside twenty rows:\n${screen}`);
      for (const line of screen.split('\n')) assert.ok([...line].length <= 40, `${row}: inside the window: ${line}`);
    }
    onRow(p, 'Spend notice');
    assert.match(shown(p, { columns: 40, rows: 20 }), /\n {2}what a chat may cost before the screen\n {2}says so, once — ←→ by \$1 or type it, 0\n {2}for never\n/);
  });
});
