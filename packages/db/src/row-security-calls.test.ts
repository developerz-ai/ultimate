// `oncePerText`, which the readers of a statement's text go through: the answer is always the one a
// fresh reading gives, whatever was sent before, and what is kept has a bound.

import { describe, expect, test } from 'bun:test';
import { callsIn, callsSessionChange, changesSession, oncePerText } from './row-security-calls';
import { stripSqlNoiseKeepingIdentifiers } from './sql-noise';

const WRITES = ['lower', 'now', 'nextval', 'make_shadow', 'set_config', 'public.next_id', 'upper'];

/** Repeatable, so a run that fails can be run again. */
function numbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

describe('unit · a statement text read once', () => {
  test('ten thousand sends of texts that look alike: each is judged as if it were the first', () => {
    const next = numbers(20_270_102);
    // So few are kept that most of them are pushed out and read again on the way.
    const once = oncePerText(callsSessionChange, 7);
    const verdicts = new Set<boolean>();
    for (let sent = 0; sent < 10_000; sent += 1) {
      const call = WRITES[next(WRITES.length)];
      const space = ' '.repeat(next(3));
      // In a literal, in a comment and called: the same words, and only the last is a call.
      const where = [`name = '${call}($1)'`, `true /* ${call}($1) */`, `id = ${call}($1)`][next(3)];
      const text = `select id from plans${space} where ${where}`;
      const fresh = callsIn(stripSqlNoiseKeepingIdentifiers(text)).some(changesSession);
      expect([text, once(text)]).toEqual([text, fresh]);
      verdicts.add(fresh);
    }
    expect([...verdicts].sort()).toEqual([false, true]);
  });

  test('a text in use is read once, and `false` is an answer like any other', () => {
    const read: string[] = [];
    const once = oncePerText((text) => {
      read.push(text);
      return false;
    }, 3);
    for (let sent = 0; sent < 100; sent += 1) {
      once('in use');
      once('in use too');
      once(`seen once ${sent}`);
    }
    expect(read.filter((text) => !text.startsWith('seen once'))).toEqual(['in use', 'in use too']);
  });

  test('what is kept has a bound: twice the number, and no text past 4,096 characters', () => {
    let reads = 0;
    const once = oncePerText(() => {
      reads += 1;
      return true;
    }, 10);
    const sendAll = (count: number): number => {
      const before = reads;
      for (let n = 0; n < count; n += 1) once(`text ${n}`);
      return reads - before;
    };
    expect(sendAll(10)).toBe(10);
    expect([sendAll(10), sendAll(10)]).toEqual([0, 0]);
    // Thirty others push all ten out.
    for (let n = 0; n < 30; n += 1) once(`other ${n}`);
    expect(sendAll(10)).toBe(10);
    const long = 'x'.repeat(4_097);
    const before = reads;
    once(long);
    once(long);
    expect(reads - before).toBe(2);
  });
});
