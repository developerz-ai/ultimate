// The reader watch: a parser throw is told once and still reaches the library, on the parser of
// every dial; and what a log may say about it keeps every payload byte out.

import { describe, expect, test } from 'bun:test';
import { framingLoss, watchReader } from './nats-reader-watch';

/** What nats@2.29.3's `Parser.fail()` builds: input to the watch, never a verdict. */
const PARSE_ERROR = new TypeError('parse error [0]: X secret payload');

/** The library's shape, as far as the watch reads it: a protocol that swaps its parser per dial. */
class FakeParser {
  readonly seen: Uint8Array[] = [];
  parse(buf: Uint8Array): void {
    if (buf[0] === 0x58) throw PARSE_ERROR;
    this.seen.push(buf);
  }
}

const connectionWith = (parser: unknown): { protocol: { parser: unknown } } => ({
  protocol: { parser },
});

describe('watchReader', () => {
  test('a parser that throws is reported, and the throw still reaches the library', () => {
    const failures: unknown[] = [];
    const connection = connectionWith(new FakeParser());
    expect(watchReader(connection, (error) => failures.push(error))).toBe(true);

    const parser = connection.protocol.parser as FakeParser;
    parser.parse(Uint8Array.of(0x4d));
    expect(() => parser.parse(Uint8Array.of(0x58))).toThrow('parse error [0]');

    expect(parser.seen).toEqual([Uint8Array.of(0x4d)]);
    expect(failures).toHaveLength(1);
  });

  test('the parser the library builds on the NEXT dial is watched too', () => {
    const failures: unknown[] = [];
    const connection = connectionWith(new FakeParser());
    watchReader(connection, (error) => failures.push(error));

    // `resetOutbound()` assigns a fresh parser on every reconnect.
    connection.protocol.parser = new FakeParser();
    const next = connection.protocol.parser as FakeParser;
    expect(() => next.parse(Uint8Array.of(0x58))).toThrow();

    expect(failures).toHaveLength(1);
  });

  test('a library that moved its internals is left alone: the ping is the detector again', () => {
    expect(watchReader({}, () => undefined)).toBe(false);
    expect(watchReader({ protocol: null }, () => undefined)).toBe(false);
    expect(watchReader(connectionWith({ parse: 'not a function' }), () => undefined)).toBe(true);
  });
});

describe('framingLoss', () => {
  test('names the parser state and the bytes dropped, never the bytes themselves', () => {
    const reason = framingLoss(new TypeError('parse error [0]: MSG x.change.posts 1 12\r\nsecret'));

    expect(reason).toContain('parse error [0]');
    expect(reason).not.toContain('secret');
    expect(reason).not.toContain('x.change.posts');
  });

  test('a throw that is not an Error is described without its value', () => {
    expect(framingLoss('raw secret')).not.toContain('secret');
  });
});
