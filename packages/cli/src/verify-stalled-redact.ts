// The one rule for what may be shown of what a stopped step's child printed, or was started with:
// every credential cut, out of the whole text. A finding is published (`--json`, CI annotations, a PR
// comment) and the kept file is a CI artifact, and the gate never vetted that text. The raw text is
// read too, for which files had finished; nothing is shown of it but what this file gives back.

import { isRedactedKey, REDACTED, redactUrlPassword } from '@ultimat3/core';
import { plainBunOutput } from './bun-output';
import type { ExecResult } from './exec';

type Env = Readonly<Record<string, string | undefined>>;

/** Shorter than this, a secret-named env value is a flag (`true`, `3000`) that would match anywhere. */
const MIN_ENV_SECRET = 6;
/** One line of a credential of several is one too, once it is too long to be a word of prose. */
const MIN_ENV_SECRET_LINE = 16;

/**
 * Stands for a known value until every other rule has read the text: a letter like another, for the
 * mask itself has brackets, which end a named value there and would leave its rest to be read.
 */
const KNOWN = '\uE000';

/** Line for line, so that line 40 of the raw text is still line 40 of what is shown. */
const hidden = (value: string): string => value.replace(/[^\n]+/g, REDACTED);

/**
 * A name and what stands between it and its value: `NAME=`, `name: `, `"name": `, `\"name\":`,
 * `name = `, `name => `, and `--name `, whose value is the next word unless that is a flag. So is
 * the next text after `"--name",`, an argv as a program prints it. After a quoted name the value may
 * stand on the next line, as a printer lays JSON out.
 */
const HEAD =
  /(?<![\w.-])(?:([\w.-]+)(?:\\*["'`][ \t]*(?::=?|=+>?)\s*|[ \t]*(?::=?|=+>?)[ \t]*)|(--?[A-Za-z][\w-]*)[ \t]+(?!-)|(--?[A-Za-z][\w-]*)\\*["'`]\s*,\s*(?=\\*["'`](?!-)))/g;

const named = (name: string): boolean =>
  isRedactedKey(name.replace(/^[-.]+/, '')) || isRedactedKey(name.slice(name.lastIndexOf('.') + 1));

const SCHEME_VALUE = /(?:Bearer|Basic|Token)[ \t]+\S+/iy;
/** What separates two values ends one only where a blank or a quote follows: `alpha,bravo` is one. */
const WORD_VALUE = /(?:[^\s"',;]|[,;](?![\s"'`]|$))+/y;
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

/** Where the value that starts at `at` ends: a quoted text, a list or an object whole, or one word. */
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
    if (depth === 0) return next;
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
 * Every value with a secret name, cut. A name that is NOT is stepped past alone, so the scan goes on
 * INSIDE its value: in `log: API_KEY=sk-…` the value of `log` holds the assignment to find.
 */
function cutNamed(text: string): string {
  let out = '';
  let from = 0;
  HEAD.lastIndex = 0;
  for (let match = HEAD.exec(text); match !== null; match = HEAD.exec(text)) {
    if (!named(match[1] ?? match[2] ?? match[3] ?? '')) continue;
    const at = HEAD.lastIndex;
    const end = match[2] === undefined ? valueEnd(text, at) : wordEnd(text, at);
    out += text.slice(from, at) + hidden(text.slice(at, end));
    from = end;
    HEAD.lastIndex = end;
  }
  return out + text.slice(from);
}

/** A private key as it is printed bare, or as JSON writes it; one cut short takes all there is. */
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|$)/g;
const BEARER = /\b(Bearer|Basic)([ \t]+)(?!\[redacted\])\S+/g;
/** A scheme has no case. `basic auth works` is a test's name: here what follows has to look like one. */
const ANY_CASE =
  /\b([Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])([ \t]+)(?!\[redacted\])(?=\S*[0-9A-Z]|\S{20})\S+/g;

/** An env's secret-named values: a child it is handed to may print one, and as JSON does. */
function envSecrets(env: Env): readonly string[] {
  const secrets = Object.entries(env).flatMap(([name, value]) => {
    if (value === undefined || value.length < MIN_ENV_SECRET || !isRedactedKey(name)) return [];
    const lines = value.split('\n').map((line) => line.trim());
    return [
      value,
      JSON.stringify(value).slice(1, -1),
      ...lines.filter((line) => line.length >= MIN_ENV_SECRET_LINE),
    ];
  });
  return secrets;
}

/** Of the envs children were started with: the values alone, never the env, and for good. */
const handed = new Set<string>();

/**
 * From here on the secrets of an env that is handed to a child are cut like this process's own.
 * Known to all of the process and not to that run: a finding names children of children, and what one
 * child was given another may print.
 */
export function knowSecretsOf(env: Env | undefined): void {
  for (const secret of envSecrets(env ?? {})) handed.add(secret);
}

/** Every value to cut, the longest first. An env that is named stands for itself alone. */
const knownSecrets = (env?: Env): readonly string[] =>
  [...new Set(env === undefined ? [...envSecrets(process.env), ...handed] : envSecrets(env))].sort(
    (a, b) => b.length - a.length,
  );

/** Whether a value this process knows as a secret is in `text`, whatever stands around it. */
export const holdsKnownSecret = (text: string): boolean =>
  knownSecrets().some((value) => text.includes(value));

/**
 * `text` with every credential cut: the secret-named env values of this process and of the children
 * a step started (`knowSecretsOf`), a URL's password, the value of a secret name, a private key, and
 * what follows `Bearer` or `Basic`. Core's one name rule (`isRedactedKey`) decides what a name hides.
 * Give it ALL that was printed, never a piece: half of a credential is what no rule knows. No line is
 * let through for what it looks like: who reads bun's report reads the raw text, and shows each line
 * by `lineAsShown`. As many lines as `text`, no colour.
 */
export function redactedText(text: string, env?: Env): string {
  let out = plainBunOutput(text);
  for (const secret of knownSecrets(env)) {
    out = out.replaceAll(secret, (value) => value.replace(/[^\n]+/g, KNOWN));
  }
  return cutNamed(redactUrlPassword(out.replace(PRIVATE_KEY, hidden)))
    .replace(BEARER, `$1$2${REDACTED}`)
    .replace(ANY_CASE, `$1$2${REDACTED}`)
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

/**
 * An argv as it may be shown, cut per ARGUMENT: the argument after one that leaves a credential to
 * come (`hidesNext`) and a secret-named `NAME=` argument's value are hidden whole, however many words
 * they hold; every other argument is cut as `redactedText` cuts, and is the very same without one.
 */
export function redactedWords(argv: readonly string[], env?: Env): readonly string[] {
  return argv.map((arg, at) => {
    const before = argv[at - 1];
    if (before !== undefined && hidesNext(before)) return REDACTED;
    const assigned = ARG_ASSIGNED.exec(arg)?.[1];
    if (assigned !== undefined && named(assigned.slice(0, -1))) return `${assigned}${REDACTED}`;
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
