// The one rule for what may be shown of what a stopped step's child printed, or was started with:
// every credential cut, out of the whole text. A finding is published (`--json`, CI annotations, a PR
// comment) and the kept file is a CI artifact, and the gate never vetted that text. The raw text is
// read too, for which files had finished; nothing is shown of it but what this file gives back.
//
// In doubt it is cut: a word too many costs its reader a word, one too few costs a credential.

import { asyncContext, isRedactedKey, REDACTED, redactUrlPassword } from '@ultimat3/core';
import { plainBunOutput } from './bun-output';
import type { ExecResult } from './exec';

type Env = Readonly<Record<string, string | undefined>>;

/** Shorter than this, a secret-named value is a flag (`true`, `3000`) that would match anywhere. */
const MIN_KNOWN = 6;
/** One line of a credential of several is one too, once it is too long to be a word of prose. */
const MIN_KNOWN_LINE = 16;

/**
 * Stands for a known value until every other rule has read the text: a letter like another, for the
 * mask itself has brackets, which end a named value there and would leave its rest to be read.
 */
const KNOWN = '\uE000';

/** Line for line, so that line 40 of the raw text is still line 40 of what is shown. */
const hidden = (value: string): string => value.replace(/[^\n]+/g, REDACTED);

/**
 * A name and what stands between it and its value: `NAME=`, `name: `, `"name": `, `\"name\":`,
 * `name = `, `name => `, and `--name `, whose value is the next word whatever that starts with. So
 * is the next text after `"--name",`, an argv as a program prints it. After a quoted name the value
 * may stand on the next line, as a printer lays JSON out.
 */
