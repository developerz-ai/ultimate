// The buffer a fragmented WebSocket message accumulates in: its overhead tracks BYTES, never the
// fragment count — 200 000 one-byte fragments are a handful of doublings, not 200 000 arrays.

import { describe, expect, test } from 'bun:test';
import { byteSlab } from './cdp-socket-slab';

describe('unit · a fragmented message accumulates in one doubling slab', () => {
  test('200 000 one-byte appends grow the slab a logarithmic number of times, under 2x the bytes', () => {
    const slab = byteSlab(1 << 20);
    for (let i = 0; i < 200_000; i += 1) slab.append(Uint8Array.of(i % 251));
    expect(slab.length).toBe(200_000);
    expect(slab.growths).toBeLessThanOrEqual(Math.ceil(Math.log2(200_000)));
    expect(slab.capacity).toBeLessThan(2 * 200_000);
    const bytes = slab.bytes();
    expect(bytes.length).toBe(200_000);
    expect(bytes[199_999]).toBe(199_999 % 251);
  });

  test('the slab never grows past its cap, and clear() lets it be reused', () => {
    const slab = byteSlab(1_000);
    slab.append(new Uint8Array(700));
    slab.append(new Uint8Array(300));
    expect(slab.capacity).toBeLessThanOrEqual(1_000);
    slab.clear();
    expect(slab.length).toBe(0);
    slab.append(Uint8Array.of(7));
    expect([...slab.bytes()]).toEqual([7]);
  });
});
