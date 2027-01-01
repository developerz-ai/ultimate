// The module a relative import most likely meant: the same name one directory up or down, or a name
// a typo away beside it. `X_APP_IMPORT_UNRESOLVED` said only that no file resolves, and the file it
// was looking for lay next to it.

// why: a synchronous listing, while a failure is being reported; Bun ships no path helpers.
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { nearestName } from '@ultimat3/core';
import { posixRelative } from './posix-path';

/** What an import leaves off. */
const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST = /\.test\.[cm]?[jt]sx?$/;
const INDEX = ['index.ts', 'index.tsx'] as const;
/** A typo is one letter in a short name, two in a long one: `roles` and `rates` are two words. */
const editsFor = (name: string): number => (name.length < 6 ? 1 : 2);

/** What a relative import can name in `dir`, as it would name it. */
function modulesIn(dir: string): readonly string[] {
  try {
    return (
      readdirSync(dir, { withFileTypes: true })
        .filter((entry) =>
          entry.isDirectory()
            ? INDEX.some((index) => existsSync(join(dir, entry.name, index)))
            : !TEST.test(entry.name) && !entry.name.startsWith('.'),
        )
        // A folder's name is all of it: `./widgets` never reaches `widgets.js/index.ts`.
        .map((entry) => (entry.isDirectory() ? entry.name : entry.name.replace(SCRIPT, '')))
        .sort()
    );
  } catch {
    // No such directory, or one that cannot be read: nothing to suggest from it.
    return [];
  }
}

const asWritten = (from: string, to: string): string => {
  const path = posixRelative(from, to);
  // A folder may start with a dot itself: `.generated/rates` names a package.
  return path.startsWith('../') ? path : `./${path}`;
};

/**
 * The specifier to write instead of `specifier` in `referrer`, or `undefined` when nothing near is
 * close: a wrong lead is worse than none. A relative import only; a package's name is `bun add`'s.
 */
export function nearestModule(specifier: string, referrer: string): string | undefined {
  if (!/^\.\.?\//.test(specifier)) return undefined;
  const from = dirname(referrer);
  const wanted = resolve(from, specifier);
  const name = basename(wanted).replace(SCRIPT, '');
  // The file that imports, by each path that reaches it: `rates/index.ts` is `rates` too.
  const self = join(from, basename(referrer).replace(SCRIPT, ''));
  const selves = basename(self) === 'index' ? [self, from] : [self];
  const others = (dir: string): readonly string[] =>
    modulesIn(dir).filter((one) => !selves.includes(join(dir, one)));
  // The very path one directory nearer or further than it was written: `../entity` for `./entity`.
  // Past that it is another slice's file of the same name. Its folders with it: `./billing/policy` is
  // no other slice's `policy`.
  const up = /^(?:\.\.?\/)+/.exec(specifier)?.[0] ?? '';
  const folders = dirname(specifier.slice(up.length));
  const depth = up.split('../').length - 1;
  for (const level of [depth - 1, depth + 1]) {
    if (level < 0) continue;
    const at = join(from, '../'.repeat(level), folders);
    if (others(at).includes(name)) return asWritten(from, join(at, name));
  }
  const beside = nearestName(name, others(dirname(wanted)), editsFor(name));
  return beside === undefined ? undefined : asWritten(from, join(dirname(wanted), beside));
}
