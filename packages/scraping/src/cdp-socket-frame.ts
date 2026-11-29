// One responsibility: RFC 6455 framing for the remote CDP leg (`cdp-socket.ts`) — the server frames
// it reads, the masked client frames it writes. Pure bytes in, events out; the dial is elsewhere.
//
// Why this package frames WebSocket itself: Bun 1.4.4's client desynchronised on a healthy stream
// under CPU load (#1410): it reported "RSV2 and RSV3 must be clear" and "invalid opcode 5" on bytes
// a second reader of the same TCP stream parsed cleanly, then dropped the connection.

/** What the server said, in order: a whole message, a ping to answer, or the closing handshake. */
export type WsEvent =
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'ping'; readonly payload: Uint8Array }
  | { readonly kind: 'close' };

export interface WsRead {
  readonly events: readonly WsEvent[];
  /** Why the stream can no longer be read — set once, and every later push answers it again. */
  readonly violation: string | undefined;
}

export interface WsReader {
  push(chunk: Uint8Array): WsRead;
}

const CONTINUATION = 0x0;
const TEXT = 0x1;
const BINARY = 0x2;
const CLOSE = 0x8;
const PING = 0x9;
const PONG = 0xa;
const KNOWN = new Set([CONTINUATION, TEXT, BINARY, CLOSE, PING, PONG]);

/**
 * Received bytes as a list of chunks, never one array grown per read: a screenshot reply is
 * megabytes arriving in 64 KiB reads, and re-copying the whole tail on each would be quadratic.
 */
class ByteQueue {
  #chunks: Uint8Array[] = [];
  length = 0;

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.length += chunk.length;
  }

  /** The byte at `index` from the front, which the caller has checked is within `length`. */
  at(index: number): number {
    let rest = index;
    for (const chunk of this.#chunks) {
      if (rest < chunk.length) return chunk[rest] ?? 0;
      rest -= chunk.length;
    }
    return 0;
  }

  /** A copy of the first `count` bytes, left in place; the caller has checked they are there. */
  peek(count: number): Uint8Array {
    const out = new Uint8Array(count);
    for (let i = 0; i < count; i += 1) out[i] = this.at(i);
    return out;
  }

  /** Removes and returns the first `count` bytes, which the caller has checked are there. */
  take(count: number): Uint8Array {
    const out = new Uint8Array(count);
    let filled = 0;
    while (filled < count) {
      const chunk = this.#chunks[0] as Uint8Array;
      const wanted = Math.min(count - filled, chunk.length);
      out.set(chunk.subarray(0, wanted), filled);
      filled += wanted;
      if (wanted === chunk.length) this.#chunks.shift();
      else this.#chunks[0] = chunk.subarray(wanted);
    }
    this.length -= count;
    return out;
  }
}

interface Header {
  readonly fin: boolean;
  readonly opcode: number;
  readonly size: number;
  readonly headerBytes: number;
}

/** The header at the front, `undefined` until all of it has arrived, or the violation it is. */
const readHeader = (queue: ByteQueue, maxBytes: number): Header | string | undefined => {
  if (queue.length < 2) return undefined;
  const first = queue.at(0);
  const second = queue.at(1);
  const opcode = first & 0x0f;
  const fin = (first & 0x80) !== 0;
  if ((first & 0x70) !== 0) return `a reserved bit is set (byte ${String(first)})`;
  if (!KNOWN.has(opcode)) return `opcode ${String(opcode)} is not a WebSocket opcode`;
  if ((second & 0x80) !== 0) return 'the server masked a frame';
  let size = second & 0x7f;
  let headerBytes = 2;
  if (size === 126) {
    if (queue.length < 4) return undefined;
    size = new DataView(queue.peek(4).buffer).getUint16(2);
    // RFC 6455 §5.2: the minimal number of bytes MUST be used to encode the length.
    if (size < 126) return 'a 16-bit length that is not minimal';
    headerBytes = 4;
  } else if (size === 127) {
    if (queue.length < 10) return undefined;
    const wide = new DataView(queue.peek(10).buffer).getBigUint64(2);
    // No CDP message approaches 2^40 bytes, and a desynced stream reads garbage here first.
    if (wide >= 2n ** 40n) return 'a frame length beyond 2^40';
    size = Number(wide);
    if (size < 65_536) return 'a 64-bit length that is not minimal';
    headerBytes = 10;
  }
  if (opcode >= CLOSE && (!fin || size > 125)) return 'a control frame was fragmented or too long';
  if (size > maxBytes)
    return `a frame of ${String(size)} bytes is over the ${String(maxBytes)} cap`;
  return { fin, opcode, size, headerBytes };
};

