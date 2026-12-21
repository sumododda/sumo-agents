/**
 * Secret shapes scrubbed before anything is stored. The store is local, but it
 * is also what gets sent to the cheap model, so nothing secret may reach it.
 *
 * The generic pattern deliberately excludes '/' and '.', and needs mixed case
 * plus a digit: without that it eats long file paths and 40-char git SHAs,
 * which memories legitimately contain.
 */
import { CREDENTIAL_NAMES, isEndpointCredentialName } from './auth.mjs';

const PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];

/**
 * A credential sent the HTTP way — `Authorization: Bearer <token>`, `Basic <base64>` — whatever its vendor: the scheme is
 * kept, the credential goes. A token has a digit in it; a long plain word after "basic" in prose is left alone.
 */
const AUTH_SCHEME = /\b(Bearer|Basic)\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,}/gi;

// The name may be the tail of a longer one (DB_PASSWORD, GITHUB_TOKEN) and may be quoted, as a JSON key is; what follows it must be the assignment itself.
const ASSIGNMENT = /(password|passwd|secret|token|api[_-]?key|access[_-]?key)(["']?\s*[:=]\s*)(["']?)([^\s"']{6,})\3/gi;

/**
 * The key names an env file keeps secrets under (SECRET_KEY, JWT_SECRET_KEY, SECRET_KEY_BASE, STRIPE_PRIVATE_KEY), in
 * the env file's own spelling: capitals, `=` with nothing around it. In code the same words name variables and types
 * (`secret_key: Vec<u8>`, `SECRET_KEY = os.environ[...]`), which a reader needs to see.
 */
const ENV_NAME = String.raw`\b((?:[A-Z0-9]+_)*(?:SECRET_KEY(?:_BASE)?|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY))`;
/** Quoted, the value is the secret whatever the spacing (`SECRET_KEY = "a long pass phrase"`); bare, only in an env file's or YAML's own form, and never a `${…}` reference to one. */
const ENV_KEY_QUOTED = new RegExp(String.raw`${ENV_NAME}(\s*[=:]\s*)(["'])((?:(?!\3)[^\n]){6,})\3`, 'g');
const ENV_KEY = new RegExp(String.raw`${ENV_NAME}(=|:[ \t]+)(?!\$\{)([^\s"'[\]{}<>,;]{6,})(?=\s|$|[,;])`, 'gm');

/** A value that is code, not a secret: a type (`token: string;`), or a member or a call it reads from (`credential.token`, `getPassword()`). Digits never pass for code. */
const CODE_VALUE = /^(?:(?:string|boolean|number|bigint|object|symbol|unknown|undefined|integer|buffer)(?:\[\])?|[a-z_$]+(?:\.[a-z_$]+)+|[a-z_$]+(?:\.[a-z_$]+)*\(\D*)[;,)]*$/i;

/** Whether an assignment's value could be the secret itself: a quoted one always could, and so could any in an env-style `NAME=value`. */
const holdsSecret = (sep, quote, value) => quote !== '' || !/[:\s]/.test(sep) || !CODE_VALUE.test(value);

/** A password inside a URL (`postgres://app:pw@db/app`): only the password goes; the scheme, the user and the host stay. */
// The scheme is bounded: unbounded, every word of a long dotted run (minified code) is tried as one, and that is quadratic.
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]+:)[^\s@/]+@/gi;

const GENERIC = /(?<![A-Za-z0-9+_=-])[A-Za-z0-9+_=-]{48,}(?![A-Za-z0-9+_=-])/g;
/** A long run that reads as random: both cases and a digit. Without that it is a path, a SHA, a word. */
const mixed = (run) => /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run);
/** The shortest run `GENERIC` takes, and whether a character is one of its own: a letter, a digit, `+ _ = -`. */
const RUN_MIN = 48;
const inRun = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 95 || c === 61 || c === 45;

/**
 * `GENERIC` over a whole text, by walking it once: the pattern itself, handed one unbroken run of megabytes (a bundle, a
 * blob), ran out of stack (`RangeError`, at about 6 MB). The same runs, the same test, in a loop that cannot.
 */
function longRuns(text, hit) {
  if (text.length < RUN_MIN) return text;
  let out = '';
  let from = 0;
  let start = -1;
  for (let i = 0; i <= text.length; i++) {
    if (i < text.length && inRun(text.charCodeAt(i))) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      if (i - start >= RUN_MIN && mixed(text.slice(start, i))) {
        out += text.slice(from, start) + hit();
        from = i;
      }
      start = -1;
    }
  }
  return from === 0 ? text : out + text.slice(from);
}

/**
 * The longest a private key is from its BEGIN line to its END: a 16384-bit RSA key in PEM is under 13 KB. A BEGIN with
 * no END inside this is not the start of a whole key — it is a line that names the header, or a key a cut left half of
 * (`keyFragments`) — and is never a reason to read on to the end of the text.
 */
