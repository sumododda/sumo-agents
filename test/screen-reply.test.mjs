// A reply as it reads on the chat screen: where its lists, quotes and tables stand, the one blank row between its
// blocks, and what a block still arriving shows.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChat } from '../src/chat.mjs';
import { openDb } from '../src/db.mjs';
import { visible } from '../src/tty.mjs';
import { runUi } from '../src/ui.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';
import { fakeTty } from './fixtures/fake-tty.mjs';

const ENTER = '\r';

/**
 * A chat on a fake terminal in the middle of a turn, its model held until the test is done: `says` streams text at the
 * screen as the model would, and `reply` is the rows the reply has on the screen so far — from under the user's words
 * to the working line, the rows of the reply still arriving among them.
 */
async function replying({ columns = 80, plain = false } = {}, body) {
  await withHome(freshHome(), { SUMO_AGENTS_SPAWN_LOG: join(mkdtempSync(join(tmpdir(), 'sumo-agents-spawn-')), 'spawned.log') }, async () => {
    const db = openDb();
    let open;
    const held = new Promise((r) => (open = r));
    const send = async () => {
      await held;
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 2 }, model: 'claude-opus-5-5' };
    };
    const events = new EventEmitter();
    const cwd = mkdtempSync(join(tmpdir(), 'sumo-agents-screen-'));
    const session = createChat(db, { model: 'opus', effort: 'high', cwd, send, out: (t) => events.emit('text', t), watch: (e) => events.emit(e.type, e) });
    const tty = fakeTty({ columns, rows: 100 });
    const ui = runUi({ session, events, stdin: tty.stdin, stdout: tty.stdout, messages: ['Working'], cwd, logo: [], debug: true, plain });
    const shows = async (pattern, what) => {
      for (let i = 0; i < 300; i++) {
        if (pattern.test(tty.screen())) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(`the screen never showed ${what}:\n${tty.screen()}`);
    };
    const reply = () => {
      const rows = tty.screen().split('\n').map((row) => row.trimEnd());
      const from = rows.findIndex((row) => /^[┃>] go$/.test(row)) + 2;
      const to = rows.findIndex((row, i) => i >= from && /Working…/.test(row));
      const said = rows.slice(from, to);
      while (said.length > 0 && !said.at(-1)) said.pop();
      return said;
    };
    /** Text streamed at the screen, and the reply's rows once its last words are on it. */
    const says = async (text, last = text.trim().split(/\s+/).at(-1)) => {
      events.emit('text', text);
      await shows(new RegExp(last.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `"${last}"`);
      return reply();
    };
    try {
      await shows(/opus · high/, 'the footer');
      await tty.type('go', ENTER);
      await shows(/Working…/, 'the working line');
      await body({ tty, events, says, reply, shows });
    } finally {
      open();
      await tty.type('\x04');
      ui.unmount();
      db.close();
    }
  });
}

test('a list stands at the reply\'s margin, its marker under the paragraph\'s first letter: an item that wraps goes on under its words, a nested one two columns in, a numbered one under its words whatever its number', async () => {
  await replying({}, async ({ says }) => {
    const rows = await says(
      'What changed:\n\n- First item.\n- Second item is long enough that it has to wrap onto a second row at eighty columns, so it hangs.\n  - A nested item.\n\n9. Nine\n10. Ten is long enough that it has to wrap onto a second row at eighty columns, so the tenth hangs.\n\n- [ ] to do\n- [x] done\n\nEnd.\n',
    );
    assert.deepEqual(rows, [
      '⏺ What changed:',
      '',
      '  • First item.',
      '  • Second item is long enough that it has to wrap onto a second row at eighty',
      '    columns, so it hangs.',
      '    • A nested item.',
      '',
      '  9. Nine',
      '  10. Ten is long enough that it has to wrap onto a second row at eighty',
      '      columns, so the tenth hangs.',
      '',
      '  ☐ to do',
      '  ☑ done',
      '',
      '  End.',
    ]);
  });
});

test('a list written with a blank line between its items is drawn close, as one list; a paragraph that belongs to an item keeps the row over it and under it', async () => {
  await replying({}, async ({ says }) => {
    assert.deepEqual(await says('- Loose one.\n\n- Loose two.\n\n\n- Loose three.\n\nAfter.\n'), ['⏺ • Loose one.', '  • Loose two.', '  • Loose three.', '', '  After.']);
  });
  await replying({}, async ({ says }) => {
    assert.deepEqual(await says('1. First.\n\n   More about the first.\n\n2. Second.\n'), ['⏺ 1. First.', '', '     More about the first.', '', '  2. Second.']);
  });
});

