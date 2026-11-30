// The input box of the chat: what each key does to the text, the history, and the command menu.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bare, boxRows, cleanPaste, editor, keysOf, matchFiles, mentionAt, menuFor, menuOf, paste, press } from '../src/editor.mjs';

const COMMANDS = [{ name: 'fix' }, { name: 'feature' }, { name: 'dream' }];
const type = (state, text) => [...text].reduce((s, ch) => press(s, ch, {}).state, state);
const key = (state, k, input = '') => press(state, input, k, COMMANDS).state;
const ENTER = { return: true };

describe('the chat input box', () => {
  it('inserts at the cursor, and deletes on either side of it', () => {
    let s = type(editor(), 'helo');
    s = key(s, { leftArrow: true });
    s = type(s, 'l');
    assert.deepEqual([s.text, s.cursor], ['hello', 4]);
    s = key(s, { backspace: true });
    assert.deepEqual([s.text, s.cursor], ['helo', 3]);
    s = key(s, { delete: true });
    assert.deepEqual([s.text, s.cursor], ['hel', 3]);
    s = key(s, { rightArrow: true });
    assert.equal(s.cursor, 3, 'the cursor stops at the end');
  });

  it('submits on Enter, trimmed, and starts clean; an empty box submits nothing', () => {
    const sent = press(type(editor(), '  do it '), '\r', ENTER);
    assert.equal(sent.submit, 'do it');
    assert.deepEqual([sent.state.text, sent.state.cursor], ['', 0]);
    assert.equal(press(type(editor(), '   '), '\r', ENTER).submit, undefined);
  });

  it('takes a new line from backslash-Enter, Shift-Enter, Option-Enter and Ctrl-J instead of submitting', () => {
    const slash = press(type(editor(), 'one\\'), '\r', ENTER);
    assert.deepEqual([slash.submit, slash.state.text], [undefined, 'one\n']);
    for (const k of [{ return: true, shift: true }, { return: true, meta: true }]) {
      const r = press(type(editor(), 'one'), '\r', k);
      assert.deepEqual([r.submit, r.state.text], [undefined, 'one\n']);
    }
    assert.equal(press(type(editor(), 'one'), 'j', { ctrl: true }).state.text, 'one\n');
  });

  it('recalls what was sent with Up and comes back to the draft with Down', () => {
    let s = press(type(editor(), 'first'), '\r', ENTER).state;
    s = press(type(s, 'second'), '\r', ENTER).state;
    s = type(s, 'draft');
    s = key(s, { upArrow: true });
    assert.equal(s.text, 'second');
    s = key(s, { upArrow: true });
    assert.equal(s.text, 'first');
    s = key(s, { upArrow: true });
    assert.equal(s.text, 'first', 'the oldest entry is the end of the road');
    s = key(key(s, { downArrow: true }), { downArrow: true });
    assert.deepEqual([s.text, s.cursor], ['draft', 5]);
  });

  it('moves between the lines of a multi-line text before it reaches for history', () => {
    let s = press(type(editor(), 'old'), '\r', ENTER).state;
    s = paste(s, 'abcdef\nxy\nlast line');
    s = key(s, { upArrow: true });
    assert.equal(s.cursor, 'abcdef\nxy'.length, 'a shorter line takes the cursor at its end');
    s = key(s, { upArrow: true });
    assert.deepEqual([s.text, s.cursor], ['abcdef\nxy\nlast line', 2], 'the column is kept where the line is long enough');
    s = key(s, { downArrow: true });
    assert.equal(s.cursor, 'abcdef\nxy'.length);
    s = key(key(s, { upArrow: true }), { upArrow: true });
    assert.equal(s.text, 'old', 'Up on the first line is history');
  });

  it('moves vertically by whole graphemes, so subsequent edits cannot split an emoji or accent', () => {
    for (const glyph of ['😀', 'e\u0301', '👨‍👩‍👧‍👦']) {
      const up = key(paste(editor(), `${glyph}\nx`), { upArrow: true });
      assert.equal(up.cursor, glyph.length, 'Up keeps a one-character column');
      assert.equal(key(up, { backspace: true }).text, '\nx');
      const base = paste(editor(), `x\n${glyph}`);
      const down = key({ ...base, cursor: 1 }, { downArrow: true });
      assert.equal(down.cursor, base.text.length, 'Down keeps a one-character column');
      const deleted = key(key(down, { leftArrow: true }), { delete: true });
      assert.equal(deleted.text, 'x\n');
      assert.equal(deleted.text.isWellFormed(), true);
    }
  });

  it('knows the line keys: Ctrl-A, Ctrl-E, Ctrl-U, Ctrl-K, Ctrl-W', () => {
    let s = paste(editor(), 'one\ntwo three');
    s = key(s, { ctrl: true }, 'a');
    assert.equal(s.cursor, 4, 'the start of the line the cursor is on');
    s = key(s, { ctrl: true }, 'e');
    assert.equal(s.cursor, 13);
    s = key(s, { ctrl: true }, 'w');
    assert.equal(s.text, 'one\ntwo ');
    s = key(s, { ctrl: true }, 'u');
    assert.deepEqual([s.text, s.cursor], ['one\n', 4]);
    s = key(type(s, 'abc'), { ctrl: true }, 'a');
    s = key(s, { ctrl: true }, 'k');
    assert.equal(s.text, 'one\n');
  });

  it('goes back a word at once in a long paste: the word is found from the cursor, not from every place before it', () => {
    // A pasted blob is one word of many thousand characters; found by a pattern tried from each of them, the key took seconds.
    const blob = 'a'.repeat(30_000);
    let s = paste(editor(), `${blob} two  `);
    const began = performance.now();
    s = key(s, { ctrl: true }, 'w');
    assert.deepEqual([s.text, s.cursor], [`${blob} `, 30_001], 'the word before the cursor, and the spaces after it');
    s = key(s, { leftArrow: true, meta: true });
    assert.equal(s.cursor, 0, 'to the start of the blob');
    const took = performance.now() - began;
    assert.ok(took < 100, `${Math.round(took)} ms for two word keys`);
  });

  it('Ctrl-U at the start of a line takes the line above, so pressing it again clears a box of many lines', () => {
    let s = paste(editor(), 'one\n• two\n• three\n');
    assert.equal(s.cursor, s.text.length, 'on the empty last line, as after a paste that ends in a newline');
    s = key(s, { ctrl: true }, 'u');
    assert.deepEqual([s.text, s.cursor], ['one\n• two\n', 10]);
    s = key(s, { ctrl: true }, 'u');
    assert.deepEqual([s.text, s.cursor], ['one\n', 4]);
    s = key(key(s, { ctrl: true }, 'u'), { ctrl: true }, 'u');
    assert.deepEqual([s.text, s.cursor], ['', 0], 'and at the top there is nothing left to take');

    // What stands after the cursor is kept: only the line above goes.
    s = key(paste(editor(), 'one\ntwo\nthree'), { ctrl: true }, 'a');
    s = key(s, { ctrl: true }, 'u');
    assert.deepEqual([s.text, s.cursor], ['one\nthree', 4]);
  });

  it('takes keys that arrive in one burst as the separate keys they were', () => {
    assert.deepEqual(keysOf('a', {}), [['a', {}]]);
    assert.deepEqual(keysOf('', { upArrow: true }), [['', { upArrow: true }]]);
    assert.deepEqual(keysOf('ok\x7f\t\r', {}), [['o', {}], ['k', {}], ['', { backspace: true }], ['', { tab: true }], ['\r', { return: true }]]);
    const burst = keysOf('go\rnext', {}).reduce((r, [input, k]) => ({ ...press(r.state, input, k), sent: [...r.sent, press(r.state, input, k).submit] }), { state: editor(), sent: [] });
    assert.deepEqual(burst.sent.filter(Boolean), ['go'], 'typed ahead of a busy screen, Enter still sends');
    assert.equal(burst.state.text, 'next');
  });

  it('pastes text whole, with its line ends made plain, and does not submit it', () => {
    const s = paste(type(editor(), 'a'), 'x\r\ny\rz');
    assert.deepEqual([s.text, s.cursor], ['ax\ny\nz', 6]);
  });

  it('offers the commands a slash could mean, and completes the chosen one', () => {
    assert.deepEqual(menuFor('/f', COMMANDS).map((c) => c.name), ['fix', 'feature']);
    assert.deepEqual(menuFor('/', COMMANDS).length, 3);
    assert.deepEqual(menuFor('/fix the bug', COMMANDS), [], 'once the arguments start the menu is gone');
    assert.deepEqual(menuFor('fix', COMMANDS), []);

    const tabbed = key(type(editor(), '/f'), { tab: true });
    assert.deepEqual([tabbed.text, tabbed.cursor], ['/fix ', 5]);
    const second = key(key(type(editor(), '/f'), { downArrow: true }), { tab: true });
    assert.equal(second.text, '/feature ');

    const partial = press(type(editor(), '/dr'), '\r', ENTER, COMMANDS);
    assert.deepEqual([partial.submit, partial.state.text], [undefined, '/dream '], 'Enter on half a command finishes the command');
    assert.equal(press(type(editor(), '/dream'), '\r', ENTER, COMMANDS).submit, '/dream');
  });

  it('offers a command\'s choices for the argument being typed, one argument at a time, and completes the chosen one', () => {
    const MODELS = ['haiku', 'sonnet', 'opus'];
    const EFFORTS = ['low', 'high'];
    const model = { name: 'model', hint: 'the route', choices: (given) => (given.length === 0 ? MODELS : given.length === 1 && given[0] !== 'haiku' ? EFFORTS : []) };
    const all = [...COMMANDS, model];
    const k = (state, k, input = '') => press(state, input, k, all).state;

    assert.deepEqual(menuFor('/model ', all).map((c) => c.label), ['haiku', 'sonnet', 'opus']);
    assert.deepEqual(menuFor('/model s', all).map((c) => c.label), ['sonnet']);
    assert.deepEqual(menuFor('/model sonnet ', all).map((c) => c.label), ['low', 'high']);
    assert.deepEqual(menuFor('/model haiku ', all), [], 'nothing to choose after haiku');
    assert.deepEqual(menuFor('/model sonnet high ', all), []);
    assert.deepEqual(menuFor('/fix ', all), [], 'a command without choices has no menu once its arguments start');
    assert.deepEqual(menuFor('/mo', all).map((c) => c.label), ['/model']);
    // A choice may bring a hint of its own, shown beside it as a command's is.
    const resume = { name: 'resume', hint: 'pick one up', choices: () => [{ name: 'a1b2c3d4', hint: '3h ago · simba' }, 'bare'] };
    assert.deepEqual(menuFor('/resume ', [resume]), [
      { name: 'a1b2c3d4', label: 'a1b2c3d4', hint: '3h ago · simba', complete: '/resume a1b2c3d4 ' },
      { name: 'bare', label: 'bare', hint: '', complete: '/resume bare ' },
    ]);
    assert.deepEqual(menuFor('/resume a1', [resume]).map((c) => c.label), ['a1b2c3d4']);

    const tabbed = k(type(editor(), '/model s'), { tab: true });
    assert.deepEqual([tabbed.text, tabbed.cursor], ['/model sonnet ', 14]);
    const second = k(k(tabbed, { downArrow: true }), { tab: true });
    assert.equal(second.text, '/model sonnet high ');
    const partial = press(type(editor(), '/model op'), '\r', ENTER, all);
    assert.deepEqual([partial.submit, partial.state.text], [undefined, '/model opus '], 'Enter on half a choice finishes the choice');
    assert.equal(press(type(editor(), '/model opus'), '\r', ENTER, all).submit, '/model opus');
    assert.equal(press(type(editor(), '/model opus '), '\r', ENTER, all).submit, undefined, 'a choice is still open');
    assert.equal(press(k(type(editor(), '/model opus '), { downArrow: true }), '\r', ENTER, all).state.text, '/model opus high ');
  });

  it('treats a character made of several code units as the one character it is', () => {
    let s = paste(editor(), 'a😀👨‍👩‍👧');
    s = key(s, { backspace: true });
    assert.equal(s.text, 'a😀', 'a family is one keystroke to delete');
    s = key(s, { leftArrow: true });
    assert.equal(s.cursor, 1, 'the cursor never stops inside a character');
    s = key(s, { delete: true });
    assert.equal(s.text, 'a');
    s = key(key(paste(s, '😀'), { leftArrow: true }), { rightArrow: true });
    assert.equal(s.cursor, 3);
  });

  it('moves and deletes by word with Option, and Ctrl-D deletes ahead', () => {
    let s = type(editor(), 'one two three');
    s = key(s, { meta: true, leftArrow: true });
    assert.equal(s.cursor, 8);
    s = key(s, { meta: true }, 'b');
    assert.equal(s.cursor, 4);
    s = key(s, { meta: true }, 'f');
    assert.equal(s.cursor, 7);
    s = key(s, { meta: true, rightArrow: true });
    assert.equal(s.cursor, 13);
    s = key(s, { meta: true, backspace: true });
    assert.equal(s.text, 'one two ');
    s = key(key(s, { ctrl: true }, 'a'), { ctrl: true }, 'd');
    assert.equal(s.text, 'ne two ');
  });

  it('walks past a recalled command to the entries before it, and back to the draft', () => {
    let s = press(type(editor(), 'older'), '\r', ENTER, COMMANDS).state;
    s = press(type(s, '/dream'), '\r', ENTER, COMMANDS).state;
    s = type(s, 'draft');
    s = key(s, { upArrow: true });
    assert.equal(s.text, '/dream');
    s = key(s, { upArrow: true });
    assert.equal(s.text, 'older', 'the menu of a recalled command does not catch the arrows');
    s = key(key(s, { downArrow: true }), { downArrow: true });
    assert.equal(s.text, 'draft');
  });

  it('gives a recalled entry its menus back once it is changed: cleared and a slash typed, the commands; an @, the files — and the draft is still there', () => {
    const files = () => ['src/app.js'];
    let s = press(type(editor(), 'older'), '\r', ENTER, COMMANDS).state;
    s = type(s, 'my draft');
    s = key(s, { upArrow: true });
    assert.equal(s.text, 'older');
    assert.deepEqual(menuOf(s, COMMANDS, files), [], 'recalled as it was, it has none: the arrows walk history');
    s = key(s, { ctrl: true }, 'u');
    s = type(s, '/');
    assert.deepEqual(menuOf(s, COMMANDS, files).map((c) => c.name), ['fix', 'feature', 'dream'], 'the commands');
    s = key(s, { backspace: true });
    s = type(s, '@ap');
    assert.deepEqual(menuOf(s, COMMANDS, files).map((c) => c.name), ['src/app.js'], 'the files');
    s = key(key(s, { ctrl: true }, 'u'), { downArrow: true });
    assert.equal(s.text, 'my draft', 'Down still comes back to the draft');
  });

  it('keeps a control key in a burst a control key', () => {
    assert.deepEqual(keysOf('ab\x03', {}), [['a', {}], ['b', {}], ['c', { ctrl: true }]]);
  });
});

