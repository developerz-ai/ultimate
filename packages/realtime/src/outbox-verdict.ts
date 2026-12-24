// What an answer says about ONE queued write: ask again, take it back, or it has landed. An entry the
// server will never take must leave the head, because everything behind it waits; one the server only
// cannot take NOW must not, because leaving loses the user's work.
//
// The server settles a keyed handler's failure under the key and answers it to every replay, so "the
// same 409 again" is no conflict that may clear. Read by code and status, never by the message.

import type { UltimateError } from '@ultimat3/core/page';
import {
  classifyThrown,
  isSessionRefusalCode,
  isUltimateError,
  stringField,
} from '@ultimat3/core/page';
import type { QueuedMutation } from './offline-queue-store';
import type { RefusedWrite } from './outbox-slot';

export type Verdict = 'wait' | 'refused' | 'landed';

/** `@ultimat3/core`'s `REPLAYED_HEADER`, which `/page` does not carry; a test holds them equal. */
export const REPLAYED = 'x-ultimate-replayed';

/**
 * How long a write waits behind a fault of the server's (a coded 5xx with no proof that it is final),
 * from the first one. As long as the server remembers a key (`DEFAULT_IDEMPOTENCY_WINDOW_MS`): an
 * outage of an hour, or of a night, costs nobody a write. Past it the server has forgotten the key, so
 * one more replay would not repeat the answer, it would RUN a write that may have committed.
 */
export const FAULT_PATIENCE_MS = 24 * 60 * 60 * 1000;

/** Answers stamped as the replay of a settled outcome. Beside the error, which core built. */
const settled = new WeakSet<object>();

/** The answer that became `error` said it was a replay: the key's outcome is this, for good. */
export function markSettled(error: unknown): void {
  if (typeof error === 'object' && error !== null) settled.add(error);
}

/**
 * The 409s that say "not yet" and nothing about the write: the first attempt is still running, a retry
 * took its reservation over and answers this same key, and this page's build is not the server's (a
 * reload sends it). Every other 409 is a decision: a duplicate, a stale row, a state that moved on.
 */
const NOT_YET: ReadonlySet<string> = new Set([
  'X_IDEMPOTENCY_CONFLICT',
  'X_IDEMPOTENCY_RESERVATION_LOST',
  'X_BUILD_SKEW',
]);

const statusOf = (error: UltimateError): number => {
  const status = error.meta?.['status'];
  return typeof status === 'number' ? status : 0;
};

/**
 * The verdict on `mutation`, `at` epoch ms. Writes on the entry what the next reader needs of it: the
 * first unproven fault, and that a refusal is a failure nobody can place before or after the commit.
 */
export function verdictOn(mutation: QueuedMutation, error: unknown, at: number): Verdict {
  const verdict = judge(mutation, error, at);
  if (verdict === 'refused' && isFault(error)) mutation.mayHaveLanded = true;
  return verdict;
}

/** The server failed on it, whatever the code. A 4xx is its decision about the write, and says no. */
const isFault = (error: unknown): boolean =>
  isUltimateError(error) &&
  (error.code === 'X_IDEMPOTENCY_REPLAYED_FAILURE' || statusOf(error) >= 500);

function judge(mutation: QueuedMutation, error: unknown, at: number): Verdict {
  if (!isUltimateError(error)) return 'refused';
  // The first attempt SUCCEEDED; only its stored answer cannot be shown again.
  if (error.code === 'X_IDEMPOTENT_REPLAY_REDACTED') return 'landed';
  // A failure the server recorded under this key and will repeat, whatever the code was.
  if (settled.has(error) || error.code === 'X_IDEMPOTENCY_REPLAYED_FAILURE') return 'refused';
  // The key names another payload: no replay of this one is ever answered.
  if (error.code === 'X_IDEMPOTENCY_CONFLICT' && !isStillRunning(error)) return 'refused';
  const kind = classifyThrown(error);
  if (kind === 'retry-after') return 'wait';
  if (kind !== 'retryable') return 'refused';
  // A proxy, a gateway or no answer at all: nobody has decided anything.
  if (error.code === 'X_CLIENT_TRANSPORT_FAILED') return 'wait';
  const status = statusOf(error);
  if (status === 409) return NOT_YET.has(error.code) ? 'wait' : 'refused';
  if (status < 500) return 'wait';
  mutation.faultedAt ??= at;
  return at - mutation.faultedAt < FAULT_PATIENCE_MS ? 'wait' : 'refused';
}

/** "Not yet": the first attempt under this key is still running, and its answer will be this one's. */
export function isStillRunning(error: unknown): boolean {
  if (!isUltimateError(error)) return false;
  if (error.code === 'X_IDEMPOTENCY_RESERVATION_LOST') return true;
  return error.code === 'X_IDEMPOTENCY_CONFLICT' && error.meta?.['reason'] !== 'payload-mismatch';
}

/** The refused among `mutations`, as the page is told of them: what was made, and why not taken. */
export function refusedWrites(mutations: readonly QueuedMutation[]): readonly RefusedWrite[] {
  return mutations.flatMap(({ status, key, name, input, http, error, mayHaveLanded }) => {
    if (status !== 'failed' || error === null) return [];
    const pin = http === undefined ? {} : { http };
    return [{ key, name, input, error, ...pin, ...(mayHaveLanded ? { mayHaveLanded } : {}) }];
  });
}

/** `@ultimat3/action`'s refusal of a replay under a session that is not the queue's owner. */
const NOT_THE_OWNER = 'X_REPLAY_PRINCIPAL_MISMATCH';

/**
 * The server said who is asking, and it is not who queued this: says nothing about the write, so
 * it stays queued for its owner. Never `fail`: that would drop a write nobody refused.
 */
export function ownerIsAbsent(error: unknown, signedIn: boolean): boolean {
  const code = stringField(error, 'code');
  if (code === undefined) return false;
  return code === NOT_THE_OWNER || (signedIn && isSessionRefusalCode(code));
}
