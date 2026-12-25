// Argument parsing for the whole `x` binary — one parser, so every command accepts flags the
// same way and `--json` / `--help` behave identically everywhere. Pure: no I/O, no process
// access, so the parser is unit-testable and the dispatcher owns all side effects.

import { nearestName } from '@ultimat3/core';
import { BadFlagError, MissingSubcommandError, UnknownCommandError } from './errors';
// `shell-quote.ts` is a leaf — it imports nothing — so the parser stays pure and importable from
// anywhere while still refusing with a fix line a shell reads as one argument.
import { quoteArg } from './shell-quote';

export type FlagValue = string | boolean;

export interface FlagSpec {
  readonly name: string;
  readonly type: 'boolean' | 'string';
  readonly summary: string;
  readonly short?: string;
  readonly default?: FlagValue;
  /**
   * The subcommands that READ this flag, where it is not command-wide. Absent means every one —
   * opt-in, because most flags really are. Declared from the same fact the summary states, and
   * enforced: `x db gen --dry-run` parsed, ran the generator and WROTE the migration, because the
   * parser validates a flag against the COMMAND and nothing then validates it against the word
   * that decides what runs. A dry run that writes a file is the direction a mistake may never
   * fail in. `parse.test.ts` pins that every entry names a subcommand its command declares.
   */
  readonly subcommands?: readonly string[];
}

export interface CommandSpec {
  readonly name: string;
  readonly summary: string;
  readonly usage: string;
  readonly aliases?: readonly string[];
  readonly subcommands?: readonly string[];
  /**
   * What a bare `x <command>` means, when it means anything. Declared, never inferred: the parser
   * used to answer `subcommands[0]`, so `x db` ran `gen` — the migration GENERATOR — because it
   * sorted first. A command with no defensible default omits this and the parser refuses instead.
   */
  readonly defaultSubcommand?: string;
  /**
   * Whether a first word that is NOT a subcommand is an ARGUMENT to `defaultSubcommand` rather
   * than a misspelt one. Declared per command, never inferred, because only some commands can say
   * it truthfully: `x errors X_PERMISSION_UNKNOWN` can only be a code, and `x jobs 4f2a` is
   * genuinely ambiguous with `show`, so an unconditional fallback would turn `x jobs <id>` into a
   * silent `x jobs list` that ignores the id.
   *
   * `x errors X_PERMISSION_UNKNOWN --json` answered `X_CLI_UNKNOWN_COMMAND … fix: x help`, and
   * `x help` prints `errors  an X_* code, explained` — which reads as exactly the form that was
   * refused (#F16). A near miss is still refused with its suggestion, so `x errors explan X_FOO`
   * does not quietly become a lookup of the code `explan`.
   */
  readonly defaultSubcommandTakesPositional?: boolean;
  /**
   * A closed set the FIRST positional must come from, where the command has one. Declarative only:
   * the parser leaves positionals to the command, because `x test`'s own `readOnlyType` already
   * refuses an unknown type with the list. What this adds is a set `fix-command.ts` can resolve a
   * citation against. `packages/ai/src/eval-errors.ts` avoids `x test <eval-name>` by hand, with a
   * three-line comment explaining that it is `X_CLI_BAD_FLAG` — a convention held by memory,
   * because nothing outside `cmd-test.ts` knew what `x test` accepts. Declare it from the SAME
   * constant the command validates against, never a second literal.
   */
  readonly positionalChoices?: readonly string[];
  /**
   * The same closed set, one level down: the set a named SUBCOMMAND's first positional must come
   * from. `positionalChoices` cannot express it, because `fix-command.ts` only consults that field
   * where a command declares NO subcommands — so `x db branch ls` resolved as command +
   * subcommand and nothing ever looked at `ls`. That is how a shipped `fix:` told an agent to run
   * a listing while `x db branch` read `ls` as a branch name and created a database from it.
   * Declarative only, exactly like `positionalChoices`: the command still refuses an unknown word
   * itself, and this is declared from the SAME constant it validates against.
   */
  readonly subcommandPositionals?: Readonly<Record<string, readonly string[]>>;
  readonly flags?: readonly FlagSpec[];
  /**
   * Command needs an app root (`app.config.ts`). The dispatcher enforces it — `dispatch.ts`, before
   * `target.run` — and until 2026-08 nothing read this field at all: the guarantee was kept only by
   * each of the 17 declaring commands remembering to call `requireAppRoot` itself, so a new command
   * that declared it and forgot the call ran outside an app with no refusal.
   */
  readonly requiresApp?: boolean;
  /**
   * The command hands everything after a bare `--` to another tool, so `ParsedArgs.passthrough`
   * has a READER. Declared, because it did not until 2026-09 and nothing read it anywhere:
   * `x test unit -- --coverage --bail` parsed both flags, carried them the whole way and dropped
   * them, and every other command did the same in the same silence. A command that declares this
   * forwards them; one that does not refuses the `--` (`X_CLI_BAD_FLAG`), which is the only way an
   * argument that changes nothing becomes visible to the caller who typed it.
   */
  readonly passthrough?: true;
}

