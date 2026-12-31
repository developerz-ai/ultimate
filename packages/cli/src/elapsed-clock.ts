// Milliseconds elapsed, for a deadline on another process. Nanosecond-backed because a test freezes
// `performance.now` and a deadline still has to pass. Its own file, so a command that signals one
// process does not load `@ultimat3/testing`, and every package behind it, for one clock.

/** A reading to subtract from another; the origin means nothing. */
export const elapsedClockMs = (): number => Number(Bun.nanoseconds()) / 1e6;
