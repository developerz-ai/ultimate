// The incremental reader: the frames of a stream cut at any place are the frames of the whole body,
// an open event is looked at once however many pieces it comes in, and it is held to a cap. How its
// cost grows is measured by `bun run input-growth` (`scripts/lib/input-growth-rows-wire.ts`).

import { describe, expect, test } from 'bun:test';
import { sseFrameReader, takeFrames } from './sse-frames';

const BODY = [
  ': keep-alive\n\n',
  'event: chunk\ndata: {"a":1}\n\n',
  'data: one\r\ndata: two\r\n\r\n',
  'event: bare\n\n',
  '\n\n\n',
  'data: last\n\n',
  'data: open',
].join('');

describe('sseFrameReader', () => {
  test('a body cut into pieces of any size reads as the body read whole', () => {
    const whole = takeFrames(BODY).frames;
    expect(whole.map((frame) => frame.data)).toEqual(['{"a":1}', 'one\ntwo', 'last']);
    for (let size = 1; size <= BODY.length; size += 1) {
      const reader = sseFrameReader(1_000);
      const frames = [];
      for (let at = 0; at < BODY.length; at += size) {
        frames.push(...reader.push(BODY.slice(at, at + size)));
      }
      expect(frames).toEqual(whole);
      expect(reader.over).toBe(false);
    }
  });

  test('a frame is handed over with the piece that ends it', () => {
    const reader = sseFrameReader(1_000);
    expect(reader.push('data: a\r\n\r')).toEqual([]);
    expect(reader.push('\ndata: b')).toEqual([{ event: 'message', data: 'a' }]);
    expect(reader.push('\n\n')).toEqual([{ event: 'message', data: 'b' }]);
  });

  test('an event that stays open past the cap is over, and nothing more is read', () => {
    const reader = sseFrameReader(10);
    expect(reader.push('data: 1234')).toEqual([]);
    expect(reader.over).toBe(false);
    expect(reader.push('5')).toEqual([]);
    expect(reader.over).toBe(true);
    expect(reader.push('\n\ndata: a\n\n')).toEqual([]);
  });

  test('an event past the cap is refused though its end comes in the same piece', () => {
    const reader = sseFrameReader(10);
    expect(reader.push('data: a\n\ndata: 12345\n\ndata: b\n\n')).toEqual([
      { event: 'message', data: 'a' },
    ]);
    expect(reader.over).toBe(true);
    expect(reader.push('data: c\n\n')).toEqual([]);
  });

  test('an event of exactly the cap is read, wherever its end is cut', () => {
    for (const end of ['\n\n', '\r\n\r\n', '\r\n\n', '\n\r\n']) {
      for (let cut = 0; cut <= end.length; cut += 1) {
        const reader = sseFrameReader(10);
        const frames = [
          ...reader.push(`data: 1234${end.slice(0, cut)}`),
          ...reader.push(end.slice(cut)),
        ];
        expect({ end, cut, frames, over: reader.over }).toEqual({
          end,
          cut,
          frames: [{ event: 'message', data: '1234' }],
          over: false,
        });
      }
    }
  });

  test('what is read and what is over depend on the body, never on how it is cut', () => {
    const cap = 12;
    const ends = ['\n\n', '\r\n\r\n', '\r\n\n', '\n\r\n'];
    const pieces = ['data: ', 'data:', ':', 'event: e', 'x', 'yz', '\n', '\r\n', '\r'];
    // A fixed walk, so a failure is the same failure again.
    let seed = 20_270_101;
    const below = (limit: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % limit;
    };
    const some = (from: readonly string[], most: number): string =>
      Array.from({ length: below(most + 1) }, () => from[below(from.length)] ?? '').join('');
    let refused = 0;
    for (let round = 0; round < 400; round += 1) {
      const body = Array.from(
        { length: 1 + below(5) },
        () => `${some(pieces, 5)}${ends[below(ends.length)] ?? ''}`,
      ).join('');
      const blocks = body.split(/\r?\n\r?\n/).slice(0, -1);
      const tooLong = blocks.findIndex((block) => block.length > cap);
      const read = tooLong === -1 ? blocks : blocks.slice(0, tooLong);
      const expected = {
        body,
        frames: read.flatMap((block) => takeFrames(`${block}\r\n\r\n`).frames),
        over: tooLong !== -1,
      };
      if (expected.over) refused += 1;
      for (let cutting = 0; cutting < 20; cutting += 1) {
        const reader = sseFrameReader(cap);
        const frames = [];
        for (let at = 0; at < body.length; ) {
          const size = 1 + below(cutting === 0 ? 1 : 9);
          frames.push(...reader.push(body.slice(at, at + size)));
          at += size;
        }
        expect({ body, frames, over: reader.over }).toEqual(expected);
      }
    }
    expect(refused).toBeGreaterThan(50);
    expect(refused).toBeLessThan(350);
  });

  test('the cap is on the open event, not on the events that ended', () => {
    const reader = sseFrameReader(10);
    for (let sent = 0; sent < 100; sent += 1) {
      expect(reader.push('data: a\n\ndata: b')).toHaveLength(1);
      expect(reader.push('\n\n')).toHaveLength(1);
    }
    expect(reader.over).toBe(false);
  });
});
