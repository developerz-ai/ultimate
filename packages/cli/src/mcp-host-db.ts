// The database behind one MCP tool call. A session lives beside `x dev` for hours and PGlite takes
// one opener, so the `x dev` that has the embedded directory answers. With none running it is opened
// here and kept a little past the call, because an agent asks again and an open costs 0.5 to 0.9 s;
// whoever else wants it meanwhile gets it at once.

import { logger, renderThrowable, retryMemo, systemClock, UltimateError } from '@ultimat3/core';
import type { DbClient } from '@ultimat3/db';
import { ensureReadOnlyRole, pgliteDataDir, readOnlyQuery } from '@ultimat3/db';
import type { JobDriver } from '@ultimat3/jobs';
import type { QueryLimits, QueryRows } from '@ultimat3/mcp';
import { McpQueryRejectedError } from '@ultimat3/mcp';
import { loadAppRuntime } from './app-runtime';
import { dataDirWanted, heldDataDir } from './dev-data-dir-lock';
import { besideDev } from './dev-lock-live';
import { askDoor, DOOR_MAX_ROWS, type Held, heldClient } from './dev-lock-live-read';
import { heldJobDriver } from './jobs-driver';
import type { DevServices, Env } from './runtime-bindings';
import { resolveServices } from './runtime-bindings';
import type { RunningServices } from './runtime-services';
import { startServices } from './runtime-services';

export interface OpenedDb {
  readonly db: DbClient;
  readonly jobs: JobDriver;
  /** One agent-authored read under `db.query`'s layers 1-2, whichever process runs it. */
  readonly read: (statement: string, limits: QueryLimits) => Promise<QueryRows>;
}

