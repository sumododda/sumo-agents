// A command's limit is the model's to ask for, and every stop says how; an output too long to show is kept whole in a
// file the model is told the path and the length of, in a folder that is kept bounded.
import assert from 'node:assert/strict';
import fs, { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { capKept, capRedacted, childEnv, runBash, runCommand, stoppedSaid } from '../src/tools.mjs';
import { freshHome, withHome } from './fixtures/env-sandbox.mjs';

const NODE = JSON.stringify(process.execPath);
const MEANS = '(`timeout N` in front gives one command N seconds to run and to stay silent, 1800 at most)';
const BEHIND = 'in the background with a trailing `&` and read its log';
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

/** A project folder and a folder for kept outputs beside it; no `timeout` on the PATH, as on a Mac. */
const place = () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-kept-'));
  return { root, dir: join(root, 'output'), ctx: { cwd: root, roots: [root], env: childEnv({ PATH: '/usr/bin:/bin' }), spill: join(root, 'output'), sandbox: false } };
};
/** The file a result names, and the line count it gives for it. */
const named = (content) => {
  const m = / (?:is|are|whole) in (\S+) \((\d+) lines?[;)]/.exec(content);
  return m ? { file: m[1], lines: Number(m[2]) } : null;
};
/** A kept output made by hand, `age` seconds old. */
const old = (dir, name, age, text = 'x\n') => {
  writeFileSync(join(dir, name), text, { mode: 0o600 });
  const at = Date.now() / 1000 - age;
  utimesSync(join(dir, name), at, at);
};
const LONG = Array.from({ length: 2000 }, (_, i) => `line ${i + 1} of the output`).join('\n');

test('a command that ran past its limit is told the line to run it again with a longer one, and the background way', () => {
  assert.equal(stoppedSaid('timeout', 540_000, 'npm test'), `(stopped: it ran past 9 minutes — to give it longer, run it again as \`timeout 1200 npm test\` ${MEANS}, or ${BEHIND})`);
  assert.match(stoppedSaid('timeout', 1_000_000, 'make'), /run it again as `timeout 1800 make`/, 'twice the limit, never more than the most');
  assert.match(stoppedSaid('timeout', 700_000, 'make'), /run it again as `timeout 1400 make`/, 'twice the limit');
});

test('a limit the command already asked for is replaced in the line to run again, never stacked', () => {
  assert.match(stoppedSaid('timeout', 600_000, 'timeout 600 npm test'), /run it again as `timeout 1200 npm test` /);
  assert.match(stoppedSaid('timeout', 600_000, '  timeout 10m make -j4  '), /run it again as `timeout 1200 make -j4` /);
  assert.doesNotMatch(stoppedSaid('timeout', 600_000, 'timeout 600 npm test'), /timeout \d+ timeout/);
});

test('a long command, or one of several lines, is told to put the limit in front of it instead of being said again whole', () => {
  const long = `node build.mjs ${'--flag '.repeat(40)}`;
  assert.equal(stoppedSaid('timeout', 540_000, long), `(stopped: it ran past 9 minutes — to give it longer, run it again with \`timeout 1200 \` in front of it ${MEANS}, or ${BEHIND})`);
  assert.match(stoppedSaid('timeout', 540_000, 'cd app &&\nnpm test'), /run it again with `timeout 1200 ` in front of it /);
  assert.match(stoppedSaid('timeout', 600_000, `timeout 600 ${long}`), /run it again with `timeout 1200 ` in front of it, in place of the limit it has /);
  assert.equal(stoppedSaid('timeout', 540_000, 'x'.repeat(200)).includes(`\`timeout 1200 ${'x'.repeat(200)}\``), true, 'two hundred characters are still said whole');
});

test('a command stopped at the most a command gets is told so, and only the background way', () => {
  assert.equal(stoppedSaid('timeout', 1_800_000, 'timeout 1800 make world'), `(stopped: it ran past 30 minutes, the most a command gets — run it ${BEHIND})`);
});

