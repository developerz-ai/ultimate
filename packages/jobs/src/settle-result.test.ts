import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { type StandardSchemaV1, t } from '@ultimat3/schema';
import { decodeSettleResult, encodeSettleResult } from './settle-result';

afterEach(() => mock.restore());
const replay = { schema: t.json(), project: (value: unknown): unknown => value };

describe('encodeSettleResult / decodeSettleResult', () => {
  test('a JSON value round-trips, null included, and nothing stays nothing', () => {
    for (const value of [{ sent: 1, to: ['a'] }, 'text', 0, false, null]) {
      expect(
        decodeSettleResult('j', replay.schema, encodeSettleResult('j', replay, value)),
      ).toEqual(value);
    }
    expect(encodeSettleResult('j', replay, undefined)).toBeUndefined();
    expect(decodeSettleResult('j', replay.schema, undefined)).toBeUndefined();
  });

  test('a value JSON cannot hold is not stored, and the loss is logged under the job', () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(encodeSettleResult('notify', replay, cycle)).toBeUndefined();
    expect(encodeSettleResult('notify', replay, 12n)).toBeUndefined();
    expect(encodeSettleResult('notify', replay, () => 1)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ job: 'notify' });
  });

  test('a projection error is logged with the fixed reason', () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const reject = (): unknown => JSON.parse('{');
    expect(encodeSettleResult('notify', { schema: t.number, project: reject }, 1)).toBeUndefined();
    expect(warn.mock.calls).toEqual([
      [
        'jobs.on-settled.result-unstored',
        { job: 'notify', error: 'invalid settlement replay data' },
      ],
    ]);
  });

  test('stored text that no longer parses reads as no result, loudly', () => {
    const error = spyOn(logger, 'error').mockImplementation(() => undefined);
    expect(decodeSettleResult('notify', replay.schema, '{not json')).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
  });

  test('a schema that normalizes its input cannot rewrite the stored bytes', () => {
    const schema: StandardSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'ultimate-test',
        validate: (input) => {
          const row = input as { state?: string };
          if (row.state !== 'draft') return { issues: [{ message: 'expected draft' }] };
          row.state = 'queued';
          return { value: row };
        },
      },
    };
    const stored = encodeSettleResult(
      'notifyOrg',
      { schema, project: () => ({ state: 'draft' }) },
      null,
    );
    expect(stored).toBe('{"state":"draft"}');
    expect(decodeSettleResult('notifyOrg', schema, stored)).toEqual({ state: 'queued' });
  });
});
