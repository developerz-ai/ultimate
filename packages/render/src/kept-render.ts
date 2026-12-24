// A render whose page is KEPT, for every later visitor, under a limit of its own. The visit it runs
// in decides nothing about it: a closed tab would cancel its reads, and a `load` that catches one
// answers "no rows". Nor may it run for ever: a hung one holds the request slot it was started in.

import { runToCompletion, systemClock, tryUseContext, UltimateError } from '@ultimat3/core';

const timedOut = (page: string, timeoutMs: number): UltimateError =>
  new UltimateError({
    code: 'X_TIMEOUT',
    cause: `${page} is kept for every visitor and did not finish rendering within ${timeoutMs}ms, so nothing of it was kept`,
    fix: 'outbound({ url, vendor, dial, deadlineMs })   // every vendor call its load makes, from @ultimat3/core/outbound; or, for a page that needs longer, call configureHttp({ requestTimeoutMs: 60_000 }) at module scope in a file under apps/*/',
    meta: { page, timeoutMs },
  });

/**
 * `render` to its end, for `floorMs` or the request's own budget, whichever is longer: a render never
 * gets less than the visitor who waits for it. A request with no deadline (`requestTimeoutMs: 0`)
 * sets none here either.
 */
export async function renderKept<T>(
  page: string,
  render: () => T | Promise<T>,
  floorMs: number,
): Promise<T> {
  const budget = tryUseContext()?.deadlineAt ?? undefined;
  if (budget === undefined) return await runToCompletion(render);
  const now = systemClock.now().getTime();
  const timeoutMs = Math.max(floorMs, budget - now);
  const controller = new AbortController();
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    const reason = timedOut(page, timeoutMs);
    // Refused first, cancelled second: what a `load` makes of the cancelled read comes too late.
    expired.reject(reason);
    controller.abort(reason);
  }, timeoutMs);
  try {
    const bound = { signal: controller.signal, deadlineAt: now + timeoutMs };
    return await Promise.race([
      runToCompletion(async () => await render(), bound),
      expired.promise,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
