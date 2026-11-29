// The WebSocket framing the remote CDP leg reads, against hand-built server frames: every length
// encoding, a message split at every byte, fragments, control frames between fragments, and each
// violation that means the stream is out of step. The dial itself is `cdp-socket.test.ts`.

import { describe, expect, test } from 'bun:test';
import { encodeClientFrame, type WsEvent, wsReader } from './cdp-socket-frame';

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** A server frame: never masked, as RFC 6455 §5.1 requires of one. */
const serverFrame = (opcode: number, payload: Uint8Array, fin = true, first = 0): Uint8Array => {
  const length = payload.length;
  const head = length < 126 ? 2 : length < 65_536 ? 4 : 10;
  const frame = new Uint8Array(head + length);
  frame[0] = (fin ? 0x80 : 0) | first | opcode;
  if (length < 126) frame[1] = length;
  else if (length < 65_536) {
    frame[1] = 126;
    new DataView(frame.buffer).setUint16(2, length);
  } else {
    frame[1] = 127;
    new DataView(frame.buffer).setBigUint64(2, BigInt(length));
  }
  frame.set(payload, head);
  return frame;
};

const concat = (...parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const messages = (events: readonly WsEvent[]): string[] =>
  events.flatMap((event) => (event.kind === 'message' ? [event.text] : []));

describe('unit · the remote CDP leg reads WebSocket frames itself', () => {
  test('all three length encodings arrive whole, in order', () => {
    const reader = wsReader(1 << 20);
    const big = 'x'.repeat(70_000);
    const read = reader.push(
      concat(
        serverFrame(1, text('{"id":1}')),
        serverFrame(1, text('y'.repeat(300))),
        serverFrame(1, text(big)),
      ),
    );
    expect(read.violation).toBeUndefined();
    expect(messages(read.events)).toEqual(['{"id":1}', 'y'.repeat(300), big]);
  });

  test('a stream cut at EVERY byte boundary yields the same messages — the case that desynced', () => {
    const wire = concat(
      serverFrame(1, text('{"method":"Fetch.requestPaused","params":{"é":1}}')),
      serverFrame(1, text('z'.repeat(200))),
      serverFrame(1, text('{"id":7,"result":{}}')),
    );
    const reader = wsReader(1 << 20);
    const seen: string[] = [];
    for (const byte of wire) {
      const read = reader.push(Uint8Array.of(byte));
      expect(read.violation).toBeUndefined();
      seen.push(...messages(read.events));
    }
    expect(seen).toEqual([
      '{"method":"Fetch.requestPaused","params":{"é":1}}',
      'z'.repeat(200),
      '{"id":7,"result":{}}',
    ]);
  });

  test('fragments join into one message, and a ping between them is answered on its own', () => {
    const reader = wsReader(1 << 20);
    const read = reader.push(
      concat(
        serverFrame(1, text('{"id":'), false),
        serverFrame(9, text('are you there')),
        serverFrame(0, text('42}'), true),
      ),
    );
    expect(read.violation).toBeUndefined();
    expect(read.events).toEqual([
      { kind: 'ping', payload: text('are you there') },
      { kind: 'message', text: '{"id":42}' },
    ]);
  });

  test('a binary message is read as text, a pong is dropped, a close is reported', () => {
    const reader = wsReader(1 << 20);
    const read = reader.push(
      concat(serverFrame(2, text('{"id":3}')), serverFrame(10, text('')), serverFrame(8, text(''))),
    );
    expect(read.events).toEqual([{ kind: 'message', text: '{"id":3}' }, { kind: 'close' }]);
  });

  test.each([
    ['a reserved bit', serverFrame(1, text('{}'), true, 0x40), 'reserved bit'],
    ['an unknown opcode', serverFrame(6, text('{}')), 'opcode 6'],
    ['a masked server frame', Uint8Array.of(0x81, 0x82, 1, 2, 3, 4, 0, 0), 'masked'],
    ['a fragmented control frame', serverFrame(9, text('p'), false), 'control frame'],
    ['a continuation with no message open', serverFrame(0, text('{}')), 'continuation'],
    [
      'a new message inside a fragmented one',
      concat(serverFrame(1, text('{'), false), serverFrame(1, text('}'))),
      'unfinished',
    ],
    ['text that is not UTF-8', serverFrame(1, Uint8Array.of(0xff, 0xfe)), 'UTF-8'],
  ])('%s is a violation, never a message', (_name, wire, word) => {
    const read = wsReader(1 << 20).push(wire);
    expect(read.violation).toContain(word);
    expect(messages(read.events)).toEqual([]);
  });

  test('a message over the cap is a violation before its payload is buffered', () => {
    const read = wsReader(1024).push(serverFrame(1, text('a'.repeat(2048))).subarray(0, 4));
    expect(read.violation).toContain('1024');
  });

  test('after a violation the reader stays failed: a desynced stream is never re-read', () => {
    const reader = wsReader(1 << 20);
    expect(reader.push(serverFrame(6, text('{}'))).violation).toBeDefined();
    const again = reader.push(serverFrame(1, text('{"id":1}')));
    expect(again.violation).toBeDefined();
    expect(again.events).toEqual([]);
  });
});

describe('unit · what RFC 6455 forbids is refused, not read', () => {
  test.each([
    ['a 16-bit length for 5 bytes', Uint8Array.of(0x81, 126, 0, 5, ...text('hello'))],
    [
      'a 64-bit length for 300 bytes',
      Uint8Array.of(0x81, 127, 0, 0, 0, 0, 0, 0, 1, 44, ...text('y'.repeat(300))),
    ],
  ])('%s is a non-minimal length', (_name, wire) => {
    expect(wsReader(1 << 20).push(wire).violation).toContain('minimal');
  });

  test.each([
    ['a one-byte close payload', Uint8Array.of(7)],
    ['close code 1005, which is never sent', Uint8Array.of(0x03, 0xed)],
    ['close code 999', Uint8Array.of(0x03, 0xe7)],
    ['a close reason that is not UTF-8', Uint8Array.of(0x03, 0xe8, 0xff)],
  ])('%s is a violation', (_name, payload) => {
    expect(wsReader(1 << 20).push(serverFrame(8, payload)).violation).toContain('close');
  });

  test('a close with a valid code and reason, or none, is a close', () => {
    for (const payload of [new Uint8Array(0), Uint8Array.of(0x03, 0xe8, ...text('bye'))]) {
      expect(wsReader(1 << 20).push(serverFrame(8, payload)).events).toEqual([{ kind: 'close' }]);
    }
  });
});

describe('unit · fragments are appended in place', () => {
  test('empty continuations are skipped and 200 000 one-byte fragments join in linear time', () => {
    const parts: Uint8Array[] = [serverFrame(1, text('{'), false)];
    for (let i = 0; i < 1_000; i += 1) parts.push(serverFrame(0, new Uint8Array(0), false));
    for (let i = 0; i < 200_000; i += 1) parts.push(serverFrame(0, text('a'), false));
    parts.push(serverFrame(0, text('}'), true));
    const wire = concat(...parts);
    const started = performance.now();
    const read = wsReader(1 << 20).push(wire);
    const took = performance.now() - started;
    expect(messages(read.events)).toEqual([`{${'a'.repeat(200_000)}}`]);
    // Quadratic copying of the fragment list took seconds here; linear takes milliseconds.
    expect(took).toBeLessThan(1_000);
  });
});

describe('unit · a client frame is masked and FIN', () => {
  test('the masked payload unmasks to the text, under every length encoding', () => {
    const mask = Uint8Array.of(0x12, 0x34, 0x56, 0x78);
    for (const size of [5, 300, 70_000]) {
      const payload = text('q'.repeat(size));
      const frame = encodeClientFrame(1, payload, mask);
      expect(frame[0]).toBe(0x81);
      expect((frame[1] ?? 0) & 0x80).toBe(0x80);
      const head = size < 126 ? 2 : size < 65_536 ? 4 : 10;
      expect(frame.subarray(head, head + 4)).toEqual(mask);
      const body = frame.subarray(head + 4).map((byte, i) => byte ^ (mask[i % 4] ?? 0));
      expect([...body]).toEqual([...payload]);
    }
  });
});
