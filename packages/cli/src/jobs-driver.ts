// The one place a CLI command gets hold of the app's job queue. `x jobs` and `x db backfill`
// both need a `JobDriver` and neither owns one — a second copy of this boot would be two answers
// to "which queue is this command talking to", which is the drift axiom 1 refuses.

import type { PgExecutor } from '@ultimat3/core';
import type { DbClient } from '@ultimat3/db';
import { dbExecutor, setDbClient } from '@ultimat3/db';
import type { JobDriver } from '@ultimat3/jobs';
import { jobDriver, postgresJobDriver } from '@ultimat3/jobs';
import { loadAppRuntime } from './app-runtime';
import type { CommandContext } from './command';
import { displaceAmbient } from './db-client-displace';
import { embeddedHolder } from './dev-lock-live';
import type { Held } from './dev-lock-live-read';
import type { CommandResult } from './output';
import { resolveServices } from './runtime-bindings';
import { installBootPorts, openAppQueue } from './runtime-boot-ports';
import type { RuntimeOverrides } from './runtime-overrides';

/** The app's database and queue, opened for one run and ALWAYS released. */
export interface OpenedQueue {
  readonly db: DbClient;
  readonly jobs: JobDriver;
  stop(): Promise<void>;
}

/**
 * `workers()` drops the lapsed rows it already filters out, in a `delete` beside its own read. The
 * holder's door runs no write, so the housekeeping is left to the holder's own next read.
 */
const LAPSED_SWEEP = /^with lapsed as \(\s*delete from x_job_workers where [^()]*\(\)\s*\)\s*/;

const readingExecutor = (db: DbClient): PgExecutor => {
  const inner = dbExecutor(() => db);
  return {
    query: <R>(text: string, params: readonly unknown[]) =>
      inner.query<R>(text.replace(LAPSED_SWEEP, ''), params),
  };
};

/** `x_jobs` read through the holder: the Postgres driver's own statements and row decoding. */
export const heldJobDriver = (db: DbClient, overrides: RuntimeOverrides | undefined): JobDriver =>
  overrides?.jobs ?? postgresJobDriver({ executor: readingExecutor(db) });

/**
 * The queue of a database a live `x dev` holds, read through that process: the Postgres driver's
 * own statements over `heldClient`, `runtime.ts` honoured as `openAppQueue` honours it. A write is
 * refused by the client, so a caller that forgot to ask first still cannot open the directory.
 */
export async function openHeldQueue(root: string, held: Held): Promise<OpenedQueue> {
  // Loaded here: no command pays for the door unless something holds the database.
  const { heldClient } = await import('./dev-lock-live-read');
  const db = heldClient(held);
  const overrides = await loadAppRuntime(root);
  const ports = await installBootPorts(overrides);
  const restore = displaceAmbient();
  setDbClient(db);
  return {
    db,
    jobs: heldJobDriver(db, overrides),
    async stop() {
      await restore();
      for (const release of [...ports].reverse()) await release();
    },
  };
}

/**
 * `x jobs` needs the app's real driver. Reuse an already-running one first — inside `x dev` or
 * `x mcp serve`, `jobDriver()` is already set and booting a second queue on top of it would talk
 * to the wrong database. Otherwise boot just the db + jobs half (`startQueue`, not the full
 * `startServices`: these commands touch no transport, storage or mail) and always release it, or
 * a CLI that exits holding the PGlite lock breaks the next command run against this app. Beside an
 * `x dev` that holds the embedded database, that process answers: PGlite takes one opener.
 */
export async function withJobDriver(
  root: string,
  ctx: CommandContext,
  fn: (driver: JobDriver) => Promise<CommandResult>,
): Promise<CommandResult> {
  const ambient = jobDriver();
  if (ambient !== undefined) return fn(ambient);
  // The command's own environment on both halves: `resolveServices` reads DATABASE_URL off it, so
  // a queue that resolved its standby from `process.env` would talk to a pair the same call had
  // just decided against. And the app's `runtime.ts`: its `jobs` port is the queue to inspect, its
  // clock and secret source the ones the app runs on.
  const services = resolveServices(root, ctx.env);
  const holder = await embeddedHolder(services);
  const { command, subcommand, positionals } = ctx.args;
  const resume = [command, ...(subcommand === undefined ? [] : [subcommand]), ...positionals];
  const queue =
    holder === undefined
      ? await openAppQueue(root, ctx.env)
      : await openHeldQueue(root, { lock: holder, stateDir: services.stateDir, resume });
  try {
    return await fn(queue.jobs);
  } finally {
    await queue.stop();
  }
}