test('a command that went silent is told the same way to wait longer, and what `timeout N` means', () => {
  assert.equal(stoppedSaid('idle', 120_000, 'npm run serve'), `(stopped: it printed nothing for 2 minutes — to wait longer, run it again as \`timeout 600 npm run serve\` ${MEANS}, or ${BEHIND})`);
  assert.match(stoppedSaid('idle', 120_000, 'a\nb'), /to wait longer, run it again with `timeout 600 ` in front of it /);
});

test('the shell says it: a command past its limit, one that went silent, and a limit asked over the most held to it and said so', async () => {
  const { ctx } = place();
  const late = await runBash({ command: 'sleep 5' }, ctx, { timeoutMs: 300 });
  assert.equal(late.content, `\n(stopped: it ran past 0.3 seconds — to give it longer, run it again as \`timeout 1200 sleep 5\` ${MEANS}, or ${BEHIND})`);
  const quiet = await runBash({ command: 'echo begun; sleep 5' }, ctx, { idleMs: 300 });
  assert.equal(quiet.content, `begun\n(stopped: it printed nothing for 0.3 seconds — to wait longer, run it again as \`timeout 600 echo begun; sleep 5\` ${MEANS}, or ${BEHIND})`);
  // An hour was asked: the command must not be taken to have got one.
  assert.deepEqual(await runBash({ command: 'timeout 3600 echo hi' }, ctx), { content: 'hi\n(the 3600 seconds asked were held to 1800, the most a command gets)', isError: false });
  assert.deepEqual(await runBash({ command: 'timeout 1h echo hi' }, ctx), { content: 'hi\n(the 3600 seconds asked were held to 1800, the most a command gets)', isError: false });
  assert.deepEqual(await runBash({ command: 'timeout 1800 echo hi' }, ctx), { content: 'hi', isError: false }, 'the most itself is not over it');
});