export interface LazyServices {
  readonly services: DevServices;
  use<T>(run: (opened: OpenedDb) => Promise<T>): Promise<T>;
  /**
   * `run`, a boot of this process's own over the same embedded directory, with this one closed. One
   * at a time, in the order asked for.
   */
  aside<T>(run: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * `db.query`'s layers 1–2 against a real client: a SELECT-only role assumed inside a
 * `BEGIN READ ONLY` transaction with a statement timeout, then the rows shaped into the tool's
 * column-major form. Layer 3 (`assertReadOnlyQuery`) and layer 4 (the caps) run in the tool,
 * before and after this — a second copy here would be a second place to keep right.
 *
 * Exported as the seam a test drives with a recording client, so the statement sequence is
 * asserted without booting a database.
 */
export async function readOnlyRows(
  db: DbClient,
  sql: string,
  limits: QueryLimits,
  role: string | null,
): Promise<QueryRows> {
  const { rows, guards } = await readOnlyQuery<Record<string, unknown>>(sql, {
    client: db,
    role,
    timeoutMs: limits.timeoutMs,
    // One row past the ceiling: the tool needs to know there was more. Asked of the *server*,
    // through the cursor the pinned read-only transaction already makes available, so a
    // `select * from events` cannot be paged into this process before layer 4 gets to drop it.
    // Wrapping the statement in `select * from (…) limit n` instead would change the meaning of
    // a statement carrying its own LIMIT and fail outright on `EXPLAIN` and `SHOW`.
    maxRows: limits.maxRows + 1,
  });
  const columns = Object.keys(rows[0] ?? {});
  // `EXPLAIN` and `SHOW` are commands, not cursorable, so they arrive whole — the slice is the
  // only bound they have.
  const kept = rows.slice(0, limits.maxRows + 1);
  return { columns, rows: kept.map((row) => columns.map((column) => row[column])), guards };
}

/** The same read, run by the `x dev` that holds the database, inside its own read-only layers. */
async function heldRows(held: Held, sql: string, limits: QueryLimits): Promise<QueryRows> {
  const { columns, rows } = await askDoor(held, sql);
  // The door stops at its own ceiling without saying so, and a tool that asked for more would
  // report a cut answer as a whole one.
  if (rows.length >= DOOR_MAX_ROWS && limits.maxRows >= DOOR_MAX_ROWS) {
    throw new McpQueryRejectedError({
      cause: `x dev holds the embedded database and answers at most ${DOOR_MAX_ROWS} rows, and limit ${limits.maxRows} asked for more`,
      fix: `SELECT * FROM <table> LIMIT ${DOOR_MAX_ROWS - 1}   -- your statement with a LIMIT below ${DOOR_MAX_ROWS}, or a narrower WHERE`,
    });
  }
  return { columns, rows, guards: ['txn:read-only', `x-dev:pid ${held.lock.pid}`] };
}

const heldDb = async (root: string, held: Held): Promise<OpenedDb> => {
  const db = heldClient(held);
  return {
    db,
    jobs: heldJobDriver(db, await loadAppRuntime(root)),
    read: (statement, limits) => heldRows(held, statement, limits),
  };
};

const ownDb = ({ db, jobs }: RunningServices): OpenedDb => {
  // Layer 1 is seven idempotent DDL statements, and `db.query` is a tool an agent calls in a
  // loop — resolve the role once per boot and reuse the answer, `null` included (a managed
  // Postgres may refuse CREATE ROLE, and `guards` then reports the layer absent). A FAILED
  // resolution is not an answer: `??=` kept the rejection, so a statement timeout on the DDL
  // meant every later `db.query` in the session refused with it instead of trying again.
  const role = retryMemo(() => ensureReadOnlyRole(db));
  return {
    db,
    jobs,
    read: async (statement, limits) => readOnlyRows(db, statement, limits, await role.get()),
  };
};

/** A closed host is not reopened: a boot after `close()` would have nobody left to stop it. */
const closedHost = (): UltimateError =>
  // Core's code for work that arrives after shutdown: nothing is missing from this build.
  new UltimateError({
    code: 'X_DRAINING',
    cause:
      'an MCP tool needed the database after this host closed, and a closed host is not reopened',
    fix: 'x mcp serve --transport stdio   # a new session: a closed host is replaced, never reused',
    retry: 'terminal',
  });

/** How long an embedded database nobody else wants is kept after the last call that used it. */
const IDLE_HOLD_MS = 30_000;
/** How often a kept one is asked whether somebody waits: the wait an `x dev` has beside a session. */
const YIELD_POLL_MS = 100;

/**
 * The database boots on FIRST USE and calls in flight together share it: answering `routes.list`
 * must not pay a PGlite boot. Same resolver and same drivers as `x dev` — a dev-only second driver
 * is exactly the bug that design exists to prevent. An external database, which takes any number of
 * clients, stays open for the session; the embedded one for `idleMs` past its last user, or until
 * another opener waits or it is no longer this session's alone (`dataDirWanted`). Exported as the
 * boot seam a test drives without a server.
 */
export function lazyServices(input: {
  readonly root: string;
  readonly env: Env;
  readonly idleMs?: number;
}): LazyServices {
  const services = resolveServices(input.root, input.env);
  const embedded = services.db.mode === 'embedded';
  const dataDir = pgliteDataDir(services.db.url);
  const idleMs = Number.isFinite(input.idleMs) ? Number(input.idleMs) : IDLE_HOLD_MS;
  let boot: Promise<{ readonly running: RunningServices; readonly opened: OpenedDb }> | undefined;
  let released: Promise<void> = Promise.resolve();
  let users = 0;
  let closed = false;
  let idle: ReturnType<typeof setInterval> | undefined;
  let steppedAside: Promise<unknown> = Promise.resolve();
  const ended = Promise.withResolvers<void>();
  /** `boot`, or the close of this host: a boot that never ends held up what waited for it for good. */
  const waitFor = async (boot: Promise<unknown>): Promise<void> => {
    await Promise.race([boot, ended.promise]);
    if (closed) throw closedHost();
  };

  const start = async () => {
    // The release before this boot, whatever it answered: it reported its own failure.
    await released.catch(() => undefined);
    // `[]`: this host starts no role, so it only ever publishes to the bus and never waits for it.
    // The app's `runtime.ts`, read per boot as `x dev` reads it: its ports, its clock, its key.
    const overrides = await loadAppRuntime(input.root);
    const running = await startServices(services, input.env, overrides, 'apply', []);
    return { running, opened: ownDb(running) };
  };
  const release = (): Promise<void> => {
    clearInterval(idle);
    const last = boot;
    boot = undefined;
    // After the one before it, which reported its own failure. A boot that rejected unwound itself
    // and has nothing to stop.
    released = released
      .catch(() => undefined)
      .then(async () => (await last?.catch(() => undefined))?.running.stop());
    return released;
  };
  /** Past the last user: given up at once when another opener waits, else kept `idleMs` for the next. */
  const keepOrRelease = async (): Promise<void> => {
    if (boot === undefined) return;
    const wanted = idleMs === 0 || (await dataDirWanted(dataDir));
    // Another call came, or the host closed, while that was asked.
    if (users > 0 || boot === undefined) return;
    if (wanted) return release();
    const until = systemClock.monotonic() + idleMs;
    clearInterval(idle);
    idle = setInterval(async () => {
      const over = systemClock.monotonic() >= until || (await dataDirWanted(dataDir));
      // A call that came meanwhile has it, and asks again when it is done.
      if (!over || users > 0 || boot === undefined) return;
      await release().catch((error: unknown) => {
        logger.warn('the embedded database did not close cleanly', {
          cause: renderThrowable(error),
        });
      });
    }, YIELD_POLL_MS);
  };

  const own = async <T>(run: (opened: OpenedDb) => Promise<T>): Promise<T> => {
    if (closed) throw closedHost();
    // Kept from the last call, and deleted or opened by somebody else since. The timer above sees it
    // too, but not while this thread is busy, and a call read the deleted one then.
    if (users === 1 && heldDataDir(dataDir)?.isUntouched() === false) void release();
    boot ??= start();
    // A boot that REJECTED is not an answer to keep: a Postgres that refused one connection
    // wedged every later tool call in the session with that first error.
    const mine = boot;
    const { opened } = await mine.catch((error: unknown) => {
      if (boot === mine) boot = undefined;
      throw error;
    });
    return run(opened);
  };

  return {
    services,
    async use<T>(run: (opened: OpenedDb) => Promise<T>): Promise<T> {
      if (closed) throw closedHost();
      for (let seen: unknown; seen !== steppedAside; ) {
        seen = steppedAside;
        await waitFor(steppedAside);
      }
      // Counted in the turn of that last look, and through the look for a holder: `aside` that found
      // nobody then booted beside a call about to open the same directory.
      users += 1;
      try {
        return await besideDev(services, {
          ask: async (lock) => run(await heldDb(input.root, { lock, stateDir: services.stateDir })),
          own: () => own(run),
        });
      } finally {
        users -= 1;
        if (embedded && users === 0) await keepOrRelease();
      }
    },
    async aside<T>(run: () => Promise<T>): Promise<T> {
      if (closed) throw closedHost();
      if (!embedded) return run();
      // After the one before it, whatever that answered: no `users` count shows a boot under way.
      const before = steppedAside;
      const booted = (async () => {
        await waitFor(before);
        while (users > 0 && !closed) await Bun.sleep(YIELD_POLL_MS);
        await release();
        // Closed while this waited: what `run` starts would have nobody left to stop it.
        if (closed) throw closedHost();
        return run();
      })();
      // A call that comes meanwhile waits, then finds what `run` started: its lock names this process.
      steppedAside = booted.catch(() => undefined);
      return booted;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      ended.resolve();
      // Never a boot in order to stop one, and never a throw on the way out of a release that failed.
      await release();
    },
  };
}
