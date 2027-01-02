// Single responsibility: pinning a connection out of the pool under the profile's acquire deadline,
// and giving back a reservation that arrives after the deadline has passed. Split from `client.ts`,
// which now asks for a pin rather than owning what "waited too long" means.

import { type BunSqlDriver, type BunSqlReserved, releaseReserved } from './bun-sql';
import { DbError } from './errors';
import type { PoolProfile } from './pool-profile';
import { AWAY } from './sqlstate';

/**
 * The pool had a slot and the driver opened no connection for it: the server or the path to it
 * accepts nothing. The code stays, since the caller's answer is the same one, but "every one of the
 * pool's 20 is in use" sent an operator to raise a number that opens more of the same.
 */
export const poolConnectTimeout = (waitedMs: number): DbError =>
  new DbError({
    code: 'X_DB_POOL_EXHAUSTED',
    cause: `the pool had room, but the database accepted no connection within ${waitedMs}ms`,
    fix: `psql "$DATABASE_URL" -c "select 1"   # waits as this did: the server or the path to it is down, and a larger DATABASE_POOL_MAX does not help; answers: the server was slow to accept, run it again`,
    // No statement was sent: a caller comes back as it does for a port that refuses.
    meta: { waitedMs, ...AWAY.meta },
  });

/**
 * `pool.reserve()` under a deadline. The caller already holds a slot (`pool-gate.ts` refuses a full
 * pool), so what this waits for is a connection being opened: a server that is gone, with nothing
 * on the path to say so, answers a dial never.
 *
 * The losing reservation is released, never dropped: the pool hands out a connection whenever one
 * frees, deadline or no deadline, and a pin nobody holds is a connection nobody gets back. That is
 * the whole reason this is not a bare `Promise.race`.
 *
 * `leftMs` is what the caller's wait left of the ONE budget, and the timer runs on it; the refusal
 * still names `acquireTimeoutMs`, the budget the operator configured and the wait it describes.
 */
export async function reserveWithin(
  pool: Pick<BunSqlDriver, 'reserve'>,
  profile: PoolProfile,
  leftMs: number = profile.acquireTimeoutMs,
): Promise<BunSqlReserved> {
  const budget = profile.acquireTimeoutMs;
  if (budget <= 0) return pool.reserve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const pending = pool.reserve();
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => {
            expired = true;
            reject(poolConnectTimeout(budget));
          },
          Math.max(1, leftMs),
        );
        // The deadline must not be what keeps a finished process alive.
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // Attached unconditionally so a rejection arriving after we gave up is handled, not unhandled.
    void pending.then(
      (late) => {
        if (expired) releaseReserved(late);
      },
      () => undefined,
    );
  }
}