describe('naming a file with @', () => {
  const FILES = ['README.md', 'src/cart.js', 'src/cart.test.js', 'src/checkout/cart-total.js', 'docs/carts.md', 'package.json'];
  const files = (query) => matchFiles(FILES, query);

  it('finds the mention the cursor stands at the end of, and nothing in an address or a word', () => {
    assert.deepEqual(mentionAt({ text: 'see @src/ca', cursor: 11 }), { from: 4, query: 'src/ca' });
    assert.deepEqual(mentionAt({ text: '@', cursor: 1 }), { from: 0, query: '' });
    assert.equal(mentionAt({ text: 'mail me@home', cursor: 12 }), null, 'an address is not a mention');
    assert.equal(mentionAt({ text: 'see @src then', cursor: 13 }), null, 'only the one being typed');
    assert.deepEqual(mentionAt({ text: 'see @src then', cursor: 8 }), { from: 4, query: 'src' }, 'wherever in the text the cursor is');
  });

  it('offers the files the letters could mean: a name that starts with them first, the shorter path first', () => {
    assert.deepEqual(matchFiles(FILES, 'car'), ['src/cart.js', 'docs/carts.md', 'src/cart.test.js', 'src/checkout/cart-total.js']);
    assert.deepEqual(matchFiles(FILES, 'SRC/'), ['src/cart.js', 'src/cart.test.js', 'src/checkout/cart-total.js'], 'a path that starts with them, whatever the case');
    assert.deepEqual(matchFiles(FILES, 'total'), ['src/checkout/cart-total.js']);
    assert.deepEqual(matchFiles(FILES, 'zzz'), []);
    assert.equal(matchFiles(Array.from({ length: 50 }, (_, i) => `f${i}.js`), 'f').length, 8, 'no more than the menu holds');
  });

  it('puts the picked path where the mention was, with the rest of the text after it, and sends nothing', () => {
    let s = type(editor(), 'compare @car with the docs');
    s = { ...s, cursor: 'compare @car'.length };
    assert.deepEqual(menuOf(s, COMMANDS, files).map((m) => m.label), ['src/cart.js', 'docs/carts.md', 'src/cart.test.js', 'src/checkout/cart-total.js']);
    const picked = press(s, '', { downArrow: true }, COMMANDS, files).state;
    const done = press(picked, '\r', ENTER, COMMANDS, files);
    assert.equal(done.submit, undefined, 'Enter on the menu picks');
    assert.equal(done.state.text, 'compare docs/carts.md  with the docs');
    assert.equal(done.state.cursor, 'compare docs/carts.md '.length, 'the cursor after the path, ready for the next word');
    assert.deepEqual(menuOf(done.state, COMMANDS, files), [], 'and the menu is gone');
    // A menu Esc shut stays shut for that text, and opens again when the text changes.
    const shut = { ...s, shut: s.text };
    assert.deepEqual(menuOf(shut, COMMANDS, files), []);
    assert.equal(press(shut, '\r', ENTER, COMMANDS, files).submit, 'compare @car with the docs', 'Enter then sends what is written');
    assert.deepEqual(menuOf(press(shut, 't', {}, COMMANDS, files).state, COMMANDS, files).map((m) => m.label), matchFiles(FILES, 'cart'), 'a letter more, and it is open again');
    // The slash menu is as it was, and without a list of files nothing is offered.
    assert.deepEqual(menuOf(type(editor(), '/f'), COMMANDS, files).map((m) => m.label), ['/fix', '/feature']);
    assert.deepEqual(menuOf(s, COMMANDS), []);
  });
});