test('a heading, a code block, a table and a rule each have one blank row over and under them, written so or not — and never two, however many the reply left', async () => {
  await replying({}, async ({ says }) => {
    const rows = await says('Lead-in:\n- An item under its lead-in.\n## A heading\nUnder the heading.\n```sh\nnpm test\n```\nUnder the code.\n| Key | Value |\n|-----|-------|\n| a | 1 |\nUnder the table.\n---\nUnder the rule.\n\n\n\nThree blank lines up.\n');
    assert.deepEqual(rows, [
      '⏺ Lead-in:',
      '  • An item under its lead-in.',
      '',
      '  A heading',
      '',
      '  Under the heading.',
      '',
      'npm test',
      '',
      '  Under the code.',
      '',
      '  ┌─────┬───────┐',
      '  │ Key │ Value │',
      '  ├─────┼───────┤',
      '  │ a   │ 1     │',
      '  └─────┴───────┘',
      '',
      '  Under the table.',
      '',
      '  ────────────────────────────────────────',
      '',
      '  Under the rule.',
      '',
      '  Three blank lines up.',
    ]);
  });
});

test('a reply that opens on blank lines opens on its words, the mark beside them; two code blocks one after the other stand a row apart, and a blank line inside one is a line of it', async () => {
  await replying({}, async ({ says }) => {
    assert.deepEqual(await says('\n\nWords first.\n```\na\n\nb\n```\n```\nc\n```\nEnd.\n'), ['⏺ Words first.', '', 'a', '', 'b', '', 'c', '', '  End.']);
  });
});

test('a quote\'s bar stands at the margin, on every row the quote wraps to, and at its own indent inside a list item', async () => {
  await replying({}, async ({ says }) => {
    const rows = await says('> A quoted remark that is long enough to wrap onto a second row at eighty columns, to show its bar.\n\n- An item.\n  > Quoted in it.\n\nEnd.\n');
    assert.deepEqual(rows, ['⏺ │ A quoted remark that is long enough to wrap onto a second row at eighty', '  │ columns, to show its bar.', '', '  • An item.', '    │ Quoted in it.', '', '  End.']);
  });
});

test('a table whose rows fold has a rule between them, so one row is told from the next; rows of a line each stand close', async () => {
  await replying({}, async ({ says }) => {
    const rows = await says('| Setting | What it does |\n|---|---|\n| cache.ttl | How long an entry is served before it is fetched again from the origin, in seconds |\n| cache.mode | Whether a stale entry may be served while a fresh one is fetched from the origin |\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\nEnd.\n');
    assert.deepEqual(rows.slice(0, 9), [
      '  ┌────────────┬──────────────────────────────────────────────────────────────┐',
      '  │ Setting    │ What it does                                                 │',
      '  ├────────────┼──────────────────────────────────────────────────────────────┤',
      '  │ cache.ttl  │ How long an entry is served before it is fetched again from  │',
      '  │            │ the origin, in seconds                                       │',
      '  ├────────────┼──────────────────────────────────────────────────────────────┤',
      '  │ cache.mode │ Whether a stale entry may be served while a fresh one is     │',
      '  │            │ fetched from the origin                                      │',
      '  └────────────┴──────────────────────────────────────────────────────────────┘',
    ].map((row, i) => (i === 0 ? row.replace(/^ {2}/, '⏺ ') : row)));
    assert.deepEqual(rows.slice(9), ['', '  ┌───┬───┐', '  │ a │ b │', '  ├───┼───┤', '  │ 1 │ 2 │', '  │ 3 │ 4 │', '  └───┴───┘', '', '  End.']);
  });
});

