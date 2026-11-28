import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { decodeSettleResult, encodeSettleResult } from './settle-result';

afterEach(() => mock.restore());

describe('encodeSettleResult / decodeSettleResult', () => {
  test('a JSON value round-trips, null included, and nothing stays nothing', () => {
    for (const value of [{ sent: 1, to: ['a'] }, 'text', 0, false, null]) {
      expect(decodeSettleResult('j', encodeSettleResult('j', value))).toEqual(value);
    }
    expect(encodeSettleResult('j', undefined)).toBeUndefined();
    expect(decodeSettleResult('j', undefined)).toBeUndefined();
  });

  test('a value JSON cannot hold is not stored, and the loss is logged under the job', () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(encodeSettleResult('notify', cycle)).toBeUndefined();
    expect(encodeSettleResult('notify', 12n)).toBeUndefined();
    expect(encodeSettleResult('notify', () => 1)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ job: 'notify' });
  });

  test('stored text that no longer parses reads as no result, loudly', () => {
    const error = spyOn(logger, 'error').mockImplementation(() => undefined);
    expect(decodeSettleResult('notify', '{not json')).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
  });
});
