// What each ignore file keeps out of an image, as `docker build` itself answered (29.10.2, BuildKit,
// `COPY . /` exported to a directory): the paths left IN are the measurement, never this reader's word.

import { describe, expect, test } from 'bun:test';
import { imageRules } from './guard-dockerignore-rules';

const FILES = [
  'apps/web/a.test.ts',
  'apps/web/b.test.tsx',
  'apps/web/page.ts',
  'pkg/d.test.ts',
  'pkg/keep.test.ts',
  'x.test.ts',
] as const;
const [A, B, PAGE, D, KEEP, X] = FILES;

const MEASURED: readonly (readonly [string, readonly string[]])[] = [
  ['', FILES],
  // No braces in Docker's patterns: this names one file, called `x.test.{ts,tsx}`.
  ['**/*.test.{ts,tsx}\n', FILES],
  ['**/*.test.ts\n**/*.test.tsx\n', [PAGE]],
  ['**/*.test.ts\r\n', [B, PAGE]],
  ['**/*.test.*\n', [PAGE]],
  ['**/*.test.ts?\n', [A, PAGE, D, KEEP, X]],
  ['**/*.test.[jt]s\n', [B, PAGE]],
  ['apps/web/[^a]*.ts\n', [A, B, D, KEEP, X]],
  ['apps/web/[!a]*.ts\n', [B, PAGE, D, KEEP, X]],
  ['apps/web/[\\]b].test.tsx\n', [A, PAGE, D, KEEP, X]],
  ['x\\.test\\.ts\n', [A, B, PAGE, D, KEEP]],
  ['x+test.ts\n**/*.TEST.ts\n', FILES],
  ['*.test.ts\n', [A, B, PAGE, D, KEEP]],
  ['*/*.test.ts\n', [A, B, PAGE, X]],
  ['/**/*.test.ts\n', [B, PAGE]],
  ['**/**/*.test.ts/\n', [B, PAGE]],
  ['apps/**/*.test.ts\n', [B, PAGE, D, KEEP, X]],
  // `**` not followed by a slash: a suffix when it leads, else a folder boundary.
  ['**.test.ts\n', [B, PAGE]],
  ['**test**\n', FILES],
  ['apps**\n', [D, KEEP, X]],
  ['**/web\n', [D, KEEP, X]],
  ['./apps\n', [D, KEEP, X]],
  ['apps/../pkg\n', [A, B, PAGE, X]],
  ['/apps/web/\n!apps/web/page.ts\n', [PAGE, D, KEEP, X]],
  ['**\n!**/page.ts\n', [PAGE]],
  ['*\n!apps\n', [A, B, PAGE]],
  // A folder let back in counts for its files only where the folder itself was left out.
  ['**/*.test.ts\n!pkg/\n', [B, PAGE]],
  ['*\n!apps\n**/*.test.ts\n!apps/web\n', [B, PAGE]],
  ['**/*.test.ts\n!apps/**\n', [A, B, PAGE]],
  ['**/*.test.ts\n! pkg/keep.test.ts\n', [B, PAGE, KEEP]],
  ['!x.test.ts\n**/x.test.ts\n', [A, B, PAGE, D, KEEP]],
  ['# c\n#x.test.ts\n', FILES],
];

describe('unit · an ignore file, read as Docker reads it', () => {
  test.each(MEASURED)('%j', (text, inTheImage) => {
    const letInBy = imageRules(text);
    const kept: readonly string[] = FILES.filter((path) => letInBy(path) !== undefined);
    expect(kept).toEqual(inTheImage);
  });

  // Docker answers `syntax error in pattern` and builds no image: its error to state, not a crash here.
  test('a pattern Docker refuses keeps nothing out, and never throws', () => {
    for (const refused of ['[z-a].test.ts', '[\\].test.ts', 'x[.test.ts', 'x[]', '\\']) {
      const letInBy = imageRules(`${refused}\n`);
      expect([refused, FILES.filter((path) => letInBy(path) === undefined)]).toEqual([refused, []]);
    }
  });

  test('says which line let a file back in, and nothing for one no line names', () => {
    const letInBy = imageRules('**/*.test.ts\n!apps/**\n');
    expect([letInBy(A), letInBy(X), letInBy('README.md')]).toEqual(['!apps/**', undefined, '']);
  });
});
