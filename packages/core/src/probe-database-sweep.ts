// Test support: drop the probe databases a KILLED run of the same suite left behind. A per-run name
// (`probe-database.ts`) is never reused, so nothing else would ever drop it — the fixed name it
// replaced was dropped by the next run.
//
// Only a database whose run is provably over goes: its pid dead on this host, no backend connected,
// AND older than `PROBE_DATABASE_MIN_AGE_MS` — a run on another host that has created its database
// and not yet connected reads dead and idle here.

import { stringField } from './error-render';
import type { PgExecutor } from './pg-executor';
import { probeNow } from './probe-database';

/** `<prefix>_<pid>_<seconds, base 36>_<8 hex>` — exactly what `probeDatabaseName` returns. */
const PROBE_SHAPE = /^([a-z_][a-z0-9_]*)_(\d+)_([0-9a-z]+)_[0-9a-f]{8}$/;

/** A leftover younger than this is left alone: no suite takes ten minutes to make its first query. */
export const PROBE_DATABASE_MIN_AGE_MS = 10 * 60 * 1000;

export interface ProbeDatabaseSweepOptions {
  /** Whether a pid is a live process on this host. Defaults to `probeDatabaseAlive`. */
  readonly isAlive?: ((pid: number) => boolean) | undefined;
  /** The clock a leftover's age is read against. Defaults to `probeNow`. */
  readonly now?: (() => number) | undefined;
}

/**
 * `kill(pid, 0)` delivers nothing and answers whether the process exists: `EPERM` is a process
 * someone else owns, which is alive. Another host's pid reads as dead here, which is why the sweep
 * also demands that nothing is connected.
 */
export function probeDatabaseAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (thrown) {
    return stringField(thrown, 'code') === 'EPERM';
  }
}

/**
 * Drop every database sharing `probeName`'s prefix whose run is over, never `probeName` itself.
 * Call it beside the `create database`; it answers the names it dropped. A name not shaped like
 * `probeDatabaseName`'s answer has no siblings to find, and nothing is sent.
 */
export async function sweepProbeDatabases(
  executor: PgExecutor,
  probeName: string,
  options: ProbeDatabaseSweepOptions = {},
): Promise<readonly string[]> {
  const prefix = PROBE_SHAPE.exec(probeName)?.[1];
  if (prefix === undefined) return [];
  return sweep(
    executor,
    `${prefix.replaceAll('_', '\\_')}\\_%`,
    options,
    (name, shape) => name !== probeName && shape === prefix,
  );
}

/**
 * Every probe-shaped database of ANY prefix whose run is over (#738): the test runner calls it
 * once per run and `x clean` on demand, so a suite that was renamed or deleted — and so never runs
 * its own prefix's sweep again — does not leave its probes on the server forever.
 */
export async function sweepStaleProbeDatabases(
  executor: PgExecutor,
  options: ProbeDatabaseSweepOptions & { readonly dryRun?: boolean } = {},
): Promise<readonly string[]> {
  return sweep(executor, '%\\_%\\_%\\_%', options, () => true);
}

async function sweep(
  executor: PgExecutor,
  like: string,
  options: ProbeDatabaseSweepOptions & { readonly dryRun?: boolean },
  candidate: (name: string, prefix: string) => boolean,
): Promise<readonly string[]> {
  const isAlive = options.isAlive ?? probeDatabaseAlive;
  const now = (options.now ?? probeNow)();
  const rows = await executor.query<{ datname: string; backends: number | string }>(
    `select d.datname, (select count(*) from pg_stat_activity a where a.datname = d.datname) as backends
       from pg_database d where d.datname like $1`,
    [like],
  );
  const swept: string[] = [];
  for (const row of rows) {
    const shape = PROBE_SHAPE.exec(row.datname);
    if (shape?.[1] === undefined || !candidate(row.datname, shape[1])) continue;
    if (Number(row.backends) > 0 || isAlive(Number(shape[2]))) continue;
    const createdMs = Number.parseInt(shape[3] ?? '', 36) * 1000;
    if (!Number.isFinite(createdMs) || now - createdMs < PROBE_DATABASE_MIN_AGE_MS) continue;
    // The name matched `PROBE_SHAPE`, so it is `[a-z0-9_]` only — quoting it needs no escape.
    if (options.dryRun !== true) {
      await executor.query(`drop database if exists "${row.datname}" with (force)`, []);
    }
    swept.push(row.datname);
  }
  return swept;
}