export interface ParsedArgs {
  readonly command: string;
  readonly subcommand: string | undefined;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, FlagValue>;
  readonly json: boolean;
  readonly help: boolean;
  /** Everything after a bare `--`, handed to the underlying tool verbatim. */
  readonly passthrough: readonly string[];
}

/** Accepted by every command. `--json` is axiom 4: the feedback loop is machine-readable. */
export const GLOBAL_FLAGS: readonly FlagSpec[] = [
  { name: 'json', type: 'boolean', summary: 'machine-readable output', short: 'j' },
  { name: 'help', type: 'boolean', summary: 'usage for this command', short: 'h' },
  { name: 'cwd', type: 'string', summary: 'run as if started in this directory' },
  { name: 'verbose', type: 'boolean', summary: 'include step output on success' },
];

/**
 * `args` as the words that ask for it again, for a `fix:` that has the caller repeat the command:
 * without its flags the pasted line reads something else. The flags every command takes are left
 * out. `--name=value`, one word each: a value of its own that opens `--` is refused as a flag.
 */
export const typedCommand = (args: ParsedArgs): readonly string[] => [
  args.command,
  ...(args.subcommand === undefined ? [] : [args.subcommand]),
  ...args.positionals,
  ...[...args.flags].flatMap(([name, value]) =>
    value === false || GLOBAL_FLAGS.some((flag) => flag.name === name)
      ? []
      : [value === true ? `--${name}` : `--${name}=${value}`],
  ),
];

/**
 * Whether raw argv asked for JSON, readable BEFORE the parse succeeds. The parse-failure path in
 * `dispatch.ts` has no `ParsedArgs` to read `--json` off — and it used to test `argv.includes`
 * for the long form only, so `x doctor -j --bogusflag` rendered its `X_CLI_BAD_FLAG` as prose to
 * an agent that had asked for JSON and then called `JSON.parse` on it. One detection, two callers.
 */
export const wantsJson = (argv: readonly string[]): boolean =>
  argv.some((token) => token === '--json' || token === '-j');

const HELP_ALIASES = new Set(['--help', '-h', 'help']);
const VERSION_ALIASES = new Set(['--version', '-v', '-V']);

// What an unknown top-level word most likely MEANT, ahead of what it merely resembles. Edit
// distance answered `x migrate` with `x upgrade` and `x start` with `x stop`: a `fix:` is pasted
// and run, so a guess that changes state is worse than no guess.
/**
 * A word other toolchains use, as the `x` argv that does it. Each is held to the shipped parser by
 * `parse.test.ts`, so an entry cannot outlive the command it names.
 */
