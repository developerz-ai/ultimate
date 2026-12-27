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
import type { Typed } from './script-typed';
import { asSwitch, keepOne, OFF, renamed, spelled, timesOf, typedOf } from './script-typed';
import type { ScriptUsage } from './script-usage';
import {
  headerSentence,
  headerText,
  INERT,
  misuseOf,
  repeatable,
  shown,
  spelledFlags,
  usageOf,
} from './script-usage';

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
  /** Those of `names` that take a value: refused bare and empty. Any other is a switch. */
  readonly values: readonly string[];
  /** The modes the script has, when it has some. */
  readonly modes?: ScriptModes;
  /** The script's own coded refusal, handed the unknown names, sorted: thrown, or `report`ed. */
  readonly refuse?: (
    unknown: readonly string[],
    flags: ReadonlyMap<string, string | boolean>,
  ) => Error;
}

/** One mode of a script. What it does not take is refused and never dropped: `--dump 5 --dry-run` wrote. */
export interface ScriptMode {
  /** The flags of `names` it takes beside itself and `--json`. */
  readonly takes: readonly string[];
  /** It writes, here or on GitHub: a line that asks for it is typed by its author, never handed back. */
  readonly writes?: boolean;
  /** `false`: it reads no word but its own value, and one more is refused as a flag is. */
  readonly words?: boolean;
}

/**
 * The modes by how each is typed: `--dump` for a flag that asks for one, `merge` for the word a line
 * begins with. A line that asks for none of them is not judged by the table.
 */
export type ScriptModes = Readonly<Record<string, ScriptMode>>;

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

/**
 * This script run again as `typed`. `--help` where no command is known to be the one that was meant,
 * and where a word may not be repeated: left out, the rest would run over more than was asked.
 */
const commandOf = (typed: readonly Typed[] | undefined): string => {
  const words = typed === undefined ? ['--help'] : spelled(typed);
  const typable = words.every(repeatable) ? words : ['--help'];
  return ['bun', 'run', scriptPathOf(Bun.main, repoRoot()), ...typable].join(' ');
};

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

/** A boolean flag given a value: read as a boolean it would have been OFF. */
export const refuseValue = (argv: readonly string[], name: string, value: string): never =>
  refuse(
    argv,
    badFlag(
      `--${name} is a boolean flag and was given a value (${shown(value)}) — read as a boolean it would have meant OFF, and a dry run that runs for real is the failure this refuses`,
      commandOf(asSwitch(typedOf(argv), name)),
    ),
  );

/** One flag with several values: a map keeps the last, and `--only a --only b` ran `b` alone. */
function refuseRepeated(argv: readonly string[], name: string, takesValue: boolean): never {
  const all = timesOf(typedOf(argv), name);
  const values = all.map(({ value }) => (value === true ? 'bare' : shown(value)));
  const times = all.length === 2 ? 'twice' : `${String(all.length)} times`;
  return refuse(
    argv,
    badFlag(
      `--${shown(name)} was given ${times} (${values.join(', then ')}), and only the last one would count`,
      commandOf(keepOne(typedOf(argv), name, takesValue)),
    ),
  );
}

const twoRuns = (one: string, other: string): string =>
  `${one} and ${other} ask for two different runs, and doing one would drop the other`;

/**
 * Two flags that name two different runs: doing one would silently drop the other. What is handed back
 * is the one that writes nothing (`keeps`), or neither where both of them write.
 */
export const refuseBoth = (
  argv: readonly string[],
  [one, other]: readonly [string, string],
  keeps?: string,
): never =>
  refuse(
    argv,
    badFlag(
      twoRuns(`--${one}`, `--${other}`),
      commandOf(
        typedOf(argv).filter(
          (typed) => 'word' in typed || typed.name === keeps || ![one, other].includes(typed.name),
        ),
      ),
    ),
  );

