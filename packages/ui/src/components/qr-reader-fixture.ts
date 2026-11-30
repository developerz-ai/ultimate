// TEST-ONLY: an independent QR reader for versions 1-10, byte mode, level M — written from ISO
// 18004's layout and tables, sharing no code with `qr-encode.ts`/`qr-matrix.ts`, so a placement defect in
// the encoder cannot be mirrored here. Never exported from `index.ts`.

/** The eight published level-M format strings (ISO 18004 Table C.1), indexed by mask pattern —
 *  a table, not a BCH computation, so the reader does not share the encoder's arithmetic. */
const LEVEL_M_FORMAT: readonly number[] = [
  0b101010000010010, 0b101000100100101, 0b101111001111100, 0b101101101001011, 0b100010111111001,
  0b100000011001110, 0b100111110010111, 0b100101010100000,
];

/** Level M per version (ISO 18004 Table 9), as the table prints it: each row is
 *  `[blocks, codewords per block, data codewords per block]`, group 1 then group 2. */
const BLOCKS: ReadonlyMap<number, readonly (readonly [number, number, number])[]> = new Map([
  [1, [[1, 26, 16]]],
  [2, [[1, 44, 28]]],
  [3, [[1, 70, 44]]],
  [4, [[2, 50, 32]]],
  [5, [[2, 67, 43]]],
  [6, [[4, 43, 27]]],
  [7, [[4, 49, 31]]],
  [
    8,
    [
      [2, 60, 38],
      [2, 61, 39],
    ],
  ],
  [
    9,
    [
      [3, 58, 36],
      [2, 59, 37],
    ],
  ],
  [
    10,
    [
      [4, 69, 43],
      [1, 70, 44],
    ],
  ],
]);

/** Alignment pattern centre coordinates per version (ISO 18004 Annex E, Table E.1). */
const ALIGNMENT: ReadonlyMap<number, readonly number[]> = new Map([
  [2, [6, 18]],
  [3, [6, 22]],
  [4, [6, 26]],
  [5, [6, 30]],
  [6, [6, 34]],
  [7, [6, 22, 38]],
  [8, [6, 24, 42]],
  [9, [6, 26, 46]],
  [10, [6, 28, 50]],
]);

/** The published 18-bit version information strings (ISO 18004 Annex D, Table D.1) — a table,
 *  not the encoder's BCH(18,6) arithmetic. */
const VERSION_INFO: ReadonlyMap<number, number> = new Map([
  [7, 0x07c94],
  [8, 0x085bc],
  [9, 0x09a99],
  [10, 0x0a4d3],
]);

export interface QrReading {
  readonly version: number;
  readonly mask: number;
  readonly codewords: readonly number[];
  readonly text: string;
  /** Every place the symbol departs from the standard's fixed layout, as `what@row,col`. */
  readonly layoutFaults: readonly string[];
}

type Grid = readonly (readonly boolean[])[];

const at = (grid: Grid, row: number, col: number): boolean => grid[row]?.[col] === true;

/** Every alignment pattern centre, minus the three a finder pattern already covers. */
function alignmentCentres(size: number): (readonly [number, number])[] {
  const axis = ALIGNMENT.get((size - 17) / 4) ?? [];
  const centres: (readonly [number, number])[] = [];
  for (const row of axis) {
    for (const col of axis) {
      const nearFinder =
        (row < 9 && col < 9) || (row < 9 && col > size - 10) || (row > size - 10 && col < 9);
      if (!nearFinder) centres.push([row, col]);
    }
  }
  return centres;
}

/** The two 6x3 version information areas (ISO 18004 Figure 26), bit 0 first: the bottom-left
 *  one runs down its three rows, column by column; the top-right one is its transpose. */
export function versionCells(size: number): readonly [readonly Cell[], readonly Cell[]] {
  const bottomLeft: Cell[] = [];
  const topRight: Cell[] = [];
  for (let col = 0; col < 6; col++) {
    for (let row = size - 11; row < size - 8; row++) {
      bottomLeft.push([row, col]);
      topRight.push([col, row]);
    }
  }
  return [bottomLeft, topRight];
}

