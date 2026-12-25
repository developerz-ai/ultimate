// A stopped step's child text as its finding may repeat it: the last line printed and each argv,
// with every credential cut. A finding is published (`--json`, CI annotations, a PR comment), and
// what a child printed or was started with is data the gate never vetted.

import { isRedactedKey, REDACTED, redactUrlPassword } from '@ultimat3/core';

/** Shorter than this, a secret-named env value is a flag (`true`, `3000`) that would match anywhere. */
const MIN_ENV_SECRET = 6;

/** `NAME=value`, `NAME: value`, `--name=value`: the value a scheme word and its token, or one word. */
const ASSIGNED =
  /(?<![\w-])(-{0,2}[A-Za-z_][\w.-]*)(=|:[ \t]*)((?:Bearer|Basic|Token)[ \t]+\S+|"[^"]*"|'[^']*'|[^\s"',;]+)/gi;

/** `--name value`: the next word, unless it is itself a flag. */
const FLAG_VALUE = /(?<![\w-])(--?[A-Za-z][\w-]*)([ \t]+)(?!-)(\S+)/g;

/**
 * Every `pattern` match whose name is secret-named, its value cut. A match whose name is NOT is
 * stepped past by its name and separator only, so the scan resumes INSIDE its value: in
 * `log: API_KEY=sk-…` the value of `log` holds the assignment that must be found.
 */
function cutNamed(text: string, pattern: RegExp): string {
  const scan = new RegExp(pattern.source, pattern.flags);
  let out = '';
  let from = 0;
  for (let match = scan.exec(text); match !== null; match = scan.exec(text)) {
    const [whole, name = '', sep = ''] = match;
    const head = match.index + name.length + sep.length;
    if (named(name)) {
      out += `${text.slice(from, head)}${REDACTED}`;
      from = match.index + whole.length;
      scan.lastIndex = from;
    } else {
      // Forward only: the head is past the match start, since a name holds one character at least.
      scan.lastIndex = head;
    }
  }
  return out + text.slice(from);
}

const BEARER = /\b(Bearer|Basic)([ \t]+)(?!\[redacted\])\S+/g;

const named = (name: string): boolean => isRedactedKey(name.replace(/^-+/, ''));

type Env = Readonly<Record<string, string | undefined>>;

/** `text` without this process's secret-named env values: a child inherits them. */
function cutEnvValues(text: string, env: Env): string {
  const values = Object.entries(env)
    .flatMap(([name, value]) =>
      value !== undefined && value.length >= MIN_ENV_SECRET && isRedactedKey(name) ? [value] : [],
    )
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of values) out = out.replaceAll(value, REDACTED);
  return out;
}

/** `text` without the credentials its own shape gives away. */
function cutByShape(text: string): string {
  const named = cutNamed(cutNamed(redactUrlPassword(text), ASSIGNED), FLAG_VALUE);
  return named.replace(BEARER, `$1$2${REDACTED}`);
}

/**
 * `text` with credentials cut: this process's secret-named env values wherever they appear (a
 * child inherits them), a URL's password, a secret-named assignment or flag's value, and a
 * `Bearer`/`Basic` token. Core's one name rule (`isRedactedKey`) decides what a name hides.
 */
export const redactedText = (text: string, env: Env = process.env): string =>
  cutByShape(cutEnvValues(text, env));

/** A word this long is data (base64, a minified file), not a sentence. */
const LONGEST_WORD = 4_000;
const WORD = /[^\s"',;]+/g;

/**
 * `redactedText` over all that a step printed. The rules read a word again from each `.` and `:` in
 * it, 30 s for one of 100,000 characters, so a long one is left out and its length said.
 */
export const redactedOutput = (text: string, env: Env = process.env): string =>
  cutByShape(
    cutEnvValues(text, env).replace(WORD, (word) =>
      word.length > LONGEST_WORD ? `[${String(word.length)} characters left out]` : word,
    ),
  );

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
 * An argv as one line a finding may print, cut per ARGUMENT before it is joined: the argument
 * after one that leaves a credential to come (`hidesNext`) and a secret-named `NAME=` argument's
 * value are hidden whole, however many words they hold; every other argument is cut as
 * `redactedText` cuts.
 */
export function redactedArgv(argv: readonly string[]): string {
  return argv
    .map((arg, at) => {
      const before = argv[at - 1];
      if (before !== undefined && hidesNext(before)) return REDACTED;
      const assigned = ARG_ASSIGNED.exec(arg)?.[1];
      if (assigned !== undefined && named(assigned.slice(0, -1))) return `${assigned}${REDACTED}`;
      return redactedText(arg);
    })
    .join(' ');
}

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
