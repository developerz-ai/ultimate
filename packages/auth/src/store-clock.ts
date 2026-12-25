// Single responsibility: whose clock times what every replica reads back, an attempt, a lockout, a
// session's birth, and when a stored instant cannot be right. Replicas share a database and no clock.
// The twin of `@ultimat3/http`'s `rate-limit-clock.ts`, this package's own tier, with the other answer
// for a row from the future: there a bucket is full again, here an attempt was made just now.

import { tryResolveEnvironment } from '@ultimat3/core';

/** `'store'`: the clock of the database the row is in. `'caller'`: the injected `Clock`'s. */
export type AuthTimeFrom = 'store' | 'caller';

/**
 * The store's everywhere but under `test`, where the clock is one a suite froze and steps: measured
 * against a server's, a frozen lockout would end by itself and a stepped one would not.
 */
export const defaultAuthTimeFrom = (): AuthTimeFrom =>
  tryResolveEnvironment({ fallback: 'production' }) === 'test' ? 'caller' : 'store';

/** An instant further ahead of the clock than this was stamped by a wrong one. */
export const AUTH_CLOCK_SLACK_MS = 60_000;