export function isFunctionModule(size: number, row: number, col: number): boolean {
  const inCorner = (r0: number, c0: number): boolean =>
    row >= r0 && row < r0 + 8 && col >= c0 && col < c0 + 8;
  if (inCorner(0, 0) || inCorner(0, size - 8) || inCorner(size - 8, 0)) return true;
  if (row === 6 || col === 6) return true;
  if (row === 8 && (col <= 8 || col >= size - 8)) return true;
  if (col === 8 && (row <= 8 || row >= size - 8)) return true;
  if (
    size >= 45 &&
    ((row < 6 && col >= size - 11 && col < size - 8) ||
      (col < 6 && row >= size - 11 && row < size - 8))
  ) {
    return true;
  }
  return alignmentCentres(size).some(([r, c]) => Math.abs(row - r) <= 2 && Math.abs(col - c) <= 2);
}

function finderFaults(grid: Grid, size: number): string[] {
  const faults: string[] = [];
  for (const [r0, c0] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ] as const) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const row = r0 + dr;
        const col = c0 + dc;
        if (row < 0 || col < 0 || row >= size || col >= size) continue;
        const ring = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = ring <= 1 || ring === 3;
        if (at(grid, row, col) !== dark) faults.push(`finder@${row},${col}`);
      }
    }
  }
  return faults;
}

function fixedFaults(grid: Grid, size: number): string[] {
  const faults = finderFaults(grid, size);
  for (let i = 8; i < size - 8; i++) {
    if (at(grid, 6, i) !== (i % 2 === 0)) faults.push(`timing@6,${i}`);
    if (at(grid, i, 6) !== (i % 2 === 0)) faults.push(`timing@${i},6`);
  }
  for (const [row, col] of alignmentCentres(size)) {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
        if (at(grid, row + dr, col + dc) !== dark) faults.push(`alignment@${row + dr},${col + dc}`);
      }
    }
  }
  if (!at(grid, size - 8, 8)) faults.push(`dark-module@${size - 8},8`);
  return [...faults, ...versionFaults(grid, size)];
}

/** Versions 7 and up carry their number twice; each copy must be the published string. */
function versionFaults(grid: Grid, size: number): string[] {
  const expected = VERSION_INFO.get((size - 17) / 4);
  if (expected === undefined) return [];
  const read = (cells: readonly Cell[]): number =>
    cells.reduce((acc, [row, col], bit) => acc | ((at(grid, row, col) ? 1 : 0) << bit), 0);
  const [bottomLeft, topRight] = versionCells(size);
  const faults: string[] = [];
  if (read(bottomLeft) !== expected) faults.push('version-info@bottom-left');
  if (read(topRight) !== expected) faults.push('version-info@top-right');
  return faults;
}

type Cell = readonly [number, number];

/** The cells of both format copies, bit 14 first; positions straight from ISO 18004 Figure 25. */
export function formatCells(size: number): readonly [readonly Cell[], readonly Cell[]] {
  const first: Cell[] = [];
  for (let col = 0; col <= 8; col++) if (col !== 6) first.push([8, col]);
  for (let row = 7; row >= 0; row--) if (row !== 6) first.push([row, 8]);
  const second: Cell[] = [];
  for (let row = size - 1; row >= size - 7; row--) second.push([row, 8]);
  for (let col = size - 8; col < size; col++) second.push([8, col]);
  return [first, second];
}

function formatCopies(grid: Grid, size: number): readonly [number, number] {
  const read = (cells: readonly Cell[]): number =>
    cells.reduce((acc, [row, col]) => (acc << 1) | (at(grid, row, col) ? 1 : 0), 0);
  const [first, second] = formatCells(size);
  return [read(first), read(second)];
}

