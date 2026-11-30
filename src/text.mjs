export const STOPWORDS = new Set(
  `a an and are as at be but by do does for from has have how i if in into is it its me my no not of
   on or our so that the their them then there these this to us was we what when where which who why
   will with you your`.split(/\s+/),
);

/** Lowercased content words of a text, in order, duplicates kept. */
export function words(text) {
  const all = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const kept = all.filter((w) => w.length >= 2 && !STOPWORDS.has(w));
  // A query made only of stopwords still has to search for something.
  return kept.length > 0 ? kept : all;
}

/**
 * An FTS5 MATCH expression: every word quoted (so nothing the user types is
 * read as query syntax) and OR-ed, leaving the ordering to BM25. AND is too
 * strict for a question phrased in different words than the memory was.
 */
export function ftsQuery(text) {
  const { plain, whole } = askedFor(text);
  return [...plain.map(quoted), ...whole.map(eitherWay)].join(' OR ');
}

const quoted = (word) => `"${word.replaceAll('"', '""')}"`;
/** A word shorter than this is not tried as the start of longer ones: "art" would be every "article". */
const PREFIX_MIN = 4;
/**
 * One word as the index is asked for it: quoted, and with `prefix` — for a word long enough — as the start of any
 * word ("qwen" finds "Qwen3"). The index stems what it is given, so "policies" asks for "policy" too.
 */
export const ftsWord = (word, prefix = false) => (prefix && word.length >= PREFIX_MIN ? `${quoted(word)}*` : quoted(word));

/** Han, Hiragana, Katakana and Hangul: scripts whose words run on into the next, or into what is joined to them. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * A number written with dots, colons or hyphens — an address, a version, a time, a date: `10.0.0.5`, `v0.8.2`, `2026-11-19`. Its one-digit parts are
 * no words of a search (`words`), so it is asked for whole, as the run of parts the index holds: "10.0.0.7" once
 * found 10.0.0.5, on the "10" alone.
 */
const DOTTED = /(?<![\p{L}\p{N}_.:-])v?\d+(?:[.:-]\d+)+(?![\p{L}\p{N}_])/giu;
/**
 * A search as what the index is asked for: `plain`, its words, and `whole`, the versions, addresses, times and dates
 * in it — each looked for as one run, and its parts no words of the search: "v0.8.2" on its "v0" found v0.8.21
 * first, and "2026-11-29" found the 19th on the year and the month.
 */
function askedFor(text) {
  const whole = [...new Set((text.match(DOTTED) ?? []).map((w) => w.toLowerCase()))];
  if (whole.length === 0) return { plain: [...new Set(words(text))], whole };
  const rest = text.replace(DOTTED, ' ').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return { plain: [...new Set(rest.filter((w) => w.length >= 2 && !STOPWORDS.has(w)))], whole };
}
/** A version is written with its "v" or without: asked for either way, it is found either way. */
const eitherWay = (run) => `("${run.replace(/^v/, '')}" OR "v${run.replace(/^v/, '')}")`;

/**
 * The same words as an expression that wants every one of them (AND): what a search tries first, `ftsQuery` being what
 * it falls back on. Words in Chinese, Japanese or Korean are left out — the index keeps a run of them as one word, so
 * the caller looks for those in the text itself (`cjkTerms`). Empty when no other word is left.
 */
export function ftsAllQuery(text) {
  const { plain, whole } = askedFor(text);
  return [...plain.filter((w) => !CJK.test(w)).map(quoted), ...whole.map(eitherWay)].join(' AND ');
}

/**
 * The words of a search in Chinese, Japanese or Korean. The index keeps a run of such characters as one word —
 * "日本語のテスト" is a single token — so a word inside it is never matched there; these are looked for in the text
 * itself. Read alike from what was typed or from `ftsQuery`'s expression, which quotes the same words.
 */
export const cjkTerms = (text) => [...new Set(words(text))].filter((w) => CJK.test(w));

/**
 * The words long enough to be the start of others, as an expression that wants any word starting with one of them:
 * what a search tries last, when no word typed is in any index as it stands. Empty when no word is that long.
 */
export function ftsPrefixQuery(text) {
  const unique = askedFor(text).plain.filter((w) => !CJK.test(w) && w.length >= PREFIX_MIN);
  return unique.map((w) => ftsWord(w, true)).join(' OR ');
}

/** A LIKE pattern for `term` anywhere in a text, LIKE's own characters taken as themselves (with ESCAPE '\'). */
export const containing = (term) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * Crude suffix stripping, for judging whether two short texts are about the
 * same thing. The index itself uses SQLite's porter stemmer.
 * The final "e" goes last, so "create", "creates", "created" and "creating" all meet at "creat".
 */