test('a long output is kept whole in a file — the middle too, without its secrets, for its owner alone — and the result names the path and how many lines it has', async () => {
  const { root, dir, ctx } = place();
  // 600 KB: far more than the two 64 KB ends, with a secret in the middle of it.
  writeFileSync(join(root, 'print.mjs'), `for (let i = 1; i <= 20000; i++) console.log(i === 10000 ? 'token ${SECRET}' : 'line ' + i + ' of the output, as a test runner prints');\n`);
  const out = await runBash({ command: `${NODE} print.mjs` }, ctx);
  const kept = named(out.content);
  assert.ok(kept?.file.startsWith(`${dir}/`), out.content.slice(7900, 8400));
  assert.match(out.content, /\n\[cut \d+ characters from the middle — the whole output is in \S+ \(20000 lines\): grep it or read a range of it \(sed -n '1,80p'\), never run the command again for it\]\n/);
  const saved = readFileSync(kept.file, 'utf8');
  assert.equal(saved.split('\n').length, 20000);
  assert.equal(kept.lines, 20000, 'the count said is the count of the file');
  assert.match(saved, /\nline 9999 of the output, as a test runner prints\ntoken \[redacted\]\nline 10001 of the output/, 'the middle is there, the secret is not');
  assert.equal(saved.includes(SECRET), false);
  assert.ok(saved.startsWith('line 1 of the output') && saved.endsWith('line 20000 of the output, as a test runner prints'));
  assert.equal(statSync(kept.file).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test('past what is kept of one output the file holds its first 8 MB and its end, and the file and the result both say how many characters between them were not kept', async () => {
  const { root, ctx } = place();
  // 9 MB and a little: 100,000 lines of 94 characters, then a last line.
  writeFileSync(join(root, 'flood.mjs'), "const line = 'x'.repeat(93) + '\\n';\nfor (let i = 0; i < 100; i++) process.stdout.write(line.repeat(1000));\nprocess.stdout.write('the end\\n');\n");
  const total = 100_000 * 94 + 'the end\n'.length;
  const unkept = total - 8 * 1024 * 1024 - 64 * 1024;
  const run = await runCommand(`${NODE} flood.mjs`, { cwd: root, env: ctx.env });
  assert.equal(run.output.length + run.omitted, total, 'what a caller is handed is as it was: the two ends');
  assert.ok(run.output.length <= 128 * 1024);
  assert.deepEqual([run.whole.head.length, run.whole.tail.length, run.whole.omitted], [8 * 1024 * 1024, 64 * 1024, unkept]);

  const out = await runBash({ command: `${NODE} flood.mjs` }, ctx);
  const kept = named(out.content);
  assert.ok(kept, out.content.slice(7900, 8500));
  assert.ok(out.content.includes(`— the first 8 MB and the last 64 KB of the output are in ${kept.file} (${kept.lines} lines; ${unkept} characters between them were not kept): grep it`), out.content.slice(7900, 8500));
  const saved = readFileSync(kept.file, 'utf8');
  assert.equal(saved.split('\n').length, kept.lines);
  assert.ok(saved.includes(`\n[… ${unkept} characters between here and the end were not kept …]\n`));
  assert.ok(saved.endsWith('\nthe end'));
  assert.equal(saved.length, 8 * 1024 * 1024 + 64 * 1024 + `\n[… ${unkept} characters between here and the end were not kept …]\n`.length - '\n'.length);
});

test('the folder of kept outputs is bounded by count: the oldest go first, the result says how many went, and a background log is never one of them', async () => {
  const { dir, ctx } = place();
  mkdirSync(dir, { mode: 0o700 });
  for (let i = 0; i < 41; i++) old(dir, `${String(i).padStart(2, '0')}.txt`, 4000 - i);
  // Older than every one of them, and perhaps still being written.
  old(dir, 'running.log', 5000);
  const out = await runBash({ command: 'for i in $(seq 1 2000); do echo "line $i of the output"; done' }, ctx);
  const kept = named(out.content);
  assert.ok(kept, out.content.slice(7900, 8500));
  assert.match(out.content, /never run the command again for it; the 2 oldest saved outputs here were removed to make room\]\n/);
  const left = readdirSync(dir).sort();
  assert.equal(left.filter((name) => name.endsWith('.txt')).length, 40);
  assert.equal(left.includes('00.txt') || left.includes('01.txt'), false, 'the oldest two');
  assert.equal(left.includes('02.txt') && left.includes('running.log'), true);
  // Room enough: nothing goes, and nothing is said.
  fs.rmSync(join(dir, '02.txt'));
  const next = await runBash({ command: 'for i in $(seq 1 2000); do echo "line $i of the output"; done' }, ctx);
  assert.doesNotMatch(next.content, /removed to make room/);
  assert.equal(readdirSync(dir).filter((name) => name.endsWith('.txt')).length, 40);
});

test('the folder of kept outputs is bounded by size too, and what is a week old goes whatever it is', () => {
  const { dir } = place();
  mkdirSync(dir, { mode: 0o700 });
  // Two of 30 MB, made without writing them.
  for (const [name, age] of [['big-old.txt', 900], ['big-new.txt', 800]]) {
    const fd = openSync(join(dir, name), 'w', 0o600);
    ftruncateSync(fd, 30 * 1024 * 1024);
    closeSync(fd);
    const at = Date.now() / 1000 - age;
    utimesSync(join(dir, name), at, at);
  }
  old(dir, 'last-week.log', 8 * 24 * 3600);
  old(dir, 'last-week.txt', 8 * 24 * 3600);
  const text = 'y'.repeat(5 * 1024 * 1024);
  const out = capKept(text, { dir });
  assert.match(out, /; the 1 oldest saved output here was removed to make room\]\n/, 'the week-old one is not counted: nobody was just told its path');
  const left = readdirSync(dir);
  assert.equal(left.length, 2);
  assert.equal(left.includes('big-new.txt') && left.includes(named(out).file.split('/').at(-1)), true);
});

test('a kept output that vanishes while the folder is tidied — another sumo tidying it too — loses nothing: the output is still written and only what this one removed is counted', () => {
  const { dir } = place();
  mkdirSync(dir, { mode: 0o700 });
  for (let i = 0; i < 41; i++) old(dir, `${String(i).padStart(2, '0')}.txt`, 4000 - i);
  // One that cannot be removed, as a file another process holds may not be: a folder by that name.
  mkdirSync(join(dir, 'aa-stuck.txt'));
  const at = Date.now() / 1000 - 9000;
  utimesSync(join(dir, 'aa-stuck.txt'), at, at);
  const real = fs.lstatSync;
  // The oldest is gone by the time it is looked at.
  fs.lstatSync = (path, ...rest) => {
    if (String(path).endsWith('/00.txt')) fs.rmSync(path, { force: true });
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  let out;
  try {
    out = capKept(LONG, { dir });
  } finally {
    fs.lstatSync = real;
    syncBuiltinESMExports();
  }
  const kept = named(out);
  assert.ok(kept, out.slice(7900, 8500));
  assert.equal(readFileSync(kept.file, 'utf8'), LONG);
  // 41 files and a folder were listed: one vanished and the folder would not go, so the next two went — and only those are counted.
  assert.match(out, /; the 2 oldest saved outputs here were removed to make room\]\n/);
  const left = readdirSync(dir);
  assert.equal(left.includes('01.txt') || left.includes('02.txt'), false);
  assert.equal(left.includes('03.txt') && left.includes('aa-stuck.txt'), true);
});

test('any capped text with a folder at hand names its file; without one, or when the folder cannot be made, it is capped as it always was', () => {
  const { root, dir } = place();
  const text = `${LONG}\ntoken ${SECRET}\n${LONG}`;
  const out = capKept(text, { dir });
  const kept = named(out);
  assert.ok(kept?.file.startsWith(`${dir}/`), out.slice(7900, 8500));
  assert.equal(kept.lines, 4001);
  assert.equal(readFileSync(kept.file, 'utf8'), text.replace(SECRET, '[redacted]'));
  assert.equal(capKept('short', { dir }), 'short', 'what fits is not kept anywhere');
  assert.equal(readdirSync(dir).length, 1);
  assert.equal(capKept(text), capRedacted(text));
  assert.match(capKept(text), /\[cut \d+ characters from the middle — narrow the command: tail, grep, or a line range\]/);
  // A file where the folder should be: nowhere to write.
  writeFileSync(join(root, 'taken'), '');
  assert.equal(capKept(text, { dir: join(root, 'taken') }), capRedacted(text));
});

test('one unbroken line of megabytes is kept whole — there is nothing the patterns cannot look through — and one that is a secret is not kept at all', () => {
  const { dir } = place();
  // Eight million characters and no space: once more than the patterns took in one piece, and kept as its two ends.
  const text = `S${'y'.repeat(8_000_000)}E`;
  const out = capKept(text, { dir });
  const kept = named(out);
  assert.ok(kept, out.slice(7900, 8500));
  assert.ok(out.includes(`— the whole output is in ${kept.file} (1 line): grep it`), out.slice(7900, 8500));
  assert.equal(readFileSync(kept.file, 'utf8'), text);
  // The same length of one token after `token=`: the value goes, whatever its length, and nothing throws.
  const secret = capKept(`before\ntoken=${'aB3'.repeat(2_700_000)}\nafter`, { dir });
  const file = readFileSync(named(secret).file, 'utf8');
  assert.match(file, /^before\ntoken=\[redacted\]/);
  assert.ok(file.endsWith('\nafter'));
  assert.ok(file.length < 200, `the token is not in the file: ${file.length} characters`);
});

test('keeping the worst 8 MB a command can print — key headers with no end — does not hold the process: it is in its file in a couple of seconds', () => {
  const { dir } = place();
  const text = '-----BEGIN RSA PRIVATE KEY----- named in a log line, with no key under it\n'.repeat(Math.ceil((8 * 1024 * 1024) / 73)).slice(0, 8 * 1024 * 1024);
  const began = Date.now();
  const out = capKept(text, { dir });
  const took = Date.now() - began;
  assert.ok(named(out), out.slice(7900, 8500));
  assert.ok(took < 2500, `${took} ms`);
  assert.equal(statSync(named(out).file).size, text.trimEnd().length);
});

test('a folder of kept outputs that is a link to another folder is not written through and not tidied: nothing is kept, and what the link leads to is as it was', () => {
  const { root, dir } = place();
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  old(elsewhere, 'theirs.txt', 8 * 24 * 3600);
  symlinkSync(elsewhere, dir);
  const out = capKept(LONG.repeat(2), { dir });
  assert.equal(named(out), null, 'no file is named');
  assert.match(out, /\[cut \d+ characters from the middle — narrow the command/);
  assert.deepEqual(readdirSync(elsewhere), ['theirs.txt'], 'a week-old file there is not removed, and nothing is written beside it');
});

test('what a closed job left in its folder goes when it is a week old, with nothing new kept there: every folder of kept outputs is swept when a process first learns where outputs go', async () => {
  await withHome(freshHome(), {}, async () => {
    const { contextFor } = await import('../src/loop.mjs');
    const { paths } = await import('../src/paths.mjs');
    const WEEK = 7 * 24 * 3600;
    const folder = (...at) => {
      const dir = join(...at);
      mkdirSync(dir, { recursive: true });
      return dir;
    };
    const closed = folder(paths().jobs, '7', 'output');
    old(closed, 'stale.txt', WEEK + 60);
    old(closed, 'stale.log', WEEK + 60);
    old(closed, 'fresh.txt', 3600);
    const emptied = folder(paths().jobs, '8', 'output');
    old(emptied, 'stale.txt', WEEK + 60);
    const chats = folder(paths().logs, 'output');
    old(chats, 'stale.txt', WEEK + 60);
    old(chats, 'fresh.log', 60);
    // A job's folder that is a link is not followed.
    const elsewhere = folder(paths().home, 'elsewhere');
    old(elsewhere, 'theirs.txt', WEEK + 60);
    mkdirSync(join(paths().jobs, '9'));
    symlinkSync(elsewhere, join(paths().jobs, '9', 'output'));
    writeFileSync(join(paths().jobs, 'not-a-job'), '');
    const root = mkdtempSync(join(tmpdir(), 'sumo-agents-kept-'));

    contextFor({ path: root });
    assert.deepEqual(readdirSync(closed), ['fresh.txt'], 'a week old: gone, a log too; younger: kept');
    assert.equal(fs.existsSync(emptied), false, 'a folder left empty goes with what was in it');
    assert.deepEqual(readdirSync(chats), ['fresh.log']);
    assert.deepEqual(readdirSync(elsewhere), ['theirs.txt']);
    // Once a process: a folder is tidied again when it next gets an output.
    old(closed, 'later.txt', WEEK + 60);
    contextFor({ path: root }, { jobId: 7 });
    assert.deepEqual(readdirSync(closed).sort(), ['fresh.txt', 'later.txt']);
  });
});

test('a kept output is made new, never written through a link left at its name', () => {
  const { root, dir } = place();
  mkdirSync(dir, { mode: 0o700 });
  const target = join(root, 'elsewhere.txt');
  writeFileSync(target, 'untouched');
  const real = Date.now;
  // Every name the next file could take, already a link to somewhere else — fewer than the folder holds, so none is tidied away.
  Date.now = () => 1_700_000_000_000;
  try {
    for (let n = 0; n < 39; n++) fs.symlinkSync(target, join(dir, `1700000000000-${process.pid}-${n}.txt`));
    assert.equal(capKept(LONG, { dir }), capRedacted(LONG), 'no file, and the cut says to narrow the command');
  } finally {
    Date.now = real;
  }
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});
