// Every step of the queue's stop runs, the first rejection is the answer, and no other is lost.

import { describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import type { JobDriver } from '@ultimat3/jobs';
import type { DevDbClient } from './runtime-queue';
import { releaseQueue } from './runtime-queue-release';

/** Something to close that writes its name down, and refuses when told to. */
const closing = (order: string[], name: string, refuses: boolean) => ({
  close: (): Promise<void> => {
    order.push(name);
    return refuses ? Promise.reject(new TypeError(`${name} is gone`)) : Promise.resolve();
  },
});

/** One stop with `refused` refusing: what ran, what it answered, what it said. */
async function stopped(refused: readonly string[]) {
  const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
  const order: string[] = [];
  const part = (name: string) => closing(order, name, refused.includes(name));
  const answer = await releaseQueue(
    part('primary') as unknown as DevDbClient,
    part('queue') as unknown as JobDriver,
    part('standby') as unknown as PostgresClient,
    [part('port').close],
  ).then(
    () => 'stopped',
    (error: Error) => error.message,
  );
  const said = warn.mock.calls.map(([line, fields]) => [line, fields?.['error']]);
  warn.mockRestore();
  return { order, answer, said };
}

describe('releaseQueue', () => {
  test('stops everything and says nothing when nothing refuses', async () => {
    expect(await stopped([])).toEqual({
      order: ['port', 'queue', 'primary', 'standby'],
      answer: 'stopped',
      said: [],
    });
  });

  test('answers the first rejection and logs each one after it', async () => {
    expect(await stopped(['queue', 'primary', 'standby'])).toEqual({
      order: ['port', 'queue', 'primary', 'standby'],
      answer: 'queue is gone',
      said: [
        ['queue.release.failed', 'TypeError: primary is gone'],
        ['queue.release.failed', 'TypeError: standby is gone'],
      ],
    });
  });
});
