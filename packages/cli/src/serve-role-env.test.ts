// `serveApp({ role })` with no `ROLE` in its env: every later reader of the env — the worker's pool
// sizing (`bootPoolProfile`), its start re-check (`workerConfigOf`), `postgresClient` — must see the
// role the boot resolved, as a supervised child does (`supervise-run.ts`), never fall back to `web`.

import { afterAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive; Bun.write takes one already joined.
import { join } from 'node:path';
import { installLogSink, resetLifecycle, subscribe } from '@ultimat3/core';
import { processRoot } from './process-root-fixture';
import { serveApp } from './serve';

const ROOT = processRoot(join(import.meta.dir, '..', '.serve-role-env-fixture'));

afterAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
  resetLifecycle();
});

describe('unit · the resolved role reaches the env the boot hands on', () => {
  test('role: worker with ROLE unset is sized as a worker, not as web', async () => {
    await rm(ROOT, { recursive: true, force: true });
    await Bun.write(
      join(ROOT, 'package.json'),
      JSON.stringify({ name: 'serve-role-env-fixture', version: '1.0.0' }),
    );
    await Bun.write(
      join(ROOT, 'app.config.ts'),
      "import { defineConfig } from '@ultimat3/core';\n" +
        "export const config = defineConfig({ name: 'serve-role-env-fixture' });\n",
    );
    // A pool of 1 under a worker's 8 default slots: only a boot that reads the env as a worker says so.
    const env = { NODE_ENV: 'test', ULTIMATE_STATE_DIR: join(ROOT, '.x'), DATABASE_POOL_MAX: '1' };
    const codes: unknown[] = [];
    subscribe('log.record', (event) => codes.push(event.payload.fields?.['code']));
    const release = installLogSink(() => undefined);
    try {
      const served = await serveApp({ root: ROOT, env, role: 'worker', port: 0, metricsPort: 0 });
      if (served.kind !== 'served') return expect.unreachable('a worker boot serves');
      await served.stop();
    } finally {
      release();
    }
    expect(codes).toContain('X_DB_POOL_BELOW_CONCURRENCY');
  }, 120_000);
});
