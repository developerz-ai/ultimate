// Single responsibility: the ceilings a `limiter()` declaration is held under — read by the
// declaration's refusal and by a refusal's fix, which never suggests a number past them.

/**
 * The most starts one rate window may hold. Each start in a window is one `x_job_leases` row and
 * a grant probes the free slots (`SQL_LEASE_ACQUIRE`'s `generate_series`), so the cost of a grant
 * grows with `limit`. A budget past it is the same budget over a shorter window.
 */
export const MAX_LIMITER_RATE = 1_000;

/**
 * The most runs one limiter may hold at once, for the same reason: a grant probes the free slots
 * (`generate_series(0, concurrency - 1)`), 294 ms at a million and `integer out of range` past
 * 2^31 — a failure that is not `X_RATE_LIMITED`, so every run dead-letters on it.
 */
export const MAX_LIMITER_CONCURRENCY = 1_000;
