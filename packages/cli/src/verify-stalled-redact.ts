// The one rule for what may be shown of what a stopped step's child printed, or was started with:
// every credential cut, out of the whole text. A finding is published (`--json`, CI annotations, a PR
// comment) and the kept file is a CI artifact, and the gate never vetted that text. The raw text is
// read too, for which files had finished; nothing is shown of it but what this file gives back.
//
// In doubt it is cut, and no value is parsed: where one ends only a shell or a printer knows. What is
// hidden too much costs its reader the rest of a line, what is shown too much costs a credential.

import { asyncContext, isRedactedKey, REDACTED, replaceUrlUserinfo } from '@ultimat3/core';
import { plainBunOutput, testFileHeader } from './bun-output';
import type { ExecResult } from './exec';

type Env = Readonly<Record<string, string | undefined>>;

/** Shorter than this, a secret-named value is a flag (`true`, `3000`) that would match anywhere. */
const MIN_KNOWN = 6;
/** One line of a credential of several is one too, once it is too long to be a word of prose. */
const MIN_KNOWN_LINE = 16;

/** From one character of a text to before another: what a rule hides of it. */
interface Span {
  readonly from: number;
  readonly to: number;
}

/**
 * Puts one that begins no earlier than the last of `spans` behind them, or makes that one longer: many
 * hits side by side are one span, those on lines of their own too, for no line end is ever hidden.
 */
function put(spans: { from: number; to: number }[], text: string, { from, to }: Span): void {
  const last = spans.at(-1);
  if (last !== undefined && (from <= last.to || (from === last.to + 1 && text[last.to] === '\n')))
    last.to = Math.max(last.to, to);
  else spans.push({ from, to });
}

/**
 * `text` without its `spans`, however they lie over each other. Line for line, so that line 40 of the
 * raw text is still line 40 of what is shown.
 */
function without(text: string, spans: readonly Span[]): string {
  const apart: { from: number; to: number }[] = [];
  for (const span of spans.filter(({ from, to }) => to > from).sort((a, b) => a.from - b.from))
    put(apart, text, span);
  let out = '';
  let at = 0;
  for (const { from, to } of apart) {
    out += text.slice(at, from) + text.slice(from, to).replace(/[^\n]+/g, REDACTED);
    at = to;
  }
  return out + text.slice(at);
}

/**
 * A name and what stands between it and its value: `NAME=`, `name: `, `"name": `, `\"name\":`,
 * `name = `, `name => `, `--name `, and `"--name",`, an argv as a program prints it. After a quoted
 * name the value may stand on the next line, as a printer lays JSON out.
 */
const HEAD =
  /(?<![\w.-])(?:([\w.-]+)(?:\\*["'`][ \t]*(?::=?|=+>?)\s*|[ \t]*(?::=?|=+>?)[ \t]*)|(--?[A-Za-z][\w-]*)[ \t]+|(--?[A-Za-z][\w-]*)\\*["'`]\s*,\s*(?=\\*["'`]))/g;
const named = (name: string): boolean =>
  isRedactedKey(name.replace(/^[-.]+/, '')) || isRedactedKey(name.slice(name.lastIndexOf('.') + 1));

/** A quoted text that every language ends at the same quote: no other one in it, and no backslash. */
const PLAIN = /"[^"'`\\]*"|'[^"'`\\]*'|`[^"'`\\]*`/g;

/** Whether `rest`, what stands behind a name on its line, leaves a quote or a bracket open, or may. */
function staysOpen(rest: string): boolean {
  const left = rest.replace(PLAIN, '');
  if (/["'`\\]/.test(left)) return true;
  return ['[]', '{}', '()'].some(([open, close]) => {
    let depth = 0;
    for (const char of left) {
      if (char === open) depth += 1;
      else if (char === close && depth > 0) depth -= 1;
    }
    return depth > 0;
  });
}

