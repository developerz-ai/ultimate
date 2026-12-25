// Flag parsing for the root scripts. Deliberately smaller than the CLI's parser: scripts take a
// handful of flags and must not grow a command tree — that is what `x` is for. What a script does
// not read is refused as it is parsed (`script-argv.ts`), and `--help` prints its header.

import type { GivenTwice, KnownFlags, ScriptArgs } from './script-argv';
import { judgeArgv, refuseBoth, refuseValue, unknownFlags } from './script-argv';

export type { KnownFlags, ScriptArgs } from './script-argv';
export { scriptNameOf, scriptPathOf, unknownFlags } from './script-argv';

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
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  let twice: GivenTwice | undefined;
  const set = (name: string, last: string | boolean): void => {
    const first = flags.get(name);
    if (typeof first === 'string' && first !== last) twice ??= { name, first, last };
    flags.set(name, last);
  };
  let index = 0;
  while (index < argv.length) {
    const token = argv[index] ?? '';
    index += 1;
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf('=');
    if (eq !== -1) {
      set(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    const next = argv[index];
    if (next !== undefined && !next.startsWith('--')) {
      set(body, next);
      index += 1;
      continue;
    }
    set(body, true);
  }
  // `--json` is boolean in every script, so it is refused here rather than per caller.
  const json = flags.get('json');
  if (typeof json === 'string') refuseValue(argv, 'json', json);
  const args: ScriptArgs = { positionals, flags, json: json === true, argv };
  judgeArgv(args, known, twice);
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
  if (flagBool(args, 'check') && write) return refuseBoth(args.argv, 'check', 'write');
  return write;
};

export const flagList = (args: ScriptArgs, name: string): readonly string[] =>
  (flagString(args, name) ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
