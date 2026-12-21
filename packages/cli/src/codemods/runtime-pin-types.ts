// The `@types/bun` pin in a package.json, judged against the exact version `x new` writes (#1814):
// an exact pin or a plain range below it is carried to it, as text, the rest of the manifest the
// author's to the byte; a floating spelling is listed, never written; a protocol is left alone.

import { BUN_TYPES_VERSION } from '../templates/scaffold-repo';
import type { BunManual } from '../upgrade-bun-floor';

const TYPES = /("@types\/bun"\s*:\s*")([^"]*)(")/g;
/** One comparator over one exact version: the spellings older scaffolds wrote. */
const PLAIN = /^(?:\^|~|>=)?\s*(\d+\.\d+\.\d+)$/;
/** A dist-tag or wildcard: it typechecks against whatever was published the day of the install. */
const FLOATING = /^(?:latest|next|\*|x|)$/;

const isBelow = (version: string, target: string): boolean => {
  const held = version.split('.').map(Number);
  const wanted = target.split('.').map(Number);
  for (let at = 0; at < wanted.length; at += 1) {
    const left = held[at] ?? 0;
    const right = wanted[at] ?? 0;
    if (left !== right) return left < right;
  }
  return false;
};

const lineAt = (text: string, offset: number): number => text.slice(0, offset).split('\n').length;

/** `source` with every `@types/bun` below the scaffold's carried to it, and what only the app moves. */
export function carryBunTypes(
  path: string,
  source: string,
): { readonly text: string; readonly manual: readonly BunManual[] } {
  const manual: BunManual[] = [];
  const text = source.replace(
    TYPES,
    (whole, head: string, value: string, tail: string, offset: number) => {
      const version = PLAIN.exec(value.trim())?.[1];
      if (version !== undefined) {
        return isBelow(version, BUN_TYPES_VERSION) ? `${head}${BUN_TYPES_VERSION}${tail}` : whole;
      }
      // Listed, and the scaffold's line still returned: the diff the report carries shows it.
      if (FLOATING.test(value.trim())) {
        manual.push({
          path,
          line: lineAt(source, offset),
          text: `"@types/bun": "${value}"`,
          why: `@types/bun ${value || '(empty)'} floats: x new pins it exactly, at ${BUN_TYPES_VERSION}`,
        });
        return `${head}${BUN_TYPES_VERSION}${tail}`;
      }
      // `workspace:`, `catalog:`, `npm:` and a git URL resolve elsewhere: theirs to move.
      return whole;
    },
  );
  return { text, manual };
}
