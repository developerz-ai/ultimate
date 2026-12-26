// The one rule for what may be shown of what a stopped step's child printed, or was started with:
// every credential cut, out of the whole text. A finding is published (`--json`, CI annotations, a PR
// comment) and the kept file is a CI artifact, and the gate never vetted that text. The raw text is
// read too, for which files had finished; nothing is shown of it but what this file gives back.
//
// In doubt it is cut, and no value is parsed: where one ends only a shell or a printer knows. What is
// hidden too much costs its reader the rest of a line, what is shown too much costs a credential.

import { asyncContext, isRedactedKey, REDACTED, redactUrlPassword } from '@ultimat3/core';
import { plainBunOutput, testFileHeader } from './bun-output';
import type { ExecResult } from './exec';

type Env = Readonly<Record<string, string | undefined>>;

/** Shorter than this, a secret-named value is a flag (`true`, `3000`) that would match anywhere. */
const MIN_KNOWN = 6;
/** One line of a credential of several is one too, once it is too long to be a word of prose. */
const MIN_KNOWN_LINE = 16;

/** Line for line, so that line 40 of the raw text is still line 40 of what is shown. */
const hidden = (value: string): string => value.replace(/[^\n]+/g, REDACTED);

/**
 * A name and what stands between it and its value: `NAME=`, `name: `, `"name": `, `\"name\":`,
 * `name = `, `name => `, `--name `, and `"--name",`, an argv as a program prints it. After a quoted
 * name the value may stand on the next line, as a printer lays JSON out.
 */
const HEAD =
  /(?<![\w.-])(?:([\w.-]+)(?:\\*["'`][ \t]*(?::=?|=+>?)\s*|[ \t]*(?::=?|=+>?)[ \t]*)|(--?[A-Za-z][\w-]*)[ \t]+|(--?[A-Za-z][\w-]*)\\*["'`]\s*,\s*(?=\\*["'`]))/g;
const named = (name: string): boolean =>
  isRedactedKey(name.replace(/^[-.]+/, '')) || isRedactedKey(name.slice(name.lastIndexOf('.') + 1));

/** A quoted text up to the quote it closes on, wherever that is; one that never closes takes all. */
const QUOTED = /(["'`])(?:\\[\s\S]|(?!\1)[^\\])*/y;
/** What a line ends in whose value goes on below it, deeper in. */
const GOES_ON = '[{(|>,';

const lineEnd = (text: string, from: number): number => {
  const end = text.indexOf('\n', from);
  return end < 0 ? text.length : end;
};

/** How far in the line at `start` begins; an empty one is part of what stands around it. */
function indentOf(text: string, start: number): number {
  let at = start;
  while (text[at] === ' ' || text[at] === '\t') at += 1;
  return at < text.length && text[at] !== '\n' ? at - start : Number.POSITIVE_INFINITY;
}

/** The end of the line the value at `at` ends on, which is its own but for a quoted text or a list. */
function valueEnd(text: string, at: number): number {
  QUOTED.lastIndex = at;
  let end = lineEnd(text, QUOTED.test(text) ? QUOTED.lastIndex : at);
  if (!GOES_ON.includes(text.slice(at, end).trimEnd().at(-1) ?? ' ')) return end;
  const indent = indentOf(text, text.lastIndexOf('\n', at - 1) + 1);
  while (end < text.length && indentOf(text, end + 1) > indent) end = lineEnd(text, end + 1);
  return end;
}

/**
 * Whatever stands behind a secret name, hidden to the end of the line. A name that is NOT secret is
 * stepped past alone: in `log: API_KEY=sk-…` the value of `log` holds the assignment to find.
 */
function cutNamed(text: string): string {
  let out = '';
  let from = 0;
  for (const match of text.matchAll(HEAD)) {
    const at = match.index + match[0].length;
    if (at < from || !named(match[1] ?? match[2] ?? match[3] ?? '')) continue;
    const end = valueEnd(text, at);
    out += text.slice(from, at) + hidden(text.slice(at, end));
    from = end;
  }
  return out + text.slice(from);
}

/** A private key as it is printed bare, or as JSON writes it; one cut short takes all there is. */
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|$)/g;
/** A scheme has no case. In `basic auth works` it costs the reader a word. */
const BEARER = /\b(bearer|basic)([ \t]+)\S+/gi;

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
 * The credentials an argv has as arguments of their own, or behind the `=` or the header's name that
 * one begins with. Each is known as it is, a quote in it too, and without its scheme.
 */
const argvSecrets = (argv: readonly string[]): readonly string[] =>
  argv.flatMap((arg, at) => {
    const from = hiddenFrom(arg, argv[at - 1]);
    if (from === undefined) return [];
    const value = arg.slice(from);
    return [value, value.replace(/^(?:bearer|basic|token)[ \t]+/i, '')].flatMap(spellings);
  });

/**
 * Whether an argument is a text with a credential in it, as the line of a `sh -c` is. What the program
 * makes of that text is a shell's to say, so its value is not known and cannot be looked for.
 */
export const credentialInText = (argv: readonly string[]): boolean =>
  argv.some((arg, at) => {
    const from = hiddenFrom(arg, argv[at - 1]);
    if (from !== undefined && (from === 0 || !MAY_BE_LINE.test(arg))) return false;
    // A test file may have such a name, and that is all of it.
    if (!/\s/.test(arg) && testFileHeader(`${arg}:`) !== undefined) return false;
    return cutNamed(arg) !== arg;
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
    return out.slice(0, from) + hidden(out.slice(from));
  });
}

function cutText(text: string, known: readonly string[], end = (out: string): string => out) {
  let out = plainBunOutput(text);
  for (const secret of known) out = out.replaceAll(secret, hidden);
  return cutNamed(redactUrlPassword(end(out).replace(PRIVATE_KEY, hidden))).replace(
    BEARER,
    `$1$2${REDACTED}`,
  );
}

/** What may be shown of a text that `command` printed. */
export const redactedOutput = (command: readonly string[], text: string): string =>
  text.trim() !== '' && credentialInText(command) ? NOT_SHOWN : redactedText(text);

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
export function redactedRun(
  result: ExecResult,
  cut: (text: string) => string = redactedText,
): ExecResult {
  const known = cuts.get(result);
  if (known !== undefined) return known;
  const { command, stdout, stderr } = result;
  const shown = credentialInText(command)
    ? { ...result, stdout: '', stderr: `${stdout}${stderr}`.trim() === '' ? '' : NOT_SHOWN }
    : { ...result, stdout: cut(stdout), stderr: cut(stderr) };
  cuts.set(result, shown);
  return shown;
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