/** The mode `args` asks for, held to the flags it takes. Two at once are two runs: neither is meant. */
function judgeMode({ argv, flags, positionals }: ScriptArgs, modes: ScriptModes): void {
  const [asked, other] = Object.entries(modes).filter(([name]) =>
    name.startsWith('--') ? flags.has(name.slice(2)) : positionals[0] === name,
  );
  if (asked === undefined) return;
  const [mode, { takes: declares, writes = false, words = true }] = asked;
  if (other !== undefined) refuse(argv, badFlag(twoRuns(mode, other[0]), commandOf(undefined)));
  const takes = [...declares, mode.replace('--', ''), 'json'];
  const left = [...flags.keys()].filter((name) => !takes.includes(name)).map((name) => `--${name}`);
  if (!words && positionals.length > 0) left.push('word beside it');
  if (left.length === 0) return;
  refuse(
    argv,
    badFlag(
      `${mode} takes no ${left.join(' and no ')}: ignored, the run would be another than the one the line asks for`,
      // Less a part of it, a line that writes does something else than was asked.
      commandOf(
        writes
          ? undefined
          : typedOf(argv).filter((typed) => ('word' in typed ? words : takes.includes(typed.name))),
      ),
    ),
  );
}

/** A value flag whose value holds nothing (`--unpin ,`): read as absent, the run would be another. */
export const refuseEmpty = (argv: readonly string[], name: string): never =>
  refuse(
    argv,
    badFlag(
      `--${name} takes a value and its value names nothing — read as absent, the run would cover something else than what was asked`,
      commandOf(undefined),
    ),
  );

/** The line as it was typed with each value of `values` in place of the one its flag was given. */
export const rerunWith = (
  argv: readonly string[],
  values: Readonly<Record<string, string>>,
): string =>
  commandOf(
    typedOf(argv).map((one) =>
      'word' in one || !Object.hasOwn(values, one.name)
        ? one
        : { ...one, value: values[one.name] ?? one.value },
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
    .map((name) => ({ name, kind: known.values.includes(name) ? 'value' : 'boolean' }));

/**
 * Refuse what nothing would read, before the script runs. `--chekc` dropped by a script that writes
 * wrote, and a guard handed a path that does not exist answered ok. An argv that is not this
 * process's own is judged against `known` alone: there is no source to read it off.
 */
export function judgeArgv(args: ScriptArgs, known: KnownFlags | undefined): void {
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
  const off = flags.get('help');
  if (typeof off === 'string' && OFF.test(off)) refuseValue(argv, 'help', off);
  const help = positionals.includes('-h') || (flags.has('help') && !known?.names.includes('help'));
  if (source !== undefined && help) reportHelp(source, usage, args.json);
  const unknown = unknownFlags(flags.keys(), known?.names ?? []);
  if (known?.refuse !== undefined && unknown.length > 0) refuse(argv, known.refuse(unknown, flags));
  const typed = typedOf(argv);
  const judged = new Map(flags);
  for (const { name, kind } of usage.flags) {
    const values = timesOf(typed, name).map((one) => one.value);
    const valued = values.find((value) => value !== true);
    if (kind === 'boolean' && valued !== undefined) refuseValue(argv, name, valued);
    if (!usage.raw && new Set(values).size > 1) refuseRepeated(argv, name, kind === 'value');
    // Bare once is bare, whatever the map kept after it.
    if (values.includes(true)) judged.set(name, true);
  }
  const misuse = misuseOf(usage, { flags: judged, positionals });
  if (misuse === undefined) {
    judgeMode(args, known?.modes ?? {});
    return;
  }
  const { rename } = misuse;
  const meant = rename === undefined ? undefined : renamed(typed, rename.from, rename.to);
  // Both spellings on one line are one flag given twice, which would be refused again.
  const twice = rename !== undefined && timesOf(meant ?? [], rename.to).length > 1;
  refuse(argv, badFlag(misuse.cause, commandOf(twice ? undefined : meant)));
}

/** The flag names in `flags` that `known` does not declare, sorted. */
export const unknownFlags = (flags: Iterable<string>, known: readonly string[]): string[] =>
  [...flags].filter((name) => name !== 'json' && !known.includes(name)).sort();