function maskFlips(mask: number, row: number, col: number): boolean {
  const formulas: readonly ((i: number, j: number) => boolean)[] = [
    (i, j) => (i + j) % 2 === 0,
    (i) => i % 2 === 0,
    (_i, j) => j % 3 === 0,
    (i, j) => (i + j) % 3 === 0,
    (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
    (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
    (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
    (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0,
  ];
  return formulas[mask]?.(row, col) === true;
}

function readCodewords(grid: Grid, size: number, mask: number, count: number): number[] {
  const bits: number[] = [];
  // Two-column strips from the right edge; the strip that would straddle the vertical timing
  // column moves one left, so column 6 is never read and column 0 always is.
  const strips: number[] = [];
  for (let right = size - 1; right >= 1; right -= 2) strips.push(right > 6 ? right : right - 1);
  strips.forEach((right, index) => {
    const upward = index % 2 === 0;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (const col of [right, right - 1]) {
        if (isFunctionModule(size, row, col)) continue;
        bits.push(at(grid, row, col) !== maskFlips(mask, row, col) ? 1 : 0);
      }
    }
  });
  const words: number[] = [];
  for (let i = 0; i < count; i++) {
    words.push(bits.slice(i * 8, i * 8 + 8).reduce((acc, bit) => (acc << 1) | bit, 0));
  }
  return words;
}

/** Reed-Solomon syndromes over GF(256)/0x11d: all zero exactly when no codeword is corrupt. */
export function syndromesZero(codewords: readonly number[], eccCount: number): boolean {
  const exp: number[] = [];
  let x = 1;
  for (let i = 0; i < 255; i++) {
    exp.push(x);
    x = x & 0x80 ? ((x << 1) ^ 0x11d) & 0xff : x << 1;
  }
  const log = new Map<number, number>(exp.map((v, i) => [v, i]));
  const mul = (a: number, b: number): number =>
    a === 0 || b === 0 ? 0 : (exp[((log.get(a) ?? 0) + (log.get(b) ?? 0)) % 255] ?? 0);
  for (let k = 0; k < eccCount; k++) {
    let s = 0;
    for (const word of codewords) s = mul(s, exp[k] ?? 1) ^ word;
    if (s !== 0) return false;
  }
  return true;
}

/** Undoes the interleave: codeword `i` of every block in turn (a short block simply has no
 *  last data codeword), data first, then error correction — ISO 18004 §7.6. */
export function deinterleave(stream: readonly number[], version: number): number[][] {
  const shape = (BLOCKS.get(version) ?? []).flatMap(([count, total, data]) =>
    Array.from({ length: count }, () => ({ total, data })),
  );
  const blocks = shape.map(() => [] as number[]);
  let next = 0;
  const maxData = Math.max(0, ...shape.map((b) => b.data));
  for (let i = 0; i < maxData; i++) {
    shape.forEach((b, index) => {
      if (i < b.data) blocks[index]?.push(stream[next++] ?? 0);
    });
  }
  const eccCount = (shape[0]?.total ?? 0) - (shape[0]?.data ?? 0);
  for (let i = 0; i < eccCount; i++) {
    for (const block of blocks) block.push(stream[next++] ?? 0);
  }
  return blocks;
}

/** Reads `grid` as a QR symbol. Never throws: a symbol that does not read is `text: ''` plus
 *  whatever faults explain why. */
export function readQr(grid: Grid): QrReading {
  const size = grid.length;
  const version = (size - 17) / 4;
  const faults = fixedFaults(grid, size);
  const [first, second] = formatCopies(grid, size);
  if (first !== second) faults.push('format-copies-differ');
  const mask = LEVEL_M_FORMAT.indexOf(first);
  if (mask < 0) faults.push('format-not-level-m');
  const groups = BLOCKS.get(version) ?? [];
  const total = groups.reduce((sum, [count, perBlock]) => sum + count * perBlock, 0);
  const codewords = mask < 0 ? [] : readCodewords(grid, size, mask, total);
  const blocks = deinterleave(codewords, version);
  const dataCounts = groups.flatMap(([count, , data]) => Array<number>(count).fill(data));
  const eccCount = (groups[0]?.[1] ?? 0) - (groups[0]?.[2] ?? 0);
  if (codewords.length === 0 || !blocks.every((block) => syndromesZero(block, eccCount))) {
    return { version, mask, codewords, text: '', layoutFaults: [...faults, 'reed-solomon'] };
  }
  const bits = blocks
    .flatMap((block, index) => block.slice(0, dataCounts[index] ?? 0))
    .flatMap((word) => Array.from({ length: 8 }, (_, i) => (word >>> (7 - i)) & 1));
  const field = (start: number, length: number): number =>
    bits.slice(start, start + length).reduce((acc, bit) => (acc << 1) | bit, 0);
  if (field(0, 4) !== 0b0100) return { version, mask, codewords, text: '', layoutFaults: faults };
  // Byte mode's character count is 8 bits through version 9 and 16 from version 10 (Table 3).
  const countBits = version <= 9 ? 8 : 16;
  const length = field(4, countBits);
  const bytes = Uint8Array.from({ length }, (_, i) => field(4 + countBits + i * 8, 8));
  return { version, mask, codewords, text: new TextDecoder().decode(bytes), layoutFaults: faults };
}