test('a block still arriving stands where it will: the row over a paragraph is there with its first letters, none comes and goes over the next item of a loose list, and a mark with no words yet draws nothing', async () => {
  await replying({}, async ({ tty, says, reply, events, shows }) => {
    events.emit('text', 'One.\n  ');
    await shows(/One\./, 'the first line');
    await new Promise((r) => setTimeout(r, 60));
    assert.match(tty.screen(), /One\.\n\n.*Working…/, `a line of nothing but spaces so far draws no row:\n${tty.screen()}`);
    assert.deepEqual(await says('\nTw', 'Tw'), ['⏺ One.', '', '  Tw'], 'the blank row is drawn with the words under it');
    assert.deepEqual(await says('o.\n\n- A\n\n- B', '• B'), ['⏺ One.', '', '  Two.', '', '  • A', '  • B'], 'the next item of a loose list arrives close under the last');
    // A mark alone — a bullet, a number, a heading's hashes, a fence half-typed — is not yet anything: nothing is drawn for it.
    for (const mark of ['\n\n-', ' x\n1.', ' y\n##', ' z\n``']) {
      events.emit('text', mark);
      await new Promise((r) => setTimeout(r, 60));
      assert.doesNotMatch(reply().at(-1), /^\s*(?:-|1\.|##|``)$/, `a mark drawn by itself:\n${reply().join('\n')}`);
    }
    events.emit('text', '`sh\nnpm t');
    await shows(/npm t/, 'the code arriving');
    assert.deepEqual(reply().slice(-5), ['  1. y', '', '  z', '', 'npm t'], 'the row over a heading and over code is there as they arrive');
  });
});

test('a table still arriving is drawn from its rule on and grows a row at a time: the row being written joins the box when it is whole, and no line of pipes is drawn and then taken away — plain, it is records as they come', async () => {
  await replying({}, async ({ says, reply, events, shows }) => {
    for (const coming of ['Settings:\n| Name | Val', 'ue |', '\n|---']) {
      events.emit('text', coming);
      await shows(/Settings:/, 'the words over the table');
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(reply(), ['⏺ Settings:'], 'a row of pipes is not drawn while it may yet head a table');
    }
    assert.deepEqual(await says('---|-----|\n', '┌'), ['⏺ Settings:', '', '  ┌──────┬───────┐', '  │ Name │ Value │', '  ├──────┼───────┤', '  └──────┴───────┘'], 'the box from its rule on');
    assert.deepEqual(await says('| ttl | 300 |\n| mode | sta', 'ttl'), ['⏺ Settings:', '', '  ┌──────┬───────┐', '  │ Name │ Value │', '  ├──────┼───────┤', '  │ ttl  │ 300   │', '  └──────┴───────┘'], 'the row still being written is not drawn');
    assert.deepEqual(await says('le |\nDone', 'Done'), ['⏺ Settings:', '', '  ┌──────┬───────┐', '  │ Name │ Value │', '  ├──────┼───────┤', '  │ ttl  │ 300   │', '  │ mode │ stale │', '  └──────┴───────┘', '', '  Done'], 'the row under the table is there with the words that follow it');
  });
  await replying({ plain: true }, async ({ says }) => {
    assert.deepEqual(await says('| Name | Value |\n|---|---|\n| ttl | 300 |\n| mode | sta', '300'), ['* - Name: ttl', '    Value: 300']);
    assert.deepEqual(await says('le |\nDone', 'Done'), ['* - Name: ttl', '    Value: 300', '', '  - Name: mode', '    Value: stale', '', '  Done']);
  });
});

const EVERYTHING = [
  '# A heading that is long enough to wrap in a narrow window, and then some more words',
  'A paragraph right under it, long enough to wrap at any width: it carries **bold words**, *italic words*, `inline code`, a [link](https://example.com/docs/cache) and more words after them to fill the row and the next.',
  '- An item long enough to wrap onto a second row at eighty columns and a third at forty, so it hangs.',
  '  - A nested item that is also long enough to wrap onto a second row so its own indent shows.',
  '',
  '',
  '10. A numbered item long enough to wrap onto a second row at eighty columns, so it hangs too.',
  '> A quoted remark that is long enough to wrap onto a second row at eighty columns, to show the bar.',
  '---',
  '| Setting | What it does | Default | When to change it |',
  '|---|---|---|---|',
  '| cache.ttl | How long an entry is served before it is fetched again from the origin | 300 seconds | When the origin changes more often than that |',
  '| cache.mode | Whether a stale entry may be served while a fresh one is fetched | stale-while-revalidate | When readers must never see old data |',
  'End of it.',
  '',
].join('\n');

for (const plain of [false, true]) {
  test(`at 40, 80, 100 and 120 columns${plain ? ', plain' : ''}, every row of a reply is inside the window, no two blank rows follow one another, and nothing but its first row starts at the edge`, async () => {
    for (const columns of [40, 80, 100, 120]) {
      await replying({ columns, plain }, async ({ says }) => {
        const rows = await says(EVERYTHING);
        for (const row of rows) assert.ok(visible(row) <= columns, `${columns} columns, a row of ${visible(row)}:\n${rows.join('\n')}`);
        assert.doesNotMatch(rows.join('\n'), /\n\n\n/, `${columns} columns, two blank rows:\n${rows.join('\n')}`);
        assert.deepEqual(rows.slice(1).filter((row) => row && !row.startsWith('  ')), [], `${columns} columns, a row out of the margin:\n${rows.join('\n')}`);
        assert.match(rows[0], plain ? /^\* A heading/ : /^⏺ A heading/);
        assert.equal(rows.at(-1), '  End of it.');
      });
    }
  });
}