/**
 * RFC 6455 §5.5.1 / §7.4: a close body is empty, or a status code a peer may SEND followed by a
 * UTF-8 reason. One byte, 1005/1006/1015 (never on the wire) or an unassigned code is a peer out
 * of step with the protocol, and is not reported as an orderly close.
 */
const closeViolation = (payload: Uint8Array, decoder: TextDecoder): string | undefined => {
  if (payload.length === 0) return undefined;
  if (payload.length === 1) return 'a close frame carried one byte, which is no status code';
  const code = new DataView(payload.buffer, payload.byteOffset, 2).getUint16(0);
  const sendable =
    (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999);
  if (!sendable) return `a close frame carried status ${String(code)}, which a peer never sends`;
  try {
    decoder.decode(payload.subarray(2));
    return undefined;
  } catch {
    return 'a close reason is not UTF-8';
  }
};

/** A reader for one connection's server-to-client stream; `maxBytes` caps one message. */
export function wsReader(maxBytes: number): WsReader {
  const queue = new ByteQueue();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // The open message's fragments, appended in place — never re-spread per fragment.
  let parts: Uint8Array[] | undefined;
  let partBytes = 0;
  let violation: string | undefined;

  const finish = (payloads: readonly Uint8Array[]): WsEvent | string => {
    const whole = new Uint8Array(payloads.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of payloads) {
      whole.set(part, at);
      at += part.length;
    }
    try {
      return { kind: 'message', text: decoder.decode(whole) };
    } catch {
      return 'a message is not UTF-8';
    }
  };

  const step = (events: WsEvent[]): boolean => {
    const header = readHeader(queue, maxBytes);
    if (typeof header === 'string') {
      violation = header;
      return false;
    }
    if (header === undefined || queue.length < header.headerBytes + header.size) return false;
    queue.take(header.headerBytes);
    const payload = queue.take(header.size);
    const { opcode, fin } = header;
    if (opcode === PING) events.push({ kind: 'ping', payload });
    else if (opcode === CLOSE) {
      const refused = closeViolation(payload, decoder);
      if (refused === undefined) events.push({ kind: 'close' });
      else violation = refused;
    } else if (opcode === PONG) return true;
    else if (opcode === CONTINUATION && parts === undefined) {
      violation = 'a continuation frame with no message open';
    } else if (opcode !== CONTINUATION && parts !== undefined) {
      violation = 'a new message began inside an unfinished one';
    } else {
      parts ??= [];
      // An empty continuation carries nothing; only its FIN bit matters.
      if (payload.length > 0) parts.push(payload);
      partBytes += payload.length;
      if (partBytes > maxBytes) violation = `a message over the ${String(maxBytes)} cap`;
      else if (fin) {
        const done = finish(parts);
        parts = undefined;
        partBytes = 0;
        if (typeof done === 'string') violation = done;
        else events.push(done);
      }
    }
    return violation === undefined;
  };

  return {
    push(chunk) {
      if (violation !== undefined) return { events: [], violation };
      queue.push(chunk);
      const events: WsEvent[] = [];
      while (step(events));
      return { events: violation === undefined ? events : [], violation };
    },
  };
}

/** One FIN client frame — masked, as RFC 6455 §5.3 requires of every frame a client sends. */
export function encodeClientFrame(
  opcode: number,
  payload: Uint8Array,
  mask: Uint8Array,
): Uint8Array {
  const size = payload.length;
  const lengthBytes = size < 126 ? 0 : size < 65_536 ? 2 : 8;
  const head = 2 + lengthBytes;
  const frame = new Uint8Array(head + 4 + size);
  const view = new DataView(frame.buffer);
  frame[0] = 0x80 | opcode;
  if (lengthBytes === 0) frame[1] = 0x80 | size;
  else if (lengthBytes === 2) {
    frame[1] = 0x80 | 126;
    view.setUint16(2, size);
  } else {
    frame[1] = 0x80 | 127;
    view.setBigUint64(2, BigInt(size));
  }
  frame.set(mask.subarray(0, 4), head);
  for (let i = 0; i < size; i += 1) {
    frame[head + 4 + i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
  }
  return frame;
}
