// What an answer says about ONE queued write: ask again, take it back, or it has landed. An entry the
// server will never take must leave the head, because everything behind it waits; one the server only
// cannot take NOW must not, because leaving loses the user's work. And how long an answer may be missing.
//
// The server settles a keyed handler's failure under the key and answers it to every replay, so "the
// same 409 again" is no conflict that may clear. Read by code and status, never by the message.

import {
  classifyThrown,
  isSessionRefusalCode,
  isUltimateError,
  stringField,
  UltimateError,
} from '@ultimat3/core/page';
import { inDoubt } from './landed-doubt';
import type { QueuedMutation } from './offline-queue-store';
import type { RefusedWrite } from './outbox-slot';

export type Verdict = 'wait' | 'refused' | 'landed';

/** `@ultimat3/core`'s `REPLAYED_HEADER`, which `/page` does not carry; a test holds them equal. */
export const REPLAYED = 'x-ultimate-replayed';

/**
 * How long nobody may know what became of a write, from the first time it was sent. As long as the
 * server remembers a key (`DEFAULT_IDEMPOTENCY_WINDOW_MS`): within it, asking again repeats the answer,
 * so an outage of an hour, or of a night, costs nobody a write. Past it the server has forgotten the
 * key, and asking would not repeat the answer, it would RUN a write that may have been saved.
 */
export const FAULT_PATIENCE_MS = 24 * 60 * 60 * 1000;

/**
 * How long before that the last ask is made. It is a minute on its way (`ANSWER_WAIT_MS`), and a clock
 * set back since the write was sent makes the day look shorter: by an hour, where one keeps local time.
 */
const LAST_ASK_MS = 2 * 60 * 60 * 1000;

/** Sent once, still undecided, and so long ago that no ask may be made any more: 22 hours, see above. */
export const outlived = ({ faultedAt }: QueuedMutation, at: number): boolean =>
  faultedAt !== undefined && at - faultedAt >= FAULT_PATIENCE_MS - LAST_ASK_MS;

/** A write no usable answer came for, by the code core gives a request like that. */
export const unanswered = (failure: 'network' | 'body', cause: string): UltimateError =>
  new UltimateError({
    code: 'X_CLIENT_TRANSPORT_FAILED',
    cause,
    fix: 'x errors explain X_CLIENT_TRANSPORT_FAILED --json',
    retry: 'retryable',
    meta: { failure },
  });

/** What such a write leaves the queue with. Under no other code: the last answer is not the reason. */
export const neverSettled = ({ name, error }: QueuedMutation): UltimateError =>
  unanswered(
    'network',
    `the write "${name}" was sent over 22 hours ago and may be saved: the server forgets its key after a day, so it is not sent again${error === null ? '' : `. Last answer: ${error.code}, ${error.cause}`}`,
  );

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
 * A 4xx with no code of ours: something before the app read the request and stopped it there. Not a
 * 408, which is a proxy that waited for the app and gave up, as its 504 is.
 */
export function isStrangersNo(error: UltimateError): boolean {
  const status = statusOf(error);
  return isStrangers(error) && status >= 400 && status < 500 && status !== 408;
}

const isStrangers = ({ code }: UltimateError): boolean => code === 'X_CLIENT_TRANSPORT_FAILED';

/** No word of the app's at all: no response, or a 2xx that is not the app's (`outbox-send.ts`). */
const isUnanswered = (error: UltimateError): boolean =>
  error.code === 'X_CLIENT_TRANSPORT_FAILED' && error.meta?.['failure'] !== 'status';

/**
 * The verdict on `mutation`, and on the entry whether what is refused may be saved. `before`: an
 * earlier attempt was never answered. The server asks its policy and reads the input before it looks
 * the key up, so a write that landed then can be refused now for what it did itself (a member who left
 * may not leave). Only an outcome recorded under the key says what became of the earlier one.
 */
export function verdictOn(mutation: QueuedMutation, error: unknown, before: boolean): Verdict {
  const verdict = judge(error);
  if (verdict !== 'refused') return verdict;
  // An error with no code is no answer of the server's, and the write had left.
  const unplaced = !isUltimateError(error) || (before && !settled.has(error));
  if (unplaced || mayHaveLanded(error)) mutation.mayHaveLanded = true;
  return verdict;
}

/**
 * Whether the write `error` refused may have been saved all the same: the server failed on it, before
 * its commit or after, nobody heard its answer, or it was sent and then could not be queued. A 4xx is
 * the server's decision, and says no. Ask it of what `mutate` rejects with, before the page offers to
 * send again: that is a second write. An error with no code of ours is `false` unless it is marked
 * (`landed-doubt.ts`), which `mutate` does to those it raises once the write has left; `verdictOn`, only
 * ever asked about a write that has, takes each of them for one in doubt.
 */
export function mayHaveLanded(error: unknown): boolean {
  if (inDoubt(error)) return true;
  if (!isUltimateError(error)) return false;
  if (error.code === 'X_IDEMPOTENCY_REPLAYED_FAILURE') return true;
  if (isStrangers(error)) return !isStrangersNo(error);
  return statusOf(error) >= 500;
}

/**
 * The server turned this attempt away before it ran anything, so the attempt leaves no doubt behind: a
 * rate limit, nobody signed in, a page too old. Such a write waits for as long as that lasts. Not one
 * whose key is running, and not a 5xx, unless it names when to come back: that is the door's answer.
 * A proxy's 5xx says it whatever became of the write, so without a code of ours only a 4xx counts.
 */
export function turnedAway(error: unknown): boolean {
  if (!isUltimateError(error) || isStillRunning(error)) return false;
  if (isStrangers(error)) return isStrangersNo(error);
  const status = statusOf(error);
  return (status >= 400 && status < 500) || classifyThrown(error) === 'retry-after';
}

function judge(error: unknown): Verdict {
  if (!isUltimateError(error)) return 'refused';
  // The first attempt SUCCEEDED; only its stored answer cannot be shown again.
  if (error.code === 'X_IDEMPOTENT_REPLAY_REDACTED') return 'landed';
  // A failure the server recorded under this key and will repeat, whatever the code was.
  if (settled.has(error) || error.code === 'X_IDEMPOTENCY_REPLAYED_FAILURE') return 'refused';
  // The key names another payload: no replay of this one is ever answered.
  if (error.code === 'X_IDEMPOTENCY_CONFLICT' && !isStillRunning(error)) return 'refused';
  if (isUnanswered(error)) return 'wait';
  const kind = classifyThrown(error);
  if (kind === 'retry-after') return 'wait';
  if (kind !== 'retryable') return 'refused';
  // A proxy or a gateway: nobody has decided anything.
  if (error.code === 'X_CLIENT_TRANSPORT_FAILED') return 'wait';
  return statusOf(error) === 409 && !NOT_YET.has(error.code) ? 'refused' : 'wait';
}

/** "Not yet": the first attempt under this key is still running, and its answer will be this one's. */
function isStillRunning(error: unknown): boolean {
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