export function stem(word) {
  let out = word;
  if (out.length > 5 && out.endsWith('ing')) out = out.slice(0, -3);
  else if (out.length > 4 && out.endsWith('ed')) out = out.slice(0, -2);
  else if (/(ss|x|z|ch|sh)es$/.test(out)) out = out.slice(0, -2); // classes, fixes, pushes — but not uses, cases
  else if (out.length >= 3 && out.endsWith('s') && !out.endsWith('ss')) out = out.slice(0, -1); // PRs → pr
  return out.length > 3 && out.endsWith('e') ? out.slice(0, -1) : out;
}

/** Share of the smaller text's stems also found in the other: 0..1. */
export function overlap(a, b) {
  const sa = new Set(words(a).map(stem));
  const sb = new Set(words(b).map(stem));
  if (sa.size === 0 || sb.size === 0) return 0;
  let shared = 0;
  for (const s of sa) if (sb.has(s)) shared++;
  return shared / Math.min(sa.size, sb.size);
}

/**
 * Share of `text`'s own stems also found in `source`: 0..1. Not `overlap`, which takes the smaller text's share: a
 * long sentence is not about a three-word one because those three words are in it.
 */
export function coverage(text, source) {
  const its = new Set(words(text).map(stem));
  const theirs = new Set(words(source).map(stem));
  if (its.size === 0) return 0;
  let shared = 0;
  for (const s of its) if (theirs.has(s)) shared++;
  return shared / its.size;
}

/** How much of what a memory says must be in the user's own words for it to be theirs. */
const SAID_SHARE = 0.8;
/**
 * The words that turn a rule round: "never" is not "always", "don't" is not "do". Only a negation counts: an "always"
 * a model adds to what was said changes how firmly, never which way.
 */
const NEGATION = /\b(?:never|not|no|none|avoid|without|cannot|dont|doesnt|didnt|wont|cant|isnt|arent|shouldnt|mustnt)\b|\b\w+n['’]t\b/i;
/** A trailing "…, not B" or "…, never B", B a word or three: the alternative a statement is chosen over. */
const ALTERNATIVE = /[,;]\s*(?:but\s+)?(?:not|never)\s+([\w.@/+-]+(?:\s+[\w.@/+-]+){0,2})\s*\.?\s*$/i;
/** Whether a text sets `alt` aside itself: moved "from" it, chose "instead of", "rather than" or "over" it, or said "not" it. */
const setsAside = (text, alt) => {
  const said = alt.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);
  return new RegExp(`\\b(?:from|instead of|rather than|over|not|never|no)\\s+(?:the\\s+)?${said}\\b`, 'i').test(text);
};
/** The text without its trailing alternative, when the other text sets that alternative aside too. */
const withoutAlternative = (text, other) => {
  const m = ALTERNATIVE.exec(text);
  return m && setsAside(other, m[1].replace(/\.+$/, '')) ? text.slice(0, m.index) : text;
};
/** "on" or "off" as a switch's state — turned on, kept off, "is off" ending its clause — never the "on" of "on fridays". */
const switched = (state) =>
  new RegExp(`\\b(?:turn(?:ed|s|ing)?|switch(?:ed|es|ing)?)\\s+(?:[\\w-]+\\s+){0,3}?${state}\\b|\\b(?:is|are|be|stays?|left|leave|keeps?|kept)\\s+(?:[\\w-]+\\s+){0,3}?${state}\\b(?=\\s+(?:in|by|for|at|when|while|during|everywhere)\\b|\\s*[,.;!?]|\\s*$)`, 'i');
/**
 * Words that turn a rule round with no negation between them: "disabled" filed from "enabled" is as much the opposite
 * as "never" from "always" (an independent review, Nov 18 2026, filed each of these from the user's own quote).
 */
const OPPOSITES = [
  [/\benabl(?:e|es|ed|ing)\b/i, /\bdisabl(?:e|es|ed|ing)\b/i],
  [/\b(?:allow(?:s|ed|ing)?|permit(?:s|ted|ting)?)\b/i, /\b(?:forbid(?:s|den|ding)?|prohibit(?:s|ed|ing)?|disallow(?:s|ed|ing)?|block(?:s|ed|ing)?)\b/i],
  [/\bbefore\b/i, /\bafter\b/i],
  [/\badd(?:s|ed|ing)?\b/i, /\bremov(?:e|es|ed|ing)\b/i],
  [switched('on'), switched('off')],
  [/\b(?:stop(?:s|ped|ping)?|quit(?:s|ting)?)\b/i, /\b(?:keep(?:s|ing)?|kept|continu(?:e|es|ed|ing)|start(?:s|ed|ing)?)\b/i],
  [/\bskip(?:s|ped|ping)?\b/i, /\b(?:run(?:s|ning)?|ran)\b/i],
  [/\baccept(?:s|ed|ing)?\b/i, /\breject(?:s|ed|ing)?\b/i],
  [/\binclud(?:e|es|ed|ing)\b/i, /\bexclud(?:e|es|ed|ing)\b/i],
];
/** Whether one text holds one side of a pair and the other text only the other side: both sides in one text is no turn. */
const opposite = (a, b) =>
  OPPOSITES.some(([one, other]) => {
    const [a1, a2, b1, b2] = [one.test(a), other.test(a), one.test(b), other.test(b)];
    return (a1 && !a2 && b2 && !b1) || (a2 && !a1 && b1 && !b2);
  });

