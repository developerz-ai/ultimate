// The Reed-Solomon block structure of a QR symbol at error-correction level M, versions 1-10
// (ISO 18004 Table 9), and the interleave that spreads every block across the symbol.
//
// Versions 1-3 are one block; from version 4 the data codewords split into several, each gets its
// own error-correction codewords, and the stream takes codeword `i` of every block in turn, so a
// smudge on the paper costs each block a little instead of one block everything.

/** One row of Table 9 at level M: `count` blocks of `data` data codewords each. A version has
 *  one group, or two where the second group's blocks hold one data codeword more. */
interface BlockGroup {
  readonly count: number;
  readonly data: number;
}

interface LevelMRow {
  /** Error-correction codewords per block, the same for every block of the version. */
  readonly ecc: number;
  readonly groups: readonly BlockGroup[];
}

/** Indexed by `version - 1`. Each total (`ecc * blocks + data`) is the version's codeword count:
 *  26, 44, 70, 100, 134, 172, 196, 242, 292, 346. */
const LEVEL_M: readonly LevelMRow[] = [
  { ecc: 10, groups: [{ count: 1, data: 16 }] },
  { ecc: 16, groups: [{ count: 1, data: 28 }] },
  { ecc: 26, groups: [{ count: 1, data: 44 }] },
  { ecc: 18, groups: [{ count: 2, data: 32 }] },
  { ecc: 24, groups: [{ count: 2, data: 43 }] },
  { ecc: 16, groups: [{ count: 4, data: 27 }] },
  { ecc: 18, groups: [{ count: 4, data: 31 }] },
  {
    ecc: 22,
    groups: [
      { count: 2, data: 38 },
      { count: 2, data: 39 },
    ],
  },
  {
    ecc: 22,
    groups: [
      { count: 3, data: 36 },
      { count: 2, data: 37 },
    ],
  },
  {
    ecc: 26,
    groups: [
      { count: 4, data: 43 },
      { count: 1, data: 44 },
    ],
  },
];

/** The largest version the table above covers. */
export const MAX_VERSION = LEVEL_M.length;

export interface Block {
  /** Data codewords in this block. */
  readonly data: number;
  /** Error-correction codewords this block carries. */
  readonly ecc: number;
}

/** Every block of `version`, group 1 first — the order the interleave visits them in. */
export function blocksOf(version: number): Block[] {
  const row = LEVEL_M[version - 1];
  if (row === undefined) return [];
  return row.groups.flatMap((group) =>
    Array.from({ length: group.count }, () => ({ data: group.data, ecc: row.ecc })),
  );
}

/** Data codewords `version` holds across all its blocks. */
export function dataCodewords(version: number): number {
  return blocksOf(version).reduce((sum, block) => sum + block.data, 0);
}

/** Codeword `i` of every block in turn, then `i + 1`; a shorter block is simply skipped once it
 *  runs out (ISO 18004 §7.6). Called once for the data halves and once for the EC halves. */
export function interleave(blocks: readonly (readonly number[])[]): number[] {
  const out: number[] = [];
  const longest = Math.max(0, ...blocks.map((block) => block.length));
  for (let i = 0; i < longest; i++) {
    for (const block of blocks) {
      const word = block[i];
      if (word !== undefined) out.push(word);
    }
  }
  return out;
}
