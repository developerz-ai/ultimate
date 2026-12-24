// The other half of `scaffold-typecheck-shapes.contract.test.ts`: every second `x new --shape`, in a
// file of its own so that two workers share the longest compile of the suite.
// slow: one real tsc over a whole scaffold per shape, one at a time (eight at once ran a 16 GB runner out of memory).

import { describe, expect, test } from 'bun:test';
import {
  compileScaffoldPart,
  SCAFFOLD_PARTS,
  staleOf,
  surplusOf,
} from './scaffold-typecheck-parts-fixture';

const compiled = await compileScaffoldPart('shapesMore');

describe('contract · generated code compiles', () => {
  test('no scaffold has a diagnostic outside KNOWN_GAPS', () => {
    expect(surplusOf(compiled)).toBe('');
  });

  test('every pinned gap still reproduces, in the variant that pinned it', () => {
    expect(staleOf(compiled)).toBe('');
  });

  test('every scaffold of the part is compiled', () => {
    expect(compiled.map(({ variant }) => variant.name)).toEqual([...SCAFFOLD_PARTS.shapesMore]);
    for (const { report } of compiled) expect(report.fileCount).toBeGreaterThan(50);
  });

  test('the sandbox is removed once the gate has run', () => {
    for (const { report } of compiled) expect(Bun.file(`${report.dir}/app.config.ts`).size).toBe(0);
  });
});
