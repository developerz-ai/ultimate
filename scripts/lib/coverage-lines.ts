// What `scripts/coverage-gate.ts` prints under its verdict: a line per unit, slowest first, which is
// the line to read when a shard is the slow one and the split needs moving.

import type { PartDocument } from './coverage-parts';
import { PARTS_DIR, partFile, partName } from './coverage-parts';
import type { CoverageReading } from './coverage-reading';

/** Each reading, then each part measured here and judged by `--merge`: its time, and no verdict. */
export const readingLines = (
  readings: readonly CoverageReading[],
  parts: readonly PartDocument[],
): readonly string[] => [
  ...[...readings]
    .sort((a, b) => (b.seconds ?? 0) - (a.seconds ?? 0))
    .map(
      (one) =>
        `  ${String(one.seconds ?? 0).padStart(6)}s  ${one.pkg}  ${one.lines}% / ${one.funcs}%${(one.workers ?? 1) > 1 ? `  (${String(one.workers)} workers)` : ''}`,
    ),
  ...parts
    .filter((doc) => !readings.some((reading) => reading.pkg === doc.unit))
    .map(
      (doc) =>
        `  ${String(doc.seconds).padStart(6)}s  ${partName(doc)}  (${String(doc.workers)} workers) — judged by --merge, written to ${PARTS_DIR}/${partFile(doc)}`,
    ),
];