/** Behind a `:`, a value that has its end on its line: a quoted text, */
const ENDED = /^(?:"[^"]*"|'[^']*'|`[^`]*`)\s*(?:[,;)\]}#]|$)/;
/** and, behind a quoted name, what else JSON has there. */
const ENDED_JSON = /^(?:[[{]|(?:null|true|false|-?\d[\d.eE+-]*)\s*(?:[,\]}]|$))/;
/** The first line that says anything is deeper in, or an item of a list. */
const GOES_ON_BELOW = /^(?:[ \t\r]*(?:#[^\n]*)?\n)*(?:[ \t]+[^\s#]|-(?:\s|$))/;

/**
 * Whether the value in front of `below` goes on there, as one in YAML does with no word of it on its
 * own line. A stack below `bad token: x` reads the same, and goes with it.
 */
const goesOn = (separator: string, value: string, below: string): boolean =>
  separator.includes(':') &&
  !ENDED.test(value) &&
  !(/["'`]/.test(separator) && ENDED_JSON.test(value)) &&
  GOES_ON_BELOW.test(below);

const REST_NOT_SHOWN =
  '[the rest is not shown: a credential in this output is not closed on its own line, and nothing here can tell where it ends]';
/** `text` with nothing of it shown, and in as many lines. */
const withheld = (text: string): string =>
  text.trim() === '' ? text : REST_NOT_SHOWN + text.replace(/[^\n]+/g, '');
/** For a reader: without the empty lines that keep the lines of a cut text beside the raw ones. */
export const withoutGap = (text: string): string =>
  text.replace(/(\[the rest is not shown: [^\n]*\n)\n+/g, '$1');

/** What rules found in a text. `open`: the end of the line from which on nobody knows whose it is. */
interface Found {
  readonly spans: readonly Span[];
  readonly open?: number;
}

const lineEnd = (text: string, from: number): number => {
  const end = text.indexOf('\n', from);
  return end < 0 ? text.length : end;
};

/**
 * Whatever stands behind a secret name, to the end of the line; where it may go on below that, all the
 * rest. A name that is NOT secret is stepped past alone: in `log: API_KEY=sk-…` the value of `log`
 * holds the assignment to find.
 */
function namedIn(text: string): Found {
  const spans: Span[] = [];
  let to = 0;
  for (const match of text.matchAll(HEAD)) {
    const from = match.index + match[0].length;
    if (from < to || !named(match[1] ?? match[2] ?? match[3] ?? '')) continue;
    to = lineEnd(text, from);
    spans.push({ from, to });
    const value = text.slice(from, to);
    const separator = match[1] === undefined ? '' : match[0].slice(match[1].length);
    if (staysOpen(value) || goesOn(separator, value, text.slice(to + 1)))
      return { spans, open: to };
  }
  return { spans };
}

/** A private key as it is printed bare, or as JSON writes it. */
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[\s\S]*?(?:(-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----)|$)/g;

/** One with no end is open, as any other value that does not end on its line. */
function keysIn(text: string): Found {
  const spans: Span[] = [];
  for (const { 0: key, 1: end, index: from } of text.matchAll(PRIVATE_KEY)) {
    if (end === undefined) {
      const open = lineEnd(text, from);
      return { spans: [...spans, { from, to: open }], open };
    }
    spans.push({ from, to: from + key.length });
  }
  return { spans };
}

/** A private-use character, in place of each one of a password: a text that has it itself loses it. */
const GONE = '\uE000';
/** The password in each URL, by core's one rule for where it stands. */
const urlsIn = (text: string): readonly Span[] =>
  [
    ...replaceUrlUserinfo(text, (userinfo) => {
      const from = userinfo.indexOf(':') + 1;
      return from === 0 ? userinfo : userinfo.slice(0, from).padEnd(userinfo.length, GONE);
    }).matchAll(/\uE000+/g),
  ].map(({ 0: gone, index: from }) => ({ from, to: from + gone.length }));

/** A scheme has no case. In `basic auth works` it costs the reader a word. */
const BEARER = /\b(?:bearer|basic)[ \t]+(\S+)/gi;
const schemesIn = (text: string): readonly Span[] =>
  [...text.matchAll(BEARER)].map(({ 0: all, 1: word = '', index }) => ({
    from: index + all.length - word.length,
    to: index + all.length,
  }));

/** Each of the values in `known`, none of them empty, wherever it stands: inside of itself as well. */
export const knownIn = (text: string, known: readonly string[]): readonly Span[] =>
  known.flatMap((value) => {
    const spans: { from: number; to: number }[] = [];
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1))
      put(spans, text, { from: at, to: at + value.length });
    return spans;
  });

/**
 * A secret as a child may print it: whole, without the blanks around it or its scheme, each of these as
 * JSON and as a URL writes it, or one of its lines. Of these the ones of `least` characters or more,
 * blanks not counted.
 */
function spellings(secret: string, least = MIN_KNOWN): readonly string[] {
  const bare = secret.trim();
  const lines = secret.split('\n').map((line) => line.trim());
  return [
    ...[secret, bare, bare.replace(/^(?:bearer|basic|token)[ \t]+/i, '')].flatMap((one) => [
      one,
      JSON.stringify(one).slice(1, -1),
      // It throws on half of a surrogate pair, which no URL can hold.
      encodeURIComponent(one.replace(/\p{Surrogate}/gu, '\uFFFD')),
    ]),
    ...lines.filter((line) => line.length >= MIN_KNOWN_LINE),
  ].filter((one) => one.trim().length >= least);
}

/**
 * The password of each URL in `value`, as it stands and as it is read, for a child may print it alone.
 * A short one is left: `postgres` is the password of many a local URL, and a word of most output.
 */
const urlPasswords = (value: string): readonly string[] =>
  [...value.matchAll(/:\/\/[^\s/:@]*:([^\s/@]+)@/g)]
    .flatMap(([, written = '']) => [
      written,
      new URLSearchParams(`p=${written.replace(/[+&]/g, encodeURIComponent)}`).get('p') ?? '',
    ])
    .filter((password) => password.length >= MIN_KNOWN_LINE);

const envSecrets = (env: Env): readonly string[] =>
  Object.entries(env).flatMap(([name, value]) =>
    value === undefined
      ? []
      : [...(isRedactedKey(name) ? spellings(value) : []), ...urlPasswords(value)],
  );

/**
 * The credentials an argv has as arguments of their own, or behind the `=` or the header's name that
 * one begins with. Each is known as it is, a quote in it too.
 */
const argvSecrets = (argv: readonly string[], least?: number): readonly string[] =>
  argv.flatMap((arg, at) => {
    const from = hiddenFrom(arg, argv[at - 1]);
    return from === undefined ? [] : spellings(arg.slice(from), least);
  });

/**
 * Whether an argument is a text with a credential in it, as the line of a `sh -c` is. What the program
 * makes of that text is a shell's to say, so its value is not known and cannot be looked for.
 */
export const credentialInText = (argv: readonly string[]): boolean =>
  argv.some((arg, at) => {
    // Before the exact ones: a URL is known as a whole, and its password alone is not.
    if (urlsIn(arg).length > 0) return true;
    const from = hiddenFrom(arg, argv[at - 1]);
    if (from !== undefined && (from === 0 || !MAY_BE_LINE.test(arg))) return false;
    // A test file may have such a name, and that is all of it.
    if (!/\s/.test(arg) && testFileHeader(`${arg}:`) !== undefined) return false;
    return namedIn(arg).spans.some(({ from: start, to }) => to > start);
  });

/** All that is shown of what such a command printed. */
const NOT_SHOWN =
  '[not shown: this command was started with a credential inside of a text, so what it printed may hold it in a form nothing here can look for; hand it over in the environment]';

/** Of what the children of one run of the gate were started with: the values alone. */
const handedInRun = asyncContext<Set<string>>('one run of the gate');
/** The same outside of one: `x build` runs the gate once, and its process ends with it. */
const handedElsewhere = new Set<string>();
const handed = (): Set<string> => handedInRun.get() ?? handedElsewhere;

/** `run` as one run of the gate: what its children are given is known to all of it, and goes with it. */
export const inOneRun = <T>(run: () => Promise<T>): Promise<T> => handedInRun.run(new Set(), run);

/**
 * From here on the secrets a child is started with, in its env or its argv, are cut like this
 * process's own. Known to all of the run and not to that child's part of it: a finding names children
 * of children, and what one child was given another may print.
 */
export function knowSecretsOf(env: Env | undefined, argv: readonly string[] = []): void {
  for (const secret of [...envSecrets(env ?? {}), ...argvSecrets(argv)]) handed().add(secret);
}

/** Every value to cut, as of now. An env that is named stands for itself alone. */
const knownSecrets = (env?: Env): readonly string[] => [
  ...new Set(env === undefined ? [...envSecrets(process.env), ...handed()] : envSecrets(env)),
];

/** Whether a value this process knows as a secret is in `text`, whatever stands around it. */
export const holdsKnownSecret = (text: string): boolean =>
  knownSecrets().some((value) => text.includes(value));

/** A text as it may be shown. `open`: a value in it had not ended where the text does. */
interface Cut {
  readonly shown: string;
  readonly open: boolean;
}

/**
 * Each rule reads the text as it was printed, so what one of them hides takes neither a name nor a
 * half of a value away from another. In a `part`, one that ends where it was cut off, the word it ends
 * in goes too, and what a known value may have begun with there: no rule can tell what that was to be.
 */
function cutText(text: string, known: readonly string[], part = false): Cut {
  const printed = plainBunOutput(text);
  const keys = keysIn(printed);
  // As a printer lays one out, a key has brackets, quotes and names on none of its lines.
  const beside = keys.spans.length === 0 ? printed : blanked(printed, keys.spans);
  const names = namedIn(beside);
  const open = Math.min(
    keys.open ?? Number.POSITIVE_INFINITY,
    names.open ?? Number.POSITIVE_INFINITY,
  );
  const spans = [
    ...keys.spans,
    ...names.spans,
    ...urlsIn(printed),
    ...schemesIn(printed),
    ...knownIn(printed, known),
    ...(part ? [endOf(printed, known)] : []),
  ];
  if (open === Number.POSITIVE_INFINITY) return { shown: without(printed, spans), open: false };
  const told = spans
    .filter(({ from }) => from < open)
    .map(({ from, to }) => ({ from, to: Math.min(to, open) }));
  const shown = without(printed.slice(0, open), told);
  return {
    shown: shown + printed.slice(open, open + 1) + withheld(printed.slice(open + 1)),
    open: true,
  };
}

/** `text`, as long as it is, with blanks for `spans`: apart from each other, and in their order. */
function blanked(text: string, spans: readonly Span[]): string {
  let out = '';
  for (const { from, to } of spans)
    out += text.slice(out.length, from) + text.slice(from, to).replace(/[^\n]/g, ' ');
  return out + text.slice(out.length);
}

function endOf(out: string, known: readonly string[]): Span {
  let from = out.length;
  while (from > 0 && !/\s/.test(out[from - 1] ?? '')) from -= 1;
  for (const secret of known) {
    let size = Math.min(secret.length - 1, out.length);
    while (size > out.length - from && !out.endsWith(secret.slice(0, size))) size -= 1;
    from = Math.min(from, out.length - size);
  }
  return { from, to: out.length };
}

/**
 * `text` with every credential cut: the secret-named env values of this process and of the children
 * the gate started (`knowSecretsOf`), a URL's password, the value of a secret name, a private key, and
 * what follows `Bearer` or `Basic` in any case. Core's one name rule (`isRedactedKey`) decides what a name hides.
 * Give it ALL that was printed, never a piece: half of a credential is what no rule knows. No line is
 * let through for what it looks like: who reads bun's report reads the raw text, and shows each line
 * by `lineAsShown`. As many lines as `text`, no colour.
 */
export const redactedText = (text: string, env?: Env): string =>
  cutText(text, knownSecrets(env)).shown;

/** `redactedText` of output that ends where it was cut off, not where it was over. */
export const redactedPart = (text: string, env?: Env): string =>
  cutText(text, knownSecrets(env), true).shown;

/** What may be shown of a text that `command` printed. */
export const redactedOutput = (command: readonly string[], text: string): string =>
  text.trim() !== '' && credentialInText(command) ? NOT_SHOWN : redactedText(text);

/**
 * How a line read out of `raw` may be shown: as `shown`, the whole of it cut, has that line. Asked by
 * its words, for `bunOutputOnce` drops lines; of two that read alike, the one that was cut answers.
 * One that is not shown at all is hidden here, for a list of lines has no line above it to say so.
 */
export function lineAsShown(raw: string, shown: string): (line: string) => string {
  const cut = shown.split('\n');
  const changed = new Map<string, string>();
  for (const [at, one] of plainBunOutput(raw).split('\n').entries()) {
    const line = cut[at]?.trimEnd() ?? '';
    const gone = line === '' || line === REST_NOT_SHOWN || line === NOT_SHOWN;
    const as = gone && one.trim() !== '' ? REDACTED : line;
    if (as !== one.trimEnd()) changed.set(one.trimEnd(), as);
  }
  return (line) => changed.get(line.trimEnd()) ?? line.trimEnd();
}

/**
 * `result` with both its streams cut, each whole, or as a `part` of what it was to be. Two pipes keep no
 * order between them: what one leaves open may go on in the other, and then nothing of that is shown.
 * Asked for when it is shown and kept nowhere: a child started since then may have been given a value
 * that is in it.
 */
export function redactedRun(result: ExecResult, part = false): ExecResult {
  const { command, stdout, stderr } = result;
  if (credentialInText(command))
    return { ...result, stdout: '', stderr: `${stdout}${stderr}`.trim() === '' ? '' : NOT_SHOWN };
  const known = knownSecrets();
  const [out, err] = [cutText(stdout, known, part), cutText(stderr, known, part)];
  return {
    ...result,
    stdout: err.open ? withheld(stdout) : out.shown,
    stderr: out.open ? withheld(stderr) : err.shown,
  };
}

/** A flag with no `=`, whose value is therefore the next argument. */
const BARE_FLAG = /^--?[A-Za-z][\w-]*$/;

/** `--name=`, `NAME=` or a header's `Name:`, whose value is then all the rest of the argument. */
const ARG_ASSIGNED = /^(-{0,2}[A-Za-z_][\w.-]*)[=:][ \t]*(?=.)/s;

/** `TOKEN=a tool`: a variable of several words, or a shell's line that begins with one. */
const MAY_BE_LINE = /^\w+=.*[\s;]/s;

/** An auth scheme word: the credential is whatever follows it. */
const SCHEME = /^(?:bearer|basic|token)$/i;

/** A name and its separator with the value still to come: `Authorization:`, `API_KEY=`. */
const OPEN_ASSIGNMENT = /^(-{0,2}[A-Za-z_][\w.-]*)[:=]$/;

/**
 * Whether the argument after `before` is a credential: `before` is a secret-named bare flag, or
 * its LAST word is an auth scheme (`Bearer`, `Authorization: Bearer`) or a secret-named name
 * whose value it left open (`Authorization:`), so the value arrived as the next argument.
 */
function hidesNext(before: string): boolean {
  if (BARE_FLAG.test(before) && named(before)) return true;
  const last = before.trim().split(/\s+/).at(-1) ?? '';
  if (SCHEME.test(last)) return true;
  const open = OPEN_ASSIGNMENT.exec(last)?.[1];
  return open !== undefined && named(open);
}

/**
 * Where in `arg` the part begins that is a credential to its end, if there is one: `--define=TOKEN=…`
 * has it behind the second `=`.
 */
function hiddenFrom(arg: string, before = ''): number | undefined {
  if (hidesNext(before)) return 0;
  let from = 0;
  for (;;) {
    const [assigned, name] = ARG_ASSIGNED.exec(arg.slice(from)) ?? [];
    if (assigned === undefined || name === undefined) return undefined;
    from += assigned.length;
    if (named(name)) return from;
  }
}

/**
 * An argv as it may be shown, cut per ARGUMENT: the argument after one that leaves a credential to
 * come (`hidesNext`) and the value of a secret-named `NAME=` one are hidden whole, however many words
 * they hold; every other argument is cut as `redactedText` cuts, and is the very same without one.
 *
 * `command` is the one these words are about, itself or its label: what it is given as a credential is
 * cut from them however short it is. In a text of the run a short one would match everywhere.
 */
export function redactedWords(
  argv: readonly string[],
  command: readonly string[] = [],
): readonly string[] {
  const known = [...new Set([...knownSecrets(), ...argvSecrets(command, 1)])];
  return argv.map((arg, at) => {
    const from = hiddenFrom(arg, argv[at - 1]);
    if (from !== undefined) return arg.slice(0, from) + REDACTED;
    const cut = withoutGap(cutText(arg, known).shown);
    return cut === plainBunOutput(arg) ? arg : cut;
  });
}

/** An argv as one line a finding may print: cut before it is joined (`redactedWords`), no colour. */
export const redactedArgv = (argv: readonly string[]): string =>
  plainBunOutput(redactedWords(argv).join(' '));

/**
 * A command line as a finding may show it. NUL-separated (procfs) knows its arguments, so it is
 * cut per argument; one `ps` line does not — `--password two words` reads as two arguments there —
 * so only its program is shown, never text whose credentials cannot be bounded.
 */
export function shownCommandLine(text: string, separated: boolean): string {
  if (separated) return redactedArgv(text.split('\0').filter((arg) => arg !== ''));
  const program = text.trim().split(/\s+/)[0] ?? '';
  return program === '' ? '' : `${redactedText(program)} …`;
}