const KEY_MAX_CHARS = 32 * 1024;
const KEY_BEGIN = '-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----';
const KEY_END = '-----END [A-Z ]{0,40}PRIVATE KEY-----';

/**
 * Whole private keys out of a text: from the last BEGIN before an END to that END, when they are within `KEY_MAX_CHARS`
 * of each other. Walked once, marker by marker, not matched by one pattern: a lazy `BEGIN…[\s\S]*?…END` reads from
 * every BEGIN that has no END to the end of the text, so an output of key headers — a log, a grep of a keys folder —
 * cost the square of its length, and froze the process for minutes at a few megabytes. And it took everything from
 * the first header named in a text to the end of a key far below it; a key begins at the BEGIN nearest its END.
 */
function wholeKeys(text, hit) {
  if (!text.includes('PRIVATE KEY-----')) return text;
  const marks = new RegExp(`-----(BEGIN|END) [A-Z ]{0,40}PRIVATE KEY-----`, 'g');
  let out = '';
  let from = 0;
  let begin = -1;
  for (let mark = marks.exec(text); mark; mark = marks.exec(text)) {
    if (mark[1] === 'BEGIN') begin = mark.index;
    else if (begin !== -1 && mark.index - begin <= KEY_MAX_CHARS) {
      out += text.slice(from, begin) + hit();
      from = mark.index + mark[0].length;
      begin = -1;
    }
  }
  return from === 0 ? text : out + text.slice(from);
}

const MARK = '[redacted]';

/**
 * What a line looks like, for a change under judgment: 'key' is a shape only a
 * real credential has (a PEM block, a vendor token, a JWT); 'maybe' is an
 * assignment to password= or token=, or a long random string — real in code,
 * fine in a fixture, so a person decides.
 */
export function secretShape(line) {
  // A private key spans lines, and a change is read one line at a time: its first line is enough.
  if (PATTERNS.some((p) => line.search(p) !== -1) || BEGIN_KEY.test(line)) return 'key';
  if (line.search(URL_PASSWORD) !== -1) return 'maybe';
  if ([...line.matchAll(ASSIGNMENT)].some(([, , sep, quote, value]) => holdsSecret(sep, quote, value))) return 'maybe';
  const long = line.match(GENERIC);
  if (long?.some(mixed)) return 'maybe';
  return null;
}

/**
 * Characters a reader never sees as themselves: control characters, escape sequences, and invisible format,
 * filler and selector characters. Secrets are looked for with all of them taken out, so a key broken up by one is
 * still the key. An escape sequence goes whole, but only one that is short and properly ended, so a stray escape
 * can never swallow the text after it.
 */
const HIDDEN = /\x1b\[[0-?]{0,32}[ -/]{0,8}[@-~]|\x1b\][^\x07\x1b\n]{0,256}(?:\x07|\x1b\\)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** Of those, the ones that are shown as markers when nothing secret is found: everything but the joiners and selectors emoji are made of. */
const SHOWN = /(?![\u200d\ufe00-\ufe0f])[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cf}]/gu;
const marker = (ch) => `⟨U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`;

/**
 * Secrets out of text, judged on the text as it reads. Nothing is hidden from the reader: with no secret, every
 * hidden character stays and is shown as a marker (⟨U+202E⟩), so a model reviewing code sees a direction override
 * for what it is; with a secret, the text is given as it reads, with the secret out and a line saying how many
 * hidden characters were taken out with it.
 */
export const redact = (raw) => redactBy(raw, (readable) => redactReadable(readable));

/** The size of the pieces a long text is redacted in: far more than any one secret, and little enough that no pattern is ever handed megabytes at once. */
const PIECE_CHARS = 256 * 1024;

/**
 * `redact`, for a text that may be megabytes — a command's whole output, kept in a file: the same secrets out and the
 * same text back, found a piece at a time (`piecesOf`), so the work is bounded piece by piece whatever a pattern does
 * with a long input, and the thread the chat runs on is never held by one pattern over the whole of it.
 */
export const redactLong = (raw, piece = PIECE_CHARS) =>
  redactBy(raw, (readable) => {
    if (readable.length <= piece) return redactReadable(readable);
    let count = 0;
    let text = '';
    for (const part of piecesOf(readable, piece)) {
      const found = redactReadable(part);
      count += found.count;
      text += found.text;
    }
    return { text, count };
  });

function redactBy(raw, find) {
  const text = String(raw).replace(/\r\n?/g, '\n');
  let hidden = 0;
  // Counted one at a time: a text of little else would be an array of millions of matches.
  for (const _ of text.matchAll(HIDDEN)) hidden++;
  const found = find(hidden ? text.replace(HIDDEN, '') : text);
  if (found.count === 0) return { text: text.replace(SHOWN, marker), count: 0 };
  return { text: hidden ? `${found.text}\n[${hidden} hidden character${hidden === 1 ? '' : 's'} taken out before redacting]` : found.text, count: found.count };
}