export const COMMAND_INTENTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  migrate: ['db', 'migrate'],
  seed: ['db', 'seed'],
  start: ['dev'],
  serve: ['dev'],
  server: ['dev'],
  lint: ['verify', '--only', 'lint'],
  typecheck: ['verify', '--only', 'typecheck'],
  tsc: ['verify', '--only', 'typecheck'],
  check: ['verify'],
});

/** The suggestion for `word` (`'db migrate'`), when `commands` has the command it starts with. */
export function intentFor(word: string, commands: readonly string[]): string | undefined {
  const argv = Object.hasOwn(COMMAND_INTENTS, word) ? COMMAND_INTENTS[word] : undefined;
  const [command] = argv ?? [];
  return argv !== undefined && command !== undefined && commands.includes(command)
    ? argv.join(' ')
    : undefined;
}

function resolveCommand(token: string, specs: readonly CommandSpec[]): CommandSpec {
  const found = specs.find((spec) => spec.name === token || (spec.aliases ?? []).includes(token));
  if (found !== undefined) return found;
  const names = specs.map((spec) => spec.name);
  // What the word means before what it resembles: `migrate` is two edits from `upgrade`.
  const suggestion = intentFor(token, names) ?? nearestName(token, names);
  throw new UnknownCommandError(
    suggestion === undefined
      ? { path: token, known: names }
      : { path: token, known: names, suggestion },
  );
}

function findFlag(name: string, spec: CommandSpec): FlagSpec | undefined {
  const all = [...GLOBAL_FLAGS, ...(spec.flags ?? [])];
  return all.find((flag) => flag.name === name || flag.short === name);
}

function defaults(spec: CommandSpec): Map<string, FlagValue> {
  const out = new Map<string, FlagValue>();
  for (const flag of [...GLOBAL_FLAGS, ...(spec.flags ?? [])]) {
    if (flag.default !== undefined) out.set(flag.name, flag.default);
  }
  return out;
}

/**
 * Parse `x` arguments against the command registry. Throws `X_CLI_UNKNOWN_COMMAND` or
 * `X_CLI_BAD_FLAG` — never returns a partially-valid result, because a command that guesses
 * what you meant is a command an agent cannot reason about.
 */
