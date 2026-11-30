// Two vectors, per the original issue's own criterion — a short known-good string, and a
// production-length short URL of the shape an app actually mints. A version-1-only encoder
// passes the first and throws on the second; this file exists so that regression is caught here
// rather than on a real page.

import { describe, expect, test } from 'bun:test';
import { UI_ERROR_CODES } from '../errors';
import { blocksOf } from './qr-blocks';
import { buildCodewords, payloadCapacityBytes } from './qr-encode';
import { encodeQr, type QrMatrix, quietZoneOf, versionInfoBits } from './qr-matrix';

/** Every module in a finder pattern's core 3x3, at every one of the three corners, plus the
 *  single fixed dark module — the fastest structural check that placement ran at all. */
function darkCount(matrix: QrMatrix): number {
  return matrix.modules.reduce((sum, row) => sum + row.filter(Boolean).length, 0);
}

describe('encodeQr', () => {
  test('a short known-good string encodes at version 1', () => {
    const matrix = encodeQr('HELLO WORLD');
    expect(matrix.version).toBe(1);
    expect(matrix.size).toBe(21);
    expect(matrix.modules).toHaveLength(21);
    expect(matrix.modules.every((row) => row.length === 21)).toBe(true);
    // Every finder pattern's center module (the darkest point of its concentric-square core) is
    // dark — the three corners a scanner locks onto first.
    for (const [row, col] of [
      [3, 3],
      [3, matrix.size - 4],
      [matrix.size - 4, 3],
    ] as const) {
      expect(matrix.modules[row]?.[col]).toBe(true);
    }
    expect(darkCount(matrix)).toBeGreaterThan(0);
  });

  test('a full-length short URL of the shape an app mints needs version 2 or 3', () => {
    const url = 'https://developerz.ai/a1b2c3';
    expect(url.length).toBeGreaterThanOrEqual(25);
    expect(url.length).toBeLessThanOrEqual(30);

    const matrix = encodeQr(url);
    // A version-1-only encoder throws here — version 1's byte-mode capacity at level M is 14
    // bytes, twelve short of this vector. This is the assertion that catches that regression.
    expect(matrix.version).toBeGreaterThanOrEqual(2);
    expect(matrix.version).toBeLessThanOrEqual(3);
    expect(matrix.size).toBe(4 * matrix.version + 17);
    expect(matrix.modules).toHaveLength(matrix.size);
  });

  test("a payload past version 10's ceiling is refused, not truncated", () => {
    const tooLong = 'a'.repeat(214);
    expect(() => encodeQr(tooLong)).toThrow();
    try {
      encodeQr(tooLong);
    } catch (error) {
      expect(error).toBeUltimateError(UI_ERROR_CODES.qrCapacity);
      expect((error as { code: string }).code).toBe('X_UI_QR_CAPACITY');
      expect((error as { cause: string }).cause).toContain('214 bytes');
      expect((error as { cause: string }).cause).toContain('213-byte ceiling');
    }
  });

  test('the ceilings are ISO 18004 level M byte mode, and a value exactly at one still fits', () => {
    const ceilings = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
    expect(ceilings.map((_, i) => payloadCapacityBytes(i + 1))).toEqual(ceilings);
    ceilings.forEach((ceiling, i) => {
      expect(encodeQr('a'.repeat(ceiling)).version).toBe(i + 1);
      if (i + 2 <= ceilings.length) expect(encodeQr('a'.repeat(ceiling + 1)).version).toBe(i + 2);
    });
    expect(() => encodeQr('a'.repeat(214))).toThrow();
  });

  test('a payload splits into the level M blocks of ISO 18004 Table 9', () => {
    // Version 10: four blocks of 43 data codewords, then one of 44, each with 26 EC codewords.
    expect(blocksOf(10).map((b) => b.data)).toEqual([43, 43, 43, 43, 44]);
    expect(blocksOf(10).every((b) => b.ecc === 26)).toBe(true);
    const totals = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
    totals.forEach((total, i) => {
      expect(buildCodewords(new Uint8Array(1), i + 1)).toHaveLength(total);
    });
  });

  test('version information is BCH(18,6) over the version number (ISO 18004 Table D.1)', () => {
    expect(versionInfoBits(7)).toBe(0x07c94);
    expect(versionInfoBits(8)).toBe(0x085bc);
    expect(versionInfoBits(9)).toBe(0x09a99);
    expect(versionInfoBits(10)).toBe(0x0a4d3);
  });

  test('a version 7 symbol carries 0x07C94 in both of its version information areas', () => {
    const matrix = encodeQr('a'.repeat(110));
    expect(matrix.version).toBe(7);
    const size = matrix.size;
    let bottomLeft = 0;
    let topRight = 0;
    for (let bit = 0; bit < 18; bit++) {
      const near = size - 11 + (bit % 3);
      const far = Math.floor(bit / 3);
      if (matrix.modules[near]?.[far] === true) bottomLeft |= 1 << bit;
      if (matrix.modules[far]?.[near] === true) topRight |= 1 << bit;
    }
    expect(bottomLeft).toBe(0x07c94);
    expect(topRight).toBe(0x07c94);
  });

  test('the same text encodes identically every time — no clock, no randomness', () => {
    const a = encodeQr('https://developerz.ai/abcdef');
    const b = encodeQr('https://developerz.ai/abcdef');
    expect(a.modules).toEqual(b.modules);
  });
});

describe('quietZoneOf', () => {
  test('a whole non-negative count is kept; anything else is the default four', () => {
    expect(quietZoneOf(undefined)).toBe(4);
    expect(quietZoneOf(0)).toBe(0);
    expect(quietZoneOf(2)).toBe(2);
    expect(quietZoneOf(Number.NaN)).toBe(4);
    expect(quietZoneOf(-1)).toBe(4);
    expect(quietZoneOf(1.5)).toBe(4);
    expect(quietZoneOf(Number.POSITIVE_INFINITY)).toBe(4);
  });
});
