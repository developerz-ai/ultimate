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

  test('the cap is on the open event, not on the events that ended', () => {
    const reader = sseFrameReader(10);
    for (let sent = 0; sent < 100; sent += 1) {
      expect(reader.push('data: a\n\ndata: b')).toHaveLength(1);
      expect(reader.push('\n\n')).toHaveLength(1);
    }
    expect(reader.over).toBe(false);
  });
});