export function parseArgs(argv: readonly string[], specs: readonly CommandSpec[]): ParsedArgs {
  const tokens = [...argv];
  const cut = tokens.indexOf('--');
  const passthrough = cut === -1 ? [] : tokens.splice(cut + 1);
  if (cut !== -1) tokens.pop();

  if (tokens.length === 0) return blank('help', specs, false);
  const first = tokens[0] ?? '';
  // `help` and `version` short-circuit the flag loop below, so `--json` has to be read here or the
  // two commands silently print prose to an agent that asked for JSON — and every `fix:` naming
  // `x help --json` would be a command that does not do what it says.
  const json = wantsJson(tokens);
  if (VERSION_ALIASES.has(first)) return blank('version', specs, json);
  if (HELP_ALIASES.has(first)) {
    const rest = tokens.slice(1).filter((token) => !token.startsWith('-'));
    return { ...blank('help', specs, json), positionals: rest };
  }

  const spec = resolveCommand(first, specs);
  if (passthrough.length > 0 && spec.passthrough !== true) {
    throw new BadFlagError({
      flag: '',
      command: spec.name,
      reason: `hands nothing to another tool, so ${passthrough.join(' ')} would be dropped in silence`,
      fix: `x ${quoteArg(spec.name)} --help`,
    });
  }
  const flags = defaults(spec);
  const positionals: string[] = [];
  // What argv actually SET, as against what `defaults()` seeded: a default is nobody's request,
  // and refusing a flag the caller never typed would refuse the command itself.
  const given = new Set<string>();
  let index = 1;

  while (index < tokens.length) {
    const token = tokens[index] ?? '';
    index += 1;
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }
    const negated = token.startsWith('--no-');
    const raw = negated ? token.slice(5) : token.replace(/^--?/, '');
    const [name, inlineValue] = splitInline(raw);
    const flag = findFlag(name, spec);
    if (flag === undefined) {
      const known = [...GLOBAL_FLAGS, ...(spec.flags ?? [])].map((entry) => entry.name);
      const suggestion = nearestName(name, known);
      throw new BadFlagError({
        flag: name,
        command: spec.name,
        reason:
          suggestion === undefined
            ? `unknown flag (known: ${known.join(', ')})`
            : `unknown flag — did you mean --${suggestion}?`,
      });
    }
    given.add(flag.name);
    if (flag.type === 'boolean') {
      if (inlineValue !== undefined) {
        throw new BadFlagError({
          flag: flag.name,
          command: spec.name,
          reason: 'boolean flag takes no value',
        });
      }
      flags.set(flag.name, !negated);
      continue;
    }
    // `--no-<string flag>` used to fall through to the value read below, so `--no-name feat` set
    // `name` to `feat`: the caller asked for the flag to be OFF and argv's next token became its
    // value. There is nothing a string flag can be negated to, so this is a refusal.
    if (negated) {
      throw new BadFlagError({
        flag: flag.name,
        command: spec.name,
        reason: `--no- negates a boolean flag, and --${flag.name} takes a value`,
      });
    }
    const value = inlineValue ?? tokens[index];
    if (value === undefined) {
      throw new BadFlagError({ flag: flag.name, command: spec.name, reason: 'expects a value' });
    }
    // A value beginning `--` is a flag as far as this loop can tell, and the caller who really
    // meant it as a value has one form available — so the refusal names it rather than leaving
    // `--filter --json` looking like a parser that cannot express the input.
    if (value.startsWith('--')) {
      throw new BadFlagError({
        flag: flag.name,
        command: spec.name,
        reason: `expects a value, and "${value}" is a flag — write --${flag.name}=${value} to pass it as the value`,
      });
    }
    if (inlineValue === undefined) index += 1;
    flags.set(flag.name, value);
  }

  // Before `readSubcommand`, which THROWS on a missing or unknown one: `x db --help`, `x mcp
  // --help` and `x pr --help` all exited 1 with `X_CLI_BAD_FLAG` — usage refused to the caller
  // asking what the usage is, on every command that takes a subcommand. Help is answered by
  // `dispatch`, which needs only the command name.
  const help = flags.get('help') === true;
  const resolved = help ? NO_SUBCOMMAND : readSubcommand(spec, positionals);
  const subcommand = resolved.name;
  if (subcommand !== undefined) assertFlagsApply(spec, subcommand, given, flags);
  return {
    command: spec.name,
    subcommand,
    // `consumed`, never `subcommand !== undefined`: a default subcommand the caller did not TYPE
    // leaves its first positional in place, which is what makes `x errors X_DB_DRIFT` the same
    // invocation as `x errors explain X_DB_DRIFT` instead of one with its argument eaten.
    positionals: resolved.consumed ? positionals.slice(1) : positionals,
    flags,
    json: flags.get('json') === true,
    help,
    passthrough,
  };
}

/**
 * A flag the resolved subcommand does not read is refused, never ignored. Only what argv SET is
 * judged, and only against a flag that declared a scope: an undeclared flag stays command-wide.
 *
 * The fix carries the caller's own value through `quoteArg`, because it is pasted into a shell
 * verbatim — `x db backfill --status 'a b'` runs, `--status a b` runs something else.
 */
function assertFlagsApply(
  spec: CommandSpec,
  subcommand: string,
  given: ReadonlySet<string>,
  flags: ReadonlyMap<string, FlagValue>,
): void {
  for (const flag of spec.flags ?? []) {
    const only = flag.subcommands;
    if (only === undefined || only.includes(subcommand) || !given.has(flag.name)) continue;
    const value = flags.get(flag.name);
    const invocation = `x ${quoteArg(spec.name)} ${quoteArg(only[0] ?? subcommand)} --${quoteArg(flag.name)}`;
    throw new BadFlagError({
      flag: flag.name,
      command: `${spec.name} ${subcommand}`,
      reason: `read by ${only.map((word) => `x ${spec.name} ${word}`).join(' / ')} only — "${subcommand}" would ignore it`,
      fix: typeof value === 'string' ? `${invocation} ${quoteArg(value)}` : invocation,
    });
  }
}

