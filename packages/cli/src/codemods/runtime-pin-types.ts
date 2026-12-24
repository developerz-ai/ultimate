// The `@types/bun` pin in a package.json, judged against the exact version `x new` writes (#1814):
// an exact pin or a plain range below it is carried to it, as text, the rest of the manifest the
// author's to the byte; a floating spelling is listed, never written; a protocol is left alone.

import { BUN_TYPES_VERSION } from '../templates/scaffold-repo';
import type { BunManual } from '../upgrade-bun-floor';
import { isBelow } from '../upgrade-bun-order';

/** The dependency blocks a pin is read in: never `overrides` or `resolutions`, the app's own say. */
const BLOCK =
  /("(?:dependencies|devDependencies|optionalDependencies|peerDependencies)"\s*:\s*\{)([^}]*)\}/g;
const TYPES = /("@types\/bun"\s*:\s*")([^"]*)(")/g;
/** One comparator over one exact version: the spellings older scaffolds wrote. */
const PLAIN = /^(?:\^|~|>=)?\s*(\d+\.\d+\.\d+)$/;
/** A dist-tag or wildcard: it typechecks against whatever was published the day of the install. */
const FLOATING = /^(?:latest|next|\*|x|)$/;

const lineAt = (text: string, offset: number): number => text.slice(0, offset).split('\n').length;

/** `source` with every `@types/bun` below the scaffold's carried to it, and what only the app moves. */
export function carryBunTypes(
  path: string,
  source: string,
): { readonly text: string; readonly manual: readonly BunManual[] } {
  const manual: BunManual[] = [];
  const entry =
    (at: number) =>
    (whole: string, head: string, value: string, tail: string, offset: number): string => {
      const version = PLAIN.exec(value.trim())?.[1];
      if (version !== undefined) {
        return isBelow(version, BUN_TYPES_VERSION) ? `${head}${BUN_TYPES_VERSION}${tail}` : whole;
      }
      // Listed, and the scaffold's line still returned: the diff the report carries shows it.
      if (FLOATING.test(value.trim())) {
        manual.push({
          path,
          line: lineAt(source, at + offset),
          text: `"@types/bun": "${value}"`,
          why: `@types/bun ${value || '(empty)'} floats: x new pins it exactly, at ${BUN_TYPES_VERSION}`,
        });
        return `${head}${BUN_TYPES_VERSION}${tail}`;
      }
      // `workspace:`, `catalog:`, `npm:` and a git URL resolve elsewhere: theirs to move.
      return whole;
    };
  const text = source.replace(
    BLOCK,
    (_whole, open: string, body: string, offset: number) =>
      `${open}${body.replace(TYPES, entry(offset + open.length))}}`,
  );
  return { text, manual };
}
