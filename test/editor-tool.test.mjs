// The file editor the model is given: what view, str_replace and insert answer at a file's edges.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runEditor } from '../src/tools.mjs';
import './fixtures/env-sandbox.mjs';

function folder(files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sumo-editor-tool-')));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const ctx = { cwd: dir, roots: [dir], env: {} };
  return { dir, edit: (input) => runEditor(input, ctx), read: (name) => readFileSync(join(dir, name), 'utf8') };
}

test('a view past the end of a file says how many lines it has, and an empty file is said to be empty — never an empty answer', () => {
  const f = folder({ 'a.txt': 'one\ntwo\n', 'empty.txt': '' });
  const past = f.edit({ command: 'view', path: 'a.txt', view_range: [50, 60] });
  assert.equal(past.isError, true);
  assert.match(past.content, /a\.txt has 2 lines: there is nothing at line 50/);
  const empty = f.edit({ command: 'view', path: 'empty.txt' });
  assert.equal(empty.isError, false);
  assert.match(empty.content, /empty\.txt is empty/);
  assert.match(f.edit({ command: 'view', path: 'a.txt', view_range: [2, 60] }).content, /^2\ttwo/, 'a range that starts inside the file is shown to its end');
});

test('an old_str that ends in a newline is still found when a line of it differs only by a trailing space or its indentation', () => {
  const f = folder({ 'a.js': 'function f() {\n  x = 1 \n  y = 2\n}\n' });
  // The line has a space at its end that the model did not copy; its old_str ends in the newline.
  const spaced = f.edit({ command: 'str_replace', path: 'a.js', old_str: '  x = 1\n', new_str: '  x = 5\n' });
  assert.equal(spaced.isError, false, spaced.content);
  assert.match(spaced.content, /old_str matched without trailing spaces/);
  assert.equal(f.read('a.js'), 'function f() {\n  x = 5\n  y = 2\n}\n');
  // Two lines at the wrong depth, ending in a newline: the replacement is set in at the file's depth, and the line after it stays where it was.
  const deep = f.edit({ command: 'str_replace', path: 'a.js', old_str: 'x = 5\ny = 2\n', new_str: 'x = 7\ny = 8\n' });
  assert.equal(deep.isError, false, deep.content);
  assert.match(deep.content, /old_str matched without its indentation/);
  assert.equal(f.read('a.js'), 'function f() {\n  x = 7\n  y = 8\n}\n');
});

test('a loose match on the last line of a file with no final newline, or in a file of CRLF lines, replaces that line and no more', () => {
  const f = folder({ 'end.txt': 'one\n  two ', 'crlf.txt': 'one\r\n  two \r\nthree\r\n' });
  assert.equal(f.edit({ command: 'str_replace', path: 'end.txt', old_str: '  two\n', new_str: '  2\n' }).isError, false);
  assert.equal(f.read('end.txt'), 'one\n  2\n');
  assert.equal(f.edit({ command: 'str_replace', path: 'crlf.txt', old_str: '  two\n', new_str: '  2\n' }).isError, false);
  assert.equal(f.read('crlf.txt'), 'one\r\n  2\r\nthree\r\n');
});

test("an insert into a file of CRLF lines ends its lines as the file does, wherever it lands", () => {
  const f = folder({ 'crlf.txt': 'one\r\ntwo\r\n', 'open.txt': 'one\r\ntwo', 'lf.txt': 'one\ntwo\n' });
  f.edit({ command: 'insert', path: 'crlf.txt', insert_line: 1, insert_text: 'new\nnewer\n' });
  assert.equal(f.read('crlf.txt'), 'one\r\nnew\r\nnewer\r\ntwo\r\n');
  f.edit({ command: 'insert', path: 'crlf.txt', insert_line: 99, insert_text: 'last\n' });
  assert.equal(f.read('crlf.txt'), 'one\r\nnew\r\nnewer\r\ntwo\r\nlast\r\n');
  // After a last line with no ending of its own.
  f.edit({ command: 'insert', path: 'open.txt', insert_line: 2, insert_text: 'three\n' });
  assert.equal(f.read('open.txt'), 'one\r\ntwo\r\nthree');
  f.edit({ command: 'insert', path: 'lf.txt', insert_line: 0, insert_text: 'zero\n' });
  assert.equal(f.read('lf.txt'), 'zero\none\ntwo\n', 'a file of plain newlines is left with plain newlines');
});

test('an insert that does not say after which line is refused, not put at the top of the file', () => {
  const f = folder({ 'a.txt': 'one\n' });
  const refused = f.edit({ command: 'insert', path: 'a.txt', insert_text: '// top?\n' });
  assert.equal(refused.isError, true);
  assert.match(refused.content, /insert needs insert_line/);
  assert.equal(f.read('a.txt'), 'one\n');
  assert.equal(f.edit({ command: 'insert', path: 'a.txt', insert_line: 0, insert_text: 'zero\n' }).isError, false, 'line 0, said, is the top');
});
