// TEST-ONLY. One real boot over a database of the calling suite's own, and the sweep it registered,
// run as a worker runs it. Shared by the suites that ask what the hourly purge does to real tables.

import { describe, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs'; // why: Bun has no mkdtemp and no recursive remove.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { ctxOf, probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PurgeReport } from '@ultimat3/jobs';
import { getJob, memoryStepStore, resetJobs, resetTasks, stepRunner } from '@ultimat3/jobs';
import { resolveServices } from './runtime-bindings';
import { PURGE_JOB_NAME } from './runtime-purge';
import type { RunningServices } from './runtime-services';
import { startServices } from './runtime-services';

const url = Bun.env['TEST_DATABASE_URL'];
export const describeLive = url === undefined ? describe.skip : describe;
export const BOOT_TIMEOUT_MS = 60_000;

const query = async <R = unknown>(
  target: string,
  statement: string,
  values: readonly unknown[] = [],
): Promise<readonly R[]> => {
  const sql = new Bun.SQL(target, { max: 1 });
  try {
    return [...(await sql.unsafe(statement, [...values]))] as R[];
  } finally {
    await sql.end();
  }
};

/** The server-level connection as an executor, for `sweepProbeDatabases`. */
const adminExecutor = {
  query: <R>(text: string, values: readonly unknown[]): Promise<readonly R[]> =>
    query<R>(url ?? '', text, values),
};

export interface PurgeProbe {
  /**
   * The boot every role runs. `config` is written as a real `app.config.ts`, because that is the
   * ONLY path a retention window travels: `startServices` loads it through `loadAppConfig`. Windows
   * handed to `installRetentionSweep` directly would prove the sweep and not the wiring, and the
   * wiring is the half a config key loses.
   */
  boot(config?: string): Promise<RunningServices>;
  /** One statement on the booted database, over a connection of its own. */
  on<R = unknown>(statement: string): Promise<readonly R[]>;
  countIn(table: string): Promise<number>;
  /** The registered sweep, run as a worker would run it. */
  runSweep(): Promise<PurgeReport>;
  stop(): Promise<void>;
  /** For `afterEach`: stops the boot, forgets its jobs and drops the database. */
  release(): Promise<void>;
}

/** `prefix` names the suite's database, because the boot applies DDL to it and suites run at once. */
export function purgeProbe(prefix: string): PurgeProbe {
  const name = probeDatabaseName(prefix);
  let runtime: RunningServices | undefined;
  let root: string | undefined;
  const probeUrl = (): string => {
    const parsed = new URL(url ?? '');
    parsed.pathname = `/${name}`;
    return parsed.href;
  };
  const on = <R = unknown>(statement: string): Promise<readonly R[]> =>
    query<R>(probeUrl(), statement);
  const stop = async (): Promise<void> => {
    const running = runtime;
    runtime = undefined;
    await running?.stop();
  };
  return {
    on,
    stop,
    async boot(config) {
      root = mkdtempSync(join(tmpdir(), 'x-purge-'));
      if (config !== undefined) await Bun.write(join(root, 'app.config.ts'), config);
      await query(url ?? '', `drop database if exists ${name} with (force)`);
      await sweepProbeDatabases(adminExecutor, name);
      await query(url ?? '', `create database ${name}`);
      const dbUrl = probeUrl();
      runtime = await startServices(resolveServices(root, { DATABASE_URL: dbUrl }), {
        ULTIMATE_ENV: 'development',
        DATABASE_URL: dbUrl,
      });
      return runtime;
    },
    async countIn(table) {
      const [row] = await on<{ readonly n: number }>(`select count(*)::int as n from ${table}`);
      return row?.n ?? 0;
    },
    async runSweep() {
      const handle = getJob(PURGE_JOB_NAME);
      if (handle === undefined) {
        expect.unreachable(`${PURGE_JOB_NAME} was never declared by the boot`);
      }
      const runner = stepRunner({
        runId: crypto.randomUUID(),
        jobName: handle.name,
        store: memoryStepStore(),
      });
      const result = await handle.run({
        input: {},
        step: runner.step,
        ctx: ctxOf({ role: 'worker' }),
        attempt: 1,
        finalAttempt: false,
        progress: () => undefined,
        jobId: 'job-1',
        runId: 'run-1',
      });
      return result as PurgeReport;
    },
    async release() {
      await stop().catch(() => undefined);
      resetJobs();
      resetTasks();
      if (root !== undefined) rmSync(root, { recursive: true, force: true });
      root = undefined;
      if (url !== undefined) await query(url, `drop database if exists ${name} with (force)`);
    },
  };
}
