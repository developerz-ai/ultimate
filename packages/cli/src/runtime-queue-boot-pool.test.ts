// `ROLE=migrate` boots `startQueue` too and sizes no worker, so it must never evaluate the worker's
// pool sizing (axiom 6). Asked in a child: this process's module registry is shared with every
// file that ran before, so only a fresh one can say what a boot loaded.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { exec } from './exec';

/** Whether `workerBootPool` under `role` evaluated `runtime-queue-pool.ts`, and what it returned. */
async function bootUnder(role: string): Promise<{ loaded: boolean; pool: unknown }> {
  const script = [
    `const { workerBootPool } = await import(${JSON.stringify(join(import.meta.dir, 'runtime-queue.ts'))});`,
    `const pool = await workerBootPool({ ROLE: ${JSON.stringify(role)} }, undefined);`,
    "const loaded = Object.keys(require.cache).some((key) => key.endsWith('runtime-queue-pool.ts'));",
    'console.log(JSON.stringify({ loaded, pool: pool ?? null }));',
  ].join('\n');
  const run = await exec([process.execPath, '-e', script], { cwd: import.meta.dir });
  expect(run.code).toBe(0);
  return JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '{}') as {
    loaded: boolean;
    pool: unknown;
  };
}

describe('unit · the boot sizes a worker pool for a worker alone', () => {
  test('a migrate boot never evaluates the worker sizing module, and layers no pool', async () => {
    expect(await bootUnder('migrate')).toEqual({ loaded: false, pool: null });
  }, 30_000);

  test('a worker boot loads it and gets its slots plus the reserve', async () => {
    const worker = await bootUnder('worker');
    expect(worker.loaded).toBe(true);
    expect(worker.pool).toEqual(expect.objectContaining({ max: expect.any(Number) }));
  }, 30_000);
});
