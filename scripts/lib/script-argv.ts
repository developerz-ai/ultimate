// The running script's own command line, judged before the script does anything: what nothing in it
// reads is refused with the corrected command, and `--help` prints its header. Any other argv (a
// test's literal, a wrapper's) gets the same refusal as a throw. Parsing is `args.ts`.

// why: the script's own text, read synchronously: parsing is, and Bun has no synchronous file read.
import { readFileSync } from 'node:fs';
import type { Finding } from './log';
import { report } from './log';
import { insideRoot, toPosix } from './posix-path';
import { repoRoot } from './run';
import { ScriptError } from './script-error';
import type { FlagKind, ScriptUsage } from './script-usage';
import { headerSentence, headerText, INERT, misuseOf, spelledFlags, usageOf } from './script-usage';

export interface ScriptArgs {
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | boolean>;
  readonly json: boolean;
  /** The words as typed, so a refusal can hand back the corrected command rather than a sentence. */
  readonly argv: readonly string[];
}

/**
 * The flags a script declares. One rule for every script: a flag nobody reads is refused, never
 * ignored — a misspelt `--dry-run` that is ignored runs for real. Declared only where another
 * module does the reading, or where the refusal is the script's own: without it, a script takes the
 * flags its own source reads (`script-usage.ts`).
 */
export interface KnownFlags {
  /** Every flag the script reads. `--json` is always known: every script takes it. */
  readonly names: readonly string[];
  /** Those of `names` that mean nothing without a value: refused bare. */
  readonly values?: readonly string[];
  /** The script's own coded refusal, handed the unknown names, sorted: thrown, or `report`ed. */
  readonly refuse?: (
    unknown: readonly string[],
    flags: ReadonlyMap<string, string | boolean>,
  ) => Error;
}

/** A value the typist meant as OFF. The corrected command drops the flag rather than enabling it. */
const OFF = /^(?:false|0|no|off)$/i;

const shownValue = (value: string): string =>
  INERT.test(value) ? value : 'a word that is not one shell word';

/**
 * The script being run, repo-relative and `/`-spelt — what `bun run` takes on every host — and
 * single-quoted unless inert. Compared `/`-normalised: on Windows `Bun.main` is `D:\…\x.ts`,
 * a `${root}/` prefix never matched, and the fix pasted back the absolute, quoted path.
 */
export const scriptPathOf = (main: string, root: string): string => {
  const path = insideRoot(root, main) ?? main;
  return INERT.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
};

/** The script's name, as a JSON document's `script` names it: its file name, no extension. */
export const scriptNameOf = (main: string): string =>
  (toPosix(main).split('/').at(-1) || 'script').replace(/\.ts$/, '');

/** This script run with `words`, or `instead` when a word is not shell-inert. */
const commandOf = (words: readonly string[], instead: string): string =>
  [
    'bun',
    'run',
    scriptPathOf(Bun.main, repoRoot()),
    ...(words.every((word) => INERT.test(word)) ? words : [instead]),
  ]
    .join(' ')
    .trimEnd();

/** `argv` IS this process's own — what every script hands in, never a test's literal array. */
const ownArgv = (argv: readonly string[]): boolean =>
  argv.length === Bun.argv.length - 2 && argv.every((word, index) => word === Bun.argv[index + 2]);

/** Asked for JSON: a bare `--json`, or `--json=<anything but an OFF value>`. */
const wantsJson = (argv: readonly string[]): boolean =>
  argv.some(
    (word) => word === '--json' || (word.startsWith('--json=') && !OFF.test(word.slice(7))),
  );

/** The three fields of a coded refusal, whichever class carries them; none on any other error. */
const findingOf = (error: Error): Finding | undefined => {
  const code: unknown = Reflect.get(error, 'code');
  const cause: unknown = error.cause;
  const fix: unknown = Reflect.get(error, 'fix');
  return typeof code === 'string' && typeof cause === 'string' && typeof fix === 'string'
    ? { code, cause, fix }
    : undefined;
};

/**
 * The script's own command line: answered like any other finding — one JSON document under
 * `--json`, the three-line form otherwise — never an uncaught stack trace a `--json` reader
 * cannot parse. Any other caller (a test, a wrapper) gets the throw.
 */
function refuse(argv: readonly string[], refusal: Error): never {
  const finding = findingOf(refusal);
  if (finding === undefined || !ownArgv(argv)) throw refusal;
  const script = scriptNameOf(Bun.main);
  return report({ ok: false, script, summary: 'refused', findings: [finding] }, wantsJson(argv));
}

const badFlag = (cause: string, fix: string): ScriptError =>
  new ScriptError({ code: 'X_CLI_BAD_FLAG', cause, fix });

/**
 * The same invocation with `--<name>` spelled as a boolean: `--name=true` / `--name true` become
 * `--name`, an OFF value drops it, and any other word (`--json merge`) moves in front of the flag,
 * where it is the positional it was meant to be. Any word that is not shell-inert reduces the fix to
 * the bare flag, so nothing a caller typed is pasted back unscreened.
 */
function corrected(argv: readonly string[], name: string, value: string): string {
  const out: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index] ?? '';
    const glued = word === `--${name}=${value}`;
    if (!glued && word !== `--${name}`) {
      out.push(word);
      continue;
    }
    if (!glued) index += 1;
    if (OFF.test(value)) continue;
    if (!glued && !/^(?:true|1|yes|on)$/i.test(value)) out.push(value);
    out.push(`--${name}`);
  }
  return commandOf(out, `--${name}`);
}

