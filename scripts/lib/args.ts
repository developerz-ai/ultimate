// Flag parsing for the root scripts. Deliberately smaller than the CLI's parser: scripts take a
// handful of flags and must not grow a command tree — that is what `x` is for. What a script does
// not read is refused as it is parsed (`script-argv.ts`), and `--help` prints its header.

import type { KnownFlags, ScriptArgs } from './script-argv';
import { judgeArgv, refuseBoth, refuseEmpty, refuseValue, unknownFlags } from './script-argv';
import { timesOf, typedOf } from './script-typed';

export type { KnownFlags, ScriptArgs, ScriptModes } from './script-argv';
export { rerunWith, scriptNameOf, scriptPathOf, unknownFlags } from './script-argv';

/** Throws the script's refusal when any flag is undeclared, for a map parsed earlier. */
export function refuseUnknownFlags(
  flags: ReadonlyMap<string, string | boolean>,
  known: Required<Pick<KnownFlags, 'names' | 'refuse'>>,
): void {
  const unknown = unknownFlags(flags.keys(), known.names);
  if (unknown.length > 0) throw known.refuse(unknown, flags);
}

/**
 * Parse `argv`. This process's own is judged whole before anything runs: a flag, a word or a missing
 * value the script does not read is refused, with `known`'s own refusal where it has one.
 */
export function parseScriptArgs(argv: readonly string[], known?: KnownFlags): ScriptArgs {
  const typed = typedOf(argv);
  const positionals = typed.flatMap((one) => ('word' in one ? [one.word] : []));
  // The last value of a flag. What it was given before is `judgeArgv`'s to refuse.
  const flags = new Map(typed.flatMap((one) => ('word' in one ? [] : [[one.name, one.value]])));
  // `--json` is boolean in every script, so it is refused here rather than per caller.
  const json = timesOf(typed, 'json').find((one) => one.value !== true);
  if (json !== undefined) refuseValue(argv, 'json', String(json.value));
  const args: ScriptArgs = { positionals, flags, json: flags.has('json'), argv };
  judgeArgv(args, known);
  return args;
}

export const flagString = (args: ScriptArgs, name: string): string | undefined => {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : undefined;
};

/** True for a bare `--name`, false when absent — and `X_CLI_BAD_FLAG` when it was given a value. */
export const flagBool = (args: ScriptArgs, name: string): boolean => {
  const value = args.flags.get(name);
  if (typeof value === 'string') return refuseValue(args.argv, name, value);
  return value === true;
};

/**
 * A generator's two runs: `--write` writes, and `--check`, the default, may be said. Named together
 * they ask for two different runs, and either one read alone would drop the other.
 */
export const asksToWrite = (args: ScriptArgs): boolean => {
  const write = flagBool(args, 'write');
  if (flagBool(args, 'check') && write) return refuseBoth(args.argv, ['check', 'write'], 'check');
  return write;
};

/** The names in `--name a,b`, none when it is absent. One that was given and names nothing is refused. */
export const flagList = (args: ScriptArgs, name: string): readonly string[] => {
  const given = flagString(args, name);
  const parts = (given ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return given !== undefined && parts.length === 0 ? refuseEmpty(args.argv, name) : parts;
};
