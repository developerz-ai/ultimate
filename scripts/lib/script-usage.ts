// What a root script takes, read off its own source: the flags its code reads, whether it reads
// words, and its header, which is its help. Read rather than declared: a list beside the reads is a
// second source that drifts, and a script without one used to drop a flag it did not know and
// answer ok. Pure: `args.ts` does the reading and the refusing.

import { nearestName } from '../../packages/core/src/nearest-name';
import { stripComments } from '../../packages/core/src/source-mask';
import { replaceUrlUserinfo } from '../../packages/core/src/url-userinfo';

/** Every flag is a switch or takes a value: there is no third kind, and nothing to be unsure of. */
export type FlagKind = 'value' | 'boolean';

export interface FlagRead {
  readonly name: string;
  readonly kind: FlagKind;
}

export interface ScriptUsage {
  /** Sorted by name; `--json` is every script's, and never listed. */
  readonly flags: readonly FlagRead[];
  /** The script reads its positionals. */
  readonly words: boolean;
  /** It reads `args.argv` itself, so a flag it takes several times loses none. */
  readonly raw: boolean;
}

/**
 * A word that is one shell word as written, the only kind a refusal repeats. A `~` after a letter or
 * a digit is a git revision's (`HEAD~1`); anywhere else a shell may read a home directory in it.
 */
export const INERT = /^(?:[\w./:@,=+-]|(?<=\w)~)+$/;

/** A URL with a user or a password in it. No script takes a credential in another form. */
const holdsUser = (word: string): boolean => replaceUrlUserinfo(word, () => '') !== word;

/** Whether a refusal may repeat `word`, in what it says and in the command it hands back. */
export const repeatable = (word: string): boolean => INERT.test(word) && !holdsUser(word);

/** `word` as a refusal shows it: itself, or what it is. */
export const shown = (word: string, prefix = ''): string => {
  if (repeatable(word)) return `${prefix}${word}`;
  return holdsUser(word)
    ? 'a URL with a user or a password in it'
    : 'a word that is not one shell word';
};

const READER = /\bflag(String|List|Bool)\(\s*(?:[^,()]|\([^()]*\))*,\s*'([a-z][\w-]*)'/g;
const RAW_READ = /\bflags\s*\.(get|has)\(\s*'([a-z][\w-]*)',?\s*\)(\s*===\s*true\b)?/g;

/**
 * The flags `source` reads off the map itself. No script may (`script-flags.test.ts`): the readers of
 * `args.ts` say which kind a flag is. One that does is read by its shape until then: what is asked
 * with `has` or held against `true` is a switch.
 */
export function rawReads(source: string): ReadonlyMap<string, FlagKind> {
  const kinds = new Map<string, FlagKind>();
  for (const [, how, name = '', isTrue] of stripComments(source).matchAll(RAW_READ)) {
    const valued = kinds.get(name) === 'value' || (how === 'get' && isTrue === undefined);
    if (name !== 'json') kinds.set(name, valued ? 'value' : 'boolean');
  }
  return kinds;
}

/** The flags `source` reads by name, and whether it reads words. Comments are prose. */
export function usageOf(source: string): ScriptUsage {
  const code = stripComments(source);
  const kinds = new Map(rawReads(source));
  for (const match of code.matchAll(READER))
    kinds.set(match[2] ?? '', match[1] === 'Bool' ? 'boolean' : 'value');
  // `args.ts`'s one reader of a pair: `--write`, and the `--check` that is the default.
  if (/\basksToWrite\(/.test(code))
    for (const name of ['check', 'write']) kinds.set(name, 'boolean');
  kinds.delete('json');
  const flags = [...kinds].map(([name, kind]) => ({ name, kind }));
  return {
    flags: flags.sort((a, b) => (a.name < b.name ? -1 : 1)),
    words: /\bpositionals\b/.test(code),
    // Handed to `rerunWith` it is only written out again: the command of a `fix:`.
    raw: /\bargs\.argv\b/.test(code.replaceAll(/\brerunWith\(\s*args\.argv\b/g, '')),
  };
}

/** `--write, --base <value>`: how a refusal and the help list what a script takes. */
export const spelledFlags = (flags: readonly FlagRead[]): string =>
  flags.map(({ name, kind }) => `--${name}${kind === 'value' ? ' <value>' : ''}`).join(', ');

export interface Misuse {
  readonly cause: string;
  /** The flag that was most likely meant: what the corrected command says instead. */
  readonly rename?: { readonly from: string; readonly to: string };
}

/** Two edits, not the default three: `--no-write` is three from `--write`, and its opposite. */
const TYPO_EDITS = 2;

/** The first thing on the command line that nothing would have read, or none. */
export function misuseOf(
  usage: ScriptUsage,
  given: {
    readonly flags: ReadonlyMap<string, string | boolean>;
    readonly positionals: readonly string[];
  },
): Misuse | undefined {
  const takes =
    usage.flags.length === 0 ? 'it takes --json alone' : `it takes ${spelledFlags(usage.flags)}`;
  const names = usage.flags.map((flag) => flag.name);
  for (const name of given.flags.keys()) {
    if (name === 'json' || names.includes(name)) continue;
    const nearest = nearestName(name, names, TYPO_EDITS);
    // `--nowrite`, `--pin`: something put before a name is another wish, often the opposite one.
    const other = nearest !== undefined && (name.endsWith(nearest) || nearest.endsWith(name));
    const near = other ? undefined : nearest;
    return {
      cause: `${shown(name, '--')} is a flag this script does not read, and ignoring it would answer for a run nobody asked for — ${takes}`,
      ...(near === undefined ? {} : { rename: { from: name, to: near } }),
    };
  }
  for (const { name, kind } of usage.flags) {
    const value = given.flags.get(name);
    if (kind !== 'value' || (value !== true && value !== '')) continue;
    return {
      cause: `--${name} takes a value and got none — read as absent, the run would cover something else than what was asked`,
    };
  }
  const [word] = given.positionals;
  if (word === undefined || usage.words) return undefined;
  return {
    cause: `${shown(word)} is a word this script does not read: it would cover what it always covers, whatever was named — ${takes}`,
  };
}

/** The header comment, one entry a line, its `//` cut: from the first line after the shebang. */
export function headerText(source: string): readonly string[] {
  const lines = source.split('\n');
  let at = 0;
  while (at < lines.length && (lines[at]?.startsWith('#!') || lines[at]?.trim() === '')) at += 1;
  const text: string[] = [];
  for (; lines[at]?.startsWith('//'); at += 1)
    text.push((lines[at] ?? '').replace(/^\/\/ ?/, '').trimEnd());
  return text;
}

/** The first sentence of the header's first paragraph, joined across its lines. */
export function headerSentence(source: string): string | undefined {
  const text = headerText(source);
  const blank = text.findIndex((line) => line.trim() === '');
  const joined = (blank === -1 ? text : text.slice(0, blank)).map((line) => line.trim()).join(' ');
  if (joined === '') return undefined;
  const end = joined.search(/[.!?](\s|$)/);
  return end === -1 ? joined : joined.slice(0, end + 1);
}