const HEAD =
  /(?<![\w.-])(?:([\w.-]+)(?:\\*["'`][ \t]*(?::=?|=+>?)\s*|[ \t]*(?::=?|=+>?)[ \t]*)|(--?[A-Za-z][\w-]*)[ \t]+|(--?[A-Za-z][\w-]*)\\*["'`]\s*,\s*(?=\\*["'`]))/g;
/** A value that may be a flag itself, with a value of its own behind it. */
const FLAG_LIKE = /^\\*["'`]?-/;

const named = (name: string): boolean =>
  isRedactedKey(name.replace(/^[-.]+/, '')) || isRedactedKey(name.slice(name.lastIndexOf('.') + 1));

const SCHEME_VALUE = /(?:Bearer|Basic|Token)[ \t]+\S+/iy;
/**
 * What separates two values ends one only where a blank or a quote follows, and a quote where no word
 * does: `alpha,bravo` is one, and `al'pha`.
 */
const WORD_VALUE = /(?:[^\s"',;]|[,;](?![\s"'`]|$)|["'](?=\w))+/y;
const QUOTES = '"\'`';

/** Where the quoted text that opens at `at` ends; one that never closes takes all there is. */
function quotedEnd(text: string, at: number): number {
  let open = at;
  while (text[open] === '\\') open += 1;
  const quote = text[open] ?? '';
  const escapes = open - at;
  // Forward by one at least, whatever stands there.
  for (let next = open + 1; next < text.length; next += 1) {
    if (text[next] !== quote) continue;
    let slashes = 0;
    while (text[next - 1 - slashes] === '\\') slashes += 1;
    // Inside quoted text a quote has more backslashes than the ones around it.
    if (escapes === 0 ? slashes % 2 === 0 : slashes <= escapes) return next + 1;
  }
  return text.length;
}

/**
 * Where the value that starts at `at` ends: a quoted text, a list or an object whole, or one word. A
 * quoted text that a word or the same quote is right behind (`'it''s'`) had not ended there.
 */
function valueEnd(text: string, at: number): number {
  let depth = 0;
  let next = at;
  while (next < text.length) {
    const char = text[next] ?? '';
    const quoted =
      QUOTES.includes(char) || (char === '\\' && /^\\+["'`]/.test(text.slice(next, next + 8)));
    if (quoted) next = quotedEnd(text, next);
    else if (char === '[' || char === '{') depth += 1;
    else if ((char === ']' || char === '}') && depth > 0) depth -= 1;
    else if (depth === 0) {
      for (const rule of [SCHEME_VALUE, WORD_VALUE]) {
        rule.lastIndex = next;
        if (rule.test(text)) return rule.lastIndex;
      }
      return next;
    }
    if (!quoted) next += 1;
    if (depth === 0 && !(quoted && (text[next] === char || /\w/.test(text[next] ?? ''))))
      return next;
  }
  return next;
}

/** How far from a quote its other half is looked for: a line may be megabytes long. */
const QUOTE_REACH = 2_000;

/**
 * Where the shell's word at `at` ends: at a blank, past the quoted ones in it. A quote that was open
 * before the word (JSON around a command line) is a letter of it, as is one its line does not close:
 * that cuts more, never less.
 */
function wordEnd(text: string, at: number): number {
  const before = text.slice(Math.max(0, at - QUOTE_REACH), at);
  const line = before.slice(before.lastIndexOf('\n') + 1);
  let next = /^\\*["'`]/.test(text.slice(at, at + 8)) ? quotedEnd(text, at) : at;
  while (next < text.length && !/\s/.test(text[next] ?? '')) {
    const char = text[next] ?? '';
    const opens = QUOTES.includes(char) && line.split(char).length % 2 === 1;
    const rest = opens ? text.slice(next + 1, next + QUOTE_REACH).split('\n', 1)[0] : undefined;
    const closes = rest?.indexOf(char) ?? -1;
    next += closes >= 0 ? closes + 2 : char === '\\' ? 2 : 1;
  }
  return Math.min(next, text.length);
}

/**
 * Every value with a secret name, cut, and told to `found`. A name that is NOT is stepped past alone,
 * so the scan goes on INSIDE its value: in `log: API_KEY=sk-…` the value of `log` holds the assignment
 * to find. Behind a flag, and right behind a `=`, the value is a word as a shell reads it.
 */
function cutNamed(text: string, found?: (value: string) => void): string {
  let out = '';
  let from = 0;
  HEAD.lastIndex = 0;
  for (let match = HEAD.exec(text); match !== null; match = HEAD.exec(text)) {
    if (!named(match[1] ?? match[2] ?? match[3] ?? '')) continue;
    const at = HEAD.lastIndex;
    // Inside a value that is cut already.
    if (at < from) continue;
    const end = Math.max(
      match[2] === undefined ? valueEnd(text, at) : at,
      match[2] !== undefined || match[0] === `${match[1] ?? ''}=` ? wordEnd(text, at) : at,
    );
    found?.(text.slice(at, end));
    out += text.slice(from, at) + hidden(text.slice(at, end));
    from = end;
    HEAD.lastIndex = FLAG_LIKE.test(text.slice(at, at + 8)) ? at : end;
  }
  return out + text.slice(from);
}

/** A private key as it is printed bare, or as JSON writes it; one cut short takes all there is. */
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|$)/g;
/** A scheme has no case. In `basic auth works` it costs the reader a word. */
const BEARER = /\b(bearer|basic)([ \t]+)(?!\[redacted\])\S+/gi;

/** A secret as a child may print it: whole, as JSON writes it, or one of its lines. */
function spellings(secret: string): readonly string[] {
  if (secret.length < MIN_KNOWN) return [];
  const lines = secret.split('\n').map((line) => line.trim());
  return [
    secret,
    JSON.stringify(secret).slice(1, -1),
    ...lines.filter((line) => line.length >= MIN_KNOWN_LINE),
  ];
}

const envSecrets = (env: Env): readonly string[] =>
  Object.entries(env).flatMap(([name, value]) =>
    value === undefined || !isRedactedKey(name) ? [] : spellings(value),
  );

/**
 * The values of an argv's credentials, each without its quotes and its scheme. Only those a name or the
 * word before says are one: a file may be called `Basic Auth.test.ts`, and is no secret to look for.
 */
function argvSecrets(argv: readonly string[]): readonly string[] {
  const found: string[] = [];
  for (const [at, arg] of argv.entries()) {
    const from = hiddenFrom(arg, argv[at - 1]);
    if (from !== undefined) found.push(arg.slice(from));
    else cutNamed(arg, (value) => found.push(value));
  }
  return found.flatMap((value) =>
    spellings(
      value.replace(/^\\*["'`]|\\*["'`]$/g, '').replace(/^(?:bearer|basic|token)[ \t]+/i, ''),
    ),
  );
}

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

/** Every value to cut, the longest first. An env that is named stands for itself alone. */
const knownSecrets = (env?: Env): readonly string[] =>
  [
    ...new Set(env === undefined ? [...envSecrets(process.env), ...handed()] : envSecrets(env)),
  ].sort((a, b) => b.length - a.length);

/** Whether a value this process knows as a secret is in `text`, whatever stands around it. */
export const holdsKnownSecret = (text: string): boolean =>
  knownSecrets().some((value) => text.includes(value));

/**
 * `text` with every credential cut: the secret-named env values of this process and of the children
 * the gate started (`knowSecretsOf`), a URL's password, the value of a secret name, a private key, and
 * what follows `Bearer` or `Basic` in any case. Core's one name rule (`isRedactedKey`) decides what a name hides.
 * Give it ALL that was printed, never a piece: half of a credential is what no rule knows. No line is
 * let through for what it looks like: who reads bun's report reads the raw text, and shows each line
 * by `lineAsShown`. As many lines as `text`, no colour.
 */
export const redactedText = (text: string, env?: Env): string => cutText(text, knownSecrets(env));

/**
 * `redactedText` of output that ends where it was cut off, not where it was over: the word it ends in,
 * and what a known value may have begun with there, are part of something no rule can tell.
 */
export function redactedPart(text: string, env?: Env): string {
  const known = knownSecrets(env);
  return cutText(text, known, (out) => {
    let from = out.length;
    while (from > 0 && !/\s/.test(out[from - 1] ?? '')) from -= 1;
    for (const secret of known) {
      let size = Math.min(secret.length - 1, out.length);
      while (size > out.length - from && !out.endsWith(secret.slice(0, size))) size -= 1;
      from = Math.min(from, out.length - size);
    }
    return out.slice(0, from) + marked(out.slice(from));
  });
}

const marked = (value: string): string => value.replace(/[^\n]+/g, KNOWN);

function cutText(text: string, known: readonly string[], end = (out: string): string => out) {
  let out = plainBunOutput(text);
  for (const secret of known) out = out.replaceAll(secret, marked);
  return cutNamed(redactUrlPassword(end(out).replace(PRIVATE_KEY, hidden)))
    .replace(BEARER, `$1$2${REDACTED}`)
    .replaceAll(KNOWN, REDACTED);
}

/**
 * How a line read out of `raw` may be shown: as `shown`, the whole of it cut, has that line. Asked by
 * its words, for `bunOutputOnce` drops lines; of two that read alike, the one that was cut answers.
 */
export function lineAsShown(raw: string, shown: string): (line: string) => string {
  const cut = shown.split('\n');
  const changed = new Map<string, string>();
  for (const [at, one] of plainBunOutput(raw).split('\n').entries()) {
    const as = (cut[at] ?? REDACTED).trimEnd();
    if (as !== one.trimEnd()) changed.set(one.trimEnd(), as);
  }
  return (line) => changed.get(line.trimEnd()) ?? line.trimEnd();
}

const cuts = new WeakMap<ExecResult, ExecResult>();

/** `result` with both its streams cut, each whole. Once per result, however many ask. */
export function redactedRun(result: ExecResult): ExecResult {
  const known = cuts.get(result);
  if (known !== undefined) return known;
  const cut = {
    ...result,
    stdout: redactedText(result.stdout),
    stderr: redactedText(result.stderr),
  };
  cuts.set(result, cut);
  return cut;
}

/** A flag with no `=`, whose value is therefore the next argument. */
const BARE_FLAG = /^--?[A-Za-z][\w-]*$/;

/** `--name=…` or `NAME=…` with a secret name: the whole argument after `=` is its value. */
const ARG_ASSIGNED = /^(-{0,2}[A-Za-z_][\w.-]*=)/;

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

/** Where in `arg` the part begins that is a credential to its end, if there is one. */
function hiddenFrom(arg: string, before: string | undefined): number | undefined {
  if (before !== undefined && hidesNext(before)) return 0;
  const assigned = ARG_ASSIGNED.exec(arg)?.[1];
  return assigned !== undefined && named(assigned.slice(0, -1)) ? assigned.length : undefined;
}

/**
 * An argv as it may be shown, cut per ARGUMENT: the argument after one that leaves a credential to
 * come (`hidesNext`) and a secret-named `NAME=` argument's value are hidden whole, however many words
 * they hold; every other argument is cut as `redactedText` cuts, and is the very same without one.
 */
export function redactedWords(argv: readonly string[], env?: Env): readonly string[] {
  return argv.map((arg, at) => {
    const from = hiddenFrom(arg, argv[at - 1]);
    if (from !== undefined) return arg.slice(0, from) + REDACTED;
    const cut = redactedText(arg, env);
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
