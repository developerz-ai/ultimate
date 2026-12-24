// The pass's own simulated crashes, one line instead of hundreds: what the crash proof provoked is
// counted, a real failure's line is written as it comes, and LOG_LEVEL=debug prints every one.

import { describe, expect, test } from 'bun:test';
import { installLogSink, logger } from '@ultimat3/core';
import { dbUnavailable } from '@ultimat3/db';
import { withSimulatedCrashesFolded } from './exercise-quiet';

const SIMULATED = 'the simulated worker "w1" died: its connection to the queue is gone';
const REAL = 'connect ECONNREFUSED 127.0.0.1:5432';

const settleFailed = (detail: string): void =>
  logger.error('jobs.worker.settle-failed', { error: String(dbUnavailable(detail)) });

/** What reaches the terminal while `work` runs. */
const written = async (
  env: Readonly<Record<string, string>>,
  work: () => Promise<unknown>,
): Promise<readonly string[]> => {
  const lines: string[] = [];
  const collect = (line: string): void => {
    lines.push(line);
  };
  // Where nothing is folded the line goes to whatever sink the process has: the same list.
  const release = installLogSink(collect);
  try {
    await withSimulatedCrashesFolded(env, work, collect);
  } catch {
    // The case's own rejection: what was written before it is the answer.
  } finally {
    release();
  }
  return lines;
};

describe('unit · x exercise folds the crashes it simulates', () => {
  test('two simulated lines are one marked line, and a real failure beside them is shown', async () => {
    const lines = await written({}, async () => {
      settleFailed(SIMULATED);
      settleFailed(REAL);
      settleFailed(SIMULATED);
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(REAL);
    expect(JSON.parse(lines[1] ?? '')).toMatchObject({
      level: 'info',
      msg: 'exercise.simulated-crashes',
      folded: 2,
    });
    expect(lines.join('\n')).not.toContain('simulated worker');
  });

  test('a pass that killed nothing says nothing', async () => {
    expect(await written({}, async () => undefined)).toEqual([]);
  });

  test('a pass that throws still says how many it folded', async () => {
    const lines = await written({}, async () => {
      settleFailed(SIMULATED);
      return Promise.reject(new TypeError('the pass broke'));
    });
    expect(lines.map((line) => (JSON.parse(line) as { folded: number }).folded)).toEqual([1]);
  });

  test('LOG_LEVEL=debug prints each', async () => {
    const lines = await written({ LOG_LEVEL: 'debug' }, async () => {
      settleFailed(SIMULATED);
      settleFailed(SIMULATED);
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('simulated worker');
  });
});