/** A boolean flag given a value: read as a boolean it would have been OFF. */
export const refuseValue = (argv: readonly string[], name: string, value: string): never =>
  refuse(
    argv,
    badFlag(
      `--${name} is a boolean flag and was given a value (${shownValue(value)}) — read as a boolean it would have meant OFF, and a dry run that runs for real is the failure this refuses`,
      corrected(argv, name, value),
    ),
  );

/** One time a flag was typed: where, over how many words, and with what. */
export interface Given {
  readonly at: number;
  readonly words: 1 | 2;
  readonly value: string | boolean;
}

/**
 * One flag with several values: a map keeps the last, and `--only a --only b` ran `b` alone. The
 * command handed back keeps one of them, cut by place and never by spelling: the last, or for a flag
 * that means nothing bare the last with a value.
 */
function refuseRepeated(
  argv: readonly string[],
  name: string,
  all: readonly Given[],
  kind: FlagKind | undefined,
): never {
  const valued = all.findLast((one) => typeof one.value === 'string');
  const keep = (kind === 'value' ? valued : undefined) ?? all.at(-1);
  const cut = new Set(
    all.filter((one) => one !== keep).flatMap(({ at, words }) => [at, at + words - 1]),
  );
  const values = all.map(({ value }) => (typeof value === 'string' ? shownValue(value) : 'bare'));
  const times = all.length === 2 ? 'twice' : `${String(all.length)} times`;
  return refuse(
    argv,
    badFlag(
      `--${shownValue(name)} was given ${times} (${values.join(', then ')}), and only the last one would count`,
      commandOf(
        argv.filter((_, index) => !cut.has(index)),
        '--help',
      ),
    ),
  );
}

/** Two flags that name two different runs: doing one would silently drop the other. */
export const refuseBoth = (argv: readonly string[], keep: string, drop: string): never =>
  refuse(
    argv,
    badFlag(
      `--${keep} and --${drop} ask for two different runs, and doing one would drop the other`,
      commandOf(
        argv.filter((word) => word !== `--${drop}`),
        '--help',
      ),
    ),
  );

/** The running script's text, or none: `bun -e` has no file, and nothing of its own to judge. */
function mainSource(): string | undefined {
  try {
    return readFileSync(Bun.main, 'utf8');
  } catch {
    return undefined;
  }
}

/** The header, which every script has, as its help: no second text to keep true. */
function reportHelp(source: string, usage: ScriptUsage, json: boolean): never {
  const words = usage.words ? '<word>…' : '';
  const takes = [words, spelledFlags(usage.flags), '--json'].filter((part) => part !== '');
  return report(
    {
      ok: true,
      script: scriptNameOf(Bun.main),
      summary: `takes ${takes.join(', ')}`,
      lines: headerText(source),
      data: { does: headerSentence(source), flags: usage.flags, words: usage.words },
    },
    json,
  );
}

const declared = (known: KnownFlags): ScriptUsage['flags'] =>
  known.names
    .filter((name) => name !== 'json')
    .map((name) => ({ name, kind: known.values?.includes(name) ? 'value' : 'unknown' }));

/**
 * Refuse what nothing would read, before the script runs. `--chekc` dropped by a script that writes
 * wrote, and a guard handed a path that does not exist answered ok. An argv that is not this
 * process's own is judged against `known` alone: there is no source to read it off.
 */
export function judgeArgv(
  args: ScriptArgs,
  known: KnownFlags | undefined,
  given: ReadonlyMap<string, readonly Given[]>,
): void {
  const { argv, flags, positionals } = args;
  if (positionals.length === 0 && [...flags.keys()].every((name) => name === 'json')) return;
  const source = ownArgv(argv) ? mainSource() : undefined;
  const read = source === undefined ? undefined : usageOf(source);
  if (read === undefined && known === undefined) return;
  const usage: ScriptUsage = {
    flags: known === undefined ? (read?.flags ?? []) : declared(known),
    words: read?.words ?? true,
    raw: read?.raw ?? true,
  };
  const help = positionals.includes('-h') || (flags.has('help') && !known?.names.includes('help'));
  if (source !== undefined && help) reportHelp(source, usage, args.json);
  const unknown = unknownFlags(flags.keys(), known?.names ?? []);
  if (known?.refuse !== undefined && unknown.length > 0) refuse(argv, known.refuse(unknown, flags));
  for (const [name, all] of given) {
    if (usage.raw || new Set(all.map((one) => one.value)).size < 2) continue;
    // A switch given a value is its reader's to refuse: that fix says ON or OFF.
    const kind = usage.flags.find((flag) => flag.name === name)?.kind;
    if (kind !== 'boolean' || all.at(-1)?.value === true) refuseRepeated(argv, name, all, kind);
  }
  // Bare once is bare, whatever the map kept after it.
  const bare = [...given].filter(([, all]) => all.some((one) => one.value === true));
  const judged = new Map([...flags, ...bare.map(([name]) => [name, true] as const)]);
  const misuse = misuseOf(usage, { flags: judged, positionals });
  if (misuse === undefined) return;
  const { from, to } = misuse.rename ?? { from: '', to: '' };
  const renamed = argv.map((word) =>
    word === `--${from}` || word.startsWith(`--${from}=`)
      ? `--${to}${word.slice(from.length + 2)}`
      : word,
  );
  const fix = commandOf(misuse.rename === undefined ? ['--help'] : renamed, '--help');
  refuse(argv, badFlag(misuse.cause, fix));
}

/** The flag names in `flags` that `known` does not declare, sorted. */
export const unknownFlags = (flags: Iterable<string>, known: readonly string[]): string[] =>
  [...flags].filter((name) => name !== 'json' && !known.includes(name)).sort();
