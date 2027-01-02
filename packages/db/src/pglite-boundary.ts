// Idle stats can rearm a PGlite timer against the old instant after a test worker rewinds its clock.
// Only test hosts opt in, and the registry must not keep an otherwise abandoned WASM heap alive.

import { installPgliteIdleStatsEnrollment, type PgliteDriver } from './pglite';

let engines: Set<WeakRef<PgliteDriver>> | undefined;

async function flushIdleEngine(driver: PgliteDriver): Promise<void> {
  if (
    !('ready' in driver) ||
    driver.ready !== true ||
    !('isInTransaction' in driver) ||
    typeof driver.isInTransaction !== 'function' ||
    driver.isInTransaction()
  ) {
    return;
  }
  // Use the public query path so the flush serializes with the engine and completes while the
  // old clock is still installed. Leave leaked transactions to the test that owns them.
  await driver.query('select pg_catalog.pg_stat_force_next_flush()');
}

/** Opt in before booting PGlite; call the returned function before rewinding the test clock. */
export function enablePgliteIdleStatsFlush(): () => Promise<void> {
  const tracked = engines ?? new Set<WeakRef<PgliteDriver>>();
  if (engines === undefined) {
    engines = tracked;
    installPgliteIdleStatsEnrollment((driver) => {
      tracked.add(new WeakRef(driver));
    });
  }
  return async () => {
    const pending: Promise<void>[] = [];
    for (const ref of tracked) {
      const driver = ref.deref();
      if (driver === undefined || ('closed' in driver && driver.closed === true)) {
        tracked.delete(ref);
        continue;
      }
      pending.push(flushIdleEngine(driver));
    }
    // A session may have closed or changed role. One refusal must not stop the others.
    await Promise.allSettled(pending);
  };
}