/** A line that a secret on the next line may belong to: an assignment or an HTTP scheme left open at its end (`api_key =`, `Authorization: Bearer`). */
const OPEN_AT_END = /(?:[:=]|\b(?:Bearer|Basic))[ \t]*$/i;
/** How far a piece's end is moved to keep such a line with what follows it. */
const CARRY_CHARS = 4096;

/**
 * A text in pieces of about `size`, each ending where a line ends and nothing that is one secret begins before the end
 * and finishes after it: not inside a private key (the piece runs on to the key's END line), and not after a line that
 * leaves an assignment or a scheme open (it runs on past the next line that says something). A line longer than a
 * piece is a piece. Joined, the pieces are the text.
 */
function* piecesOf(text, size) {
  let from = 0;
  const ends = new RegExp(KEY_END, 'g');
  /** From here on the text is known to hold no END: not looked for again at every piece. */
  let noEndFrom = Infinity;
  while (text.length - from > size) {
    let cut = text.indexOf('\n', from + size - 1) + 1;
    if (cut === 0) break;
    // Inside a key: the last BEGIN of the piece has its END only after the cut — the piece runs on to that END's line —
    // or has none, and its body goes on past the cut: the piece runs on to the body's last line (`keyFragments` takes
    // a key with no end as the half it is, and half of that half would be left in the next piece).
    const begin = text.lastIndexOf('-----BEGIN ', cut);
    if (begin >= from) {
      let end = null;
      if (begin < noEndFrom) {
        ends.lastIndex = begin;
        end = ends.exec(text);
        if (!end) noEndFrom = begin;
      }
      if (end && end.index + end[0].length > cut && end.index - begin <= KEY_MAX_CHARS) {
        const after = text.indexOf('\n', end.index);
        cut = after === -1 ? text.length : after + 1;
      } else if (!end || end.index >= cut) {
        const under = text.slice(text.indexOf('\n', begin) + 1, cut - 1).split('\n');
        if (under.every((line) => PEM_LINE.test(bare(line)) || PEM_HEADER.test(bare(line)))) {
          for (let next = text.indexOf('\n', cut); cut < text.length && PEM_LINE.test(bare(text.slice(cut, next === -1 ? text.length : next))); next = text.indexOf('\n', cut)) cut = next === -1 ? text.length : next + 1;
        }
      }
    }
    // After a line left open: on past the blank lines and the one line that follows them, within a bound.
    const limit = Math.min(text.length, cut + CARRY_CHARS);
    for (;;) {
      const before = text.slice(Math.max(from, cut - CARRY_CHARS), cut).trimEnd();
      if (!OPEN_AT_END.test(before.slice(before.lastIndexOf('\n') + 1))) break;
      let next = cut;
      while (next < limit && /\s/.test(text[next])) next++;
      const line = text.indexOf('\n', next);
      const moved = line === -1 || line >= limit ? limit : line + 1;
      if (moved <= cut) break;
      cut = moved;
      if (cut >= limit) break;
    }
    if (cut >= text.length) break;
    yield text.slice(from, cut);
    from = cut;
  }
  yield text.slice(from);
}

/** What a view, `grep -n` (`12:`, or `12-` for context), `nl` or `cat -n` puts before a line. */
const LINE_NO = /^[ \t]*(?:\d+(?:[\t:→-]| {2}))?/;
/** A line of a PEM body: 40 base64 characters or more, or a last one ending in padding. */
const PEM_LINE = /^(?:[A-Za-z0-9+/]{40,}={0,2}|[A-Za-z0-9+/]+={1,2})[ \t]*$/;
/** The last line before END may be short and unpadded: the DER's length decides. */
const PEM_LAST = /^[A-Za-z0-9+/]+={0,2}[ \t]*$/;
const BEGIN_KEY = new RegExp(KEY_BEGIN);
const END_KEY = new RegExp(`^${KEY_END}`);
/** An encrypted PKCS#1 key's headers, and the blank line after them, before its body. */
const PEM_HEADER = /^(?:(?:Proc-Type|DEK-Info):.*|[ \t]*)$/;

const bare = (line) => line.slice(LINE_NO.exec(line)[0].length);

/**
 * A private key a cut left half of, after the whole ones are gone: a BEGIN line with its body below it and no END, or
 * a body ending in END with its BEGIN cut away. Found by walking lines — once each — never by a pattern that retries
 * at every line of a long base64 block. A line that only names the header, with no body under it, is code: it stays.
 */
