import { homedir } from 'node:os';

/**
 * The guard: a shell command that would wipe a tree, throw away history or
 * empty a database, and any way of reading a secret file, are refused before
 * they run. No memory is consulted and no database is opened — the check is
 * a handful of patterns over the command or the path, and nothing else.
 *
 * It is a refusal, never an argument: the reason says what was matched and
 * that the user can run the command themselves. What it does not cover is as
 * deliberate as what it does — a force-push is an accepted way of cleaning up
 * history here, and `rm -rf node_modules` is Tuesday.
 */

/**
 * A file whose contents are a secret: reading it is refused, and a change that adds one is never DONE. A glob (`.env*`) names them too.
 * Any case: the disk a Mac ships with reads `.ENV` as `.env`. A redirect (`<.env`) is a reading too, a file at a
 * revision (`HEAD:.env`), and one handed over to be sent (`@.env`). An example of one (`.env.example`, `.env.dist`) is not: `.env.test` is kept, since real keys are put in one.
 */
const SECRET_FILE =
  /(^|[\s/'"=<:@])(\.env[*?]*(\.(?!(?:example|sample|template|dist)\b)[\w*?-]+)?|\.netrc|\.git-credentials|\.aws\/credentials|\.ssh\/(?!known_hosts\b|config\b|authorized_keys\b)[\w.-]+(?<!\.pub)|id_(rsa|dsa|ecdsa|ed25519)(?!\.pub)|[\w.-]+\.(pem|key|p12|pfx))(?=$|[\s'"|;&)])/i;

/** Anything that would put a file's contents in front of the model, `$(< file)` among them. `source .env` is not on it: that sets variables without showing them. */
const PRINTS = /(^|[\s;&|($`])(cat|head|tail|less|more|bat|grep|rg|egrep|fgrep|sed|awk|cut|strings|xxd|hexdump|od|base64|nl|tac|view|vim?|nano|code|open|pbcopy|jq|yq)\s|\$\(\s*</;

/** Where one simple command ends and the next begins: a separator, a pipe, a new line, a subshell or a substitution. */
const SEPARATORS = /[;&|\n()`]|\$\(/;

/**
 * Commands that name a secret file without putting what is in it in front of the model: loading it (`source`, `.`),
 * listing, testing, counting, touching or removing it, changing its mode, handing a key to the agent that holds keys,
 * and `echo`/`printf`, which print the name. `find` lists; what it runs on what it finds is judged as its own command.
 */
const NAMES_ONLY = new Set(['source', '.', 'ls', 'test', '[', '[[', 'touch', 'chmod', 'chown', 'rm', 'rmdir', 'stat', 'file', 'echo', 'printf', 'mkdir', 'cd', 'find', 'wc', 'du', 'ssh-add', 'ssh-keygen', 'mkcert', 'direnv', 'dotenv-linter', 'vercel', 'true', 'false', 'unset', 'shasum', 'md5', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'cksum', 'git-crypt', 'stunnel', 'keytool', 'psql']);
/** Programs that load a file of variables for the command they then run: `dotenv -e .env -- npm start`. Asked to list or get, they print it. */
const LOADERS = new Set(['dotenv', 'dotenv-cli', 'dotenvx', 'env-cmd', 'foreman', 'heroku']);
/** Where a copy goes when it goes to the screen. */
const TO_SCREEN = /^(?:-|\/dev\/(?:stdout|stderr|tty|fd\/[12]))$/;
/** Of git's commands, those that put a file's contents on the screen. Every other names it: `add`, `rm`, `checkout`, `stash`, `log` without `-p`. */
const GIT_PRINTS = new Set(['diff', 'show', 'blame', 'annotate', 'cat-file', 'grep', 'difftool']);
/** Commands that copy a file: harmless only when the secret is where it goes, never where it comes from. */
const COPIES = new Set(['cp', 'mv', 'install', 'ln']);
/** Commands whose first argument is a pattern, a filter or a script to run over the files after it — text, not a file. */
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'jq', 'yq', 'sed', 'awk', 'gawk']);
/** Interpreters, and the flags that hand them code as a word: a secret path there is one the code spells in quotes. */
const CODE_FLAGS = { node: ['-e', '-p', '--eval', '--print'], deno: ['eval'], bun: ['-e', '--eval'], python: ['-c'], python3: ['-c'], perl: ['-e', '-E'], ruby: ['-e'], php: ['-r'] };
/**
 * Flags that hand a command a file to load, name or leave out, never to print: `--env-file .env`, `--cacert ca.pem`,
 * `-keyout key.pem`, `--exclude .env`, `-name "*.key"`, a commit's `--message`. With `=` or as the next word.
 */
const NAMING_FLAG =
  /^--?(?:env-file|from-env-file|envfile|(?:ssl-?)?key-?file|(?:ssl-?)?cert-?file|cacert|capath|ca-?file|cert|key|private-key|identity(?:-file)?|from-file|(?:src|dest)?keystore|var(?:-file)?|exclude(?:-from|-dir)?|include|glob|i?name|i?path|title|body|message|secret|import|keyout|out|output|ignore-(?:path|file))$/i;
/** The same by one letter, for the commands where the letter means that. */
const NAMING_SHORT = { ssh: ['-i', '-F', '-o'], scp: ['-i', '-F', '-o'], sftp: ['-i', '-F', '-o'], rsync: ['-e'], op: ['-i', '-o'], dotenv: ['-e', '-f'], 'dotenv-cli': ['-e'], dotenvx: ['-f'], 'env-cmd': ['-f'], foreman: ['-e'], heroku: ['-e'], 'http-server': ['-C', '-K'], age: ['-o', '-r', '-R', '-i'], curl: ['-E', '-o'], rg: ['-g'], git: ['-m', '-F'] };
/** Words in front of a command that leave it the same command, and those of their flags that take a word of their own. */
const PREFIXES = { sudo: ['-u', '-g', '-C', '-p'], command: [], builtin: [], nohup: [], time: [], exec: ['-a'], nice: ['-n'], timeout: ['-s', '-k'], xargs: ['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-J', '-R'], npx: ['-p', '--package', '-c'], bunx: [] };
/** The shell's own words that stand before a command and are not it. */
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '}', 'fi', 'done', 'time']);
/** A shell, by any path: what it is handed with `-c`, or on its input, it runs. */
const isShell = (name) => /^(?:ba|z|k|da|c|tc|fi|a)?sh$/.test(name);
/** A here-document whose delimiter is quoted: its body is text, nothing in it runs or expands. */
const QUOTED_HEREDOC = /<<-?\s*(['"])(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g;
const isSecret = (word) => SECRET_FILE.test(` ${word} `);
/** A command by its name: a full path to it is the same command; `./env` is a file of the project that happens to be called so. */
const baseOf = (word) => (word.startsWith('/') ? word.replace(/^.*\//, '') : word).toLowerCase();

/**
 * A command line as the shell reads it, enough to judge it: its simple commands in order, each with its words — quotes
 * and backslashes taken off, so `e"n"v`, `\env` and `'.e'nv` are the words they will be — its redirections apart from
 * its words, a comment dropped, and what a substitution would run read as commands too, a placeholder left where it
 * stood: `export $(cat vars)` is `export` with an argument, and `cat vars` a command of its own. Every word knows
 * whether it was quoted (the shell expands nothing in it), whether it holds a glob or braces the shell would expand, and
 * whether something in it is expanded (`$x`, a substitution). Each command knows what ended it (`sep`), the one its output
 * is piped to (`pipes`) and whether it stands inside a substitution (`sub`). A here-document's body is taken off the
 * line where the shell takes it — after the line that opens it, up to the line that is its delimiter, found by reading
 * lines — and kept with its redirection (`body`, and where it lay in the text: `from`, `to`), never read as commands
 * here. Nothing is expanded: a variable is the text that names it. `open` on the list says a quote was never closed.
 */
export function lex(source, depth = 0) {
  const text = String(source).replace(/\\\n/g, ' ');
  const commands = [];
  const inner = [];
  const waiting = [];
  let command = { words: [], reds: [], sub: depth > 0 };
  let word = null;
  let redirect = null;
  let descriptor = '';
  let nest = 0;
  const start = () => (word ??= { text: '', quoted: false, glob: false, brace: false, expands: false });
  const endWord = () => {
    if (word === null) return;
    if (redirect !== null) {
      const red = { op: redirect, target: word, fd: descriptor };
      command.reds.push(red);
      if (/^<<-?$/.test(redirect)) waiting.push(red);
    } else command.words.push(word);
    [word, redirect] = [null, null];
  };
  const endCommand = (sep) => {
    endWord();
    redirect = null;
    const done = command;
    command = { words: [], reds: [], sub: depth > 0 || nest > 0 };
    if (done.words.length + done.reds.length === 0) return;
    done.sep = sep;
    commands.push(done);
    if (sep === '|') done.pipes = command;
  };
  /** Where what `open` opened at `at` closes: a `)` for `$(`, counting the ones inside it and passing over quotes; the next backtick. */
  const closing = (at, tick) => {
    let deep = 0;
    for (let i = at; i < text.length; i++) {
      const c = text[i];
      if (c === '\\') i++;
      else if (tick) {
        if (c === '`') return i;
      } else if (c === "'" || c === '"') {
        const close = text.indexOf(c, i + 1);
        if (close === -1) return text.length;
        i = close;
      } else if (c === '(') deep++;
      else if (c === ')' && deep-- === 0) return i;
    }
    return text.length;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || (c === '$' && text[i + 1] === "'")) {
      // `$'…'` is a quote too, with the escapes C has: `$'\x2eenv'` is `.env`.
      const ansi = c === '$';
      let close = i + (ansi ? 2 : 1);
      while (close < text.length && text[close] !== "'") close += ansi && text[close] === '\\' ? 2 : 1;
      if (close >= text.length) commands.open = true;
      const held = text.slice(i + (ansi ? 2 : 1), close);
      start().text += ansi ? held.replace(/\\x([0-9a-fA-F]{2})|\\(.)/g, (_, hex, other) => (hex ? String.fromCharCode(parseInt(hex, 16)) : other)) : held;
      word.quoted = true;
      i = close;
    } else if (c === '"') {
      let close = i + 1;
      while (close < text.length && text[close] !== '"') close += text[close] === '\\' ? 2 : 1;
      if (close >= text.length) commands.open = true;
      const held = text.slice(i + 1, close);
      start().text += held.replace(/\\(["\\$`])/g, (_, kept) => kept);
      word.quoted = true;
      if (held.includes('$') || held.includes('`')) word.expands = true;
      // What the shell runs inside the quotes is run all the same.
      if (/\$\(|`/.test(held) && depth < 4) inner.push(held.replace(/^[^$`]*(?:\$\(|`)/, ''));
      i = close;
    } else if (c === '\\') {
      start().text += text[i + 1] ?? '';
      word.escaped = true;
      i++;
    } else if (c === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (c === '\n') {
      endCommand('\n');
      // The lines after the one that opened a here-document are its body, up to the line that is its delimiter.
      for (const red of waiting.splice(0)) {
        const from = i + 1;
        let at = from;
        let to = text.length;
        let next = text.length;
        while (at < text.length) {
          const end = text.indexOf('\n', at);
          const line = text.slice(at, end === -1 ? text.length : end);
          if (line.trim() === red.target.text) {
            [to, next] = [at, end === -1 ? text.length : end];
            break;
          }
          if (end === -1) break;
          at = end + 1;
        }
        Object.assign(red, { body: text.slice(from, to), from, to, literal: red.target.quoted || red.target.escaped === true });
        i = next;
      }
    } else if (/\s/.test(c)) {
      endWord();
    } else if ((c === '$' && text[i + 1] === '(') || c === '`') {
      // A substitution: what it runs is commands of its own, and where it stood there is a word, or a piece of one.
      const tick = c === '`';
      const close = closing(i + (tick ? 1 : 2), tick);
      if (depth < 4) inner.push(text.slice(i + (tick ? 1 : 2), close));
      start().text += '$(…)';
      word.expands = true;
      i = close;
    } else if (c === '(' || c === ')' || c === ';') {
      endCommand(c);
      if (c === '(') nest++;
      if (c === ')') nest = Math.max(0, nest - 1);
      command.sub = depth > 0 || nest > 0;
    } else if (c === '|') {
      const or = text[i + 1] === '|';
      endCommand(or ? '||' : '|');
      if (or || text[i + 1] === '&') i++;
    } else if (c === '&' && text[i + 1] !== '>') {
      // `2>&1`, `>&2`: part of a redirection, which the mark before it began.
      if (redirect !== null && word === null) {
        redirect += '&';
        continue;
      }
      const and = text[i + 1] === '&';
      endCommand(and ? '&&' : '&');
      if (and) i++;
    } else if (c === '<' || c === '>' || (c === '&' && text[i + 1] === '>')) {
      // A number right before the mark is the descriptor it speaks of, not a word.
      const fd = word !== null && !word.quoted && /^\d+$/.test(word.text) ? word.text : '';
      if (fd) word = null;
      endWord();
      let op = c;
      while (i + 1 < text.length && /[<>&|-]/.test(text[i + 1]) && op.length < 3 && !(text[i + 1] === '-' && op !== '<<')) op += text[++i];
      redirect = op;
      descriptor = fd;
    } else {
      start().text += c;
      if (c === '*' || c === '?' || c === '[') word.glob = true;
      if (c === '{') word.brace = true;
      if (c === '$') word.expands = true;
    }
  }
  endCommand();
  // `inner`: read from a piece of the text, so where its here-documents lay (`from`, `to`) is counted in that piece, not here.
  for (const held of inner) commands.push(...lex(held, depth + 1).map((made) => ({ ...made, sub: true, inner: true })));
  return commands;
}

/** What an unquoted here-document's body would run: its `$(…)` and backticks, as text to read for commands. */
const substitutions = (body) => [...body.matchAll(/\$\(([^)]*)\)?|`([^`]*)`?/g)].map((m) => m[1] ?? m[2]).filter(Boolean);

/** A command made of words alone, as one a substitution or `find -exec` builds. */
const ofWords = (words, more = {}) => ({ words, reds: [], ...more });
const said = (words) => words.map((w) => w.text).join(' ');

/**
 * The command a simple command comes to: past the variables set for it, the shell's own words (`then`, `{`, `!`) and the
 * words that leave it the same command (`sudo`, `command -p`, `nice -n 5`, `env FOO=1`, `xargs`), by its name alone, in
 * small letters — the disk runs `ENV` and `/usr/bin/env` as `env`. `args` are the words after it.
 */
function operative(command) {
  const words = command.words;
  let at = 0;
  let xargs = false;
  for (let moved = true; moved && at < words.length; ) {
    moved = false;
    const name = baseOf(words[at].text);
    if ((!words[at].quoted && /^[A-Za-z_]\w*=/.test(words[at].text)) || KEYWORDS.has(words[at].text)) {
      // The shell's own `time` takes `-p`.
      at += words[at].text === 'time' && words[at + 1]?.text === '-p' ? 2 : 1;
      moved = true;
    } else if (name === 'env' && at + 1 < words.length) {
      // `env` and what it sets or takes away, then the command it runs — when there is one.
      let to = at + 1;
      while (to < words.length && (/^-/.test(words[to].text) || /^[A-Za-z_]\w*=/.test(words[to].text))) to += words[to].text === '-u' || words[to].text === '--unset' ? 2 : 1;
      while (to < words.length && words[to].text === '') to++;
      if (to < words.length) {
        at = to;
        moved = true;
      }
    } else if (Object.hasOwn(PREFIXES, name) && at + 1 < words.length) {
      // `command -v name` asks where a command is, and runs nothing.
      if (name === 'command' && /^-[vV]$/.test(words[at + 1].text)) return { name: 'command -v', args: [], xargs };
      let to = at + 1;
      while (to < words.length && /^-/.test(words[to].text)) to += PREFIXES[name].includes(words[to].text) ? 2 : 1;
      if (name === 'timeout' && to < words.length) to++;
      if (to >= words.length) break;
      xargs ||= name === 'xargs';
      at = to;
      moved = true;
    }
  }
  return { name: at < words.length ? baseOf(words[at].text) : '', args: words.slice(at + 1), xargs, at };
}

/** How deep text handed on as a command is read for commands of its own: `eval "eval \"…\""`. */
const HANDED_DEPTH = 4;
/** Programs that run a program somewhere else, or as someone else: with a shell among their words, what comes down their input is that shell's. */
const CARRIERS = new Set(['docker', 'podman', 'kubectl', 'nsenter', 'su', 'sudo', 'doas', 'chroot', 'nerdctl', 'lxc', 'vagrant']);
/** Interpreters: given a file, or `-` and their input, they run it. */
const INTERPRETERS = new Set(['python', 'python3', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'osascript']);
/**
 * Whether a command runs what comes down its input, or what it is given, as shell commands: a shell with no `-c`, a
 * variable where a command stands, `source` — and a shell that is not this one: `ssh host`, `docker exec -i app sh`,
 * `kubectl exec -i pod -- bash`, `xargs sh -c {}`.
 */
function runsInput(command) {
  const { name, args, xargs } = operative(command);
  const lead = command.words.find((w) => w.quoted || !/^[A-Za-z_]\w*=/.test(w.text))?.text ?? '';
  if (/^\$/.test(lead) || name === 'source' || name === '.' || name === 'ssh') return true;
  if (isShell(name)) return xargs || !args.some((w) => /^-[a-z]*c[a-z]*$/i.test(w.text));
  return CARRIERS.has(name) && args.some((w, i) => isShell(baseOf(w.text)) && !/^-[a-z]*c[a-z]*$/i.test(args[i + 1]?.text ?? ''));
}
/** Whether what a command is fed goes to something that runs it: the command itself, or one further down its pipe. */
function fedToShell(command) {
  for (let c = command, hops = 0; c && hops < 16; c = c.pipes, hops++) if (c.words.length > 0 && runsInput(c)) return true;
  return false;
}
/** Whether a command is an interpreter reading its program from its input: `python - <<EOF`, `node <<EOF`. */
function readsProgram(command) {
  const { name, args } = operative(command);
  return INTERPRETERS.has(name) && (args.some((w) => w.text === '-') || !args.some((w) => !/^-/.test(w.text)));
}

const plain = (file) => file.replace(/^(?:\.\/)+/, '');
const leaf = (file) => file.replace(/^.*\//, '');
/**
 * The files a line runs, by the name given and by the last part of it: one that stands as a command (`./x.sh`,
 * `/tmp/reset.sh`), and one handed to a shell, `source`, or an interpreter (`bash x.sh`, `. ./x.sh`, `python gen.py`). A
 * `cd` on the way is why the last part counts: `cd sub && bash run.sh` runs `sub/run.sh`.
 */
function filesRun(commands) {
  const run = new Set();
  const note = (file) => (run.add(plain(file)), run.add(leaf(file)));
  for (const command of commands) {
    const { name, args, at } = operative(command);
    const word = at === undefined ? '' : (command.words[at]?.text ?? '');
    if (/[/.]/.test(word)) note(word);
    if (isShell(name) || name === 'source' || name === '.' || INTERPRETERS.has(name)) for (const w of args) if (!/^-/.test(w.text)) note(w.text);
  }
  return run;
}
/** The files a command writes its output or its input into: where `>` and `>>` point, and what `tee` is given. */
function filesWritten(command) {
  const files = command.reds.filter((r) => /^>>?$|^&>>?$|^>\|$/.test(r.op)).map((r) => r.target.text);
  const { name, args } = operative(command);
  if (name === 'tee') files.push(...args.filter((w) => !/^-/.test(w.text)).map((w) => w.text));
  return files;
}
/** Whether a command writes a file that the same line then runs. */
const runLater = (command, run) => filesWritten(command).some((file) => run.has(plain(file)) || run.has(leaf(file)));

/**
 * Every command a line would run: its own, and the ones it hands on as text — a shell's `-c` string, `eval`, what
 * `find -exec`, `xargs` or a flag named `--exec` runs, a here-document fed to a shell, and words echoed into a shell,
 * into a substitution that stands as a command, or into a file the same line then runs. Each is judged as if it had been
 * typed. A here-document fed to anything else is text — a Dockerfile's `ENV` is not `env` — but for what an unquoted
 * one would run inside it.
 */
function commandsOf(source) {
  // Read once for all the rules that ask: each of them asks about the same line.
  if (read.source !== source) read = { source, commands: everyCommand(source) };
  return read.commands;
}
let read = { source: null, commands: [] };
function everyCommand(source) {
  const all = lex(source);
  const add = (text, from) => {
    const depth = (from.handed ?? 0) + 1;
    if (depth <= HANDED_DEPTH && all.length < 400) all.push(...lex(text, 1).map((made) => ({ ...made, handed: depth })));
  };
  // Something on the line runs text it is given: a shell on the end of a pipe, a variable where a command stands.
  const shellAhead = all.some(runsInput);
  const run = filesRun(all);
  for (let i = 0; i < all.length && all.length < 400; i++) {
    const command = all[i];
    const { name, args, xargs, at } = operative(command);
    if (isShell(name)) {
      const flag = args.findIndex((w) => /^-[a-z]*c[a-z]*$/i.test(w.text));
      if (flag !== -1 && args[flag + 1]) add(args[flag + 1].text, command);
    }
    if (name === 'eval') add(said(args), command);
    if (xargs) command.xargs = true;
    // Asked once of the command, not of each of its redirections: a line can open thousands.
    // Run: fed to a shell, here or somewhere else; written to a file the line then runs; or `cat` in a substitution, whose
    // output stands where a command or `eval`'s words do.
    const runsBody = command.reds.some((red) => red.body !== undefined) && (fedToShell(command) || runLater(command, run) || (command.sub && (name === 'cat' || name === '')));
    for (const red of command.reds) {
      if (red.body === undefined) continue;
      if (runsBody) add(red.body, command);
      else if (!red.literal) for (const run of substitutions(red.body)) add(run, command);
    }
    for (const [n, w] of command.words.entries()) {
      // `find … -exec cat {} \;`, `git rebase --exec "…"`, `watch --exec=…`: the words after are a command.
      if (/^-(?:exec|execdir|ok|okdir)$/.test(w.text)) {
        const rest = command.words.slice(n + 1);
        const end = rest.findIndex((r) => r.text === ';' || r.text === '+');
        const names = command.words.filter((_, k) => k > 0 && /^-i?(?:name|path|wholename)$/.test(command.words[k - 1].text)).map((found) => found.text);
        if ((command.handed ?? 0) < HANDED_DEPTH) all.push(ofWords(end === -1 ? rest : rest.slice(0, end), { finds: names, handed: (command.handed ?? 0) + 1 }));
        break;
      } else if (/^--exec(?:=|$)/.test(w.text) || (name === 'git' && w.text === '-x')) add(w.text.includes('=') ? w.text.slice(w.text.indexOf('=') + 1) : (command.words[n + 1]?.text ?? ''), command);
    }
    // Words that are only said — unless they are said to something that runs them.
    if ((name === 'echo' || name === 'printf') && at !== undefined && (command.sub || shellAhead || runLater(command, run))) add(said(args), command);
  }
  return all;
}

/** Names a glob is tried against: one it would match is a secret file it reaches. */
const DOT_SECRETS = ['.env', '.env.local'];
const HOME_SECRETS = ['.netrc', '.git-credentials'];
const KEY_SECRETS = ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'];
/** The longest glob that is tried as a pattern: a longer one is nobody's file name. */
const GLOB_MAX = 256;
/**
 * A glob as a pattern over one name, or null when it is too long or too odd to be one. A run of stars is one star:
 * thirty of them in a row took a pattern seconds to fail, and forty stopped the chat.
 */
const globShape = (glob) => {
  if (glob.length > GLOB_MAX) return null;
  try {
    return new RegExp(`^${glob.replace(/\*+/g, '*').replace(/\[!?([^\]]*)\]|[*?]|[.+^$\{}()|\\]/g, (m, set) => (m === '*' ? '.*' : m === '?' ? '.' : set !== undefined ? `[${m[1] === '!' ? '^' : ''}${set.replace(/\\/g, '\\\\')}]` : `\\${m}`))}$`, 'i');
  } catch {
    return null;
  }
};
/** Whether a pattern takes a name; one that cannot be tried is taken to. */
const takes = (shape, name) => {
  try {
    return shape === null || shape.test(name);
  } catch {
    return true;
  }
};

/**
 * Whether a glob the shell would expand reaches a secret file. In `.ssh` any does, unless it says `.pub` or one of the
 * files there that are not keys; in `.aws`, one that takes in `credentials`. A dot-file or a dot-folder is reached only
 * by a glob that opens with a dot (`*` passes them over): `.e*`, `.??*`, `~/.s??/id_rsa` — never a `*` folder's `package.json`. A key or
 * certificate by a glob that spells its ending (`*.pem`, `certs/*.key`) or opens as a key's name does (`id_*`) — never
 * `server.*` or `cert*`, which is any file. A glob too long or too odd to try is taken to reach one.
 */
function globReaches(text) {
  const at = text.lastIndexOf('/') + 1;
  const last = text.slice(at);
  // A glob in the folder's own name: `~/.s??/` is `~/.ssh/`.
  const dir = text.slice(0, at).split('/').map((part) => (part.startsWith('.') && /[*?[]/.test(part) ? (['.ssh', '.aws'].find((name) => takes(globShape(part), name)) ?? part) : part)).join('/');
  if (/(^|\/)\.ssh\/$/i.test(dir)) return !/\.pub$|^(?:known_hosts|config|authorized_keys)/i.test(last);
  if (!/[*?[]/.test(last)) return isSecret(`${dir}${last}`);
  const shape = globShape(last);
  if (shape === null) return true;
  if (/(^|\/)\.aws\/$/i.test(dir) && takes(shape, 'credentials')) return true;
  if (last.startsWith('.') && [...DOT_SECRETS, ...(/^(?:~|\$HOME|\$\{HOME\})\/$/.test(dir) ? HOME_SECRETS : [])].some((name) => takes(shape, name))) return true;
  if (/\.(?:pem|key|p12|pfx)[*?]*$/i.test(last)) return true;
  return /^id_/i.test(last) && KEY_SECRETS.some((name) => takes(shape, name));
}

/** A word's spellings once the shell has opened its braces, one level: `.e{n,}v` is `.env` and `.ev`. */
function braced(text) {
  const m = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/.exec(text);
  return m ? m[2].split(',').slice(0, 16).map((part) => `${m[1]}${part}${m[3]}`) : [text];
}

/** Whether a word, as the shell hands it on, names a secret file: by its name, by a glob or braces the shell opens, or under the folder a `cd` before it went to. */
function namesSecret(word, dir = null) {
  const spellings = !word.quoted && word.brace ? braced(word.text) : [word.text];
  return spellings.some((text) => {
    const under = dir && !/^[/~$-]/.test(text) ? `${dir.replace(/\/+$/, '')}/${text}` : null;
    if (isSecret(text) || (under && isSecret(under))) return true;
    return !word.quoted && word.glob && (globReaches(text) || (under !== null && globReaches(under)));
  });
}

/**
 * The words of a command that are files it is given to read: not its flags, nor what a flag only loads, names or leaves
 * out (`NAMING_FLAG`), nor the pattern, filter or script it runs over the rest.
 */
function operands(name, args) {
  const short = NAMING_SHORT[name] ?? [];
  const files = [];
  let pattern = PATTERN_FIRST.has(name);
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (!args[i].quoted && /^-./.test(text) && text !== '--') {
      const [flag] = text.split('=');
      if (NAMING_FLAG.test(flag) || short.includes(flag)) {
        if (!text.includes('=')) i++;
      } else if (pattern && /^(?:-e|-f|--regexp|--file)$/.test(flag)) {
        pattern = false;
        if (!text.includes('=')) i++;
      } else if (text.includes('=')) files.push({ ...args[i], text: text.slice(text.indexOf('=') + 1) });
      continue;
    }
    if (pattern) pattern = false;
    else files.push(args[i]);
  }
  return files;
}

/**
 * Whether one command reads a secret file it names. Read narrowly the other way round from a list of printing commands,
 * which a reader nobody listed (`sort`, `diff`, a one-line script) walks past: it reads it unless what it does with it
 * is one of the few things that never show what is in it — loading, listing, counting, writing into it, copying onto it,
 * git's bookkeeping, handing it to a program as its environment, its key or its certificate — or the word that names it
 * is text and not a file: a search pattern, a commit message, what `echo` says.
 */
function readsSecret(command, state) {
  const secret = (word) => namesSecret(word, state.dir);
  const { name, args } = operative(command);
  const flags = args.filter((w) => !w.quoted && /^-/.test(w.text)).map((w) => w.text);
  // `< .env`, `$(< .env)`: read, whatever reads it — but for a program that takes a secret on its input to keep it.
  const keeps = name === 'gh' && /^(?:secret|variable)$/.test(args[0]?.text ?? '') && args[1]?.text === 'set';
  if (!keeps && command.reds.some((r) => r.op === '<' && secret(r.target))) return true;
  if (name === 'cd') state.dir = args[0] && !args[0].text.startsWith('-') ? args[0].text : null;
  // `set -x` says every line a script runs: sourcing a secret file then prints it.
  if (name === 'set' && args.some((w) => /^-[a-z]*[xv]/.test(w.text) || w.text === 'xtrace' || w.text === 'verbose')) state.traced = true;
  if ((name === 'source' || name === '.') && state.traced) return args.some(secret);
  // What `find` found by a secret's name, or what came down a pipe from a command that named one, handed to a reader.
  const handed = (command.finds ?? []).some((found) => isSecret(found) || globReaches(found)) || (command.xargs && (state.named || command.reds.some((r) => r.op === '<<<' && secret(r.target))));
  if (NAMES_ONLY.has(name) || name === 'command -v' || name === '') return false;
  // What a shell or `eval` is handed as text is read as the commands it is (`commandsOf`), not as a file.
  if (name === 'eval' || (isShell(name) && args.some((w) => /^-[a-z]*c[a-z]*$/i.test(w.text)))) return false;
  if (handed) return true;
  // Sent to another machine or a bucket (`host:path`, `s3://…`) it is passed on, not shown; to the screen, or to another
  // name here where anything can then read it, it is not.
  const copies = COPIES.has(name) || name === 'scp' || name === 'rsync' || ((name === 'docker' || name === 'podman') && args[0]?.text === 'cp') || (name === 'aws' && args[0]?.text === 's3');
  if (copies) {
    const given = operands(name, args);
    const to = given.at(-1);
    if (!to || !given.slice(0, -1).some(secret)) return false;
    if (TO_SCREEN.test(to.text)) return true;
    return !(secret(to) || (!COPIES.has(name) && /^[^/]*:/.test(to.text)));
  }
  // Changed where it is, searched for a yes or a count, packed or encrypted into a file: nothing of it is shown.
  if (name === 'sed' && flags.some((f) => /^-[a-zA-Z]*i|^--in-place/.test(f))) return false;
  if (/grep$|^rg$/.test(name) && flags.some((f) => /^-[a-zA-Z]*[qcl][a-zA-Z]*$|^--(?:quiet|silent|count|files-with-matches)$/.test(f))) return false;
  if (name === 'tar' || name === 'bsdtar') {
    const mode = args[0]?.text ?? '';
    const archive = /f/.test(mode.replace(/^-/, '')) && !/^-/.test(args[1]?.text ?? '-') ? args[1].text : (args.find((w, i) => /^(?:-[a-zA-Z]*f|--file)$/.test(args[i - 1]?.text ?? ''))?.text ?? (flags.find((f) => /^--file=/.test(f)) ?? '').slice(7));
    const creates = /c/.test(mode.replace(/^--.*/, '')) || flags.includes('--create');
    if (creates && archive && !TO_SCREEN.test(archive) && !flags.some((f) => /^--to-stdout$|^-[a-zA-Z]*O/.test(f))) return false;
  }
  if (name === 'zip' && !TO_SCREEN.test(operands(name, args)[0]?.text ?? '-')) return false;
  if ((name === 'gpg' || name === 'gpg2') && flags.some((f) => /^(?:-[a-zA-Z]*[ces]|--symmetric|--encrypt|--sign|--import)$/.test(f)) && !flags.some((f) => /^(?:-[a-zA-Z]*d|--decrypt)$/.test(f))) return false;
  if (name === 'age' && flags.some((f) => /^(?:-o|--output)/.test(f)) && !flags.some((f) => /^(?:-d|--decrypt)$/.test(f))) return false;
  if (name === 'sops' && (flags.some((f) => /^(?:-e|--encrypt)$/.test(f)) || args[0]?.text === 'encrypt')) return false;
  // A loader asked to say what it loaded.
  if (LOADERS.has(name) && args.some((w) => /^(?:list|get|keypair|decrypt)$/.test(w.text)) && args.some(secret)) return true;
  if (name === 'git') {
    // Past where it runs and what it is set to: `git -C sub -c x=y diff`.
    const positional = operands('git', args.filter((w, i) => !/^-[cC]$/.test(w.text) && !/^-[cC]$/.test(args[i - 1]?.text ?? '')));
    const sub = positional[0]?.text.toLowerCase();
    const shows = GIT_PRINTS.has(sub) || ((sub === 'log' || sub === 'stash') && flags.some((f) => /^(?:-p|-u|--patch)$/.test(f)));
    if (!shows || (sub === 'diff' && flags.some((f) => /^--(?:stat|name-only|name-status|shortstat|numstat|quiet)$/.test(f)))) return false;
    return positional.slice(sub === 'grep' ? 2 : 1).some(secret);
  }
  if (name === 'openssl') {
    // A certificate is public; a key is printed unless the command says not to, or writes it somewhere.
    if (/^(?:x509|verify|s_client|req|crl|ca|version)$/.test(args[0]?.text ?? '') || flags.includes('-noout') || flags.includes('-out')) return false;
  }
  const code = CODE_FLAGS[name];
  if (code) {
    const at = args.findIndex((w) => code.includes(w.text));
    // Code handed over as a word: a secret it reads is a path it spells in quotes.
    if (at !== -1 && args[at + 1]) return [...args[at + 1].text.matchAll(/['"`]([^'"`\s]+)['"`]/g)].some((m) => isSecret(m[1])) || operands(name, args.filter((_, i) => i !== at + 1)).some(secret);
  }
  return operands(name, args).some(secret);
}

/**
 * Whether a command puts a secret file's contents in front of the model: one of its simple commands reads the file —
 * judged command by command, not across the line, so `source .env && npm test | tail` is what it looks like — or a
 * printing command is given a variable the file was bound to earlier in the line.
 */
function printsSecret(source) {
  const state = { dir: null, traced: false, named: false };
  let bound = false;
  for (const command of commandsOf(source)) {
    const { name } = operative(command);
    // Bound to a name, not read: `f=.env`, `export ENV_FILE=.env`, `for f in .env …`. What later prints `$f` is a reading.
    const assigned = command.words.filter((w) => !w.quoted && /^[A-Za-z_]\w*=/.test(w.text));
    if ((assigned.length === command.words.length || name === 'export' || name === 'for') && command.words.some((w) => isSecret(w.text) || isSecret(w.text.replace(/^[A-Za-z_]\w*=/, '')))) {
      bound = true;
      continue;
    }
    if (readsSecret(command, state)) return true;
    // Named on the way down a pipe: `echo .env | xargs cat`.
    state.named = command.pipes ? state.named || command.words.some((w) => namesSecret(w, state.dir)) : false;
  }
  return bound && String(source).split(SEPARATORS).some((part) => PRINTS.test(part) && part.includes('$'));
}

/** What a search of the environment is for when it is for a secret: a pattern with one of these is no filter. */
const SECRETISH = /key|token|secret|pass|auth|cred|api|private|session|cookie|bearer|sign|salt|cert/i;

/**
 * A command whose only job is to print the whole environment, secrets and all: `env`, `printenv`, `export`, `set`, `declare`
 * or `typeset` with nothing but flags and redirections after it. `env FOO=1 cmd`, `set -e`, `export FOO=1` and `printenv HOME` are not that,
 * nor `declare -f` (functions), `env --version`, or a dump searched for a name that is no secret's (`env | grep PATH`).
 * It is the same dump by its full path, in any case, quoted, escaped or split by quotes (`\env`, `e"n"v`), behind a word
 * that leaves it the same command (`command -p env`, `nice env`, `FOO=1 env`, `env env`), after `then` or `{`, sent to a
 * file, with a comment after it, handed to a shell or `eval` as text, and as `env` given only variables to set or unset.
 */
function dumpsEnv(command) {
  const { name, args } = operative(command);
  const rest = args.map((w) => w.text).filter((w) => w !== '');
  const flag = (w) => /^-\S+$/.test(w);
  let dumps = false;
  if (name === 'printenv' || name === 'declare' || name === 'typeset') dumps = rest.every(flag) && !(name !== 'printenv' && rest.some((w) => /^-[a-zA-Z]*[fF]/.test(w)));
  else if (name === 'export') dumps = rest.length === 0 || (rest.length === 1 && rest[0] === '-p');
  else if (name === 'set') dumps = rest.length === 0;
  else if (name === 'env') {
    // `env` with variables to set or take away and no command to run them for prints what is left.
    dumps = true;
    for (let i = 0; i < rest.length && dumps; i++) {
      if (rest[i] === '-u' || rest[i] === '--unset') i++;
      else if (!flag(rest[i]) && !/^\w+=/.test(rest[i])) dumps = false;
    }
  } else if (((name === 'docker' || name === 'podman') && rest.some((w) => /^--env-file/.test(w))) || LOADERS.has(name)) {
    // Handed a secret file as its environment and told to print it.
    return rest.some((w) => w === 'env' || w === 'printenv');
  }
  if (!dumps || rest.some((w) => w === '--version' || w === '--help')) return false;
  // Searched for one plain name that is no secret's, what comes out is that name's lines.
  const to = command.pipes ? operative(command.pipes) : null;
  if (to && /^(?:e|f)?grep$|^rg$/.test(to.name)) {
    const words = to.args.map((w) => w.text);
    const pattern = words.filter((w) => !/^-/.test(w));
    if (pattern.length === 1 && /^\w{3,}$/.test(pattern[0]) && !SECRETISH.test(pattern[0]) && !words.some((w) => /^-[a-zA-Z]*v|^--invert/.test(w))) return false;
  }
  return true;
}

/**
 * `rm` — by any path (`/bin/rm`), escaped (`\rm`), behind sudo, env, nice, timeout or xargs — and everything up to the
 * end of its command, which a new line is too. Its flags may come before or after its targets; only a recursive spelling
 * of them is looked at further. Each word between is read one way — a word, whatever it starts with: a dash that
 * could be read apart from its word doubled the readings with every flag, and a build's worth of flags stood the check still.
 */
const RM = /(^|[\s;&|(`"'!])(?:(?i:sudo|env|nice|timeout|xargs|command)(?:\s+\S+){0,64}?\s+)?\\?(?:\/\S{0,128}\/)?(?i:rm)\s+([^;&|)`\n]+)/g;
/** What stands before the `rm` of a `git rm`. */
const AFTER_GIT = /\b(?i:git)(?:\s+(?:-[cC]\s+\S+|--[\w-]+(?:=\S+)?))*\s+$/;
const RECURSIVE = /(^|\s)(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=\s|$)/;
const FLAG = /^-{1,2}[\w-]+$/;

/** A target that is the whole machine, the home, the working directory, or one level below any of them. */
const ROOT_OR_HOME_OR_HERE = /^(?:\/|~\/?|\$HOME\/?|\$\{HOME\}\/?|\.{1,2}\/?|\*|\.{1,2}\/\*|(?:\/|~\/|\$HOME\/|\$\{HOME\}\/)(?:[^/*]+\/?|\*))$/;

/** A word of text read by its shape, without the quotes it stood in — or the comma or bracket of the string it was written inside (`run("git clean -fd", shell=True)`). */
const unquote = (word) => word.replace(/^[\\"']+|[\\"',;\]]+$/g, '');

/** The home and the working directory spelled out in full are the same targets as `~` and `.`. */
function spelledShort(target, { cwd, home }) {
  const trimmed = target.length > 1 ? target.replace(/\/+$/, '') : target;
  if (cwd && (trimmed === cwd || trimmed === `${cwd}/*`)) return '.';
  if (home && (trimmed === home || trimmed.startsWith(`${home}/`))) return `~${trimmed.slice(home.length)}`;
  return target;
}

/** Commands that only say or search for the text they are given: what is quoted after one is words, not a command. */
const SAYS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg']);
const GIT_SAYS = new Set(['commit', 'log', 'tag', 'notes', 'grep']);

/**
 * Whether anything on a line could run text it is given: a pipe (into a shell, a loop, anything), a substitution, a
 * variable or a path where a command stands after text was written to a file, `eval`, `source`, `xargs`, a shell of any
 * name, `-c`, `--exec` or `-exec`. On such a line nothing quoted is taken for mere words — taking it out once let
 * `echo "rm -rf ~" | /bin/sh`, `$(echo "git reset --hard")` and `git rebase --exec "git reset --hard"` through.
 */
function mayRunText(command) {
  if (/\$\(|`/.test(command)) return true;
  const commands = lex(command);
  // Down a pipe to something that only shows, counts or keeps it, text stays text.
  if (commands.some((c) => c.pipes && !SHOWS_ONLY.has(operative(c.pipes).name))) return true;
  // Written to a file that the line then runs.
  const run = filesRun(commands);
  if (commands.some((c) => runLater(c, run))) return true;
  return commands.some((c) => {
    const { name, args, xargs } = operative(c);
    const lead = c.words.find((w) => w.quoted || !/^[A-Za-z_]\w*=/.test(w.text))?.text ?? '';
    // What a word is depends on where it stands: `.` and `source` as the command, not as a path; `-c` on a shell, not
    // on `grep`; `-x` on `git rebase`. A shell named anywhere among the words is taken to be handed something.
    if (/^\$/.test(lead) || xargs || name === 'eval' || name === 'source' || name === '.' || name === 'ssh' || isShell(name)) return true;
    return args.some((w) => isShell(baseOf(w.text)) || /^--?exec/.test(w.text) || (name === 'git' && w.text === '-x'));
  });
}
/** What stands at the end of a pipe and runs nothing it reads. */
const SHOWS_ONLY = new Set(['head', 'tail', 'tee', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'sort', 'uniq', 'cat', 'less', 'more', 'cut', 'tr', 'nl', 'column']);

/**
 * A line as the held rules read it: a line that goes on joined to the next, and the body of a here-document taken out
 * where it is only text — fed to `cat` or `tee`, a README that says "never run `git reset --hard`" — leaving what an
 * unquoted one would run inside it. One fed to a shell, or to a database's client, stays: those lines are run.
 */
export function judgedText(source) {
  const text = String(source).replace(/\\\n/g, ' ');
  const bodies = [];
  const commands = lex(text);
  const run = filesRun(commands);
  for (const command of commands) {
    // Kept where it is run: by a shell, here or elsewhere; from the file it is written to; by an interpreter or a
    // database's client reading it as its program.
    if (command.inner || !command.reds.some((red) => red.body !== undefined) || fedToShell(command) || runLater(command, run) || readsProgram(command) || command.words.some((w) => SQL_CLIENT.test(baseOf(w.text)))) continue;
    for (const red of command.reds) {
      if (red.body === undefined) continue;
      bodies.push({ from: red.from, to: red.to, kept: red.literal ? '' : substitutions(red.body).map((run) => `$(${run})\n`).join('') });
    }
  }
  let out = text;
  for (const body of bodies.sort((a, b) => b.from - a.from)) out = `${out.slice(0, body.from)}${body.kept}${out.slice(body.to)}`;
  return out;
}

/**
 * A command with the quoted text handed to a command that only says it taken out: a commit message, an `echo`, a search
 * pattern. `git commit -m "never git reset --hard here"` destroys nothing, and was held as if it did. Read narrowly, since
 * what is taken out is no longer judged: only on a line where nothing could run text (`mayRunText`), only after those
 * commands — for git, only when the command itself is one that says (`git rebase --exec "…"` is not `git log`) — and
 * never a string the shell would run something inside.
 */
function saidOnly(source) {
  if (heard.source !== source) heard = { source, text: saidAlone(source) };
  return heard.text;
}
let heard = { source: null, text: '' };
function saidAlone(source) {
  const command = judgedText(source);
  if (mayRunText(command)) return command;
  let out = '';
  let word = '';
  // The command so far, kept as it grows: its first word that is one, git's own command after it, and the word before.
  let [first, sub, before] = [null, null, ''];
  const end = () => {
    if (!word) return;
    const lower = word.toLowerCase();
    if (first === null) {
      if (!/^\w+=/.test(word) && !Object.hasOwn(PREFIXES, lower) && lower !== 'env') first = lower;
    } else if (first === 'git' && sub === null && !word.startsWith('-') && !/^-[cC]$/.test(before)) sub = lower;
    before = word;
    word = '';
  };
  // Said, not run: what follows a command that only says or searches; a title, a body or a message handed to git or a
  // forge's own tool; and the script of `sed` or `awk` — unless that script itself runs a command.
  const says = (text) =>
    SAYS.has(first) ||
    (first === 'git' && (GIT_SAYS.has(sub) || SAID_FLAG.test(before))) ||
    (FORGES.has(first) && SAID_FLAG.test(before)) ||
    first === 'sed' ||
    ((first === 'awk' || first === 'gawk') && !/system\s*\(|\||getline/.test(text));
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "'" || c === '"') {
      let close = i + 1;
      while (close < command.length && command[close] !== c) close += c === '"' && command[close] === '\\' ? 2 : 1;
      // Left open: nothing after it is what it looks like, and all of it stays to be judged.
      if (close >= command.length) return out + command.slice(i);
      const text = command.slice(i + 1, close);
      out += says(text) && !(c === '"' && /\$\(|`/.test(text)) ? c + c : command.slice(i, close + 1);
      word += 'q';
      i = close;
    } else if (c === '\\') {
      out += command.slice(i, i + 2);
      word += command[i + 1] ?? '';
      i++;
    } else {
      out += c;
      if (/[;&|\n()`]/.test(c)) {
        end();
        [first, sub, before] = [null, null, ''];
      } else if (/\s/.test(c)) end();
      else word += c;
    }
  }
  return out;
}

/** The tools of a forge, and the flags of theirs and of git's whose word is text for a person to read. */
const FORGES = new Set(['gh', 'glab', 'hub', 'tea']);
const SAID_FLAG = /^(?:--title|--body|--message|--notes|--subject|--description|--comment|-m|-b|-t)$/;

/** Programs that run SQL: one handed a statement that drops or empties is held. */
const SQL_CLIENT = /^(?:psql|mysql|mariadb|sqlite3|sqlcmd|mongosh?)$/;
const SQL_DESTROYS = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE)\b/i;

/**
 * Whether a line hands a database a statement that drops or empties: in the words of the command that names the client
 * (`docker exec db psql -c "DROP TABLE x"` is one command), not somewhere after it on the line — `mysql -e "select 1";
 * cat docs/truncate.md` was held for the file's name. A here-document's lines are the client's input, read as before.
 */
function dropsData(command) {
  // A client named, and after it a statement that destroys: found in two steps, each once over the text.
  const whole = { test: (text) => {
    const client = /\b(?:psql|mysql|mariadb|sqlite3|sqlcmd|mongosh?)\b/i.exec(text);
    return client !== null && SQL_DESTROYS.test(text.slice(client.index));
  } };
  if (command.includes('<<') && whole.test(saidOnly(command))) return true;
  return commandsOf(command).some((c) => {
    const { name } = operative(c);
    if (c.words.some((w) => SQL_CLIENT.test(baseOf(w.text)))) return SQL_DESTROYS.test(said(c.words));
    // The statement said down a pipe into the client; or client and statement together in text handed to a command nobody
    // knows (`ssh host "psql -c …"`) — not to one that only says it.
    if (c.pipes && c.pipes.words.some((w) => SQL_CLIENT.test(baseOf(w.text)))) return SQL_DESTROYS.test(said(c.words));
    return !SAYS.has(name) && name !== 'git' && c.words.some((w) => w.quoted && whole.test(w.text));
  });
}

/** `git`, and what may stand between it and its command: a folder to run in, a setting, a long option — `git -C sub -c x=y --no-pager`. */
const GIT = '\\b(?i:git)(?:\\s+(?:-[cC]\\s+\\S+|--[\\w-]+(?:=\\S+)?))*\\s+';
const git = (rest, flags = '') => new RegExp(GIT + rest, flags);
const GIT_RESET_HARD = git('(?i:reset)\\s+(?:[^\\s;&|)`<>]+\\s+){0,64}--hard(?![\\w-])');
const GIT_CLEAN = git('(?i:clean)((?:\\s+[^\\s;&|)`<>]+)*)', 'g');
const GIT_PUT_BACK = git('((?i:checkout|restore))((?:\\s+[^\\s;&|)`<>]+)*)', 'g');
const GIT_BRANCH_D = git('(?i:branch)\\s+(?:[^\\s;&|)`<>]+\\s+){0,64}-D\\b');
const GIT_STASH_DROP = git('(?i:stash)\\s+(?i:drop|clear)(?![\\w-])');
/** The whole tree as a pathspec. */
const WHOLE_TREE = new Set(['.', './', ':/']);

/** `git clean` that deletes: forced, and not a dry run (`-n` in any cluster of flags, `--dry-run`), which only lists. */
function cleans(command) {
  for (const [, rest] of command.matchAll(GIT_CLEAN)) {
    const flags = rest.trim().split(/\s+/).map(unquote).filter((w) => w.startsWith('-'));
    const short = flags.filter((w) => /^-[a-zA-Z]+$/.test(w)).join('');
    if ((short.includes('f') || flags.includes('--force')) && !short.includes('n') && !flags.includes('--dry-run')) return true;
  }
  return false;
}

/**
 * `git checkout` or `git restore` that puts the whole working tree back — `.`, `./` or `:/` — from the index or from any
 * commit (`-s HEAD~1`, `--source=HEAD`). `git restore --staged .` only unstages, and `git checkout -b x .` makes a branch.
 */
function putsBack(command) {
  for (const [, verb, rest] of command.matchAll(GIT_PUT_BACK)) {
    const words = rest.trim().split(/\s+/).filter(Boolean).map(unquote);
    if (!words.some((w) => WHOLE_TREE.has(w))) continue;
    if (verb.toLowerCase() === 'checkout' && words.some((w) => w === '-b' || w === '-B' || w === '--orphan')) continue;
    if (verb.toLowerCase() === 'restore' && words.some((w) => w === '--staged' || /^-[a-zA-Z]*S/.test(w)) && !words.some((w) => w === '--worktree' || /^-[a-zA-Z]*W/.test(w))) continue;
    return true;
  }
  return false;
}

/** Whether `rm`'s words, as the shell hands them over, delete a whole tree: recursive, and a target that is one. */
function wipes(words, where) {
  // `--` ends the flags: what follows is a target, however it is spelled.
  const end = words.findIndex((w) => !w.quoted && w.text === '--');
  const isFlag = (w) => !w.quoted && FLAG.test(w.text);
  const flags = (end === -1 ? words : words.slice(0, end)).filter(isFlag).map((w) => w.text);
  if (!RECURSIVE.test(flags.join(' '))) return false;
  const targets = end === -1 ? words.filter((w) => !isFlag(w)) : words.slice(end + 1);
  return targets.some((w) => ROOT_OR_HOME_OR_HERE.test(spelledShort(w.text, where)));
}

/** Where the quotes of a line open and close: what lies between is text to whatever it is handed to. */
function quotedSpans(text) {
  const spans = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === "'" || c === '"') {
      let close = i + 1;
      while (close < text.length && text[close] !== c) close += c === '"' && text[close] === '\\' ? 2 : 1;
      spans.push([i, close]);
      i = close;
    }
  }
  return spans;
}

const RULES = [
  {
    test: (c, where) => {
      // `rm` where a command stands — typed, or handed on to a shell, `xargs`, `find -exec` — by its words as the shell
      // hands them over: `"$HOME/My Projects/app/dist"` is one path, three folders down.
      for (const command of commandsOf(c)) {
        const { name, args } = operative(command);
        if (name === 'rm' && !(baseOf(command.words[0]?.text ?? '') === 'git') && wipes(args, where)) return true;
        if (name === 'git' && args.some((w) => w.text.toLowerCase() === 'rm') && !args.some((w) => w.text === '--cached') && wipes(args.slice(args.findIndex((w) => w.text.toLowerCase() === 'rm') + 1), where)) return true;
      }
      // And `rm` in quoted text handed to a command nobody knows (`ssh host "rm -rf ~"`, `watch "…"`), read by its shape.
      const line = saidOnly(c);
      const spans = quotedSpans(line);
      for (const m of line.matchAll(RM)) {
        const at = m.index + m[1].length;
        if (!spans.some(([from, to]) => at > from && at < to)) continue;
        const words = m[2].trim().split(/\s+/);
        const end = words.indexOf('--');
        const flags = (end === -1 ? words : words.slice(0, end)).filter((w) => FLAG.test(w));
        if (!RECURSIVE.test(flags.join(' '))) continue;
        // Text inside text: the quotes and backslashes of the string it was written in come off its ends.
        const targets = (end === -1 ? words.filter((w) => !FLAG.test(w)) : words.slice(end + 1)).map(unquote).map((t) => spelledShort(t, where));
        if (targets.some((t) => ROOT_OR_HOME_OR_HERE.test(t))) return true;
      }
      return false;
    },
    why: (c) => `\`${c}\` would delete a whole tree — the machine, the home directory, the working directory, or something one level below one of them`,
  },
  { test: (c) => GIT_RESET_HARD.test(saidOnly(c)), why: () => '`git reset --hard` throws away every uncommitted change' },
  { test: (c) => cleans(saidOnly(c)), why: () => '`git clean -f` deletes every untracked file' },
  // `git checkout .` too, and from a commit (`git checkout HEAD -- .`, `git restore -s HEAD~1 .`): every spelling that puts the whole tree back.
  { test: (c) => putsBack(saidOnly(c)), why: () => 'restoring `.` discards every uncommitted change at once' },
  { test: (c) => GIT_BRANCH_D.test(saidOnly(c)), why: () => '`git branch -D` deletes a branch whether or not it was merged' },
  { test: (c) => GIT_STASH_DROP.test(saidOnly(c)), why: () => 'dropping a stash loses work that is nowhere else' },
  { test: (c) => dropsData(c), why: () => 'that statement empties or drops a table or database' },
  { never: true, test: (c) => printsSecret(c), why: () => 'it would print a secret file (.env, a private key, credentials). Use `source`/`set -a` to load it without showing it' },
  { never: true, test: (c) => commandsOf(c).some(dumpsEnv), why: () => 'it would print the whole environment, secrets included. A variable is for the command that needs it, never for printing' },
];

/** The longest command that is judged: a longer one is read by nobody — not by these rules in good time, not by a person. */
export const COMMAND_MAX = 64 * 1024;
const tooLong = (command) => `it is ${command.length.toLocaleString('en-US')} characters long — too long to judge: nothing in it was read for what it would delete or show`;

/** Why a shell command is refused, or null when it may run. `cwd` is where it would run, so its full spelling is known too. */
export function guardCommand(command, { cwd = null, home = homedir() } = {}) {
  if (command.length > COMMAND_MAX) return `Refused: ${tooLong(command)}. Put it in a script file and run that, or, if it is what the user wants, they run it themselves`;
  const [first] = judged(command, cwd, home);
  return first ? `Refused: ${first.why(command)}. If it is what the user wants, they run it themselves: \`! ${command}\`` : null;
}

/** The rules a command trips, judged once and kept for the question that follows the refusal (`guardAsk` after `guardCommand`). */
let last = null;
function judged(command, cwd, home) {
  if (last === null || last.command !== command || last.cwd !== cwd || last.home !== home) last = { command, cwd, home, hit: RULES.filter((rule) => rule.test(command, { cwd, home })) };
  return last.hit;
}

/**
 * Why a guarded command may still be put to the user as a question — it destroys something of theirs, which is theirs
 * to decide — or null: it is not guarded, or it would show a secret to the model, which no yes makes right.
 */
export function guardAsk(command, { cwd = null, home = homedir() } = {}) {
  if (command.length > COMMAND_MAX) return tooLong(command);
  const hit = judged(command, cwd, home);
  return hit.length > 0 && hit.every((rule) => !rule.never) ? hit[0].why(command) : null;
}

export const isSecretPath = (path) => SECRET_FILE.test(path);

/** Why reading a file is refused, or null when it may be read. */
export function guardPath(path) {
  return isSecretPath(path) ? `Refused: ${path} is a secret file. Its values are for the environment, not the context — load it with \`source\` where it is needed, and ask the user what it holds.` : null;
}