function splitInline(raw: string): [string, string | undefined] {
  const eq = raw.indexOf('=');
  if (eq === -1) return [raw, undefined];
  return [raw.slice(0, eq), raw.slice(eq + 1)];
}

/**
 * The verbs 26.0.0 retired (#709): one verb each across every `x` registry — `list`, `show <one>`,
 * `delete` — and no alias, because two spellings of one verb is the ambiguity axiom 1 forbids. A
 * retired verb is REFUSED, never accepted; this table only lets the refusal name its replacement.
 */
export const RETIRED_VERBS = Object.freeze<Record<string, string>>({
  ls: 'list',
  rm: 'delete',
  describe: 'show',
  drop: 'delete',
});

/** The verb that replaced `word`, when `word` was retired and its replacement is in `allowed`. */
export function retiredVerbReplacement(
  word: string,
  allowed: readonly string[],
): string | undefined {
  const replacement = Object.hasOwn(RETIRED_VERBS, word) ? RETIRED_VERBS[word] : undefined;
  return replacement !== undefined && allowed.includes(replacement) ? replacement : undefined;
}

/** Which subcommand ran, and whether the caller's first positional is what named it. */
interface ResolvedSubcommand {
  readonly name: string | undefined;
  readonly consumed: boolean;
}

const NO_SUBCOMMAND: ResolvedSubcommand = { name: undefined, consumed: false };

function readSubcommand(spec: CommandSpec, positionals: readonly string[]): ResolvedSubcommand {
  const allowed = spec.subcommands;
  if (allowed === undefined || allowed.length === 0) return NO_SUBCOMMAND;
  const token = positionals[0];
  if (token === undefined) {
    if (spec.defaultSubcommand !== undefined) {
      return { name: spec.defaultSubcommand, consumed: false };
    }
    throw new MissingSubcommandError({ command: spec.name, known: allowed });
  }
  if (allowed.includes(token)) return { name: token, consumed: true };
  const suggestion = retiredVerbReplacement(token, allowed) ?? nearestName(token, allowed);
  // The declared fallback, and only past the near-miss guard: a word within `nearestName`'s edit
  // budget of a real subcommand is a typo, and reading it as the default subcommand's argument
  // would answer a question nobody asked.
  if (spec.defaultSubcommandTakesPositional === true && suggestion === undefined) {
    return { name: spec.defaultSubcommand, consumed: false };
  }
  // Near nothing: the command's own page, which lists the subcommands it REGISTERS — the command
  // was right, so the top-level `x help` sent the reader back through every other one.
  throw new UnknownCommandError({
    path: `${spec.name} ${token}`,
    known: allowed,
    suggestion: suggestion === undefined ? `help ${spec.name}` : `${spec.name} ${suggestion}`,
  });
}

function blank(command: string, specs: readonly CommandSpec[], json: boolean): ParsedArgs {
  const spec = specs.find((entry) => entry.name === command);
  const flags = spec === undefined ? new Map<string, FlagValue>() : defaults(spec);
  // Set on both, because `flagBool(args, 'json')` and `args.json` are the same fact read two ways.
  flags.set('json', json);
  return {
    command,
    subcommand: undefined,
    positionals: [],
    flags,
    json,
    help: false,
    passthrough: [],
  };
}

export function flagString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

export function flagBool(args: ParsedArgs, name: string): boolean {
  return args.flags.get(name) === true;
}

export function flagList(args: ParsedArgs, name: string): readonly string[] {
  const value = flagString(args, name);
  if (value === undefined || value.length === 0) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}