function keyFragments(text, hit) {
  if (!/PRIVATE KEY-----/.test(text)) return text;
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const begin = BEGIN_KEY.exec(lines[i]);
    if (begin) {
      let j = i + 1;
      while (j < lines.length && PEM_HEADER.test(bare(lines[j])) && bare(lines[j]).trim() !== '' && j - i < 4) j++;
      if (j < lines.length && bare(lines[j]).trim() === '' && j > i + 1) j++;
      const body = j;
      while (j < lines.length && PEM_LINE.test(bare(lines[j]))) j++;
      if (j > body) {
        out.push(lines[i].slice(0, begin.index) + hit());
        i = j - 1;
        continue;
      }
    }
    if (END_KEY.test(bare(lines[i]))) {
      let k = out.length;
      if (k > 0 && PEM_LAST.test(bare(out[k - 1])) && !PEM_LINE.test(bare(out[k - 1]))) k--;
      while (k > 0 && PEM_LINE.test(bare(out[k - 1]))) k--;
      if (k < out.length && (k === out.length - 1 ? PEM_LINE.test(bare(out[k])) : true)) {
        out.length = k;
        out.push(hit());
        continue;
      }
    }
    out.push(lines[i]);
  }
  return out.join('\n');
}

/** A run with no space or quote in it past this is cut short where a pattern ran out of stack on it (`shortened`). */
const RUN_GIANT = 256 * 1024;
const RUN_KEPT = 1024;

/**
 * A text with every unbroken run past `RUN_GIANT` — no space, no quote: a blob, megabytes of base64 — cut to its start,
 * the rest said and left out. Only where a pattern has just run out of stack matching such a run as one secret
 * (`password=<6 MB>`): what is left of the run is short enough to match, and what was left out is not shown.
 */
function shortened(text) {
  let out = '';
  let from = 0;
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = i < text.length ? text.charCodeAt(i) : 32;
    if (c !== 32 && c !== 10 && c !== 9 && c !== 34 && c !== 39) continue;
    if (i - start > RUN_GIANT) {
      out += `${text.slice(from, start + RUN_KEPT)} [… ${i - start - RUN_KEPT} more characters of one unbroken run left out]`;
      from = i;
    }
    start = i + 1;
  }
  return from === 0 ? text : out + text.slice(from);
}

function redactReadable(text) {
  let count = 0;
  const hit = () => {
    count++;
    return MARK;
  };
  // Every pattern goes through here: V8 matches a greedy run of millions of characters on its stack and throws
  // `RangeError` when that runs out. Redacting never throws: the run is cut short and the pattern tried again.
  const swap = (from, pattern, by) => {
    const before = count;
    try {
      return from.replace(pattern, by);
    } catch (cause) {
      if (!(cause instanceof RangeError)) throw cause;
      count = before;
      return shortened(from).replace(pattern, by);
    }
  };

  // The credentials Sumo itself runs on, by their values, whatever their shape: a Cursor key has none the patterns know,
  // and a file the model may read (~/.zshrc) can hold one in a form no assignment rule sees.
  let out = text;
  for (const name of CREDENTIAL_NAMES) {
    const value = process.env[name]?.trim();
    if (!value || (value.length < 16 && !isEndpointCredentialName(name)) || !out.includes(value)) continue;
    const parts = out.split(value);
    count += parts.length - 1;
    out = parts.join(MARK);
  }
  // The URL first: a vendor token used as its password goes once, with the URL around it kept.
  out = swap(out, URL_PASSWORD, (_m, head) => {
    count++;
    return `${head}${MARK}@`;
  });
  out = wholeKeys(out, hit);
  for (const pattern of PATTERNS) out = swap(out, pattern, hit);
  out = swap(out, AUTH_SCHEME, (_m, scheme) => {
    count++;
    return `${scheme} ${MARK}`;
  });
  out = keyFragments(out, hit);
  out = swap(out, ENV_KEY_QUOTED, (m, name, sep, _quote, value) => {
    if (value.startsWith('${')) return m;
    count++;
    return `${name}${sep}${MARK}`;
  });
  out = swap(out, ENV_KEY, (m, name, sep, value) => {
    // Code that names the key is code: a type (`STRIPE_SECRET_KEY: string;`) or what it is read from (`process.env.SECRET_KEY`).
    if (CODE_VALUE.test(value) || /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return m;
    if (value !== MARK) count++;
    return `${name}${sep}${MARK}`;
  });
  out = swap(out, ASSIGNMENT, (m, name, sep, quote, value) => {
    if (!holdsSecret(sep, quote, value)) return m;
    // A vendor token assigned to a name was already taken out, and counted, by its own pattern.
    if (value !== MARK) count++;
    return `${name}${sep}${MARK}`;
  });
  out = longRuns(out, hit);

  return { text: out, count };
}
