// Taking the secrets out of a long text is work that grows with the text and no faster, and never throws: an output of
// megabytes is redacted on the thread the chat runs on, and one that froze it froze every turn and every job with it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact, redactLong } from '../src/redact.mjs';

const MB = 1024 * 1024;
const fill = (unit, size) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
const KEY = `-----BEGIN RSA PRIVATE KEY-----\n${`${'QUJD'.repeat(16)}\n`.repeat(25)}-----END RSA PRIVATE KEY-----`;
/** The shapes that cost the most: each was quadratic, or threw, in a pattern as it once stood. */
const WORST = {
  'BEGIN lines with no END': (size) => fill('-----BEGIN RSA PRIVATE KEY-----\n', size),
  'BEGIN lines with words between and no END': (size) => fill('-----BEGIN PRIVATE KEY----- and some words that are no key at all\n', size),
  'a key header and a base64 body with no END': (size) => `-----BEGIN PRIVATE KEY-----\n${fill(`${'QUJD'.repeat(16)}\n`, size)}`,
  'one unbroken token': (size) => fill('aB3', size),
  'one unbroken token after password=': (size) => `password=${fill('aB3', size)}`,
  'one unbroken token after Bearer': (size) => `Authorization: Bearer ${fill('aB3', size)}`,
  "a test runner's lines": (size) => fill('ok 123 - the cart keeps its total when a line is removed (12.5ms)\n', size),
  'a long dotted run': (size) => fill('a.b.c.d://e.f', size),
  'names of secrets with nothing after them': (size) => fill('password:   ', size),
  'hidden characters': (size) => fill('a\u200bb\x1b[31m', size),
};

test('the worst 8 MB there is — key headers with no end, one unbroken token, a flood of lines — is redacted in a couple of seconds, by the whole and in pieces, and nothing throws', () => {
  for (const [name, make] of Object.entries(WORST)) {
    const text = make(8 * MB);
    for (const [how, fn] of [['in pieces', redactLong], ['whole', redact]]) {
      const began = Date.now();
      const out = fn(text);
      const took = Date.now() - began;
      assert.equal(typeof out.text, 'string');
      assert.ok(took < 2500, `${name}, ${how}: ${took} ms`);
    }
  }
});

test('a private key is still taken out whole, however much stands around it — and one with no end, or cut from its beginning, as the half it is', () => {
  const around = fill('ok 1 - a line of a test run\n', MB);
  const out = redact(`${around}${KEY}\n${around}`);
  assert.equal(out.count, 1);
  assert.doesNotMatch(out.text, /QUJD|PRIVATE KEY/);
  assert.equal(out.text.length, 2 * MB + '[redacted]\n'.length);
  // Many key headers that are only words, then a real key: the real one goes, the words stay.
  const named = redact(`${'the header reads -----BEGIN RSA PRIVATE KEY----- in the docs\n'.repeat(2000)}${KEY}\nafter`);
  assert.equal(named.count, 1);
  assert.doesNotMatch(named.text, /QUJD/);
  assert.equal(named.text.match(/in the docs/g).length, 2000);
  assert.ok(named.text.endsWith('\nafter'));
  // Cut where a line ends, as a capped output is: its first ten lines, and the rest.
  const lines = KEY.split('\n');
  assert.equal(redact(`before\n${lines.slice(0, 10).join('\n')}`).text, 'before\n[redacted]', 'a key with no end');
  assert.equal(redact(`${lines.slice(10).join('\n')}\nafter`).text, '[redacted]\nafter', 'a key with no beginning');
});

test('a long text redacted in pieces loses every secret a whole pass would: a key or an assignment lying across the place two pieces meet, a token on any line, a credential by its value', () => {
  const line = 'ok 1 - a line of a test run that says nothing secret\n';
  const token = `sk-ant-api03-${'a1B2'.repeat(12)}`;
  // Every offset of the secret against the pieces: the padding before it moves it a few characters at a time.
  for (let pad = 0; pad < line.length; pad += 7) {
    const before = `${'x'.repeat(pad)}\n${fill(line, 300 * 1024)}`;
    const text = [before, KEY, fill(line, 300 * 1024), `api_key =\n  "${'z9Y8'.repeat(6)}"`, fill(line, 300 * 1024), `Authorization: Bearer\n ${'q7W6'.repeat(8)}`, fill(line, 300 * 1024), `export TOKEN=${token}`, line].join('\n');
    const pieces = redactLong(text, 64 * 1024);
    assert.doesNotMatch(pieces.text, /QUJD|z9Y8z9Y8|q7W6q7W6|sk-ant-api03/, `at ${pad}`);
    assert.equal(pieces.count, redact(text).count, `as many found as in one pass, at ${pad}`);
    assert.equal(pieces.text, redact(text).text, `and the same text, at ${pad}`);
  }
  assert.deepEqual(redactLong('short and plain'), { text: 'short and plain', count: 0 });
  assert.deepEqual(redactLong(''), { text: '', count: 0 });
});

test('one line longer than a piece is one piece: nothing of it is cut where no line ends', () => {
  const token = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
  const long = `${fill('word ', 200 * 1024)}${token} ${fill('word ', 200 * 1024)}`;
  const out = redactLong(`first\n${long}\nlast`, 64 * 1024);
  assert.equal(out.count, 1);
  assert.doesNotMatch(out.text, /ghp_/);
  assert.equal(out.text.split('\n').length, 3);
});