describe('taking a change back, and putting back what was cut', () => {
  const UNDO = '\x1f';
  it('undoes with Ctrl-_: a run of letters typed is one change, a space or a cut another', () => {
    let s = type(editor(), 'hello world');
    assert.equal(s.text, 'hello world');
    s = key(s, {}, UNDO);
    assert.equal(s.text, 'hello ', 'the last word, typed in one run, goes at once');
    s = key(s, {}, UNDO);
    assert.equal(s.text, 'hello', 'then the space');
    s = key(s, { ctrl: true }, 'w');
    assert.equal(s.text, '');
    s = key(s, {}, UNDO);
    assert.deepEqual([s.text, s.cursor], ['hello', 5], 'a cut comes back, the cursor where it was');
    s = key(key(s, {}, UNDO), {}, UNDO);
    assert.equal(s.text, '', 'past the first change there is nothing more to take back');
  });

  it('keeps what Ctrl-U, Ctrl-K, Ctrl-W, Option-Backspace and Option-D cut, for Ctrl-Y to put back', () => {
    let s = type(editor(), 'one two three');
    s = key(s, { ctrl: true }, 'w');
    assert.equal(s.kill, 'three');
    s = key(s, { ctrl: true }, 'a');
    s = key(s, { meta: true }, 'd');
    assert.deepEqual([s.text, s.kill], [' two ', 'one'], 'Option-D cuts the word after the cursor');
    s = key(s, { ctrl: true }, 'e');
    s = key(s, { ctrl: true }, 'y');
    assert.equal(s.text, ' two one', 'Ctrl-Y puts the last cut back where the cursor is');
    s = key(s, { ctrl: true }, 'u');
    assert.deepEqual([s.text, s.kill], ['', ' two one']);
    const sent = press(type(s, 'x'), '\r', ENTER);
    assert.equal(key(sent.state, { ctrl: true }, 'y').text, ' two one', 'what was cut outlives a message sent');
  });

  it('moves a character at a time with Ctrl-B and Ctrl-F', () => {
    let s = type(editor(), 'abc');
    s = key(key(s, { ctrl: true }, 'b'), { ctrl: true }, 'b');
    assert.equal(s.cursor, 1);
    s = key(s, { ctrl: true }, 'f');
    assert.equal(s.cursor, 2);
  });

  it('deletes a marker for an image or a long paste whole with Backspace, never a character of it', () => {
    assert.equal(key(paste(editor(), 'see [Image #2] '), { backspace: true }).text, 'see ');
    assert.equal(key(paste(editor(), 'and [Pasted text #1 +40 lines]'), { backspace: true }).text, 'and ');
    assert.equal(key(paste(editor(), 'plain [text]'), { backspace: true }).text, 'plain [text', 'brackets that are no marker go a character at a time');
  });
});

