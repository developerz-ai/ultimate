// The claim `qr-encode.test.ts` cannot make: what `encodeQr` draws READS. An independent reader
// (`qr-reader-fixture.ts`, sharing no code with the encoder) must recover the exact text, on a
// symbol with no layout fault, at every version and every mask the encoder may pick — versions 4-10
// at both edges: one byte past the previous version's ceiling, and exactly their own.

import { describe, expect, test } from 'bun:test';
import { encodeQr } from './qr-matrix';
import { readQr } from './qr-reader-fixture';

const VECTORS: readonly (readonly [string, number])[] = [
  ['A', 1],
  ['hello world', 1],
  ['a'.repeat(14), 1],
  ['https://dev.ai/abcd1', 2],
  ['héllo wörld €', 2],
  ['a'.repeat(26), 2],
  ['https://developerz.ai/a1b2c3', 3],
  [`https://developerz.ai/${'x'.repeat(20)}`, 3],
  ['a'.repeat(42), 3],
];

/** Payload ceilings at level M, versions 1-10 (ISO 18004 Table 7, byte mode). */
const CEILINGS = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213] as const;

/** `length` bytes of varied ASCII — a run of one letter would leave whole blocks identical. */
const filler = (length: number): string =>
  Array.from({ length }, (_, i) => String.fromCharCode(33 + ((i * 7) % 94))).join('');

/** An authenticator setup URI of the length a real issuer and address produce. */
const OTPAUTH =
  'otpauth://totp/Example:person@example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Example&algorithm=SHA1&digits=6&period=30';

describe('encodeQr output read back by an independent reader', () => {
  for (const [text, version] of VECTORS) {
    test(`${JSON.stringify(text)} reads back at version ${version}`, () => {
      const matrix = encodeQr(text);
      expect(matrix.version).toBe(version);
      const reading = readQr(matrix.modules);
      expect(reading.layoutFaults).toEqual([]);
      expect(reading.text).toBe(text);
    });
  }

  for (let version = 4; version <= 10; version++) {
    const ceiling = CEILINGS[version - 1] ?? 0;
    const previous = CEILINGS[version - 2] ?? 0;
    for (const length of [previous + 1, ceiling]) {
      test(`${length} bytes read back at version ${version}`, () => {
        const text = filler(length);
        const matrix = encodeQr(text);
        expect(matrix.version).toBe(version);
        const reading = readQr(matrix.modules);
        expect(reading.layoutFaults).toEqual([]);
        expect(reading.text).toBe(text);
      });
    }
  }

  test('an authenticator setup URI reads back', () => {
    const bytes = new TextEncoder().encode(OTPAUTH).length;
    expect(bytes).toBeGreaterThan(110);
    expect(bytes).toBeLessThanOrEqual(130);
    const reading = readQr(encodeQr(OTPAUTH).modules);
    expect(reading.layoutFaults).toEqual([]);
    expect(reading.text).toBe(OTPAUTH);
  });

  test('the masks chosen across the vectors are not all one pattern', () => {
    const masks = new Set(VECTORS.map(([text]) => readQr(encodeQr(text).modules).mask));
    expect(masks.size).toBeGreaterThan(1);
  });
});
