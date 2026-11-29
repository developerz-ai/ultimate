// One responsibility: the buffer a fragmented WebSocket message accumulates in (`cdp-socket-frame.ts`).
// One array that doubles up to the message cap, so a peer sending a message one byte per frame
// costs a few reallocations — never an array and a list entry per fragment.

export interface ByteSlab {
  /** Copies `bytes` in; the caller has checked `length + bytes.length` is within the cap. */
  append(bytes: Uint8Array): void;
  /** The bytes appended since the last `clear()`, as a view — valid until the next append. */
  bytes(): Uint8Array;
  clear(): void;
  readonly length: number;
  readonly capacity: number;
  /** How many times the slab reallocated: logarithmic in the bytes held. */
  readonly growths: number;
}

const FIRST_CAPACITY = 4096;

export function byteSlab(maxBytes: number): ByteSlab {
  let buffer = new Uint8Array(0);
  let length = 0;
  let growths = 0;
  return {
    append(bytes) {
      const needed = length + bytes.length;
      if (needed > buffer.length) {
        let capacity = Math.max(buffer.length, FIRST_CAPACITY);
        while (capacity < needed) capacity *= 2;
        const grown = new Uint8Array(Math.min(capacity, Math.max(maxBytes, needed)));
        grown.set(buffer.subarray(0, length));
        buffer = grown;
        growths += 1;
      }
      buffer.set(bytes, length);
      length = needed;
    },
    bytes: () => buffer.subarray(0, length),
    clear() {
      // The memory goes with the message: one huge reply must not pin its size for the session.
      buffer = new Uint8Array(0);
      length = 0;
    },
    get length() {
      return length;
    },
    get capacity() {
      return buffer.length;
    },
    get growths() {
      return growths;
    },
  };
}