describe('Ctrl-R: looking back through what was sent', () => {
  const history = ['git status', 'npm test', 'fix the parser', 'npm run lint'];
  const R = { ctrl: true };
  it('finds the newest line holding what is typed, then older ones, and says when there are no more', () => {
    let s = type(editor(history), 'my draft');
    s = key(s, R, 'r');
    assert.deepEqual(s.search.query, '');
    s = type(s, 'np');
    assert.deepEqual([s.text, s.search.at], ['npm run lint', 3]);
    s = key(s, R, 'r');
    assert.deepEqual([s.text, s.search.at], ['npm test', 1], 'Ctrl-R again goes further back');
    s = key(s, R, 'r');
    assert.deepEqual([s.text, s.search.end, s.search.failed], ['npm test', true, false], 'nothing further back keeps what was found');
    s = type(s, 'zz');
    assert.equal(s.search.failed, true, 'what nothing holds is said');
    s = key(s, { backspace: true });
    s = key(s, { backspace: true });
    assert.equal(s.text, 'npm run lint', 'and taking letters away finds again from the newest');
  });

  it('keeps what it found on Enter, to send or edit; Esc and Ctrl-C put the draft back', () => {
    let s = type(editor(history), 'my draft');
    s = type(key(s, R, 'r'), 'fix');
    const kept = press(s, '\r', ENTER);
    assert.deepEqual([kept.submit, kept.state.text, kept.state.search], [undefined, 'fix the parser', null], 'Enter keeps it in the box and sends nothing');
    for (const k of [[{ escape: true }, ''], [{ ctrl: true }, 'c'], [{ ctrl: true }, 'g']]) {
      const back = key(type(key(s, R, 'r'), 'git'), ...k);
      assert.deepEqual([back.text, back.search], ['my draft', null]);
    }
  });
});