/** A text's words with what a name or a version is written with kept in them: `3.12`, `feature/login`, `node-22`. */
const named = (text) => (text.toLowerCase().match(/[\p{L}\p{N}_][\p{L}\p{N}_./+-]*/gu) ?? []).map((w) => w.replace(/[./+-]+$/, ''));
const DETERMINERS = new Set(['the', 'a', 'an', 'our', 'my', 'your', 'their']);
/**
 * The values a text names where one can be told from prose: the word before "branch", a word with a digit (with the
 * word before it — "node 22"), and what is used ("uses pnpm"). Narrow on purpose: a synonym elsewhere is a paraphrase.
 */
function valuesNamed(text) {
  const all = named(text);
  const out = { branch: [], version: [], tool: [] };
  all.forEach((w, i) => {
    if (w === 'branch' && i > 0 && !STOPWORDS.has(all[i - 1])) out.branch.push({ value: all[i - 1], after: '' });
    if (/\d/.test(w) && i > 0) out.version.push({ value: w, after: stem(all[i - 1]) });
    if (/^us(?:e|es|ed|ing)$/.test(w)) {
      let next = i + 1;
      while (DETERMINERS.has(all[next])) next++;
      if (all[next] && !STOPWORDS.has(all[next])) out.tool.push({ value: all[next], after: '' });
    }
  });
  return { all: new Set(all.map(stem)), ...out };
}
/**
 * Whether `a` names a branch, a version or a tool that `b` nowhere holds, where `b` names another: "the release
 * branch" from "the main branch", "node 20" from "node 22", "uses npm" from "uses pnpm". A value `b` holds anywhere is
 * the user's own — "uses bun" from "we moved from pnpm to bun".
 */
function namesAnother(a, b) {
  const [its, theirs] = [valuesNamed(a), valuesNamed(b)];
  return ['branch', 'version', 'tool'].some((kind) => its[kind].some((v) => !theirs.all.has(stem(v.value)) && theirs[kind].some((t) => t.after === v.after)));
}

/**
 * A text as the parts a negation is weighed in: `{ text, negated }` each. A "but", a semicolon, a dash or a sentence's
 * end starts afresh; a comma does not — "never, under any circumstances, push to main" negates the push — so between
 * those a part is negated when it or one before it holds a negation, never for one that comes after it.
 */
function clausesOf(text) {
  const out = [];
  for (const span of text.split(/\bbut\b|;|[.!?](?:\s+|$)|\s[—–-]\s/i)) {
    let negated = false;
    for (const part of span.split(',')) {
      if (!part.trim()) continue;
      negated ||= NEGATION.test(part);
      out.push({ text: part, stems: new Set(words(part).map(stem)), negated });
    }
  }
  return out;
}
/**
 * Whether `a` negates what `b` negates and nothing else: each part of `a` is held against the part of `b` that shares
 * the most words with it — on a tie the negated one — and the two must agree. A negation in a part of `b` that `a`
 * says nothing of is not about `a`: "I don't care about formatting, but always run the linter" does not say "never
 * run the linter". A negated part of `a` that `b` says nothing of is `a`'s own, and no agreement.
 */
function sameNegation(a, b) {
  const theirs = clausesOf(b);
  return clausesOf(a).every((mine) => {
    let best = null;
    for (const other of theirs) {
      const shared = [...mine.stems].filter((s) => other.stems.has(s)).length;
      if (shared === 0) continue;
      const score = shared * 2 + (other.text.trim().toLowerCase() === mine.text.trim().toLowerCase() ? 1 : 0);
      if (!best || score > best.score || (score === best.score && other.negated && !best.other.negated)) best = { other, score };
    }
    return best ? best.other.negated === mine.negated : !mine.negated;
  });
}

/**
 * Whether two texts say a thing the same way round: both negate it, or neither does. "slate uses bun, not pnpm" from "we
 * moved from pnpm to bun" is not a turn — the "not" sets aside what they moved from; "never force-push" is, from "force-push
 * freely", which set nothing aside. Nor is it the same way round when one says the opposite in a word (`OPPOSITES`) or
 * names another value (`namesAnother`). `aside` is the whole of what was said, when `b` is only part of it: where
 * `a`'s alternative and the values it names are looked for.
 */
