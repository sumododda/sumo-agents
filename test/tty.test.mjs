import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Box, render, Text } from 'ink';
import { createElement as h } from 'react';
import { changedRegions, createRenderer, explained, flow, header, highlight, linked, logoLines, markdownOf, messageAt, pickMessage, prompt, renderBlock, renderLine, renderTable, spinnerMessages, styles, sunset, toolView, transcript, visible, withoutColourCodes, wrap } from '../src/tty.mjs';
import { fakeTty } from './fixtures/fake-tty.mjs';

const on = styles(true);
const off = styles(false);

describe('the chat terminal rendering', () => {
  it('turns markdown marks into weight and indent, and leaves plain text alone when colour is off', () => {
    assert.equal(renderLine('## Title', on), '\x1b[1mTitle\x1b[22m');
    assert.equal(renderLine('- **Do this.** run `sumo x`', off), '• Do this. run sumo x', 'a list stands at the margin of the paragraph over it');
    assert.equal(renderLine('2. second', off), '2. second');
    assert.equal(renderLine('nothing special', off), 'nothing special');
  });

  it('wraps long lines at the width, measuring only what is visible, with a hanging indent under bullets', () => {
    assert.equal(wrap('aaa bbb ccc ddd', 7), 'aaa bbb\nccc ddd');
    assert.equal(wrap(`${on.bold('aaa')} bbb ccc`, 7), `${on.bold('aaa')} bbb\nccc`, 'escape codes take no width');
    assert.equal(renderLine('- one two three four five', off, { width: 14 }), '• one two\n  three four\n  five');
    // Left whole, the screen breaks it anyway — at the edge of its box, under nothing: cut here, it goes on under its indent.
    assert.equal(renderLine('x'.repeat(25), off, { width: 10 }), 'xxxxxxxxxx\nxxxxxxxxxx\nxxxxx', 'a word longer than the width is cut at the edge');
    assert.equal(renderLine(`- see ${'y'.repeat(20)} now`, off, { width: 14 }), '• see\n  yyyyyyyyyyyy\n  yyyyyyyy now', 'and goes on under the item it is in');
    assert.equal(wrap(`a ${on.bold('b'.repeat(12))}`, 8), `a\n${on.bold('bbbbbbbb\n\x1b[1mbbbb')}`, 'a colour code takes no room in a cut, and the style goes on in the next row');
    assert.equal(renderLine('  // a comment that is long', off, { width: 20, fence: true }), '  // a comment that\n  is long', 'a code line goes on at its own indent');
    assert.equal(renderLine('  // a comment that is long', off, { width: 20, fence: true, whole: true }), '  // a comment that is long', 'whole, it is left for the terminal to wrap');
  });

  it('draws code from the first column with nothing around it, whole for the terminal to wrap, and says which lines are code', () => {
    const out = [];
    const r = createRenderer((t, how) => out.push([t, how.code]), off, { width: 20, whole: true });
    r.write('Run this:\n\n```sh\nnpm test -- --reporter=spec --test-name-pattern="release"\n```\n- in a list:\n  ```\n  make\n    install\n  ```\n');
    r.flush();
    assert.deepEqual(out, [
      ['Run this:\n', false],
      ['\n', false],
      // One line, however long: a terminal that wrapped it joins it again on a copy; one broken here would paste as two commands.
      ['npm test -- --reporter=spec --test-name-pattern="release"\n', true],
      ['\n', false],
      ['• in a list:\n', false],
      // Code stands a row apart from what is over it, whether or not the reply left one.
      ['\n', false],
      // A block in a list item loses its fence's indent, as Markdown reads it: what is copied is the code, not the item's indent.
      ['make\n', true],
      ['  install\n', true],
    ]);
  });

  it('renders streamed text line by line, keeping a partial line until it ends', () => {
    const out = [];
    const r = createRenderer((t) => out.push(t), off);
    r.write('- one\n- tw');
    assert.deepEqual(out, ['• one\n'], 'a partial line is held back');
    r.write('o\n```\ncode **not bold**\n```\ntail');
    r.flush();
    assert.equal(out.join(''), '• one\n• two\n\ncode **not bold**\n\ntail', 'code a row apart from the list over it and the words under it');
  });

  it('shows the memory block without its tags, in spaced sections, with labels bold and questions yellow', () => {
    const block = '<sumo-memory machine="m">\nPreferences (2 of 9 shown · more on: git(1) — sumo search):\n- m15 Never add trailers\n- m5 Keep it cheap\nProjects: a (~/a)\nLeft off: a — here\nLeft off: b — there\nAsk the user: is this right?\nAsk the user: and this?\nWarning: the scribe failed\n</sumo-memory>';
    assert.equal(
      renderBlock(block, off),
      'Preferences (2 of 9 shown · more on: git(1) — sumo search):\n  m15 Never add trailers\n  m5 Keep it cheap\n\nProjects: a (~/a)\n\nLeft off: a — here\nLeft off: b — there\n\nAsk the user: is this right?\nAsk the user: and this?\n\nWarning: the scribe failed',
    );
    assert.match(renderBlock(block, on), /^\x1b\[1mPreferences\x1b\[22m/);
    assert.match(renderBlock(block, on), /\x1b\[33mAsk the user: is this right\?\x1b\[39m/);
    assert.match(renderBlock(block, on), /\x1b\[31mWarning: the scribe failed\x1b\[39m/);
  });

  it('keeps the route in the header and the prompt, and the context size once it matters', () => {
    assert.equal(header({ route: 'opus · high', cwd: '/w' }, off), 'sumo  route opus · high  /w');
    assert.equal(prompt({ route: 'opus · high', contextTokens: 0 }, off), 'sumo opus · high> ');
    assert.equal(prompt({ route: 'auto → sonnet · medium', contextTokens: 12_400 }, off), 'sumo auto → sonnet · medium 12k> ');
  });

  it('lets the screen see the line still being written', () => {
    const r = createRenderer(() => {}, off);
    r.write('done\nhalf a li');
    assert.equal(r.tail, 'half a li');
    r.flush();
    assert.equal(r.tail, '');
  });

  it('reads the working messages from a file the user edits: one a line, comments and blanks skipped', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sumo-agents-spinner-')), 'spinner.txt');
    writeFileSync(file, '# mine\nWrestling\n\n  Salting the ring  \n');
    assert.deepEqual(spinnerMessages(file), ['Wrestling', 'Salting the ring']);
    assert.deepEqual(spinnerMessages(join(tmpdir(), 'no-such-spinner.txt')), ['Working'], 'no file is not an error');
    writeFileSync(file, '# nothing yet\n');
    assert.deepEqual(spinnerMessages(file), ['Working']);
    assert.equal(pickMessage(['a', 'b', 'c'], () => 0.5), 'b');
    assert.equal(pickMessage(['a', 'b', 'c'], () => 0.999), 'c');
  });

  it('moves the working line on to the next message every five seconds, round the file and back to the start', () => {
    const messages = ['a', 'b', 'c'];
    assert.equal(messageAt(messages, 'b', 0), 'b');
    assert.equal(messageAt(messages, 'b', 4999), 'b');
    assert.equal(messageAt(messages, 'b', 5000), 'c');
    assert.equal(messageAt(messages, 'b', 10_000), 'a', 'round to the start');
    assert.equal(messageAt(['Working'], 'Working', 60_000), 'Working', 'one message stays');
  });

  it('colours in a sunset — gold into crimson — that flows through words one character a frame', () => {
    assert.equal(sunset(0), '#ffd166');
    assert.equal(sunset(1), '#d62828');
    assert.match(sunset(0.25), /^#[0-9a-f]{6}$/);
    assert.equal(sunset(-1), sunset(0), 'held to the ends');
    assert.equal(flow(0, 0), sunset(0));
    assert.equal(flow(3, 1), flow(2, 0), 'each colour moves one character on, each frame');
    assert.notEqual(flow(0, 1), flow(0, 0), 'a character changes colour as it flows');
    const loop = Array.from({ length: 48 }, (_, i) => flow(i, 0));
    assert.deepEqual(loop.slice(24), loop.slice(0, 24), 'there and back again, round and round');
    assert.ok(loop.includes(sunset(1)), 'crimson on the way');
  });

  it('reads the logo from a file the user edits: its rows kept as drawn, an empty row inside it kept, comments and the blank edges dropped', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sumo-agents-logo-')), 'logo.txt');
    writeFileSync(file, '# mine\n\n  ⣴⣿\n\n⣿⣿⣿⣿\n   \n');
    assert.deepEqual(logoLines(file), ['  ⣴⣿', '', '⣿⣿⣿⣿'], 'the spaces that place a row are kept; nothing after its last dot is');
    assert.deepEqual(logoLines(join(tmpdir(), 'no-such-logo.txt')), [], 'no file is not an error: nothing is drawn');
    writeFileSync(file, '# nothing yet\n\n');
    assert.deepEqual(logoLines(file), []);
  });

  it('shows a tool call the way the work reads: the command whole, and both ends of what came back', () => {
    const bash = { name: 'bash', input: { command: 'npm test\necho more' } };
    assert.deepEqual(toolView(bash), { title: 'Bash', detail: 'npm test\necho more', lines: [] }, 'before the result there is only the call');
    assert.deepEqual(toolView(bash, { content: 'a\nb\nc\nd\ne', isError: false }).lines.map((l) => l.text), ['a', 'b', 'c', 'd', 'e'], 'a few lines are shown whole');
    // The verdict of a test run is its last lines: the top two and the last three are shown, the middle counted.
    assert.deepEqual(toolView(bash, { content: 'banner\none\ntwo\nthree\nfour\nfive\nFAIL\n(exit 1)', isError: false }).lines, [
      { text: 'banner', tone: 'plain' },
      { text: 'one', tone: 'plain' },
      { text: '… +3 lines', tone: 'dim' },
      { text: 'five', tone: 'plain' },
      { text: 'FAIL', tone: 'plain' },
      { text: '(exit 1)', tone: 'plain' },
    ]);
    assert.deepEqual(toolView(bash, { content: '', isError: false }).lines, [{ text: '(no output)', tone: 'dim' }]);
    assert.deepEqual(toolView(bash, { content: 'boom\n(exit 1)', isError: true }).lines.map((l) => l.tone), ['error', 'error']);
  });

  it('shows a long command folded to its first lines, and whole when asked', () => {
    const long = `cd /work && ${'grep -rn "needle" src test docs | sort | uniq -c | '.repeat(8)}wc -l`;
    const folded = toolView({ name: 'bash', input: { command: long } }).detail;
    assert.ok(folded.length > 200 && folded.length < long.length && folded.endsWith(' …'), `more than a line of it, and not all of it: ${folded.length}`);
    assert.equal(toolView({ name: 'bash', input: { command: long } }, null, { full: true }).detail, long, 'asked for in full, the command is whole');
    const script = { name: 'bash', input: { command: 'set -e\nnpm ci\nnpm test\nnpm run lint\n' } };
    assert.equal(toolView(script).detail, 'set -e\nnpm ci\nnpm test …', 'the first three lines of a script, and that there is more');
    assert.equal(toolView(script, null, { full: true }).detail, 'set -e\nnpm ci\nnpm test\nnpm run lint');
  });

  it('shows an edit as a diff: the lines that changed, numbered as the file numbers them, with a line of what stayed around them', () => {
    const input = { command: 'str_replace', path: '/p/cart.js', old_str: '  for (const item of items) {\n    sum += item.price;\n  }', new_str: '  for (const item of items) {\n    sum += item.price * (item.quantity ?? 1);\n  }' };
    const edit = { name: 'str_replace_based_edit_tool', input };
    // What the editor says it did: where the old text began, and the text as the file had it and has it now.
    const done = { content: 'edited /p/cart.js', isError: false, edit: { line: 3, old: input.old_str, new: input.new_str } };
    // The line that came stands under the one that went, what it added marked: here nothing went from the old line, so it has no mark.
    assert.deepEqual(toolView(edit, done), {
      title: 'Update',
      detail: '/p/cart.js:4',
      stat: { added: 1, removed: 1 },
      rows: 12,
      lines: [
        { text: '3     for (const item of items) {', tone: 'dim' },
        { text: '4 -     sum += item.price;', tone: 'del' },
        { text: '4 +     sum += item.price * (item.quantity ?? 1);', tone: 'add', span: [25, 48] },
        { text: '5     }', tone: 'dim' },
      ],
    });
    // Lines only added: numbered as the new file numbers them.
    const grown = { name: 'str_replace_based_edit_tool', input: { command: 'str_replace', path: '/p/a.mjs', old_str: 'const a = 1;', new_str: 'const a = 1;\nconst b = 3;' } };
    assert.deepEqual(toolView(grown, { content: 'edited /p/a.mjs', isError: false, edit: { line: 9, old: 'const a = 1;', new: 'const a = 1;\nconst b = 3;' } }).lines, [
      { text: ' 9   const a = 1;', tone: 'dim' },
      { text: '10 + const b = 3;', tone: 'add' },
    ]);
    // A result that does not say where (one kept from before): the same diff, without the numbers.
    assert.deepEqual(toolView(edit, { content: 'edited /p/cart.js', isError: false }).lines.map((l) => l.text), ['    for (const item of items) {', '-     sum += item.price;', '+     sum += item.price * (item.quantity ?? 1);', '    }']);
    assert.deepEqual(toolView(edit, { content: 'old_str was not found in /p/cart.js', isError: true }).lines, [{ text: 'old_str was not found in /p/cart.js', tone: 'error' }], 'a refused edit shows the refusal, not the diff');

    // A big change: each line that went over the one that came, so what was added is never folded away whole — the screen
    // folds it by the rows it takes (`rows`), the pager shows it all.
    const many = (n, word) => Array.from({ length: n }, (_, i) => `${word} ${i}`).join('\n');
    const big = toolView({ name: 'str_replace_based_edit_tool', input: { command: 'str_replace', path: '/p/a.mjs', old_str: many(20, 'old'), new_str: many(20, 'new') } }, { content: 'edited', isError: false, edit: { line: 1, old: many(20, 'old'), new: many(20, 'new') } });
    assert.deepEqual(big.stat, { added: 20, removed: 20 });
    assert.deepEqual(big.lines.slice(0, 4).map((l) => l.text), [' 1 - old 0', ' 1 + new 0', ' 2 - old 1', ' 2 + new 1'], 'in pairs');
    assert.equal(big.lines.length, 40);
    assert.equal(big.rows, 12);
    assert.equal(toolView({ name: 'str_replace_based_edit_tool', input: { command: 'str_replace', path: '/p/a.mjs', old_str: 'a', new_str: 'b' } }, { content: 'edited', isError: false, edit: { line: 1, old: 'a', new: 'b' } }, { full: true }).rows, null, 'in full, nothing is folded');

    // An insert: the lines that came, numbered from the line they landed on.
    const insert = { name: 'str_replace_based_edit_tool', input: { command: 'insert', path: '/p/a.mjs', insert_line: 2, insert_text: 'x\ny\n' } };
    assert.deepEqual(toolView(insert, { content: 'inserted', isError: false, edit: { line: 3, old: '', new: 'x\ny' } }), { title: 'Update', detail: '/p/a.mjs:3', stat: { added: 2, removed: 0 }, rows: 12, lines: [{ text: '3 + x', tone: 'add' }, { text: '4 + y', tone: 'add' }] });

    const view = { name: 'str_replace_based_edit_tool', input: { command: 'view', path: '/p/a.mjs', view_range: [1, 40] } };
    assert.deepEqual(toolView(view, { content: '1\ta\n2\tb', isError: false }), { title: 'Read', detail: '/p/a.mjs:1-40', lines: [{ text: '2 lines', tone: 'dim' }] });
    const create = { name: 'str_replace_based_edit_tool', input: { command: 'create', path: '/p/new.mjs', file_text: 'x\ny\n' } };
    // A new file is shown by its top, as what came; past four lines, how many more.
    assert.deepEqual(toolView(create, { content: 'created /p/new.mjs', isError: false }), { title: 'Write', detail: '/p/new.mjs', lines: [{ text: '+ x', tone: 'add' }, { text: '+ y', tone: 'add' }] });
    const longer = { ...create, input: { ...create.input, file_text: 'a\nb\nc\nd\ne\nf\n' } };
    assert.deepEqual(toolView(longer, { content: 'created', isError: false }).lines.map((l) => l.text), ['+ a', '+ b', '+ c', '+ d', '… +2 lines']);
    assert.deepEqual(toolView({ ...create, input: { ...create.input, file_text: '' } }, { content: 'created', isError: false }).lines, [{ text: '(empty)', tone: 'dim' }]);
  });

  it('holds a table until it is whole, then draws it with its columns lined up', () => {
    const out = [];
    const r = createRenderer((t) => out.push(t), off, { width: 60 });
    r.write('before\n| Name | Count |\n|:--|--:|\n| **alpha** | 1 |\n');
    assert.deepEqual(out, ['before\n'], 'rows wait for the rest of the table');
    assert.match(r.tail, /│ alpha │/, 'the screen can show the table as far as it has got');
    r.write('| b | 200 |\nafter\n');
    assert.equal(out.join(''), 'before\n\n┌───────┬───────┐\n│ Name  │ Count │\n├───────┼───────┤\n│ alpha │     1 │\n│ b     │   200 │\n└───────┴───────┘\n\nafter\n', 'a row over the table and under it, though the reply left none');

    const last = [];
    const end = createRenderer((t) => last.push(t), off, { width: 60 });
    end.write('| a | b |\n|---|---|\n| 1 | 2 |');
    end.flush();
    assert.equal(last.join(''), '┌───┬───┐\n│ a │ b │\n├───┼───┤\n│ 1 │ 2 │\n└───┴───┘', 'a table the text ends on is drawn when the text ends');
  });

  it('leaves pipes alone where they are not a table, and folds a wide table into the window', () => {
    const out = [];
    const r = createRenderer((t) => out.push(t), off, { width: 60 });
    r.write('| just | pipes |\nnext\n```\n| a | b |\n|---|---|\n```\n');
    assert.equal(out.join(''), '| just | pipes |\nnext\n\n| a | b |\n|---|---|\n');

    const narrow = [];
    const n = createRenderer((t) => narrow.push(t), off, { width: 30 });
    n.write('| Key | What it does |\n|---|---|\n| esc | stops the turn that is running now |\n\n');
    const lines = narrow.join('').trimEnd().split('\n');
    assert.ok(lines.every((l) => l.length <= 30), `no line is wider than the window:\n${lines.join('\n')}`);
    assert.equal(new Set(lines.filter((l) => /^[│┌├└]/.test(l)).map((l) => l.length)).size, 1, 'the box keeps its shape');
    for (const word of ['stops', 'the', 'turn', 'that', 'is', 'running', 'now']) assert.ok(lines.some((l) => l.includes(word)), word);

    // A word cut to fit its column is cut between characters, never through one: an emoji is two code units.
    const emoji = [];
    const e = createRenderer((t) => emoji.push(t), off, { width: 20 });
    e.write(`| Key | What |\n|---|---|\n| a | x${'😀'.repeat(12)} |\n\n`);
    assert.ok(emoji.join('').isWellFormed(), `no character is split in half:\n${emoji.join('')}`);
    assert.equal(emoji.join('').match(/😀/g).length, 12, 'every emoji is still there');
    // One joined from several (a family: three people and two joiners) is one character too.
    const joined = [];
    const j = createRenderer((t) => joined.push(t), off, { width: 20 });
    j.write(`| Key | What |\n|---|---|\n| a | x${'👨‍👩‍👧'.repeat(3)} |\n\n`);
    assert.equal(joined.join('').match(/👨‍👩‍👧/gu).length, 3, `no joined emoji is cut apart:\n${joined.join('')}`);
  });

  it('shows a tool call in full when asked: every line that came back, the file that was read or written', () => {
    const bash = { name: 'bash', input: { command: 'seq 5' } };
    assert.deepEqual(toolView(bash, { content: 'a\nb\nc\nd\ne', isError: false }, { full: true }).lines.map((l) => l.text), ['a', 'b', 'c', 'd', 'e']);
    const view = { name: 'str_replace_based_edit_tool', input: { command: 'view', path: '/p/a.mjs' } };
    assert.deepEqual(toolView(view, { content: '1\ta\n2\tb', isError: false }, { full: true }).lines, [{ text: '1\ta', tone: 'plain' }, { text: '2\tb', tone: 'plain' }]);
    const create = { name: 'str_replace_based_edit_tool', input: { command: 'create', path: '/p/new.mjs', file_text: 'x\ny\n' } };
    assert.deepEqual(toolView(create, { content: 'created /p/new.mjs', isError: false }, { full: true }).lines, [{ text: '+ x', tone: 'add' }, { text: '+ y', tone: 'add' }]);
  });
});

describe('tabs', () => {
  it('reach the screen as spaces in a reply, so a wrapped line or a box around it is not pushed out of place', () => {
    const out = [];
    const reply = createRenderer((t) => out.push(t), styles(false), { width: 80 });
    reply.write('```\nall:\n\tgo build\n```\n');
    reply.flush();
    assert.ok(!out.join('').includes('\t'), JSON.stringify(out.join('')));
    assert.match(out.join(''), / {4}go build/);
  });
});

describe('wide characters', () => {
  // Two columns for CJK and for an emoji drawn as a picture; one for everything else here.
  const columns = (line) => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(line)].reduce((n, { segment }) => n + (/[一-鿿]|\p{Emoji_Presentation}/u.test(segment) ? 2 : 1), 0);

  it('line a table up by the columns they take, whether a cell fits or is folded', () => {
    const out = [];
    const r = createRenderer((t) => out.push(t), styles(false), { width: 80 });
    r.write('| 名前 | 状態 |\n|---|---|\n| 日本語 | ✅ done |\n| ascii | ok |\n\n');
    r.flush();
    const rows = out.join('').split('\n').filter((l) => /^[┌│├└]/.test(l));
    assert.equal(new Set(rows.map(columns)).size, 1, rows.join('\n'));

    const narrow = [];
    const folded = createRenderer((t) => narrow.push(t), styles(false), { width: 24 });
    folded.write(`| x | 説明 |\n|---|---|\n| a | ${'漢字'.repeat(12)} |\n\n`);
    folded.flush();
    const foldedRows = narrow.join('').split('\n').filter((l) => /^[┌│├└]/.test(l));
    assert.equal(new Set(foldedRows.map(columns)).size, 1, foldedRows.join('\n'));
    assert.ok(columns(foldedRows[0]) <= 24, foldedRows.join('\n'));
  });
});

describe('the markdown a model writes', () => {
  const rendered = (text, s = off, width = 80) => {
    const out = [];
    const r = createRenderer((t) => out.push(t), s, { width });
    r.write(text);
    r.flush();
    return out.join('');
  };

  it('never leaves a broken escape behind: a link after bold text keeps every code whole', () => {
    const line = rendered('with **bold**, `code`, and a [link](https://example.com) after.', on);
    assert.doesNotMatch(line, /\x1b(?!\[)/, JSON.stringify(line));
    assert.equal(line.replace(/\x1b\[[0-9;]*m/g, ''), 'with bold, code, and a link (https://example.com) after.');
  });

  it('shows emphasis, strike-through and escapes as the reader means them, and leaves snake_case and arithmetic alone', () => {
    assert.equal(rendered('*it* and _it_ and __bold__ and ***both*** and ~~gone~~'), 'it and it and bold and both and gone');
    assert.match(rendered('*it*', on), /\x1b\[3mit\x1b\[23m/);
    assert.match(rendered('~~gone~~', on), /\x1b\[9mgone\x1b\[29m/);
    assert.equal(rendered('snake_case_name and 2*3*4 and a * b * c'), 'snake_case_name and 2*3*4 and a * b * c');
    assert.equal(rendered('\\*not italic\\* and \\`tick\\`'), '*not italic* and `tick`');
    assert.equal(rendered('`**kept** as _typed_`'), '**kept** as _typed_', 'nothing inside code is read as a mark');
    assert.equal(rendered('[https://x.dev](https://x.dev) and <https://y.dev>'), 'https://x.dev and https://y.dev', 'a link that is its own text is said once');
    assert.equal(rendered('odd \uE0007\uE001 text'), 'odd \uE0007\uE001 text', 'text that looks like a stand-in is left as it is');
  });

  it('draws every kind of bullet, and a task list as boxes ticked or not', () => {
    assert.equal(rendered('+ plus\n- [ ] open\n- [x] done\n* [X] also done'), '• plus\n☐ open\n☑ done\n☑ also done');
  });

  it('keeps a line that continues a list item under its text, not under the marker', () => {
    assert.equal(rendered('1. first\n   more of the first\n- bullet\n  more of the bullet\nback out'), '1. first\n   more of the first\n• bullet\n  more of the bullet\nback out');
    assert.equal(rendered('10. tenth\n    more of it'), '10. tenth\n    more of it');
    assert.equal(renderLine('- [ ] a task whose words wrap', styles(false, { plain: true }), { width: 16 }), '[ ] a task whose\n    words wrap', 'under its words whatever the marker\'s width: plain, a task\'s box is three columns');
  });

  it('marks a quote and still reads the marks inside it, and colours a code block in the language it names', () => {
    assert.equal(rendered('> a **bold** claim'), '│ a bold claim');
    assert.equal(rendered('```js\nconst x = 1;\n```'), 'const x = 1;\n', 'the code alone: no frame, no indent');
    const lit = [];
    const coloured = createRenderer((t) => lit.push(t), styles(true));
    coloured.write('```js\nconst x = 1;\n```\n');
    assert.deepEqual(lit, ['\x1b[35mconst\x1b[39m x = \x1b[33m1\x1b[39m;\n'], 'the code at full weight, in its language\'s colours');
  });

  it('sets a heading apart by its level: the top one underlined as well as bold', () => {
    assert.equal(renderLine('# Title', on), '\x1b[1m\x1b[4mTitle\x1b[24m\x1b[22m');
    assert.equal(renderLine('## Part', on), '\x1b[1mPart\x1b[22m');
    assert.equal(renderLine('### Small', off), 'Small');
  });

  it('shows a delegated job ended by how it went, what it cost and the top of its report, not the raw status lines', () => {
    const call = { name: 'delegate', input: { agent: 'scout', title: 'Map it' } };
    const job = { id: 41, status: 'done', turns: 3, toolCalls: 9, costUsd: 0.0213, model: 'sonnet', effort: 'low', report: 'It lives in tty.mjs.\n- tables\n- lines\n- tools\n- more' };
    const content = 'STATUS: DONE — j41\n3 turns, 9 tool calls, 48211 tokens in, 1203 out, $0.0213 on sonnet/low\n\nIt lives in tty.mjs.';
    assert.deepEqual(toolView(call, { content, job }).lines, [
      { text: '✓ j41 done · 3 turns · 9 tool calls · $0.02 · sonnet/low', tone: 'add' },
      { text: 'It lives in tty.mjs.', tone: 'plain' },
      { text: '• tables', tone: 'plain' },
      { text: '• lines', tone: 'plain' },
      { text: '… +2 lines', tone: 'dim' },
    ]);
    const failed = toolView(call, { content, job: { ...job, status: 'failed', report: '' } }).lines;
    assert.deepEqual(failed[0], { text: '✗ j41 failed · 3 turns · 9 tool calls · $0.02 · sonnet/low', tone: 'error' });
    // How long the job took, when the result says: it is what the wait was.
    assert.equal(toolView(call, { content, job: { ...job, seconds: 130 } }).lines[0].text, '✓ j41 done · 2m 10s · 3 turns · 9 tool calls · $0.02 · sonnet/low');
    assert.deepEqual(toolView(call, { content, job }, { full: true }).lines.map((l) => l.text), content.split('\n'), 'the full view is everything the model was told');
  });
});

describe('paths', () => {
  it('are shown from the home directory as ~, so a tool line says where without the long way round', () => {
    const view = { name: 'str_replace_based_edit_tool', input: { command: 'view', path: join(homedir(), 'proj', 'a.mjs'), view_range: [1, 9] } };
    assert.equal(toolView(view).detail, '~/proj/a.mjs:1-9');
    assert.equal(toolView({ ...view, input: { ...view.input, path: '/etc/hosts', view_range: undefined } }).detail, '/etc/hosts');
    assert.equal(toolView({ ...view, input: { ...view.input, path: `${homedir()}-other/a.mjs`, view_range: undefined } }).detail, `${homedir()}-other/a.mjs`, 'only the home itself, not a name that starts the same');
  });

  it('are shown from the project when they are in it: the file, not the way to it', () => {
    const view = { name: 'str_replace_based_edit_tool', input: { command: 'view', path: '/work/shop/src/cart.js', view_range: [1, 9] } };
    assert.equal(toolView(view, null, { cwd: '/work/shop' }).detail, 'src/cart.js:1-9');
    assert.equal(toolView(view, null, { cwd: '/work/sh' }).detail, '/work/shop/src/cart.js:1-9', 'only the project itself, not a name that starts the same');
    assert.equal(toolView({ ...view, input: { command: 'view', path: '/work/shop' } }, null, { cwd: '/work/shop' }).detail, '.', 'the project itself');
  });
});

describe('the conversation as text for a pager', () => {
  it('is every entry in full: what was said, each reply as it is drawn, the whole command and all it printed, an edit as its diff', () => {
    const many = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
    const log = [
      { kind: 'header', route: 'opus · high', cwd: '~/shop', block: '' },
      { kind: 'user', text: 'fix the total\nand say why' },
      { kind: 'reply', raw: 'Looking at **cart.js**.' },
      { kind: 'tool', call: { name: 'bash', input: { command: `npm test # ${'x'.repeat(300)}` } }, result: { content: many, isError: true } },
      { kind: 'tool', call: { name: 'str_replace_based_edit_tool', input: { command: 'str_replace', path: '/work/shop/cart.js', old_str: 'a', new_str: 'b' } }, result: { content: 'edited', isError: false, edit: { line: 4, old: 'a', new: 'b' } } },
      { kind: 'user', text: '! git status' },
      { kind: 'shell', result: { content: 'clean', isError: false } },
      { kind: 'job', id: 7, agent: 'scout', route: 'sonnet/low', title: 'look' },
      { kind: 'note', text: 'Interrupted' },
      { kind: 'error', text: 'error: 529' },
      { kind: 'footer', text: '48s · 2 calls · $0.07' },
    ];
    const text = transcript(log, styles(false), { width: 80, cwd: '/work/shop' });
    assert.ok(text.startsWith('┃ fix the total\n┃ and say why\n\n⏺ Looking at cart.js.\n\n✗ Bash(npm test # xxx'), text.slice(0, 120));
    assert.ok(text.includes('x'.repeat(300)), 'the command whole');
    assert.match(text, /⎿ {2}line 1\n {5}line 2\n[\s\S]* {5}line 30\n/);
    assert.equal(text.match(/line \d+/g).length, 30, 'every line it printed');
    assert.match(text, /\n⏺ Update\(cart\.js:4\) \+1 −1\n {2}⎿ {2}4 - a\n {5}4 \+ b\n/);
    assert.match(text, /\n┃ ! git status\n {2}⎿ {2}clean\n/);
    // A failure has its mark here too, as on the screen.
    assert.match(text, /\n⏺ j7 scout · sonnet\/low — look\n {2}⎿ {2}Interrupted\n\n✗ error: 529\n\n {2}48s · 2 calls · \$0\.07\n$/);
    assert.doesNotMatch(text, /opus · high/, 'the header is the screen\'s');
    // In colour where the terminal has it.
    assert.match(transcript(log, styles(true), { width: 80 }), /\x1b\[31m✗\x1b\[39m \x1b\[1mBash/);
  });
});

describe('what the screen leaves out of a tool call, because it says nothing', () => {
  it('a command that begins by going to the project is shown without that, and whole when asked', () => {
    const go = { name: 'bash', input: { command: 'cd /work/shop && npm test' } };
    assert.equal(toolView(go, null, { cwd: '/work/shop' }).detail, 'npm test');
    assert.equal(toolView({ name: 'bash', input: { command: "cd '/work/shop/'; npm test" } }, null, { cwd: '/work/shop' }).detail, 'npm test');
    assert.equal(toolView(go, null, { cwd: '/work/shop', full: true }).detail, 'cd /work/shop && npm test', 'in full it is as it was run');
    assert.equal(toolView(go, null, { cwd: '/work' }).detail, 'cd /work/shop && npm test', 'going somewhere else is part of the command');
    assert.equal(toolView({ name: 'bash', input: { command: 'cd /work/shop/src && ls' } }, null, { cwd: '/work/shop' }).detail, 'cd /work/shop/src && ls');
    assert.equal(toolView({ name: 'bash', input: { command: 'cd /work/shop' } }, null, { cwd: '/work/shop' }).detail, 'cd /work/shop', 'a command that only goes there is still a command');
  });

  it('the empty lines of what came back are not shown folded, and are in full', () => {
    const bash = { name: 'bash', input: { command: 'npm test' } };
    const out = '\n> shop@1.0.0 build\n> tsc\n\n\nok 1\n\nok 2\n\n# built 2\n# done\n';
    // Six lines are all shown: folding one away would take the row it stood on.
    assert.deepEqual(toolView(bash, { content: out, isError: false }).lines.map((l) => l.text), ['> shop@1.0.0 build', '> tsc', 'ok 1', 'ok 2', '# built 2', '# done']);
    assert.deepEqual(toolView(bash, { content: `${out}ok 3\n`, isError: false }).lines.map((l) => l.text), ['> shop@1.0.0 build', '> tsc', '… +2 lines', '# built 2', '# done', 'ok 3'], 'two lines or more are folded');
    assert.equal(toolView(bash, { content: out, isError: false }, { full: true }).lines.length, out.split('\n').length);
    assert.deepEqual(toolView(bash, { content: ' \n\n', isError: false }).lines, [{ text: '(no output)', tone: 'dim' }]);
  });

  it('a failed run shows the lines that say what failed, not its banner and its count; a test run that passed is its count, in one row', () => {
    const bash = { name: 'bash', input: { command: 'npm test' } };
    const failed = '> shop@1.0.0 test\n> node --test\n\n✔ cart › totals (2.1ms)\n✖ cart › coupon on a taxed cart (0.6ms)\n  AssertionError: expected 98.01 to equal 99\nℹ tests 13\nℹ pass 12\nℹ fail 1\n(exit 1)';
    assert.deepEqual(toolView(bash, { content: failed, isError: true }).lines, [
      { text: '✖ cart › coupon on a taxed cart (0.6ms)', tone: 'error' },
      { text: '  AssertionError: expected 98.01 to equal 99', tone: 'error' },
      { text: '… +5 lines', tone: 'dim' },
      { text: 'ℹ fail 1', tone: 'error' },
      { text: '(exit 1)', tone: 'error' },
    ]);
    // A passing test whose name says error, failure or expected is not what failed; its last lines always show — the
    // exit code, why it was stopped, what the user said declining it.
    const named = ['✔ an Error is thrown for a bad cart', '✔ a failed write is retried', '✔ the expected total is returned to the caller', '✖ cart › coupon on a taxed cart', '  AssertionError: expected 98.01 to equal 99', 'ℹ tests 4', 'ℹ fail 1', 'declined: npm publish · you said: "not yet"'].join('\n');
    assert.deepEqual(toolView(bash, { content: named, isError: true }).lines.map((l) => l.text), ['✖ cart › coupon on a taxed cart', '  AssertionError: expected 98.01 to equal 99', '… +4 lines', 'ℹ fail 1', 'declined: npm publish · you said: "not yet"']);
    // A short failure is shown whole, as before: a rejected push keeps its `! [rejected]` line.
    const push = 'To github.com:me/shop.git\n ! [rejected]  main -> main (fetch first)\nerror: failed to push some refs\n(exit 1)';
    assert.deepEqual(toolView({ name: 'bash', input: { command: 'git push' } }, { content: push, isError: true }).lines.map((l) => l.text), push.split('\n'));
    // A failure that names nothing is shown by its ends, as before; in full it is all there.
    assert.deepEqual(toolView(bash, { content: 'a\nb\nc\nd\ne\nf\n(exit 2)', isError: true }).lines.map((l) => l.text), ['a', 'b', '… +2 lines', 'e', 'f', '(exit 2)']);
    assert.equal(toolView(bash, { content: failed, isError: true }, { full: true }).lines.length, failed.split('\n').length);
    // Passed: node --test, TAP, jest/vitest/pytest/cargo and mocha each by their count.
    for (const [said, n] of [['ℹ tests 14\nℹ pass 14\nℹ fail 0', 14], ['ok 1\n# pass 3\n# fail 0', 3], ['Tests:       21 passed, 21 total', 21], ['===== 5 passed in 0.12s =====', 5], ['  9 passing (40ms)', 9]]) {
      assert.deepEqual(toolView(bash, { content: `banner\n${said}`, isError: false }).lines, [{ text: `✓ ${n} passed`, tone: 'add' }], said);
    }
    // A run that exits 0 with failures in its count — piped to tail, or `|| true` — has not passed.
    for (const said of ['Tests:       1 failed, 12 passed, 13 total', 'ℹ pass 12\nℹ fail 1', '  12 passing\n  1 failing', '===== 1 failed, 12 passed in 0.3s =====', 'test result: FAILED. 12 passed; 1 failed']) {
      assert.ok(!toolView({ name: 'bash', input: { command: 'npm test | tail' } }, { content: `banner\n${said}`, isError: false }).lines.some((l) => /✓/.test(l.text)), said);
    }
    // Only a command that runs tests is read by its count: a grep that finds "14 passed" is a grep.
    assert.deepEqual(toolView({ name: 'bash', input: { command: 'grep -n passed CHANGELOG.md' } }, { content: '9: 14 passed in all', isError: false }).lines.map((l) => l.text), ['9: 14 passed in all']);
    // A count the command printed further up — a grep, a log — is what it printed, not how a run went.
    const grep = ['notes.md:3: all 12 passed on Monday', ...Array.from({ length: 9 }, (_, i) => `notes.md:${i + 4}: more`)].join('\n');
    assert.deepEqual(toolView({ name: 'bash', input: { command: 'npm test 2>&1 | grep -n passed' } }, { content: grep, isError: false }).lines.map((l) => l.text).slice(0, 2), ['notes.md:3: all 12 passed on Monday', 'notes.md:4: more']);
    // No count, or none that passed: what it printed, as before.
    assert.deepEqual(toolView(bash, { content: 'ℹ pass 0\nℹ todo 2', isError: false }).lines.map((l) => l.text), ['ℹ pass 0', 'ℹ todo 2']);
  });

  it('an edit says only the side of it that is something: +3 for lines that came, −2 for lines that went', () => {
    const edit = (old, now) => ({ kind: 'tool', call: { name: 'str_replace_based_edit_tool', input: { command: 'str_replace', path: '/p/a.js', old_str: old, new_str: now } }, result: { content: 'ok', isError: false } });
    const text = transcript([edit('a', 'a\nb\nc'), edit('a\nb', '')], styles(false), { width: 80 });
    assert.match(text, /Update\(\/p\/a\.js\) \+2\n/, 'nothing went: no −0');
    assert.match(text, /Update\(\/p\/a\.js\) −2\n/, 'nothing came: no +0');
  });

  it('a job started in the background says so in a line, and its report is shown by its first words, not its heading', () => {
    const call = { name: 'delegate', input: { agent: 'scout', title: 'Find callers' } };
    const started = { content: 'j7 is running in the background (scout · sonnet/low — Find callers). Its report will reach you later, as an automated event…', isError: false };
    assert.deepEqual(toolView(call, started).lines, [{ text: 'running in the background — its report comes here when it is done', tone: 'dim' }]);
    assert.match(toolView(call, started, { full: true }).lines[0].text, /^j7 is running in the background \(scout/, 'in full, what the model was told');
    const job = { id: 7, status: 'done', seconds: 8, turns: 4, toolCalls: 3, costUsd: 0.02, model: 'sonnet', effort: 'low', report: '## Summary\n\nOnly `page` calls it.\n\n## Files\nsrc/paginate.js\nline 8\nline 2\n' };
    assert.deepEqual(toolView(call, { content: 'STATUS: DONE', job }).lines.map((l) => l.text), ['✓ j7 done · 8s · 4 turns · 3 tool calls · $0.02 · sonnet/low', 'Only page calls it.', 'Files: src/paginate.js', 'line 8', 'line 2'], 'a report one line past the top is shown whole, as it reads; a short line takes its heading in front');
    // Attempts reported together come as markdown without a job: shown as they read, headings kept as words.
    const together = toolView({ name: 'delegate', input: { job: 5, report: true, agent: 'worker', title: 'x' } }, { content: 'Attempts j5, j6:\n## Kept\nj5\n## Verified by code\n- `npm test` passed', isError: false });
    assert.deepEqual(together.lines.map((l) => l.text), ['Attempts j5, j6:', 'Kept: j5', 'Verified by code', '• npm test passed']);
    const verdict = { ...job, report: '## Verdict\nThe change does what was asked.\n## Problems\nNone.\n' };
    assert.deepEqual(toolView(call, { content: 'STATUS: DONE', job: verdict }).lines.map((l) => l.text).slice(1), ['The change does what was asked.', 'Problems: None.'], 'not a "None." on its own');
    // A job the user stopped is said to have been stopped, not left open.
    const open = { ...job, status: 'running' };
    assert.equal(toolView({ name: 'delegate', input: { job: 7, report: true, stopped: true } }, { content: '', job: open }).lines[0].text.slice(0, 22), '■ j7 stopped by you · ');
    assert.equal(toolView({ name: 'delegate', input: { job: 7, report: true } }, { content: '', job: open }).lines[0].text.slice(0, 20), '○ j7 never closed · ');
    // A table's rule is not shown, its rows are their cells, and a file in the project is named from there.
    const tabled = { ...job, report: '| fn | where |\n|---|---|\n| page | /work/src/page.js:3 |\n' };
    assert.deepEqual(toolView(call, { content: 'STATUS: DONE', job: tabled }, { cwd: '/work' }).lines.map((l) => l.text).slice(1), ['fn · where', 'page · src/page.js:3']);
    // A report that came in from the background is titled as one, by who sent it.
    assert.deepEqual([toolView({ name: 'delegate', input: { job: 7, report: true, agent: 'scout', title: 'Find callers' } }, { content: 'STATUS: DONE', job }).title, toolView({ name: 'delegate', input: { job: 7, report: true, agent: 'scout', title: 'Find callers' } }, { content: 'STATUS: DONE', job }).detail], ['Report', 'j7 scout · Find callers']);
    const longer = { ...job, report: `${job.report}line 1\n` };
    assert.deepEqual(toolView(call, { content: 'STATUS: DONE', job: longer }).lines.map((l) => l.text).slice(-2), ['line 8', '… +2 lines']);
  });
});

describe('code, links and tables, as a reader wants them', () => {
  const plain = (t) => t.replace(/\x1b\[[0-9;]*m/g, '');
  it('colours code in the language its block names: keywords, strings, numbers, comments — one over several lines too', () => {
    assert.equal(highlight('const s = "a // b"; // note', 'js', on), '\x1b[35mconst\x1b[39m s = \x1b[32m"a // b"\x1b[39m; \x1b[2m// note\x1b[22m', 'a comment mark inside a string is the string');
    assert.equal(highlight('x = 0x1F + 2.5', 'py', on), 'x = \x1b[33m0x1F\x1b[39m + \x1b[33m2.5\x1b[39m');
    assert.equal(highlight('echo $#  # count', 'sh', on), '\x1b[35mecho\x1b[39m $#  \x1b[2m# count\x1b[22m', 'a # inside a word is not a comment');
    const code = { comment: false };
    assert.equal(highlight('a /* open', 'go', on, code), 'a \x1b[2m/* open\x1b[22m');
    assert.equal(highlight('still */ return', 'go', on, code), '\x1b[2mstill */\x1b[22m \x1b[35mreturn\x1b[39m', 'the comment ran over to the next line');
    assert.equal(highlight('select * from t', 'sql', on), '\x1b[35mselect\x1b[39m * \x1b[35mfrom\x1b[39m t');
    assert.equal(highlight('+ added', 'diff', on), '\x1b[32m+ added\x1b[39m');
    assert.equal(highlight('- gone', 'diff', on), '\x1b[31m- gone\x1b[39m');
    assert.equal(highlight('if "quoted" 42', 'text', on), 'if "quoted" 42', 'output, a log, plain text: left as it came');
    assert.equal(highlight('if x', '', on), 'if x');
    const out = [];
    const r = createRenderer((t) => out.push(t), on);
    r.write('```ts\nlet a = 1;\n```\nlet a = 1;\n');
    assert.equal(out.join(''), '\x1b[35mlet\x1b[39m a = \x1b[33m1\x1b[39m;\n\nlet a = 1;\n', 'inside the block only');
  });

  it('makes an address a link the terminal opens, cut in two where it is wrapped and still one link each side; a pager gets none', () => {
    const withLinks = styles(true, { links: true });
    const url = 'https://example.com/a_long/path_with/underscores';
    const line = renderLine(`see ${url} now`, withLinks, { width: 30 });
    const opens = [...line.matchAll(/\x1b\]8;;([^\x07]*)\x07/g)].map((m) => m[1]);
    assert.ok(opens.filter(Boolean).every((u) => u === url) && opens.filter(Boolean).length >= 2, 'every piece opens the whole address');
    assert.equal(plain(line.replace(/\x1b\]8;;[^\x07]*\x07/g, '')), 'see\nhttps://example.com/a_long/pat\nh_with/underscores now', 'the words as they read, the underscores not taken for italics');
    assert.ok(line.split('\n').every((row) => row.replace(/\x1b\]8;;[^\x07]*\x07|\x1b\[[0-9;]*m/g, '').length <= 30), 'a link takes no room');
    assert.equal(renderLine(`see ${url}`, on, { width: 100 }), `see ${url}`, 'without links asked for, an address is the text alone');
    assert.equal(linked('at https://e.com/x.', withLinks), 'at \x1b]8;;https://e.com/x\x07https://e.com/x\x1b]8;;\x07.', 'in a line that is not markdown too, without the stop after it');
    assert.match(renderLine('[the docs](https://x.y/z)', withLinks), /^the docs \x1b\[2m\(\x1b\]8;;https:\/\/x\.y\/z\x07https:\/\/x\.y\/z\x1b\]8;;\x07\)\x1b\[22m$/);
  });

  it('gives a table\'s columns the room their words need, and turns rows of three columns or more into records when there is not enough', () => {
    const rows = ['| Key | What it does |', '|---|---|', '| Enter | send — while the model works, it reads the message with its next step |', '| Ctrl-O | the whole conversation in your pager, every command and all its output |'];
    const drawn = renderTable(rows, off, 60).split('\n');
    assert.match(drawn[1], /^│ Key {4}│ What it does {2,}│$/, 'the short column keeps to its longest word');
    assert.ok(drawn.every((l) => l.length <= 60));
    const wide = ['| File | Lines | What changed |', '|---|---|---|', '| test/app.test.js | 40 | a test for input with no trailing newline |'];
    assert.equal(renderTable(wide, off, 26), '• File: test/app.test.js\n  Lines: 40\n  What changed: a test for\n    input with no trailing\n    newline');
  });

  it('says the failures a request meets in words a person acts on, and keeps what came back faint', () => {
    assert.deepEqual(explained('529 {"type":"error","error":{"type":"overloaded_error"}}'), { text: "error: Anthropic's API is overloaded just now — nothing was lost; send it again in a minute", detail: '529 {"type":"error","error":{"type":"overloaded_error"}}' });
    assert.match(explained('429 rate_limit_error').text, /rate limited/);
    assert.match(explained('401 authentication_error: invalid x-api-key').text, /refused the credential/);
    assert.match(explained('prompt is too long: 210000 tokens > 200000 maximum').text, /no longer fits/);
    assert.match(explained('fetch failed').text, /no connection/);
    assert.deepEqual(explained('the tool broke'), { text: 'error: the tool broke' }, 'one it does not know is shown as it came');
  });

  it('shows what a command printed in colour without its escapes, and output that is a diff as one', () => {
    assert.equal(withoutColourCodes('⟨U+001B⟩[31mred⟨U+001B⟩[0m ⟨U+202E⟩'), 'red ⟨U+202E⟩', 'colour codes go; any other hidden character keeps its marker');
    const diff = toolView({ name: 'bash', input: { command: 'git diff' } }, { content: 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new', isError: false }, { full: true }).lines;
    assert.deepEqual(diff.map((l) => l.tone), ['plain', 'plain', 'plain', 'plain', 'del', 'add']);
    assert.deepEqual(toolView({ name: 'bash', input: { command: 'cat x' } }, { content: '-a\n+b', isError: false }).lines.map((l) => l.tone), ['plain', 'plain'], 'lines that only start with a sign are not a diff');
  });

  it('shows a question put to the user as a Question, with the answer under it', () => {
    const view = toolView({ name: 'ask', input: { question: 'Which port?\nmore', options: [] } }, { content: 'The user chose: 8080', isError: false });
    assert.deepEqual(view, { title: 'Question', detail: 'Which port?', lines: [{ text: 'The user chose: 8080', tone: 'plain' }] });
  });

  it('writes the conversation as Markdown: what was said quoted, replies as written, calls and thinking folded under their names', () => {
    const md = markdownOf(
      [
        { kind: 'header', route: 'opus', cwd: '~', block: '' },
        { kind: 'user', text: 'fix it\nplease' },
        { kind: 'thought', ms: 4000, text: 'The loop stops short.' },
        { kind: 'reply', raw: 'On it — **now**.' },
        { kind: 'tool', call: { name: 'bash', input: { command: 'echo ```' } }, result: { content: '```\nok', isError: false } },
        { kind: 'error', text: 'error: the API failed', detail: '500' },
        { kind: 'footer', text: '4s · 1 call' },
      ],
      { title: 'Sumo — shop' },
    );
    assert.equal(
      md,
      '# Sumo — shop\n\n**You**\n\n> fix it\n> please\n\n<details><summary>Thought for 4s</summary>\n\n```\nThe loop stops short.\n```\n\n</details>\n\nOn it — **now**.\n\n<details><summary>Bash(echo ```)</summary>\n\n````\n```\nok\n````\n\n</details>\n\n**error: the API failed** — 500\n\n_4s · 1 call_\n',
      'a fence longer than any in what it holds',
    );
  });
});

describe('plain mode, drawn for a screen reader', () => {
  it('reads a table as records and a code block by its name — no frames for a reader to spell out', () => {
    const plain = styles(false, { plain: true });
    const out = [];
    const r = createRenderer((t) => out.push(t), plain, { width: 100 });
    r.write('| file | change |\n|---|---|\n| app.js | +3 |\n\nok\n```js\nconst a = 1;\n```\n');
    r.end?.();
    const text = out.join('\n');
    assert.match(text, /- file: app\.js\n  change: \+3/);
    assert.match(text, /^code \(js\):\n+const a = 1;\n+end of code$/m, 'named in words, the code from the first column');
    assert.doesNotMatch(text, /\+-|\+---|\|/, 'no ASCII frame, rule or bar');
  });
});

describe('what a call came back with, on the screen', () => {
  it('folded, it is what was written for the screen when there is such a thing; in full, every word the model was given', () => {
    const call = { name: 'bash', input: { command: 'touch ~/x' } };
    const result = { content: 'touch: denied\n(the sandbox blocked a write — only these can be written: /a, /b)\n(the user declined: do not run it again)', isError: true, shown: 'touch: denied\ndeclined: not run outside the sandbox' };
    assert.deepEqual(toolView(call, result).lines.map((l) => l.text), ['touch: denied', 'declined: not run outside the sandbox']);
    assert.match(toolView(call, result, { full: true }).lines.map((l) => l.text).join('\n'), /only these can be written/);
  });
  it('folded, one very long line is cut to a few rows, not left to fill the window', () => {
    const call = { name: 'bash', input: { command: 'echo' } };
    const long = `paths: ${'/private/var/folders/xy/T, '.repeat(200)}`;
    const [line] = toolView(call, { content: long, isError: false }).lines;
    assert.ok(line.text.length <= 400, `${line.text.length} characters`);
    assert.match(line.text, / …$/);
    assert.equal(toolView(call, { content: long, isError: false }, { full: true }).lines[0].text, long, 'in full, all of it');
  });
});

describe('the rows between a reply\'s blocks', () => {
  it('are the same however the reply arrives: over a few hundred replies cut into chunks at random, what is written is what the whole reply writes, never two blank rows or one at either end, every row inside the width, and a blank row drawn over the line still arriving is the row then written', () => {
    // A generator with a seed, so a failure can be run again; its high bits, since the low ones of this kind repeat within a few draws.
    let seed = 20261208;
    const random = (n) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >>> 16) % n;
    };
    const table = '| Key | What it does |\n|---|---|\n| esc | stops the turn that is running now |\n| tab | completes a name |';
    const blocks = ['', '', '', 'A paragraph of several words that wraps in a narrow window.', 'Another.', '# Title', '## A heading', '- a bullet that goes on for a while', '- another', '  - nested', '  more of the item', '1. first', '2. second', '10. tenth', '- [ ] to do', '> quoted words that go on', '---', '```js\nconst a = 1;\n\n  return a;\n```', '```\nplain\n```', table, '   ', '-', '42', '**bold** to start'];
    for (let n = 0; n < 300; n++) {
      const reply = Array.from({ length: 1 + random(12) }, () => blocks[random(blocks.length)]).join('\n') + (random(3) === 0 ? '' : '\n'.repeat(1 + random(3)));
      const width = [20, 37, 77][random(3)];
      for (const s of [off, styles(false, { plain: true })]) {
        const whole = [];
        const all = createRenderer((t) => whole.push(t), s, { width });
        all.write(reply);
        all.flush();
        const rows = whole.join('').replace(/\n$/, '').split('\n');
        const said = `seed 20261208, reply ${n}, width ${width}:\n${reply}\n— drawn —\n${rows.join('\n')}`;
        assert.doesNotMatch(whole.join(''), /\n\n\n|^\n/, `two blank rows, or one at the top — ${said}`);
        assert.ok(!whole.join('').endsWith('\n\n'), `a blank row at the end — ${said}`);
        for (const row of rows) assert.ok(visible(row) <= width, `a row of ${visible(row)} — ${said}`);

        const parts = [];
        const live = createRenderer((t) => parts.push(t), s, { width });
        // A blank row drawn over what is arriving, and how much had been written when it was: it stays until something
        // is written, and what is written then begins with it.
        let over = null;
        for (let at = 0; at < reply.length; ) {
          const to = Math.min(reply.length, at + 1 + random(9));
          live.write(reply.slice(at, to));
          at = to;
          const tail = live.tail;
          for (const row of tail.split('\n')) assert.ok(visible(row) <= width, `a row of ${visible(row)} in what is still arriving — ${said}`);
          if (over !== null && parts.length > over.written) assert.equal(parts[over.written], '\n', `the blank row drawn over ${JSON.stringify(over.tail)} was not written — ${said}`);
          else if (over !== null) assert.ok(tail.startsWith('\n'), `the blank row drawn over ${JSON.stringify(over.tail)} went away, at ${JSON.stringify(tail)} — ${said}`);
          over = tail.startsWith('\n') ? { written: parts.length, tail } : null;
        }
        live.flush();
        assert.equal(parts.join(''), whole.join(''), `cut into chunks it is drawn otherwise — ${said}`);
      }
    }
  });
});

describe('a diff of two versions of a file', () => {
it('what /diff draws for a region is the region: over a few hundred small files, blank lines and missing last newlines among them, every count and every line drawn is the one that changed', () => {
  // A generator with a seed, so a failure can be run again.
  let seed = 20261129;
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const file = () => {
    const lines = Array.from({ length: random(7) }, () => ['', '', 'a', 'b', 'c'][random(5)]);
    return lines.length === 0 ? '' : lines.join('\n') + (random(3) === 0 ? '' : '\n');
  };
  const linesOf = (text) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));
  // The longest run of lines both keep, by the table: what the fewest changes are measured against.
  const kept = (a, b) => {
    const t = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) t[i][j] = a[i - 1] === b[j - 1] ? t[i - 1][j - 1] + 1 : Math.max(t[i - 1][j], t[i][j - 1]);
    return t[a.length][b.length];
  };
  const edit = { id: 'e', name: 'str_replace_based_edit_tool', input: { command: 'str_replace', path: 'f' } };
  for (let n = 0; n < 400; n++) {
    const [before, now] = [file(), file()];
    const [a, b] = [linesOf(before), linesOf(now)];
    const { regions, added, removed } = changedRegions(before, now);
    const same = kept(a, b);
    assert.deepEqual([added, removed], [b.length - same, a.length - same], `the fewest lines that changed: ${JSON.stringify([before, now])}`);
    // Put in place of what went, a region after another, what came makes the file as it is now.
    const made = [...a];
    let drawnAdded = 0;
    let drawnRemoved = 0;
    for (const region of regions) {
      const view = toolView(edit, { content: '', edit: region });
      const went = view.lines.filter((l) => l.tone === 'del').map((l) => l.text.replace(/^ *\d+ - /, ''));
      const came = view.lines.filter((l) => l.tone === 'add').map((l) => l.text.replace(/^ *\d+ \+ /, ''));
      assert.deepEqual(view.stat, { added: region.added, removed: region.removed }, `the count beside the name is the region's: ${JSON.stringify([before, now, region])}`);
      assert.deepEqual([came.length, went.length], [region.added, region.removed], `as many lines drawn as counted: ${JSON.stringify([before, now, view.lines])}`);
      const from = region.line - 1 + region.lead;
      assert.deepEqual(b.slice(from, from + came.length), came, `the lines that came, where the file has them now: ${JSON.stringify([before, now, region])}`);
      assert.equal(view.detail, `f:${from + 1}`, 'and the line named beside the file is the first that changed');
      drawnAdded += came.length;
      drawnRemoved += went.length;
      assert.deepEqual(made.slice(from, from + went.length), went, `the lines that went, where the file had them: ${JSON.stringify([before, now, region])}`);
      made.splice(from, went.length, ...came);
    }
    assert.deepEqual(made, b, `the regions, applied, make the file: ${JSON.stringify([before, now, regions])}`);
    assert.deepEqual([drawnAdded, drawnRemoved], [added, removed]);
  }
});

it('past its cap a diff is said to be past it: no count is given that was not counted', () => {
  const before = `${Array.from({ length: 1200 }, (_, i) => `row ${i}`).join('\n')}\n`;
  const now = `${Array.from({ length: 1100 }, (_, i) => `other ${i}`).join('\n')}\n`;
  assert.deepEqual(changedRegions(before, now), { regions: null, over: 1000 });
  // One line out of place in a long file is a region, however long the file.
  const moved = before.replace('row 7\n', '').replace('row 900\n', 'row 900\nrow 7\n');
  assert.deepEqual(changedRegions(before, moved).regions.map((r) => [r.line, r.added, r.removed]), [[7, 0, 1], [900, 1, 0]]);
});
});

describe('the columns a character takes', () => {
  it('are never fewer than Ink draws: over the Basic Multilingual Plane and the wide ranges past it, a row of six of any character folds on the screen where the count says it does', async () => {
    const scanned = [];
    const span = (from, to) => {
      for (let cp = from; cp <= to; cp++) {
        const ch = String.fromCodePoint(cp);
        // Not what a box ever holds, or what folds by other rules: controls, unassigned and private code points, surrogates, spaces.
        if (!/[\p{C}\p{Z}]/u.test(ch)) scanned.push(ch);
      }
    };
    span(0x21, 0xffff);
    for (const [from, to] of [[0x16fe0, 0x16fff], [0x17000, 0x18dff], [0x18e00, 0x191ff], [0x1aff0, 0x1b2ff], [0x1d300, 0x1d37f], [0x1f100, 0x1f2ff], [0x1f300, 0x1faff], [0x20000, 0x2001f]]) span(from, to);
    assert.ok(scanned.length > 60_000, `${scanned.length} characters scanned`);
    const short = [];
    for (let at = 0; at < scanned.length; at += 4096) {
      const some = scanned.slice(at, at + 4096);
      const tty = fakeTty({ columns: 12, rows: 10_000 });
      // Six of each and a mark at the end, in a box twelve columns wide: one column each is one row, two is two.
      const drawn = render(h(Box, { flexDirection: 'column', width: 12 }, ...some.map((ch, i) => h(Text, { key: i }, `${ch.repeat(6)}|`))), { stdout: tty.stdout, stdin: tty.stdin, debug: true, patchConsole: false, exitOnCtrlC: false });
      const lines = tty.screen().split('\n');
      drawn.unmount();
      let line = 0;
      for (const ch of some) {
        let rows = 1;
        while (line < lines.length && !lines[line].trimEnd().endsWith('|')) (line++, rows++);
        line++;
        const counted = visible(`${ch.repeat(6)}|`) > 12 ? 2 : 1;
        if (rows > counted) short.push(`U+${ch.codePointAt(0).toString(16).toUpperCase()}`);
      }
    }
    assert.deepEqual(short, [], 'characters Ink draws wider than they are counted');
  });

  it('counts a run of Hangul lead consonants as the screen draws it — two columns each — and a syllable built of its parts as one', () => {
    assert.equal(visible('ᄀ'.repeat(900)), 1800);
    assert.equal(visible('각'), 2);
    assert.equal(visible('한글'), 4);
    assert.equal(visible('䷀〈﹐\u{17000}\u{1f210}'), 10);
  });
});