describe('what the box takes from a paste, and finds in a command', () => {
  it('takes out the characters nobody sees — direction overrides, zero-width spaces, hidden tag letters — and keeps the emoji joiners', () => {
    assert.deepEqual(cleanPaste('a\u202eb\u200bc\u{E0041}d'), { text: 'abcd', removed: 3 });
    assert.deepEqual(cleanPaste('👨‍👩‍👧 ✔️'), { text: '👨‍👩‍👧 ✔️', removed: 0 }, 'the joiner and the selector an emoji is made of stay');
  });

  it('finds a command by its letters in order, the ones it starts with first', () => {
    const commands = [{ name: 'review' }, { name: 'resume' }, { name: 'model' }, { name: 'memory' }];
    assert.deepEqual(menuFor('/rsm', commands).map((m) => m.name), ['resume']);
    assert.deepEqual(menuFor('/m', commands).map((m) => m.name), ['model', 'memory', 'resume'], 'a command that starts with it, then one that holds it');
    assert.deepEqual(menuFor('/xyz', commands), []);
  });
});

describe('the rows the box draws, and the keys that go by them', () => {
  const rowsOf = (text, width) => boxRows(text, width).map(([from, to]) => text.slice(from, to));

  it('folds a line as the screen does: before the word that does not fit, a word wider than the box at its edge, a wide character as two columns', () => {
    assert.deepEqual(rowsOf('one two three four', 9), ['one two ', 'three ', 'four']);
    assert.deepEqual(rowsOf('a\n\nb', 9), ['a', '', 'b'], 'a line of the text is a row, an empty one too');
    assert.deepEqual(rowsOf('x'.repeat(25), 10), ['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)]);
    assert.deepEqual(rowsOf('漢字'.repeat(5), 9), ['漢字漢字', '漢字漢字', '漢字'], 'four of them fill nine columns: the fifth would be cut in half');
    assert.deepEqual(rowsOf('😀'.repeat(7), 6).join(''), '😀'.repeat(7), 'and no emoji is split between rows');
    assert.deepEqual(rowsOf('one two', undefined), ['one two'], 'with no width a row is a line');
  });

  it('moves Up and Down by the rows of a line that wraps, and reaches for history only from the first and the last', () => {
    const up = (s, width) => press(s, '', { upArrow: true }, COMMANDS, null, width).state;
    const down = (s, width) => press(s, '', { downArrow: true }, COMMANDS, null, width).state;
    let s = press(type(editor(), 'old'), '\r', ENTER).state;
    // Three rows of ten columns: `aaaa bbbb `, `cccc dddd `, `eeee`.
    s = type(s, 'aaaa bbbb cccc dddd eeee');
    s = up(s, 10);
    assert.deepEqual([s.text, s.cursor], ['aaaa bbbb cccc dddd eeee', 14], 'a row up, the column kept');
    s = up(s, 10);
    assert.equal(s.cursor, 4, 'and another');
    s = down(s, 10);
    assert.equal(s.cursor, 14);
    s = up(up(s, 10), 10);
    assert.equal(s.text, 'old', 'Up on the first row is history');
    s = down(s, 10);
    assert.equal(s.text, 'aaaa bbbb cccc dddd eeee', 'and Down from it the draft again');
    // A row a long word goes on from: the cursor stops on its last character, not at the start of the next row.
    let long = type(editor(), 'x'.repeat(25));
    long = up(long, 10);
    assert.equal(long.cursor, 15);
    long = { ...long, cursor: 19 };
    assert.equal(up(long, 10).cursor, 9, 'the last column of the row above');
  });

  it('sends a command typed whole on Enter, and takes one of its choices only after Tab or an arrow picked it', () => {
    const commands = [{ name: 'copy', choices: (given) => (given.length === 0 ? ['code'] : []) }, { name: 'model', choices: (given) => (given.length === 0 ? ['auto', 'opus'] : []) }];
    const tab = (s) => press(s, '', { tab: true }, commands).state;
    const enter = (s) => press(s, '\r', ENTER, commands);
    const down = (s) => press(s, '', { downArrow: true }, commands).state;
    let s = tab(type(editor(), '/cop'));
    assert.equal(s.text, '/copy ');
    assert.equal(bare(s), true, 'no choice is picked yet');
    assert.equal(enter(s).submit, '/copy', 'Enter sends the command, not its first choice');
    assert.equal(enter(type(editor(), '/model ')).submit, '/model');
    assert.equal(tab(s).text, '/copy code ', 'Tab picks the choice');
    s = down(type(editor(), '/model '));
    assert.deepEqual([s.pick, bare(s)], [0, false], 'Down steps onto the first');
    s = down(s);
    assert.equal(enter(s).state.text, '/model opus ', 'and Enter takes the one stepped onto');
    s = press(type(editor(), '/model '), '', { upArrow: true }, commands).state;
    assert.equal(s.pick, 1, 'Up steps onto the last');
    // A choice half typed is still completed by Enter, as before.
    assert.equal(enter(type(editor(), '/model o')).state.text, '/model opus ');
  });
});
