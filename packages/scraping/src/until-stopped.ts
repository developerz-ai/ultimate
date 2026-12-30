// Single responsibility: a call to the browser that ends when the run is stopped. The library takes
// no signal here, so the call itself is abandoned; the session is closed right after, under it.

/**
 * `work`, or the abort's reason if the run is stopped while it is in flight. A call made after the
 * stop is not refused: signing out of the site in a `finally` is what a stopped run still has to do.
 */
export async function untilStopped<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined || signal.aborted) return await work;
  const stopped = Promise.withResolvers<never>();
  const stop = (): void => stopped.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  try {
    // `race` observes both, so the abandoned call's own rejection is never an unhandled one.
    return await Promise.race([work, stopped.promise]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