export const sameWayRound = (a, b, aside = b) => {
  const [said, typed] = [withoutAlternative(a, aside), withoutAlternative(b, a)];
  return sameNegation(said, typed) && !opposite(said, typed) && !namesAnother(a, aside);
};

/** Words whoever writes a memory down adds to the user's own: none stands where a word of theirs stood. */
const ADDED = new Set(['user', 'prefer', 'want', 'should', 'must', 'alway']);
/**
 * A word without what tense and number put on it: "stopped" and "stopping" are "stopp", "branches" is "branch",
 * "replies" is "reply", "uses" and "using" are "us". A word with a digit in it is a value, and stays as written.
 */
function rootOf(word) {
  if (/\d/.test(word)) return word;
  let out = word;
  if (out.length > 4 && out.endsWith('ies')) out = `${out.slice(0, -3)}y`;
  else if (out.length >= 5 && out.endsWith('ing')) out = out.slice(0, -3);
  else if ((out.length >= 5 || out === 'used') && out.endsWith('ed')) out = out.slice(0, -2);
  else if (/(?:ss|x|z|ch|sh)es$/.test(out)) out = out.slice(0, -2);
  else if (out.length >= 3 && out.endsWith('s') && !out.endsWith('ss')) out = out.slice(0, -1);
  return out.length >= 3 && out.endsWith('e') ? out.slice(0, -1) : out;
}
/**
 * Two forms of one word: the same root, or one the other with its last letter doubled ("stop" and "stopp", "commit"
 * and "committ"). Never two words that only start alike: counted by shared letters, "may" was "main" and "ten" was
 * "two", and a memory naming another branch or another hour was the user's own.
 */
const sameRoot = (a, b) => {
  const [x, y] = [rootOf(a), rootOf(b)].sort((p, q) => p.length - q.length);
  return x === y || (!/\d/.test(x + y) && x.length >= 3 && y === `${x}${x.at(-1)}`);
};
/**
 * Whether a word of `memory` that `typed` lacks stands where `typed` has another: between the same two words, before
 * the same first one, or after the same last. Four words of five the same is coverage enough, and the fifth is the
 * rule: "skip the linter before commits" from "run the linter before commits".
 */
function putInPlace(memory, typed) {
  const [mine, theirs] = [words(memory).map(stem), words(typed).map(stem)];
  const [has, had] = [new Set(mine), new Set(theirs)];
  const other = (w) => w !== undefined && !has.has(w) && !sameRoot(w, mine.find((m) => !had.has(m) && sameRoot(m, w)) ?? '\0\0\0\0');
  return mine.some((w, i) => {
    if (had.has(w) || ADDED.has(w) || theirs.some((t) => sameRoot(t, w))) return false;
    const [prev, next] = [mine[i - 1], mine[i + 1]];
    return theirs.some((t, j) => {
      if (prev !== undefined && next !== undefined) return t === prev && theirs[j + 2] === next && other(theirs[j + 1]);
      if (next !== undefined) return t === next && j > 0 && other(theirs[j - 1]) && !ADDED.has(theirs[j - 1]);
      return prev !== undefined && t === prev && other(theirs[j + 1]);
    });
  });
}

/**
 * Whether two statements say nearly the same thing: nearly all of `a`'s words are in `b`, the same way round, none
 * put where another stood. For telling one memory from another — what the user let go, what a replay filed — never
 * for whether the user said a thing: that is `saysAs`, which wants one sentence of theirs to say it.
 */
export function saysNearly(a, b, share = SAID_SHARE) {
  const theirs = new Set(words(b).map(stem));
  const its = [...new Set(words(a).map(stem))];
  if (its.length === 0) return false;
  const covered = its.filter((w) => theirs.has(w)).length / its.length;
  return covered >= share && sameWayRound(a, b) && !putInPlace(a, b);
}

/**
 * Where a line ends, in every way a text can end one: \r\n, \r, \n, the vertical tab and form feed, NEL (U+0085) and
 * Unicode's own line and paragraph separators — and those as the journal writes a control character it keeps
 * (`⟨U+000B⟩`). A turn with any of them has more than one line.
 */
export const LINE_ENDS = /\r\n|[\r\n\u000b\u000c\u0085\u2028\u2029]|⟨U\+(?:000B|000C|000D|0085|2028|2029)⟩/;

/** What stands for a line break in a memory's one line: a paragraph of several lines is kept as it was typed, on one. */
export const LINE_BREAK = ' / ';
/** A turn of this many lines or more holds something pasted: only its first and last line are taken as the user's own. */
export const PASTED_LINES = 3;
/** Runs of space made one, and nothing else: how the user's words are stored. */
export const spaced = (text) => text.replace(/\s+/g, ' ').trim();

