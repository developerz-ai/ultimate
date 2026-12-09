import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { decodeSettleResult, encodeSettleResult } from './settle-result';

afterEach(() => mock.restore());
const select = (value: unknown): unknown => value;

describe('encodeSettleResult / decodeSettleResult', () => {
  test('a JSON value round-trips, null included, and nothing stays nothing', () => {
    for (const value of [{ sent: 1, to: ['a'] }, 'text', 0, false, null]) {
      expect(decodeSettleResult('j', encodeSettleResult('j', select, value))).toEqual(value);
    }
    expect(encodeSettleResult('j', select, undefined)).toBeUndefined();
    expect(decodeSettleResult('j', undefined)).toBeUndefined();
  });

  test('a value JSON cannot hold is not stored, and the loss is logged under the job', () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(encodeSettleResult('notify', select, cycle)).toBeUndefined();
    expect(encodeSettleResult('notify', select, 12n)).toBeUndefined();
    expect(encodeSettleResult('notify', select, () => 1)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ job: 'notify' });
  });

  test('a projection error is logged with the fixed reason', () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const reject = (): never => {
      throw new TypeError('unexpected projection failure');
    };
    expect(encodeSettleResult('notify', reject, 1)).toBeUndefined();
    expect(warn.mock.calls).toEqual([
      [
        'jobs.on-settled.result-unstored',
        { job: 'notify', error: 'invalid settlement replay data' },
      ],
    ]);
  });

  test('stored text that no longer parses reads as no result, loudly', () => {
    const error = spyOn(logger, 'error').mockImplementation(() => undefined);
    expect(decodeSettleResult('notify', '{not json')).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
  });
});
