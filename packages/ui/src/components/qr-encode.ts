// The data half of a pure-TypeScript QR encoder — byte mode, error-correction level M, no
// dependency: the framework's own docs use a sparkline pulling in a charting library as the
// cautionary example (see `BarChart.tsx`), and a QR library would be the same mistake for a
// component that draws one short URL. `qr-matrix.ts` is the placement half.
//
// SUPPORTED VERSION RANGE: 1 through 10 (21x21 through 57x57 modules), byte mode, EC level M.
// Version 10's byte-mode capacity at level M is 213 bytes: a short URL (25-30 bytes) still lands
// in versions 2-3, and an authenticator setup URI (`otpauth://totp/...`, roughly 110-130 bytes)
// fits in version 7 or 8. A longer payload throws `X_UI_QR_CAPACITY` naming the byte count and
// the version-10 ceiling, rather than silently truncating a value nobody could then scan.
//
// Stopping at 10 is what keeps the tables short and one field fixed: version 10 is the first to
// widen byte mode's character count to 16 bits and the last whose level M rows fit a page. The
// parts versions 4-10 add over 1-3 each live in one place: several Reed-Solomon blocks and their
// interleave (`qr-blocks.ts`), up to six alignment patterns (`ALIGNMENT_POSITIONS` below) and,
// from version 7, the two 18-bit version-information areas (`qr-matrix.ts`).

import { qrCapacityError } from '../errors';
import { blocksOf, dataCodewords, interleave, MAX_VERSION } from './qr-blocks';

/** The one error correction level this module implements — the format-info field for level M. */
export const EC_LEVEL_M_INDICATOR = 0b00;

/** Alignment pattern center coordinates along one axis, indexed by `version - 1` (ISO 18004
 *  Table E.1); the full set of centers is every pair from this list, MINUS the three corners
 *  that overlap a finder pattern. Version 1 has no alignment pattern at all. */
export const ALIGNMENT_POSITIONS: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

const MODE_BYTE = 0b0100;

/** Byte mode's character-count field: 8 bits for versions 1-9, 16 from version 10 (Table 3). */
function charCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

/** The most payload bytes `version` holds: the data codewords minus the mode indicator and the
 *  character count (12 bits, 20 from version 10), rounded down to whole bytes — 14, 26, 42, 62,
 *  84, 106, 122, 152, 180, 213 for versions 1-10. NOT `dataCodewords`: that is 44 at version
 *  3, and an error naming 44 as the ceiling would tell the reader a 43-byte value fits. */
export function payloadCapacityBytes(version: number): number {
  return Math.floor((dataCodewords(version) * 8 - 4 - charCountBits(version)) / 8);
}

/** The smallest of versions 1-10 whose data capacity holds `byteLength` bytes of byte-mode
 *  payload after its header, with a 4-bit terminator that can share the last byte. Throws past
 *  version 10's ceiling. */
export function pickVersion(byteLength: number): number {
  for (let version = 1; version <= MAX_VERSION; version++) {
    if (byteLength <= payloadCapacityBytes(version)) return version;
  }
  throw qrCapacityError(byteLength, payloadCapacityBytes(MAX_VERSION));
}

/** Modules per side: 21 for version 1, four more per version, 57 at version 10. */
export function sizeForVersion(version: number): number {
  return 4 * version + 17;
}

// ---------------------------------------------------------------------------------------------
// GF(256) arithmetic and Reed-Solomon error correction (ISO 18004 Annex A).
// ---------------------------------------------------------------------------------------------

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(function initGaloisField(): void {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if ((x & 0x100) !== 0) x ^= 0x11d; // primitive polynomial x^8 + x^4 + x^3 + x^2 + 1
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255] ?? 0;
})();

export function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0;
}

/** The generator polynomial for a Reed-Solomon code with `degree` correction codewords, as the
 *  coefficients of (x - 2^0)(x - 2^1)...(x - 2^(degree-1)), highest degree first, monic term
 *  implicit. */
export function rsGeneratorPolynomial(degree: number): Uint8Array {
  const coefs = new Uint8Array(degree);
  coefs[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      coefs[j] = gfMul(coefs[j] ?? 0, root);
      if (j + 1 < degree) coefs[j] = (coefs[j] ?? 0) ^ (coefs[j + 1] ?? 0);
    }
    root = gfMul(root, 2);
  }
  return coefs;
}

/** The Reed-Solomon remainder (the error-correction codewords) of `data` divided by the
 *  generator polynomial `divisor` — polynomial long division carried out in GF(256). */
export function rsRemainder(data: readonly number[], divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (const b of data) {
    const factor = b ^ (result[0] ?? 0);
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < result.length; i++) {
      result[i] = (result[i] ?? 0) ^ gfMul(divisor[i] ?? 0, factor);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Data encoding: byte mode, terminator, padding, error correction.
// ---------------------------------------------------------------------------------------------

/** A growable bit buffer, most-significant-bit first — the order every field in a QR symbol's
 *  data stream is written in. */
export class BitBuffer {
  private bits: number[] = [];

  appendBits(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }

  get length(): number {
    return this.bits.length;
  }

  /** Pads to a whole byte with zero bits, then returns one byte per 8 bits. */
  toBytes(): number[] {
    while (this.bits.length % 8 !== 0) this.bits.push(0);
    const bytes: number[] = [];
    for (let i = 0; i < this.bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | (this.bits[i + j] ?? 0);
      bytes.push(byte);
    }
    return bytes;
  }
}

/** The pad codewords the standard alternates until the block is full. */
const PAD = [0xec, 0x11] as const;

/** The full codeword sequence for one QR symbol at `version`: data codewords (byte-mode payload,
 *  terminated and padded to capacity) split into the version's blocks, each block's Reed-Solomon
 *  codewords computed on its own, then the data halves interleaved, then the EC halves. With one
 *  block (versions 1-3) that is simply data followed by EC. */
export function buildCodewords(payload: Uint8Array, version: number): number[] {
  const capacity = dataCodewords(version);
  const buffer = new BitBuffer();
  buffer.appendBits(MODE_BYTE, 4);
  buffer.appendBits(payload.length, charCountBits(version));
  for (const byte of payload) buffer.appendBits(byte, 8);

  // Terminator: up to 4 zero bits, but never past the data capacity — a payload that exactly
  // fills the capacity gets no terminator at all, per the standard.
  const terminatorBits = Math.min(4, capacity * 8 - buffer.length);
  if (terminatorBits > 0) buffer.appendBits(0, terminatorBits);

  const dataBytes = buffer.toBytes();
  // Pad codewords 0xEC, 0x11 alternating until the block is exactly `capacity` bytes.
  let padIndex = 0;
  while (dataBytes.length < capacity) {
    dataBytes.push(PAD[padIndex % 2] ?? 0);
    padIndex++;
  }

  const blocks = blocksOf(version);
  const dataBlocks: number[][] = [];
  const eccBlocks: number[][] = [];
  let offset = 0;
  for (const block of blocks) {
    const data = dataBytes.slice(offset, offset + block.data);
    offset += block.data;
    dataBlocks.push(data);
    eccBlocks.push(Array.from(rsRemainder(data, rsGeneratorPolynomial(block.ecc))));
  }
  return [...interleave(dataBlocks), ...interleave(eccBlocks)];
}