/**
 * A turn as its paragraphs — the blocks between blank lines, the whole turn when it has none — each with its lines
 * (their spaces made one, and where each starts in the turn), whether it holds something pasted (a fenced code
 * block, a line quoted with `>`), and its `body`: the paragraph whole, as typed, its line breaks written " / ".
 */
export function paragraphsOf(text) {
  const paragraphs = [];
  let current = null;
  let at = 0;
  let fenced = false;
  // A line ends as any editor ends one: a turn pasted from Windows or an old Mac is not one long line.
  for (const raw of text.split(LINE_ENDS)) {
    const start = at;
    at += raw.length + 1;
    const fence = /^\s*(?:```|~~~)/.test(raw);
    // A blank line ends a paragraph — not inside a code block, which is one thing however it is spaced.
    if (!raw.trim() && !fenced) {
      current = null;
      continue;
    }
    if (!current) paragraphs.push((current = { lines: [], pasted: false }));
    if (fence || fenced || /^\s*>/.test(raw)) current.pasted = true;
    if (fence) fenced = !fenced;
    if (raw.trim()) current.lines.push({ start, text: spaced(raw) });
  }
  for (const p of paragraphs) p.body = p.lines.map((l) => l.text).join(LINE_BREAK);
  return paragraphs;
}

/** A turn past this length is mostly something pasted: only what opens or closes it is taken as the user's own. */
export const LONG_TURN_CHARS = 1500;
export const LONG_TURN_OWN = 500;
/** Whether a stretch of a turn lies in the middle of one long enough to be mostly a paste. */
export const midLongTurn = (length, starts, ends) => length > LONG_TURN_CHARS && ends > LONG_TURN_OWN && starts < length - LONG_TURN_OWN;

/** The longest a statement can be, as apply.mjs holds a memory to. */
const STATEMENT_MAX = 300;
/**
 * A message or a memory as it is compared, and nothing more forgiving: composed forms made one (NFC — not NFKC,
 * which reads 10² as 102), full-width forms of the ASCII marks and letters as their plain ones, small letters, runs
 * of space as one, curly quote marks and apostrophes as straight ones, and one final stop or bang left off. Every
 * other character counts: a sign, an emoji, a smile.
 */
export function asTyped(text) {
  const plain = String(text ?? '')
    // The Greek question mark first: NFC makes a semicolon of it, and a question a statement.
    .replace(/\u037e/g, '?')
    .normalize('NFC')
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .toLowerCase()
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
  return withoutStop(plain);
}
const withoutStop = (text) => (text.endsWith('.') || text.endsWith('!') ? text.slice(0, -1).trimEnd() : text);
/** What a message may open with before the statement itself — one of these, once — and close with after it. */
const OPENS = /^(?:ok(?:ay)?[,.]? (?:so )?)?(?:remember (?:that|this)[:,]?|please remember(?: that)?|note(?: that)?[:,]?|fyi[:,]?|from now on,?|going forward,?|for future reference[:,]?) /;
/** Only after a comma, a stop or a dash: as the last word of the sentence it is the sentence's — "Always give thanks", "No thanks". */
const CLOSES = /(?:,|[.!]| [—–-]) ?(?:please|thanks)$/;
/** A question mark of any script; and what may stand after one without making it less of a question: stops, closing marks, emoji, a smile. */
const QUESTION_MARKS = '?？؟\u037e⁇⁈⁉‽';
const AFTER_IT = /(?:[\s.!…"'”’»)\]}*_~]|\p{Extended_Pictographic}|[\ufe0f\u200d]|\p{Emoji_Modifier}|[:;=8xX]-?[)(DPpOo/\\|\][3*]|<3|\^_?\^)$/u;
/**
 * Whether a text asks: it closes on a question mark — of any script, whatever stops, closing quote marks or brackets,
 * emoji or smiles follow it, and with a closing "thanks" or "please" left off first — or opens with Spanish's ¿.
 * One pass over its end.
 */
export function asks(text) {
  let rest = String(text ?? '').trim();
  if (rest.startsWith('¿')) return true;
  rest = rest.slice(-STATEMENT_MAX).toLowerCase().replace(/[.!]+$/, '').replace(/(?:,|[.!]| [—–-])? ?(?:please|thanks)$/, '');
  for (let cut = 0; cut < STATEMENT_MAX; cut++) {
    // A mark first: ⁉ is drawn as an emoji too.
    const tail = QUESTION_MARKS.includes(rest.at(-1) ?? ' ') ? null : AFTER_IT.exec(rest.slice(-12));
    if (!tail) break;
    rest = rest.slice(0, rest.length - tail[0].length);
  }
  return rest.length > 0 && QUESTION_MARKS.includes(rest.at(-1));
}

/**
 * Whether a memory is the user's own: it IS their whole message, as typed (`asTyped`). The message is one line, no
 * longer than a statement, and no question. On the user's side one opener ("remember that", "from now on") and one
 * closing "please" or "thanks" may be left off; on the memory's, "User:" in front, and "The user prefers X" stands
 * for their "I prefer X" — the same verb, nothing else.
 *
 * No part of a message is matched, and nothing nearly the same. Three rules before this one — a share of the turn's
 * words, one sentence nearly the same, one sentence exactly — each filed what the user never said (Nov 29 2026): a
 * sentence means what the sentences beside it make it mean ("Here is a bad rule. …", "… Never mind that."), and no
 * list of words reads that. A whole message has no neighbours. Anything else is held, and the user asked: one key.
 */
export function saysAs(memory, message) {
  const [mine, theirs] = [String(memory ?? '').trim(), String(message ?? '').trim()];
  if (!mine || !theirs || mine.length > STATEMENT_MAX || theirs.length > STATEMENT_MAX || LINE_ENDS.test(theirs)) return false;
  // A question states nothing — nor does one with a courtesy after it, which is why the courtesy is left off before it is asked.
  if (asks(theirs) || asks(mine)) return false;
  const said = asTyped(theirs);
  const bare = [said, said.replace(OPENS, '')].flatMap((x) => [x, CLOSES.test(x) ? withoutStop(x.replace(CLOSES, '')) : x]);
  const saved = asTyped(mine);
  const ofThem = /^the user (prefer|want|like|hate|need)s (.+)$/s.exec(saved);
  return [saved, saved.replace(/^user: ?/, ''), ...(ofThem ? [`i ${ofThem[1]} ${ofThem[2]}`] : [])].some((x) => x && bare.includes(x));
}

/** How many distinct stems two texts have in common. */
export function sharedStems(a, b) {
  const sb = new Set(words(b).map(stem));
  return [...new Set(words(a).map(stem))].filter((s) => sb.has(s)).length;
}

/**
 * Where in a lowercased text a searched word stands, or -1: the word itself, else a word starting as it does — up to
 * where the word and its stem agree, and one letter short of that, so "policies" is found at "policy" and "running"
 * at "run". Never inside another word: "art" is not in "start".
 */
export function wordAt(lower, word) {
  if (CJK.test(word)) return lower.indexOf(word);
  const root = stem(word);
  let same = 0;
  while (same < root.length && root[same] === word[same]) same++;
  const starts = [word.slice(0, same), word.slice(0, same - 1)].filter((p) => p.length >= 3 && p !== word);
  // A word is letters, digits and underscores (`words`): nothing in it is the pattern's own.
  const whole = new RegExp(`(?<![\\p{L}\\p{N}_])${word}(?![\\p{L}\\p{N}_])`, 'u').exec(lower);
  if (whole) return whole.index;
  for (const start of starts) {
    const found = new RegExp(`(?<![\\p{L}\\p{N}_])${start}`, 'u').exec(lower);
    if (found) return found.index;
  }
  return -1;
}

/**
 * Deliberately a heuristic: an exact count needs a tokenizer, and these numbers
 * only have to keep a generated block under its budget.
 */
export function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

/** The first `max` units of a text, less half a character: a cut inside an emoji leaves a lone surrogate, which no API takes. */
/** How long something took or has run, for a line of the screen or of numbers: `42s`, `3m 05s`. */
export function elapsed(ms) {
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

export function head(text, max) {
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

export function clip(text, max) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${head(flat, max - 1)}…`;
}

/** Words that mark a sentence as a standing instruction: whatever else it does, it is not only a request for work. */
const DURABLE = /\b(always|never|from now on|going forward|remember|don'?t ever|i (prefer|like|want(?! to\b)|hate|use)|we (use|moved|switched|decided)|make sure|by default|every time|stop (doing|using))\b/i;

/**
 * Not the sentence's own: an "always" or "never" of the thing spoken of ("the bug that never goes away"), and a
 * reminder of a chore ("remember to look into the flaky test").
 */
const NOT_ITS_OWN = () => new RegExp(`\\b(?:that|which|who)\\s+(?:[\\w'’-]+\\s+){0,2}?(?:always|never)\\b|\\bremember\\s+to\\s+(?=(?:${VERBS})\\b)`, 'gi');
const looksDurable = (text) => DURABLE.test(text.replace(NOT_ITS_OWN(), ' '));

/**
 * A clause that asks for work or an answer — describe this, fix that, delegate, a question — rather than stating
 * something. Only verbs that are almost never a standing rule: "write tests first" or "keep answers short" are rules.
 * The words people open an order with (ok, lets, so) do not hide it, and "I want to …" is the next piece of work.
 */
const OPENERS = /(?:(?:please|pls|now|then|also|and|so+|ok|okay|yes|yeah|yep|na+h|just|lets|let's|let\s+us|remember\s+to)[\s,]+)*/.source;
const VERBS = /describe|explain|delegate|fix|find|investigate|look\s+(?:at|into|for)|show\s+me|tell\s+me|give\s+me|summari[sz]e|debug|continue(?!\s+(?:using|to\s+use)\b)|research|install|spawn|implement|proceed|resume|redeploy|restart|rerun|retry|go\s+ahead|carry\s+on|try\s+again|(?:can|could|would|will)\s+you|i\s+(?:want|need|would\s+like|'d\s+like)\s+to/.source;
/** What marks an order as one for now, whatever its verb: "not … yet" holds something for the moment, "let me know" asks for an answer. */
const FOR_NOW = /(?:\b(?:not|dont)\b|n['’]t\b)[^.!?\n]*\byet\b(?!-)|\b(?:lmk|let\s+me\s+know)\b/.source;
/**
 * What follows a verb that is no verb there: a hyphen ("find-and-replace"), or a noun or two and what they do — "fix
 * commits get squashed", "debug logging stays off", "install scripts are disabled". Not after a word that asks or
 * points: "explain why tests are slow" is asked.
 */
const A_NOUN = /(?![-\w])(?!\s+(?:(?!(?:what|why|how|where|when|which|who|whether|if|the|this|that|these|those|a|an|my|our|your|it|me|us)\b)[\w/.-]+\s+){0,2}(?:is|are|get|gets|go|goes|stay|stays|live|lives|use|uses|must|should)\b)/.source;
/** A sentence, or a part of one after a stop or a comma, that opens with a verb of request. */
const ORDERS = new RegExp(`(?:^|[.,:;!?)]\\s+|\\n\\s*)${OPENERS}(?:${VERBS})\\b${A_NOUN}`, 'im');
/** Asked, or held for the moment: never a rule, whatever else the sentence holds. */
const ASKED_OR_FOR_NOW = new RegExp(`\\?\\s*$|${FOR_NOW}`, 'im');

/** Verbs that change something. Aimed at one thing now, they ask for work; with a condition they are a rule. */
const CHANGES = new Set(['make', 'change', 'rename', 'update', 'add', 'remove', 'delete', 'move', 'refactor', 'create', 'build', 'run', 'deploy', 'bump', 'revert', 'undo', 'turn', 'fix']);
/** Verbs that are almost always one change, now: a rule seldom renames, deletes or undoes. */
const NOW_ONLY = new Set(['rename', 'delete', 'undo', 'revert']);
const POINTING = new Set(['it', 'this', 'that', 'these', 'those']);
/** What makes a change a rule: when it happens, or to what, every time. */
const CONDITION = /\b(?:before|after|when|whenever|each|every|unless|always|never|by default)\b/i;
/** Asking for an answer, or saying what the work is now — wherever in the sentence it comes. */
/**
 * What makes a sentence a standing rule though it opens as an order: when it applies (before, after, whenever, every),
 * how much (at most, three times, in two sentences), what instead (rather than, not a), or that it is about anything
 * and everything. Never when the order is aimed at one thing here: "summarize this in three bullets", "fix it before the demo".
 */
const STANDS = /\b(?:before|after|when|whenever|each|every|unless|by\s+default|at\s+(?:most|least)|rather\s+than|instead\s+of|not\s+an?|without|anything|everything|the\s+same|the\s+(?:smallest|simplest|shortest|fewest|least)|(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:times|bullets|lines|sentences|words|paragraphs|attempts|retries|workers|minutes|seconds|characters|chars)|on\s+this\s+team)\b|\bfirst\b[^.!?]*\bthen\b/i;
const AT_ONE_THING = /^\s*(?:[\w'’-]+\s+){1,3}?(?:this|that|these|those|it)\b/i;
const stands = (sentence) => {
  const own = sentence.replace(NOT_ITS_OWN(), ' ').replace(LEADING, '');
  return STANDS.test(own) && !AT_ONE_THING.test(own);
};
const ANSWER_OR_SWITCH = /\b(?:tell|show|give)\s+me\b|\bcheck\s+(?:if|whether)\b|^(?:switching|switch|moving|going)\s+(?:to|over\s+to)\b|^(?:back|now)\s+(?:on|to)\b|^(?:work|get\s+back)\s+on\b/i;
const LEADING = /^(?:(?:please|pls|now|then|also|and|so+|ok|okay|yes|yeah|yep|just|actually|lets|let's)[\s,]+)+/i;

/**
 * A change to one thing, now — "make the button blue", "deploy it", "rename the config file" — whose result lives in
 * the code, not in memory. Read narrowly, because a rule lost is lost silently: a change verb aimed at it/this/that, a
 * change to "the X" in four words or fewer, or a rename, delete or undo; never with a condition ("run the tests before
 * pushing"), and never a longer "the" sentence, which reads the same as a rule ("make the commit messages imperative").
 */
function oneChange(sentence) {
  const words = sentence.replace(LEADING, '').replace(/[.!?,;:]+$/, '').trim().toLowerCase().split(/\s+/);
  if (!CHANGES.has(words[0]) || CONDITION.test(sentence)) return false;
  return POINTING.has(words[1]) || NOW_ONLY.has(words[0]) || (words[1] === 'the' && words.length <= 4);
}

/** Words that ask for work or an answer and state nothing that lasts: nothing in them is a memory. */
/** The most of a text that is read for whether it asks: a statement is short, and the patterns below are not linear in a page of one word. */
const ASK_READ = 2000;
export const asksForWork = (text) => {
  const said = String(text ?? '').slice(0, ASK_READ);
  if (looksDurable(said)) return false;
  if (ASKED_OR_FOR_NOW.test(said)) return true;
  const sentences = said.split(/(?<=[.!?;])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  // A verb people order with opens rules too: "show me the diff before every commit", "spawn at most four workers".
  // What makes it stand (`STANDS`) keeps it — erring toward the rule, since a rule lost is lost silently.
  return sentences.some((x) => oneChange(x) || (!stands(x) && (ORDERS.test(x) || ANSWER_OR_SWITCH.test(x.replace(LEADING, '')))));
};

/** Words that agree, thank or wave on, and nouns that only stand for something said before: none of them is what a sentence is about. */
const EMPTY_WORDS = new Set(
  `ok okay yes yeah yep yup sure please pls thanks thank good great fine nice cool perfect right agreed sounds sound looks look seems
   works go ahead just well plan idea approach option suggestion proposal thing way one same lets let`.split(/\s+/),
);
/** Words that point at something said elsewhere. */
const POINTS = /\b(?:it|this|that|these|those|them|so|same)\b/i;
/** A sentence whose whole statement is approval. */
const APPROVES = /\b(?:sounds?|looks?|seems?)\s+(?:good|great|fine|right|ok|okay|perfect|nice)\b|\bworks\s+for\s+me\b|\b(?:that|it|this)(?:'s|\s+is)\s+(?:good|great|fine|right|ok|okay|perfect)\b/i;

/**
 * Whether a sentence says something by itself, so it can be a memory when stored as typed. "ok that plan sounds
 * good", "yes do that always" and "use it" are the user's words and say nothing: what they agree to or point at was
 * said by someone else. Not so when nothing is left once the words of agreement are taken out, when what is left is
 * under three words beside a pointing word, or when the sentence only approves and gives no rule of its own. A short
 * rule stands: "no emojis", "never push to main".
 */
export function standsAlone(sentence) {
  const content = new Set(words(sentence).filter((w) => !STOPWORDS.has(w) && !EMPTY_WORDS.has(w)).map(stem));
  if (content.size === 0) return false;
  if (content.size < 3 && POINTS.test(sentence)) return false;
  return !(APPROVES.test(sentence) && !looksDurable(sentence));
}

/**
 * The day of a time as the user's calendar has it, `YYYY-MM-DD`: said at eight in the evening in New York, a memory
 * is today's, not tomorrow's as the UTC day of its timestamp reads. What is no time is given back as it came.
 */
export function localDay(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return String(iso ?? '').slice(0, 10);
  const two = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/** The hour and minute of a time on the user's own clock, `HH:MM`: what goes beside `localDay`. */
export function localMinute(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return String(iso ?? '').slice(11, 16);
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

/** How many letters put in, left out or changed turn one word into another. */
export function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length];
}

/**
 * The known name a mistyped one was most likely meant to be: two edits away at most, nearer than any other, and with
 * at least half of what was typed kept — `m` is no guess at `mcp`, nor `xml` at `md`; `serch` is at `search`.
 */
export function closest(typed, names) {
  const ranked = [...new Set(names)].map((name) => ({ name, d: distance(String(typed).toLowerCase(), name) })).sort((x, y) => x.d - y.d);
  return ranked[0] && ranked[0].d <= 2 && ranked[0].d <= Math.floor(String(typed).length / 2) ? ranked[0].name : null;
}

/** How long ago, as a person says it: hours up to two days, then days. */
export function ago(iso, now) {
  const hours = (Date.parse(now) - Date.parse(iso)) / 3_600_000;
  if (hours < 1) return 'just now';
  if (hours < 48) return `${Math.round(hours)}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}
